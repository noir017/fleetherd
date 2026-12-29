import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PROTOCOL_ERROR_CODES } from '../../src/daemon/plugins/protocol.js';
import { UNIFORM_ACCESS_DENIED_MESSAGE } from '../../src/daemon/plugins/service-events.js';
import { GatewayPluginSupervisor } from '../../src/daemon/plugins/supervisor.js';
import { ensureTsSdk, requireGoToolchain } from './ensure-artifacts.js';

const REPO_ROOT = path.resolve(process.cwd());
const GO_SDK_DIR = path.join(REPO_ROOT, 'sdk/go');
const TS_SDK_DIST = path.join(REPO_ROOT, 'sdk/typescript/dist/index.js');

const activeSupervisors = new Set<GatewayPluginSupervisor>();
const tempDirs: string[] = [];

afterEach(async () => {
  for (const sup of [...activeSupervisors]) {
    activeSupervisors.delete(sup);
    await sup.stop();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-svc-ev-int-'));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
  onTimeout?: () => string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  const detail = onTimeout ? `: ${onTimeout()}` : '';
  throw new Error(`timed out after ${timeoutMs}ms${detail}`);
}

function buildGoEventsPlugin(pluginDir: string): void {
  fs.mkdirSync(pluginDir, { recursive: true });
  const goMod = `module example.com/gosvcevents

go 1.24

require github.com/noir017/fleetherd/sdk/go v0.0.0

replace github.com/noir017/fleetherd/sdk/go => ${GO_SDK_DIR}
`;
  const mainGo = `package main

import (
	"context"
	"encoding/json"
	"os"
	"sync"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

func main() {
	var mu sync.Mutex
	var gotEvents []string
	var gotEnded string
	snapshotVersion := 1

	p, err := gatewayplugin.NewPlugin(gatewayplugin.Options{
		Reader:        os.Stdin,
		Writer:        os.Stdout,
		Logger:        os.Stderr,
		PluginID:      "go-ev-plugin",
		PluginVersion: "1.0.0",
		Capabilities: gatewayplugin.Capabilities{
			Required: []string{
				gatewayplugin.CapabilityServicesProvide,
				gatewayplugin.CapabilityEventsSubscribe,
			},
		},
	})
	if err != nil {
		os.Exit(2)
	}

	_ = p.HandleServiceAuthorize("go.feed", func(_ context.Context, req gatewayplugin.ServiceAuthorizeRequest) (bool, error) {
		return req.Context.Caller == "ts-ev-plugin" && req.Object == "res-a", nil
	})
	_ = p.HandleServiceSnapshot("go.feed", func(_ context.Context, req gatewayplugin.ServiceSnapshotRequest) (any, error) {
		if req.Context.Caller != "ts-ev-plugin" || req.Object != "res-a" {
			return nil, gatewayplugin.NewPermissionDeniedError(gatewayplugin.UniformAccessDeniedMessage, nil)
		}
		mu.Lock()
		v := snapshotVersion
		mu.Unlock()
		return map[string]any{"source": "go", "object": req.Object, "version": v}, nil
	})

	_ = p.Handle("test.publish", func(ctx context.Context, raw json.RawMessage) (any, error) {
		var req struct {
			Object string \`json:"object"\`
			ID     string \`json:"id"\`
			Ver    int    \`json:"ver"\`
		}
		_ = json.Unmarshal(raw, &req)
		mu.Lock()
		if req.Ver > 0 {
			snapshotVersion = req.Ver
		}
		mu.Unlock()
		return p.PublishServiceEvent(ctx, gatewayplugin.ServicePublishParams{
			Service: "go.feed",
			Event:   "item.changed",
			Object:  req.Object,
			ID:      req.ID,
			Data:    map[string]any{"ver": req.Ver},
		})
	})

	_ = p.Handle("test.revoke", func(ctx context.Context, raw json.RawMessage) (any, error) {
		var req struct {
			Object string \`json:"object"\`
			Caller string \`json:"caller"\`
		}
		_ = json.Unmarshal(raw, &req)
		return p.RevokeServiceSubscriptions(ctx, gatewayplugin.ServiceRevokeParams{
			Service: "go.feed",
			Object:  req.Object,
			Caller:  req.Caller,
		})
	})

	_ = p.Handle("test.subscribe-ts", func(ctx context.Context, raw json.RawMessage) (any, error) {
		var req struct {
			Object string \`json:"object"\`
		}
		_ = json.Unmarshal(raw, &req)
		sub, subErr := p.SubscribeServiceEvents(ctx, gatewayplugin.ServiceEventSubscribeParams{
			Service: "ts.feed",
			Object:  req.Object,
			Event:   "doc.updated",
		}, gatewayplugin.ServiceEventSubscriber{
			OnEvent: func(_ context.Context, ev gatewayplugin.PluginEvent) error {
				mu.Lock()
				gotEvents = append(gotEvents, ev.ID)
				mu.Unlock()
				return nil
			},
			OnEnded: func(reason string) {
				mu.Lock()
				gotEnded = reason
				mu.Unlock()
			},
		})
		if subErr != nil {
			return nil, subErr
		}
		return map[string]any{"subscriptionId": sub.SubscriptionID(), "cursor": sub.Cursor()}, nil
	})

	_ = p.Handle("test.state", func(_ context.Context, _ json.RawMessage) (any, error) {
		mu.Lock()
		defer mu.Unlock()
		cp := append([]string(nil), gotEvents...)
		return map[string]any{"events": cp, "ended": gotEnded}, nil
	})

	_ = p.Handle("test.crash", func(_ context.Context, _ json.RawMessage) (any, error) {
		os.Exit(9)
		return nil, nil
	})

	res := p.Run()
	if res.Reason == gatewayplugin.StopExit || res.Reason == gatewayplugin.StopEOF {
		os.Exit(0)
	}
	os.Exit(1)
}
`;
  fs.writeFileSync(path.join(pluginDir, 'go.mod'), goMod, 'utf8');
  fs.writeFileSync(path.join(pluginDir, 'main.go'), mainGo, 'utf8');
  execFileSync('go', ['build', '-o', path.join(pluginDir, 'plugin-bin'), '.'], {
    cwd: pluginDir,
    stdio: 'pipe',
  });
  const manifest = {
    apiVersion: 1,
    id: 'go-ev-plugin',
    name: 'Go Events Plugin',
    version: '1.0.0',
    entry: { runtime: 'exec', path: 'plugin-bin' },
    capabilities: { required: ['services.provide', 'events.subscribe'], optional: [] },
    services: {
      provides: [
        {
          id: 'go.feed',
          version: '1.0.0',
          title: 'Go Feed',
          events: [{ id: 'item.changed', title: 'Item Changed' }],
        },
      ],
      uses: [
        {
          id: 'ts.feed',
          version: '^1.0.0',
          events: ['doc.updated'],
        },
      ],
    },
  };
  fs.writeFileSync(
    path.join(pluginDir, 'fleetherd-gateway-plugin.json'),
    JSON.stringify(manifest, null, 2),
    'utf8'
  );
}

function buildTsEventsPlugin(pluginDir: string): void {
  fs.mkdirSync(pluginDir, { recursive: true });
  const entryJs = `import {
  EVENTS_SUBSCRIBE_CAPABILITY,
  Plugin,
  SERVICES_PROVIDE_CAPABILITY,
  UNIFORM_ACCESS_DENIED_MESSAGE,
  exitCodeForResult,
  permissionDeniedError,
} from ${JSON.stringify(TS_SDK_DIST)};

const gotEvents = [];
const gotSnapshots = [];
let gotEnded = '';

const plugin = new Plugin({
  input: process.stdin,
  output: process.stdout,
  id: 'ts-ev-plugin',
  version: '1.0.0',
  capabilities: { required: [SERVICES_PROVIDE_CAPABILITY, EVENTS_SUBSCRIBE_CAPABILITY] },
});

plugin.handleServiceAuthorize('ts.feed', (req) => req.context.caller === 'go-ev-plugin' && req.object === 'doc-1');
plugin.handleServiceSnapshot('ts.feed', (req) => {
  if (req.context.caller !== 'go-ev-plugin' || req.object !== 'doc-1') {
    throw permissionDeniedError(UNIFORM_ACCESS_DENIED_MESSAGE);
  }
  return { source: 'ts', object: req.object };
});

plugin.handle('test.subscribe-go', async (params) => {
  const sub = await plugin.subscribeServiceEvents(
    { service: 'go.feed', object: String(params.object), event: 'item.changed' },
    {
      onEvent: (ev) => { gotEvents.push(ev.id); },
      onSnapshot: (snap) => { gotSnapshots.push(snap.data); },
      onEnded: (reason) => { gotEnded = reason; },
    }
  );
  return { subscriptionId: sub.subscriptionId, cursor: sub.cursor() };
});

plugin.handle('test.publish', (params) =>
  plugin.publishServiceEvent({
    service: 'ts.feed',
    event: 'doc.updated',
    object: String(params.object),
    id: String(params.id),
    data: params.data ?? {},
  })
);

plugin.handle('test.revoke', (params) =>
  plugin.revokeServiceSubscriptions({
    service: 'ts.feed',
    ...(params.object ? { object: String(params.object) } : {}),
    ...(params.caller ? { caller: String(params.caller) } : {}),
  })
);

plugin.handle('test.state', () => ({
  events: [...gotEvents],
  snapshots: [...gotSnapshots],
  ended: gotEnded,
}));

const res = await plugin.run();
process.exit(exitCodeForResult(res));
`;
  fs.writeFileSync(path.join(pluginDir, 'index.mjs'), entryJs, 'utf8');
  const manifest = {
    apiVersion: 1,
    id: 'ts-ev-plugin',
    name: 'TS Events Plugin',
    version: '1.0.0',
    entry: { runtime: 'node', path: 'index.mjs' },
    capabilities: { required: ['services.provide', 'events.subscribe'], optional: [] },
    services: {
      provides: [
        {
          id: 'ts.feed',
          version: '1.0.0',
          title: 'TS Feed',
          events: [{ id: 'doc.updated', title: 'Doc Updated' }],
        },
      ],
      uses: [
        {
          id: 'go.feed',
          version: '^1.0.0',
          events: ['item.changed'],
        },
      ],
    },
  };
  fs.writeFileSync(
    path.join(pluginDir, 'fleetherd-gateway-plugin.json'),
    JSON.stringify(manifest, null, 2),
    'utf8'
  );
}

describe('A20 dual-SDK inter-plugin event subscriptions (Go <-> TypeScript)', () => {
  beforeAll(() => {
    requireGoToolchain('service-events-integration Go probe plugin');
    ensureTsSdk();
  }, 120_000);

  it('supports Go->TS and TS->Go publish, authorize, snapshot, restart gap recovery, and revoke', async () => {
    const tmp = makeTempDir();
    const configDir = path.join(tmp, 'cfg');
    const goDir = path.join(tmp, 'go-ev-plugin');
    const tsDir = path.join(tmp, 'ts-ev-plugin');
    fs.mkdirSync(configDir, { recursive: true });
    buildGoEventsPlugin(goDir);
    buildTsEventsPlugin(tsDir);

    const sup = new GatewayPluginSupervisor({
      configDir,
      homeDir: tmp,
      gatewayVersion: '4.2.0',
      restartPolicy: { initialBackoffMs: 50, maxBackoffMs: 100 },
    });
    activeSupervisors.add(sup);

    sup.configure({
      agents: [],
      platforms: {},
      plugins: [
        { path: goDir, enabled: true },
        { path: tsDir, enabled: true },
      ],
    });

    const activeMap = (
      sup as unknown as {
        active: Map<
          string,
          {
            state: string;
            proc: {
              session?: { request: (m: string, p?: Record<string, unknown>) => Promise<unknown> };
            };
          }
        >;
      }
    ).active;
    const getSess = (id: string) => {
      const entry = activeMap.get(id);
      return entry?.state === 'running' ? entry.proc.session : undefined;
    };

    await waitFor(
      () =>
        getSess('go-ev-plugin') !== undefined &&
        getSess('ts-ev-plugin') !== undefined,
      15_000,
      () => JSON.stringify(sup.list())
    );

    const goSess = () => getSess('go-ev-plugin')!;
    const tsSess = () => getSess('ts-ev-plugin')!;

    // 1. Go -> TS: denied resource returns uniform -32008; allowed resource subscribes and receives events.
    await expect(
      tsSess().request('test.subscribe-go', { object: 'res-denied' })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      message: UNIFORM_ACCESS_DENIED_MESSAGE,
    });
    await tsSess().request('test.subscribe-go', { object: 'res-a' });
    await goSess().request('test.publish', { object: 'res-a', id: 'go-ev-1', ver: 1 });

    await waitFor(async () => {
      const st = (await tsSess().request('test.state', {})) as { events: string[] };
      return st.events.includes('go-ev-1');
    });

    // 2. Crash Go provider -> supervisor restarts it -> TS auto-recovers via snapshot and receives go-ev-2!
    const oldGoSession = goSess();
    void oldGoSession.request('test.crash', {}).catch(() => {});
    await waitFor(
      () => {
        const cur = getSess('go-ev-plugin');
        return cur !== undefined && cur !== oldGoSession;
      },
      15_000,
      () => 'waiting for go-ev-plugin restart'
    );
    await waitFor(async () => {
      const st = (await tsSess().request('test.state', {})) as { snapshots: unknown[] };
      return st.snapshots.length >= 1;
    });
    await goSess().request('test.publish', { object: 'res-a', id: 'go-ev-2', ver: 2 });
    await waitFor(async () => {
      const st = (await tsSess().request('test.state', {})) as { events: string[] };
      return st.events.includes('go-ev-2');
    });

    // 3. Go provider revokes -> TS receives onEnded('revoked').
    await goSess().request('test.revoke', { object: 'res-a', caller: 'ts-ev-plugin' });
    await waitFor(async () => {
      const st = (await tsSess().request('test.state', {})) as { ended: string };
      return st.ended === 'revoked';
    });

    // 4. TS -> Go: denied resource returns uniform -32008; allowed resource receives events and revoke ended.
    await expect(
      goSess().request('test.subscribe-ts', { object: 'doc-secret' })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      message: UNIFORM_ACCESS_DENIED_MESSAGE,
    });
    await goSess().request('test.subscribe-ts', { object: 'doc-1' });
    await tsSess().request('test.publish', { object: 'doc-1', id: 'ts-ev-1', data: { ok: true } });
    await waitFor(async () => {
      const st = (await goSess().request('test.state', {})) as { events: string[] | null };
      return Array.isArray(st.events) && st.events.includes('ts-ev-1');
    });

    await tsSess().request('test.revoke', { object: 'doc-1', caller: 'go-ev-plugin' });
    await waitFor(async () => {
      const st = (await goSess().request('test.state', {})) as { ended: string };
      return st.ended === 'revoked';
    });
  }, 40_000);
});
