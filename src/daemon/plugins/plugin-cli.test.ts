import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { runPluginCli } from '../../commands/plugin-cli.js';
import { planRemoteCli } from '../../commands/remote-cli.js';
import { renderResult } from '../../commands/reverse.js';
import { isBridgedCommand } from '../../ipc/commands.js';
import { PLUGIN_CALL_EXIT_CODES, type IpcAction } from '../../ipc/protocol.js';
import { IpcServer } from '../../ipc/server.js';
import { DaemonReverse, type ReverseDeps } from '../daemon-reverse.js';
import {
  ensureReverseCliEnvFile,
  syncPluginCliShimsInDir,
} from '../reverse-cli-shim.js';
import { createPluginCapabilityRegistry, type PluginCapabilityRegistry } from './capabilities.js';
import { GatewayPluginManifestSchema, type GatewayPluginManifest } from './manifest.js';
import {
  PluginCliManager,
  resolvePluginCliCommands,
  type PluginCliSource,
} from './plugin-cli-manager.js';
import { PROTOCOL_METHODS } from './protocol.js';
import { createPluginSession, type PluginSession } from './session.js';
import {
  PluginSessionActions,
  SESSIONS_ACTIONS_CAPABILITY,
  SESSIONS_METHODS,
  registerSessionsActionsCapability,
} from './session-actions.js';

const tempDirs: string[] = [];
const activeServers: IpcServer[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const s of activeServers.splice(0)) {
    await s.stop().catch(() => {});
  }
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
  process.exitCode = undefined;
});

function baseManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    apiVersion: 1,
    id: 'demo-plugin',
    name: 'Demo Plugin',
    version: '1.0.0',
    entry: { runtime: 'node', path: 'index.js' },
    capabilities: { required: [SESSIONS_ACTIONS_CAPABILITY] },
    contributes: {
      sessionActions: [
        { id: 'manage.pause', title: 'Pause an iteration' },
        { id: 'manage.status', title: 'Show status', params: 'explicit-doc' },
      ],
      cli: {
        name: 'demo',
        description: 'Demo CLI',
        subcommands: [
          {
            name: 'pause',
            action: 'manage.pause',
            description: 'Pause an iteration',
            args: [{ name: 'iteration', description: 'Iteration id' }],
            options: [
              { name: 'now', short: 'n', type: 'boolean', description: 'Immediate pause' },
              { name: 'reason', short: 'r', type: 'string' },
            ],
          },
          {
            name: 'status',
            action: 'manage.status',
            description: 'Show status',
          },
        ],
      },
    },
    ...overrides,
  };
}

describe('manifest contributes.cli validation', () => {
  it('accepts a valid contributes.cli declaration', () => {
    const parsed = GatewayPluginManifestSchema.safeParse(baseManifest());
    expect(parsed.success).toBe(true);
  });

  it('rejects subcommands referencing undeclared sessionActions', () => {
    const m = baseManifest();
    ((m.contributes as Record<string, unknown>).cli as Record<string, unknown>).subcommands = [
      { name: 'nope', action: 'manage.missing' },
    ];
    const parsed = GatewayPluginManifestSchema.safeParse(m);
    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues.map((i) => i.message).join('\n')).toContain(
      'undeclared session action'
    );
  });

  it('rejects reserved option names (--help, --json) and short flag (-h)', () => {
    for (const opt of [
      { name: 'help', type: 'boolean' },
      { name: 'json', type: 'string' },
      { name: 'host', short: 'h', type: 'string' },
    ]) {
      const m = baseManifest();
      const cli = (m.contributes as Record<string, unknown>).cli as {
        subcommands: Array<Record<string, unknown>>;
      };
      cli.subcommands[0]!.options = [opt];
      const parsed = GatewayPluginManifestSchema.safeParse(m);
      expect(parsed.success).toBe(false);
    }
  });

  it('rejects optional positional before required positional and duplicate param keys', () => {
    const m1 = baseManifest();
    const cli1 = (m1.contributes as Record<string, unknown>).cli as {
      subcommands: Array<Record<string, unknown>>;
    };
    cli1.subcommands[0]!.args = [
      { name: 'first', required: false },
      { name: 'second', required: true },
    ];
    expect(GatewayPluginManifestSchema.safeParse(m1).success).toBe(false);

    const m2 = baseManifest();
    const cli2 = (m2.contributes as Record<string, unknown>).cli as {
      subcommands: Array<Record<string, unknown>>;
    };
    cli2.subcommands[0]!.options = [{ name: 'iter', param: 'iteration', type: 'string' }];
    expect(GatewayPluginManifestSchema.safeParse(m2).success).toBe(false);
  });

  it('rejects enum values whose type does not match the arg/option type', () => {
    const m = baseManifest();
    const cli = (m.contributes as Record<string, unknown>).cli as {
      subcommands: Array<Record<string, unknown>>;
    };
    cli.subcommands[0]!.options = [{ name: 'count', type: 'integer', enum: ['one', 'two'] }];
    expect(GatewayPluginManifestSchema.safeParse(m).success).toBe(false);
  });
});

