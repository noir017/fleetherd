import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PROTOCOL_ERROR_CODES } from '../../src/daemon/plugins/protocol.js';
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-svc-call-int-'));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 15_000,
  onTimeout?: () => string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  const detail = onTimeout ? `: ${onTimeout()}` : '';
  throw new Error(`timed out after ${timeoutMs}ms${detail}`);
}

function buildGoServicePlugin(pluginDir: string): void {
  fs.mkdirSync(pluginDir, { recursive: true });
  const goMod = `module example.com/gosvcplugin

go 1.24

require github.com/noir017/fleetherd/sdk/go v0.0.0

replace github.com/noir017/fleetherd/sdk/go => ${GO_SDK_DIR}
`;
  const mainGo = `package main

import (
	"context"
	"encoding/json"
	"os"

	gatewayplugin "github.com/noir017/fleetherd/sdk/go"
)

func main() {
	var p *gatewayplugin.Plugin
	var err error
	p, err = gatewayplugin.NewPlugin(gatewayplugin.Options{
		Reader:        os.Stdin,
		Writer:        os.Stdout,
		Logger:        os.Stderr,
		PluginID:      "go-svc-plugin",
		PluginVersion: "1.0.0",
		Capabilities: gatewayplugin.Capabilities{
			Required: []string{gatewayplugin.CapabilityServicesCall},
		},
	})
	if err != nil {
		os.Exit(2)
	}
	if err := p.HandleServiceAction("go.calc", "echo", func(_ context.Context, params json.RawMessage, callCtx gatewayplugin.ServiceCallContext) (any, error) {
		var payload map[string]any
		_ = json.Unmarshal(params, &payload)
		return map[string]any{
			"from":   "go",
			"caller": callCtx.Caller,
			"chain":  callCtx.Chain,
			"input":  payload,
		}, nil
	}); err != nil {
		os.Exit(2)
	}
	if err := p.HandleServiceAction("go.calc", "relay", func(ctx context.Context, _ json.RawMessage, callCtx gatewayplugin.ServiceCallContext) (any, error) {
		res, callErr := p.CallService(ctx, gatewayplugin.ServiceCallParams{
			Service: "ts.store",
			Action:  "greet",
			Params:  map[string]any{"relayedBy": "go", "origCaller": callCtx.Caller},
		})
		if callErr != nil {
			return nil, callErr
		}
		var decoded any
		_ = json.Unmarshal(res, &decoded)
		return decoded, nil
	}); err != nil {
		os.Exit(2)
	}
	if err := p.Handle("test.call-ts", func(ctx context.Context, params json.RawMessage) (any, error) {
		var req struct {
			Action string         \`json:"action"\`
			Params map[string]any \`json:"params"\`
		}
		_ = json.Unmarshal(params, &req)
		res, callErr := p.CallService(ctx, gatewayplugin.ServiceCallParams{
			Service: "ts.store",
			Action:  req.Action,
			Params:  req.Params,
		})
		if callErr != nil {
			return nil, callErr
		}
		var decoded any
		_ = json.Unmarshal(res, &decoded)
		return decoded, nil
	}); err != nil {
		os.Exit(2)
	}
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
    id: 'go-svc-plugin',
    name: 'Go Service Plugin',
    version: '1.0.0',
    entry: { runtime: 'exec', path: 'plugin-bin' },
    capabilities: { required: ['services.call'], optional: [] },
    services: {
      provides: [
        {
          id: 'go.calc',
          version: '1.0.0',
          title: 'Go Calc',
          actions: [
            { id: 'echo', title: 'Echo', effect: false },
            { id: 'relay', title: 'Relay', effect: false },
          ],
        },
      ],
      uses: [
        {
          id: 'ts.store',
          version: '^1.0.0',
          actions: ['greet', 'denied', 'cycle'],
        },
      ],
    },
  };
  fs.writeFileSync(path.join(pluginDir, 'fleetherd-gateway-plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
}

function buildTsServicePlugin(pluginDir: string): void {
  fs.mkdirSync(pluginDir, { recursive: true });
  const entryJs = `import {
  Plugin,
  SERVICES_CALL_CAPABILITY,
  exitCodeForResult,
  permissionDeniedError,
} from ${JSON.stringify(TS_SDK_DIST)};

const plugin = new Plugin({
  input: process.stdin,
  output: process.stdout,
  id: 'ts-svc-plugin',
  version: '1.0.0',
  capabilities: { required: [SERVICES_CALL_CAPABILITY] },
});

plugin.handleServiceAction('ts.store', 'greet', (params, ctx) => ({
  from: 'ts',
  caller: ctx.caller,
  chain: ctx.chain,
  input: params,
}));

plugin.handleServiceAction('ts.store', 'denied', (_params, ctx) => {
  throw permissionDeniedError('ts denied ' + ctx.caller, { who: ctx.caller });
});

plugin.handleServiceAction('ts.store', 'cycle', (_params, ctx) =>
  ctx.callService({ service: 'go.calc', action: 'relay' })
);

plugin.handle('test.call-go', (params) =>
  plugin.callService({
    service: 'go.calc',
    action: String(params.action),
    params: (params.params ?? {}),
  })
);

plugin.run().then((res) => process.exit(exitCodeForResult(res)));
`;
  fs.writeFileSync(path.join(pluginDir, 'index.mjs'), entryJs, 'utf8');
  const manifest = {
    apiVersion: 1,
    id: 'ts-svc-plugin',
    name: 'TS Service Plugin',
    version: '1.0.0',
    entry: { runtime: 'node', path: 'index.mjs' },
    capabilities: { required: ['services.call'], optional: [] },
    services: {
      provides: [
        {
          id: 'ts.store',
          version: '1.0.0',
          title: 'TS Store',
          actions: [
            { id: 'greet', title: 'Greet', effect: false },
            { id: 'denied', title: 'Denied', effect: false },
            { id: 'cycle', title: 'Cycle', effect: false },
          ],
        },
      ],
      uses: [
        {
          id: 'go.calc',
          version: '^1.0.0',
          actions: ['echo', 'relay'],
        },
      ],
    },
  };
  fs.writeFileSync(path.join(pluginDir, 'fleetherd-gateway-plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
}

describe('Cross-SDK Go <-> TypeScript inter-plugin service calls (A19)', () => {
  beforeAll(() => {
    requireGoToolchain('service-call-integration Go probe plugin');
    ensureTsSdk();
  }, 120_000);

  it('routes calls bidirectionally between Go and TypeScript plugins with real caller, denial forwarding, and cycle blocking', async () => {
    expect(fs.existsSync(TS_SDK_DIST)).toBe(true);
    const root = makeTempDir();
    const goDir = path.join(root, 'go-plugin');
    const tsDir = path.join(root, 'ts-plugin');
    const cfgDir = path.join(root, 'config');
    fs.mkdirSync(cfgDir, { recursive: true });

    buildGoServicePlugin(goDir);
    buildTsServicePlugin(tsDir);

    const auditLogs: string[] = [];
    const supervisor = new GatewayPluginSupervisor({
      gatewayVersion: '4.2.0',
      configDir: cfgDir,
      homeDir: root,
      onLog: (msg) => auditLogs.push(msg),
    });
    activeSupervisors.add(supervisor);

    supervisor.configure({
      agents: [],
      platforms: {},
      plugins: [
        { path: goDir, enabled: true },
        { path: tsDir, enabled: true },
      ],
    });

    await waitFor(
      () => {
        const snaps = supervisor.list();
        return (
          snaps.some((s) => s.id === 'go-svc-plugin' && s.state === 'running') &&
          snaps.some((s) => s.id === 'ts-svc-plugin' && s.state === 'running')
        );
      },
      10_000,
      () => JSON.stringify({ snaps: supervisor.list(), logs: auditLogs })
    );

    // Access running sessions via a clean supervisor helper or direct call through test RPCs
    const activeMap = (supervisor as unknown as {
      active: Map<string, { proc: { session?: { request: (m: string, p?: Record<string, unknown>) => Promise<unknown> } } }>;
    }).active;
    const goSession = activeMap.get('go-svc-plugin')?.proc.session;
    const tsSession = activeMap.get('ts-svc-plugin')?.proc.session;
    expect(goSession).toBeDefined();
    expect(tsSession).toBeDefined();

    // 1. TS -> Go
    const tsToGo = await tsSession!.request('test.call-go', {
      action: 'echo',
      params: { msg: 'hello-from-ts' },
    });
    expect(tsToGo).toEqual({
      from: 'go',
      caller: 'ts-svc-plugin',
      chain: ['ts-svc-plugin'],
      input: { msg: 'hello-from-ts' },
    });

    // 2. Go -> TS
    const goToTs = await goSession!.request('test.call-ts', {
      action: 'greet',
      params: { msg: 'hello-from-go' },
    });
    expect(goToTs).toEqual({
      from: 'ts',
      caller: 'go-svc-plugin',
      chain: ['go-svc-plugin'],
      input: { msg: 'hello-from-go' },
    });

    // 3. Go -> TS provider denial (-32008 with data.from="provider")
    await expect(
      goSession!.request('test.call-ts', { action: 'denied', params: {} })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      message: 'ts denied go-svc-plugin',
      data: { who: 'go-svc-plugin', from: 'provider' },
    });

    // 4. Go -> TS -> Go cycle blocked automatically via SDK parent token propagation
    await expect(
      goSession!.request('test.call-ts', { action: 'cycle', params: {} })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      data: { reason: 'call_cycle', target: 'go-svc-plugin', from: 'provider' },
    });

    expect(auditLogs.some((l) => l.includes('[plugin:service-call]'))).toBe(true);
  }, 30_000);
});
