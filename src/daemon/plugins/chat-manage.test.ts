import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { NATIVE_TOOLS } from '../../ipc/tools.js';
import { REVERSE_COMMANDS, isBridgedCommand } from '../../ipc/commands.js';
import { parseIpcRequest } from '../../ipc/protocol.js';
import { handlePluginManage } from './chat-manage.js';
import { buildGatewayPluginsPanel } from './panel.js';
import { GatewayPluginSupervisor } from './supervisor.js';

const tmpDirs: string[] = [];
const prevEnv = {
  FLEETHERD_CONFIG: process.env.FLEETHERD_CONFIG,
  FLEETHERD_CONFIG_DIR: process.env.FLEETHERD_CONFIG_DIR,
};

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-chat-manage-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  if (prevEnv.FLEETHERD_CONFIG === undefined) delete process.env.FLEETHERD_CONFIG;
  else process.env.FLEETHERD_CONFIG = prevEnv.FLEETHERD_CONFIG;
  if (prevEnv.FLEETHERD_CONFIG_DIR === undefined) delete process.env.FLEETHERD_CONFIG_DIR;
  else process.env.FLEETHERD_CONFIG_DIR = prevEnv.FLEETHERD_CONFIG_DIR;
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('chat plugin management (generic reverse command)', () => {
  it('does NOT add any global MCP tool to NATIVE_TOOLS and registers CLI reverse command', () => {
    expect(NATIVE_TOOLS.map((t) => t.name)).toEqual(['send_file', 'schedule', 'skills']);
    const spec = REVERSE_COMMANDS.find((c) => c.usage.startsWith('plugins '));
    expect(spec).toBeDefined();
    expect(isBridgedCommand(['plugins', 'list'])).toBe(true);

    const listAction = spec!.build(['list'], {});
    expect(parseIpcRequest({ token: 't', action: listAction }).ok).toBe(true);

    const enableAction = spec!.build(['enable', 'super-agent'], {});
    expect(enableAction).toEqual({ kind: 'plugin-manage', op: 'enable', plugin: 'super-agent' });
    expect(parseIpcRequest({ token: 't', action: enableAction }).ok).toBe(true);

    const setAction = spec!.build(['set', 'super-agent', '{"runtime.max_concurrent_work":5}'], { revision: '1' });
    expect(setAction).toEqual({
      kind: 'plugin-manage',
      op: 'set',
      plugin: 'super-agent',
      values: { 'runtime.max_concurrent_work': 5 },
      expectedRevision: 1,
    });
    expect(parseIpcRequest({ token: 't', action: setAction }).ok).toBe(true);

    const applyAction = spec!.build(['instructions', 'super-agent', 'apply', 'prop_123'], { confirm: true });
    expect(applyAction).toEqual({
      kind: 'plugin-manage',
      op: 'instructions',
      plugin: 'super-agent',
      subop: 'apply',
      proposalId: 'prop_123',
      confirm: true,
    });
    expect(parseIpcRequest({ token: 't', action: applyAction }).ok).toBe(true);
  });

  it('enables, disables, and updates settings via the same PluginSettingsStore as WebUI', async () => {
    const dir = makeTempDir();
    const cfgPath = path.join(dir, 'config.yaml');
    fs.writeFileSync(cfgPath, 'agents: []\nplatforms: {}\n', 'utf8');
    process.env.FLEETHERD_CONFIG = cfgPath;
    process.env.FLEETHERD_CONFIG_DIR = dir;

    // Create a minimal bundled plugin directory for discovery.
    const bundledRoot = path.join(dir, 'bundled');
    const pluginDir = path.join(bundledRoot, 'demo-plug', 'linux-amd64');
    fs.mkdirSync(path.join(pluginDir, 'bin'), { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, 'fleetherd-gateway-plugin.json'),
      JSON.stringify({
        id: 'demo-plug',
        name: 'Demo Plug',
        version: '0.1.0',
        apiVersion: 1,
        entry: { runtime: 'exec', path: 'bin/demo-plug' },
        contributes: {
          settings: [
            {
              key: 'runtime.max_concurrent_work',
              title: 'Max Concurrent Work',
              type: 'integer',
              min: 1,
              max: 10,
              default: 3,
            },
          ],
        },
      }),
      'utf8'
    );

    const supervisor = new GatewayPluginSupervisor({
      configDir: dir,
      bundledDir: bundledRoot,
      platform: 'linux',
      arch: 'x64',
    });
    // Register manifest directly in settings store to verify chat <-> WebUI parity.
    supervisor.settings().registerManifest('demo-plug', {
      id: 'demo-plug',
      name: 'Demo Plug',
      version: '0.1.0',
      apiVersion: 1,
      entry: { runtime: 'exec', path: 'bin/demo-plug' },
      contributes: {
        settings: [
          {
            key: 'runtime.max_concurrent_work',
            title: 'Max Concurrent Work',
            type: 'integer',
            min: 1,
            max: 10,
            default: 3,
          },
        ],
      },
    });
    const panel = buildGatewayPluginsPanel(supervisor);

    let reloadCount = 0;
    const deps = {
      supervisor,
      bundledDir: bundledRoot,
      reloadAll: async () => {
        reloadCount += 1;
        return { ok: true, summary: 'reloaded' };
      },
      callerRole: 'ordinary' as const,
      callerActor: 'chat:ordinary:conv-1',
      callerConversationId: 'conv-1',
      callerTurn: 1,
    };

    const enabled = await handlePluginManage({ kind: 'plugin-manage', op: 'enable', plugin: 'demo-plug' }, deps);
    expect(enabled.ok).toBe(true);
    expect(reloadCount).toBe(1);
    expect(fs.readFileSync(cfgPath, 'utf8')).toContain('demo-plug');

    // Invalid setting rejected with identical validation error.
    const invalid = await handlePluginManage(
      { kind: 'plugin-manage', op: 'set', plugin: 'demo-plug', values: { 'runtime.max_concurrent_work': 99 } },
      deps
    );
    expect(invalid.ok).toBe(false);
    expect(invalid.code).toBe('validation_failed');

    // Valid setting changed from chat reads back identically from WebUI GatewayPluginsPanel.
    const updated = await handlePluginManage(
      { kind: 'plugin-manage', op: 'set', plugin: 'demo-plug', values: { 'runtime.max_concurrent_work': 7 } },
      deps
    );
    expect(updated.ok).toBe(true);
    const webuiView = supervisor.viewSettings('demo-plug');
    expect(webuiView?.items.find((i) => i.key === 'runtime.max_concurrent_work')?.value).toBe(7);
    expect(Array.isArray(panel.list())).toBe(true);

    // Disable updates config.yaml to enabled: false.
    const disabled = await handlePluginManage({ kind: 'plugin-manage', op: 'disable', plugin: 'demo-plug' }, deps);
    expect(disabled.ok).toBe(true);
    expect(fs.readFileSync(cfgPath, 'utf8')).toContain('enabled: false');

    await supervisor.stop();
  });
});