describe('collision detection and shim lifecycle', () => {
  it('shadows gateway commands, earlier plugins, and existing PATH commands without overwriting them', () => {
    const pathDir = mkTmp('fh-existing-path-');
    const existingCmd = path.join(pathDir, 'existing-tool');
    fs.writeFileSync(existingCmd, '#!/bin/sh\necho original\n', { mode: 0o755 });

    const makeSource = (id: string, cliName: string): PluginCliSource => {
      const m = baseManifest({ id });
      ((m.contributes as Record<string, unknown>).cli as Record<string, unknown>).name = cliName;
      return {
        id,
        manifest: GatewayPluginManifestSchema.parse(m),
        runningWithCapability: true,
      };
    };

    const entries = resolvePluginCliCommands(
      [
        makeSource('p-gw', 'fh'),
        makeSource('p-first', 'alpha'),
        makeSource('p-dup', 'alpha'),
        makeSource('p-path', 'existing-tool'),
      ],
      { pathEnv: pathDir, excludeDirs: [] }
    );

    const byId = new Map(entries.map((e) => [e.pluginId, e]));
    expect(byId.get('p-gw')?.status).toBe('shadowed');
    expect(byId.get('p-gw')?.collision).toEqual({ reason: 'gateway_command', detail: 'fh' });

    expect(byId.get('p-first')?.status).toBe('active');

    expect(byId.get('p-dup')?.status).toBe('shadowed');
    expect(byId.get('p-dup')?.collision).toEqual({ reason: 'plugin_command', detail: 'p-first' });

    expect(byId.get('p-path')?.status).toBe('shadowed');
    expect(byId.get('p-path')?.collision).toEqual({
      reason: 'path_command',
      detail: existingCmd,
    });
    expect(fs.readFileSync(existingCmd, 'utf8')).toContain('echo original');
  });

  it('logs collision warnings, skips shadowed shims, and dynamically adds/removes shims without restarting a shell', () => {
    const cfgDir = mkTmp('fh-cli-cfg-');
    const binDir = path.join(cfgDir, 'bin');
    const pluginBin = path.join(cfgDir, 'plugin-bin');
    fs.mkdirSync(pluginBin, { recursive: true });
    const fakePathDir = mkTmp('fh-fake-path-');
    const existingBin = path.join(fakePathDir, 'taken-cmd');
    fs.writeFileSync(existingBin, '#!/bin/sh\necho taken\n', { mode: 0o755 });

    // Create a fake `fleetherd` shim in binDir so we can run `bash -lc` with BASH_ENV and verify
    // shim discovery in a login shell without needing to spawn the full CLI binary.
    fs.mkdirSync(binDir, { recursive: true });
    const fakeGatewayShim = path.join(binDir, 'fleetherd');
    fs.writeFileSync(
      fakeGatewayShim,
      '#!/bin/sh\nprintf "INVOKED:%s\\n" "$*"\n',
      { mode: 0o755 }
    );
    const envFile = ensureReverseCliEnvFile(binDir, pluginBin);
    expect(envFile).toBeTruthy();
    const priorBashEnv = path.join(cfgDir, 'prior-env.sh');
    fs.writeFileSync(priorBashEnv, 'export PRIOR_BASH_ENV_RAN=yes\n', 'utf8');

    const warnings: string[] = [];
    const manager = new PluginCliManager({
      shimDir: () => pluginBin,
      gatewayBinDir: () => binDir,
      pathEnv: () => `${fakePathDir}:/usr/bin:/bin`,
      selfInvocation: () => ({ command: fakeGatewayShim, args: [] }),
      warn: (msg) => warnings.push(msg),
    });

    const demoManifest = GatewayPluginManifestSchema.parse(baseManifest());
    const takenManifest = GatewayPluginManifestSchema.parse(
      baseManifest({
        id: 'taken-plugin',
        contributes: {
          sessionActions: [{ id: 'manage.pause', title: 'Pause' }],
          cli: {
            name: 'taken-cmd',
            subcommands: [{ name: 'pause', action: 'manage.pause' }],
          },
        },
      })
    );

    const runInLoginShell = (cmd: string) =>
      spawnSync('/bin/bash', ['-lc', cmd], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${fakePathDir}:/usr/bin:/bin`,
          BASH_ENV: envFile!,
          FLEETHERD_ORIG_BASH_ENV: priorBashEnv,
        },
      });

    // Initially inactive: shim does not exist.
    manager.sync([
      { id: 'demo-plugin', manifest: demoManifest, runningWithCapability: false },
      { id: 'taken-plugin', manifest: takenManifest, runningWithCapability: true },
    ]);
    expect(fs.existsSync(path.join(pluginBin, 'demo'))).toBe(false);
    expect(fs.existsSync(path.join(pluginBin, 'taken-cmd'))).toBe(false);
    expect(warnings.some((w) => w.includes('taken-cmd'))).toBe(true);
    expect(runInLoginShell('command -v demo').status).not.toBe(0);

    // Enable plugin: shim appears and is immediately runnable in `bash -lc` via BASH_ENV
    // without changing PATH or modifying dotfiles, while chaining FLEETHERD_ORIG_BASH_ENV.
    manager.sync([
      { id: 'demo-plugin', manifest: demoManifest, runningWithCapability: true },
      { id: 'taken-plugin', manifest: takenManifest, runningWithCapability: true },
    ]);
    expect(fs.existsSync(path.join(pluginBin, 'demo'))).toBe(true);
    const activeRun = runInLoginShell('echo "PRIOR=$PRIOR_BASH_ENV_RAN"; demo pause abc --now');
    expect(activeRun.status).toBe(0);
    expect(activeRun.stdout).toContain('PRIOR=yes');
    expect(activeRun.stdout).toContain('INVOKED:plugin-cli demo pause abc --now');

    // Disable plugin: shim disappears immediately.
    manager.sync([{ id: 'demo-plugin', manifest: demoManifest, runningWithCapability: false }]);
    expect(fs.existsSync(path.join(pluginBin, 'demo'))).toBe(false);
    expect(runInLoginShell('command -v demo').status).not.toBe(0);
  });

  it('does not overwrite a non-fleetherd file already in plugin-bin', () => {
    const dir = mkTmp('fh-own-guard-');
    const foreign = path.join(dir, 'custom');
    fs.writeFileSync(foreign, '#!/bin/sh\necho user-owned\n', { mode: 0o755 });
    syncPluginCliShimsInDir(dir, ['custom'], { command: '/bin/echo', args: [] });
    expect(fs.readFileSync(foreign, 'utf8')).toContain('echo user-owned');
  });
});

interface TestPluginPeer {
  readonly session: PluginSession;
  readonly received: Array<Record<string, unknown>>;
  send(msg: Record<string, unknown>): void;
  close(): void;
}

async function createSessionPeer(
  pluginId: string,
  registry: PluginCapabilityRegistry,
  onRequest?: (msg: Record<string, unknown>, peer: TestPluginPeer) => void
): Promise<TestPluginPeer> {
  const gatewayOut = new PassThrough();
  const gatewayIn = new PassThrough();
  const received: Array<Record<string, unknown>> = [];
  const { availableCapabilities, methods } = registry.resolveForManifest({
    capabilities: { required: [SESSIONS_ACTIONS_CAPABILITY], optional: [] },
  });
  const session = createPluginSession({
    pluginId,
    gatewayVersion: '4.8.0',
    stdout: gatewayIn,
    stdin: gatewayOut,
    availableCapabilities,
    methods,
  });
  const peer: TestPluginPeer = {
    session,
    received,
    send: (msg) => gatewayIn.write(`${JSON.stringify(msg)}\n`),
    close: () => {
      session.close();
      gatewayIn.end();
      gatewayOut.end();
    },
  };
  let buf = '';
  gatewayOut.setEncoding('utf8');
  gatewayOut.on('data', (chunk: string) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line) as Record<string, unknown>;
      received.push(msg);
      if (msg.method === PROTOCOL_METHODS.initialize) {
        peer.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            apiVersion: 1,
            pluginId,
            pluginVersion: '1.0.0',
            capabilities: { required: [SESSIONS_ACTIONS_CAPABILITY], optional: [] },
          },
        });
      } else {
        onRequest?.(msg, peer);
      }
    }
  });
  await session.start();
  return peer;
}

describe('end-to-end plugin-cli execution via IPC', () => {
  it('dispatches through plugin-call with identical actor/permission handling and single-source-of-truth plugin-actions', async () => {
    const tmp = mkTmp('fh-ipc-e2e-');
    const sockPath = path.join(tmp, 'ipc.sock');
    const pluginBin = path.join(tmp, 'plugin-bin');
    fs.mkdirSync(pluginBin, { recursive: true });

    const actions = new PluginSessionActions();
    const registry = createPluginCapabilityRegistry();
    registerSessionsActionsCapability(registry);

    const manifest: GatewayPluginManifest = GatewayPluginManifestSchema.parse(baseManifest());
    const cliManager = new PluginCliManager({
      shimDir: () => pluginBin,
      gatewayBinDir: () => path.join(tmp, 'bin'),
      pathEnv: () => '/usr/bin:/bin',
      selfInvocation: () => ({ command: process.execPath, args: [] }),
    });

    const receivedCalls: Array<Record<string, unknown>> = [];
    const peer = await createSessionPeer('demo-plugin', registry, (msg, p) => {
      if (msg.method === SESSIONS_METHODS.call && msg.id !== undefined) {
        const params = msg.params as {
          action: string;
          params?: Record<string, unknown>;
          context: Record<string, unknown>;
        };
        receivedCalls.push(params);
        if (params.params?.iteration === 'forbidden') {
          p.send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32014, message: 'not allowed', data: { code: 'permission_denied' } },
          });
          return;
        }
        p.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { echoed: params.params, context: params.context },
        });
      }
    });

    actions.configure([{ id: 'demo-plugin', manifest }]);
    actions.attachSession('demo-plugin', peer.session);
    cliManager.sync([{ id: 'demo-plugin', manifest, runningWithCapability: true }]);

    // Single source of truth: manage.pause had no explicit `params` in sessionActions, so it is
    // auto-generated from contributes.cli; manage.status kept its explicit `params`.
    const listed = actions.listActions('web:main/topic-42');
    expect(listed).toHaveLength(1);
    expect(listed[0]!.command).toBe('demo');
    const pauseAction = listed[0]!.actions.find((a) => a.id === 'manage.pause');
    const statusAction = listed[0]!.actions.find((a) => a.id === 'manage.status');
    expect(pauseAction?.params).toContain('iteration: string');
    expect(pauseAction?.params).toContain('now?: boolean');
    expect(pauseAction?.cli).toBe('demo pause <iteration> [--now] [--reason <string>]');
    expect(statusAction?.params).toBe('explicit-doc');
    expect(statusAction?.cli).toBe('demo status');

    // Rendered plugin-actions table mentions the CLI column and standalone hint.
    const rendered = renderResult({ kind: 'plugin-actions' } as IpcAction, { plugins: listed });
    expect(rendered.stdout).toContain('demo pause <iteration> [--now] [--reason <string>]');
    expect(rendered.stdout).toContain('--help');

    const reverse = new DaemonReverse({
      config: { routing: { default: 'claude' }, agents: [{ id: 'claude', harness: 'claude' }] },
      platforms: new Map([['web', { platformType: 'webui' }]]),
      registry: {
        platformFor: () => 'web',
        touch: () => {},
        boundAgentOf: () => 'claude',
        workdirOf: () => '/srv/work',
      },
      plugins: {
        listSessionActions: (convId: string, pluginId?: string) => actions.listActions(convId, pluginId),
        callSessionAction: (input: Parameters<PluginSessionActions['call']>[0]) => actions.call(input),
        lookupCliSpec: (cmd: string) => actions.lookupCliSpec(cmd),
      },
    } as unknown as ReverseDeps);

    const server = new IpcServer(
      sockPath,
      {
        resolveAddress: (token) => {
          if (token !== 'test-tok') throw new Error('invalid token');
          reverse.setResolved('web:main/topic-42', 'web', false);
          return { channel: 'main', thread: 'topic-42' };
        },
        handle: (action, address, signal) => reverse.handleReverse(action, address, signal),
      },
      (s) => s
    );
    activeServers.push(server);
    await server.start();

    const prevSock = process.env.FLEETHERD_SOCKET;
    const prevTok = process.env.FLEETHERD_TURN_TOKEN;
    const prevLog = console.log;
    const logs: string[] = [];
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
    try {
      process.env.FLEETHERD_SOCKET = sockPath;
      process.env.FLEETHERD_TURN_TOKEN = 'test-tok';

      // 1. Valid invocation via runPluginCli
      process.exitCode = undefined;
      await runPluginCli(['demo', 'pause', 'abc', '--now', '-r', 'deploy']);
      expect(process.exitCode, logs.join('\n')).toBeUndefined();
      const out1 = JSON.parse(logs.pop()!) as {
        echoed: Record<string, unknown>;
        context: Record<string, unknown>;
      };
      expect(out1.echoed).toEqual({ iteration: 'abc', now: true, reason: 'deploy' });
      expect(out1.context).toMatchObject({
        conversation: 'web:main/topic-42',
        platform: 'web',
        agent: 'claude',
        cwd: '/srv/work',
        topic: 'topic-42',
      });
      expect(receivedCalls).toHaveLength(1);

      // 2. Help output
      process.exitCode = undefined;
      await runPluginCli(['demo', 'pause', '--help']);
      expect(process.exitCode, logs.join('\n')).toBeUndefined();
      expect(logs.pop()).toContain('Usage: demo pause <iteration> [options]');

      // 3. Invalid params → exit code 2
      process.exitCode = undefined;
      await runPluginCli(['demo', 'pause']);
      expect(process.exitCode).toBe(PLUGIN_CALL_EXIT_CODES.invalid_params);
      expect(JSON.parse(logs.pop()!).code).toBe('invalid_params');

      // 4. Permission denied / plugin rejected → same exit code as plugin-call (5)
      process.exitCode = undefined;
      await runPluginCli(['demo', 'pause', 'forbidden']);
      expect(process.exitCode).toBe(PLUGIN_CALL_EXIT_CODES.plugin_rejected);

      // 5. Unknown/disabled command → plugin_unavailable (3)
      process.exitCode = undefined;
      await runPluginCli(['missing-cmd', 'status']);
      expect(process.exitCode).toBe(PLUGIN_CALL_EXIT_CODES.plugin_unavailable);
    } finally {
      console.log = prevLog;
      if (prevSock === undefined) delete process.env.FLEETHERD_SOCKET;
      else process.env.FLEETHERD_SOCKET = prevSock;
      if (prevTok === undefined) delete process.env.FLEETHERD_TURN_TOKEN;
      else process.env.FLEETHERD_TURN_TOKEN = prevTok;
      peer.close();
    }
  });
});

describe('Security Invariant 5: remote agents cannot invoke gateway admin commands via plugin CLI', () => {
  it('bridges plugin-cli while continuing to refuse start/setup/doctor on remote hosts', () => {
    expect(isBridgedCommand(['plugin-cli'])).toBe(true);
    expect(isBridgedCommand(['start'])).toBe(false);
    expect(isBridgedCommand(['setup'])).toBe(false);
    expect(isBridgedCommand(['doctor'])).toBe(false);

    const dir = mkTmp('fh-sec-inv5-');
    const fakeShim = path.join(dir, 'fleetherd');
    fs.writeFileSync(fakeShim, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const remoteEnv = { FLEETHERD_REMOTE_SOCK: '/tmp/remote.sock', FLEETHERD_REMOTE_CLI: fakeShim };

    expect(planRemoteCli(['plugin-cli', 'demo', 'pause', 'abc'], remoteEnv)).toEqual({
      kind: 'forward',
      shim: fakeShim,
    });
    for (const adminCmd of ['start', 'setup', 'doctor']) {
      const plan = planRemoteCli([adminCmd], remoteEnv);
      expect(plan.kind).toBe('refuse');
    }
  });
});
