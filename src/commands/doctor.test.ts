import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { locateCommand, runDoctor } from './doctor.js';

describe('commands/doctor i18n', () => {
  const origEnv = { ...process.env };
  // Restore values in place: assigning a new object to process.env detaches it from the real
  // environment that os.tmpdir()/os.homedir() read, for every later file in this worker.
  const restoreEnv = (): void => {
    for (const k of Object.keys(process.env)) if (!(k in origEnv)) delete process.env[k];
    Object.assign(process.env, origEnv);
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    restoreEnv();
    delete process.env.FLEETHERD_LOCALE;
  });

  afterEach(() => {
    restoreEnv();
    process.exitCode = undefined;
  });

  it('prints identity and checks in English by default', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg: string) => {
      logs.push(msg);
    });

    await runDoctor();

    expect(logs.some((l) => l.includes('description: Gateway connecting IM platforms to coding agents'))).toBe(true);
    expect(logs.some((l) => l.includes('Config file exists and is valid'))).toBe(true);
  });

  it('prints identity and checks in zh-CN when FLEETHERD_LOCALE=zh-CN', async () => {
    process.env.FLEETHERD_LOCALE = 'zh-CN';
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg: string) => {
      logs.push(msg);
    });

    await runDoctor();

    expect(logs.some((l) => l.includes('description: 连接 IM 聊天平台与 Coding Agent 的网关'))).toBe(true);
    expect(logs.some((l) => l.includes('配置文件存在且有效'))).toBe(true);
  });

  it('localizes migrate-config failure message in zh-CN', async () => {
    process.env.FLEETHERD_LOCALE = 'zh-CN';
    process.env.FLEETHERD_CONFIG_FILE = '/tmp/nonexistent-config-file.yaml';
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg: string) => {
      logs.push(msg);
    });

    await runDoctor({ migrateConfig: true });

    const expected = path.resolve('/tmp/nonexistent-config-file.yaml');
    expect(logs.some((l) => l.includes(`无法读取 ${expected}`))).toBe(true);
  });

  it('lists configured webui plugins with status and security notice', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-doctor-plugins-'));
    try {
      const okPlugin = path.join(dir, 'opt-plugins', 'hello');
      fs.mkdirSync(okPlugin, { recursive: true });
      fs.writeFileSync(
        path.join(okPlugin, 'fleetherd-plugin.json'),
        JSON.stringify({ id: 'hello-doc', name: 'Hello', version: '1.0.0' })
      );
      const agentCwd = path.join(dir, 'agent-cwd');
      const badPlugin = path.join(agentCwd, 'inside-agent');
      fs.mkdirSync(badPlugin, { recursive: true });
      fs.writeFileSync(
        path.join(badPlugin, 'fleetherd-plugin.json'),
        JSON.stringify({ id: 'bad-doc', name: 'Bad', version: '1.0.0' })
      );
      const cfgFile = path.join(dir, 'config.yaml');
      fs.writeFileSync(
        cfgFile,
        [
          'version: 1',
          'agents:',
          '  - id: claude',
          '    harness: claude',
          `    cwd: ${agentCwd}`,
          'platforms:',
          '  web:',
          '    type: webui',
          '    token: test-token',
          '    host: 127.0.0.1',
          '    port: 18787',
          '    plugins:',
          `      - path: ${okPlugin}`,
          `      - path: ${badPlugin}`,
          'routing:',
          '  default: claude',
        ].join('\n')
      );
      process.env.FLEETHERD_CONFIG_FILE = cfgFile;
      const logs: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((msg: string) => {
        logs.push(msg);
      });

      await runDoctor();

      const webuiLine = logs.find((l) => l.includes('Web UI'));
      expect(webuiLine).toBeDefined();
      expect(webuiLine).toContain('hello-doc@1.0.0 ✓');
      expect(webuiLine).toContain('forbidden root');
      expect(webuiLine).toContain('no sandbox');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails check 1 with full unknown-field paths and exit code 1 while running remaining checks, without leaking secrets', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-doctor-unknown-'));
    try {
      fs.writeFileSync(path.join(dir, '.env'), 'DOC_SECRET_TOKEN=expanded-doctor-secret-7777\n');
      const cfgFile = path.join(dir, 'config.yaml');
      fs.writeFileSync(
        cfgFile,
        [
          'version: 1',
          'sesion: {}',
          'mysteryTop: raw-secret-value-8888',
          'platforms:',
          '  web:',
          '    type: webui',
          '    token: local-token',
          '    host: 127.0.0.1',
          '    port: 19788',
          '    botToken: ${DOC_SECRET_TOKEN}',
          'agents:',
          '  - id: claude',
          '    harness: claude',
          '    permission: ask',
          'routing:',
          '  default: claude',
          'access:',
          '  allowfrom: ["web:owner"]',
        ].join('\n')
      );
      process.env.FLEETHERD_CONFIG_FILE = cfgFile;
      const logs: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((msg: string) => {
        logs.push(String(msg));
      });
      const warns: string[] = [];
      vi.spyOn(console, 'warn').mockImplementation((msg: string) => {
        warns.push(String(msg));
      });

      await runDoctor();

      expect(process.exitCode).toBe(1);
      const firstCheck = logs.find((l) => l.includes('Config file exists and is valid'));
      expect(firstCheck).toBeDefined();
      expect(firstCheck!.startsWith('❌')).toBe(true);
      expect(firstCheck).toContain('sesion');
      expect(firstCheck).toContain('session');
      expect(firstCheck).toContain('agents[0].permission');
      expect(firstCheck).toContain('permissions');
      expect(firstCheck).toContain('access.allowfrom');
      expect(firstCheck).toContain('allowFrom');
      expect(firstCheck).toContain('platforms.web.botToken');
      expect(firstCheck).toContain('mysteryTop');

      // Other checks still run normally (including empty allowFrom warning).
      expect(logs.some((l) => l.includes('Platform instances') && l.includes('"web" (webui)'))).toBe(true);
      expect(logs.some((l) => l.includes('Security: access control') && l.includes('access.allowFrom is empty'))).toBe(true);
      expect(logs.some((l) => l.includes('IPC socket path usable'))).toBe(true);

      // Security invariant 4: no values or expanded secrets leaked.
      const allOut = [...logs, ...warns].join('\n');
      expect(allOut).not.toContain('expanded-doctor-secret-7777');
      expect(allOut).not.toContain('raw-secret-value-8888');
      expect(allOut).not.toContain('local-token');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('localizes unknown-field failure in zh-CN on check 1', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-doctor-unknown-zh-'));
    try {
      const cfgFile = path.join(dir, 'config.yaml');
      fs.writeFileSync(
        cfgFile,
        [
          'version: 1',
          'locale: zh-CN',
          'sesion: {}',
          'extraKey: nope',
          'platforms:',
          '  web:',
          '    type: webui',
          '    token: local-token',
          '    host: 127.0.0.1',
          '    port: 19789',
          'agents:',
          '  - id: claude',
          '    harness: claude',
          'routing:',
          '  default: claude',
          'access:',
          '  allowFrom: ["web:owner"]',
        ].join('\n')
      );
      process.env.FLEETHERD_CONFIG_FILE = cfgFile;
      const logs: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((msg: string) => {
        logs.push(String(msg));
      });

      await runDoctor();

      expect(process.exitCode).toBe(1);
      const firstCheck = logs.find((l) => l.includes('配置文件存在且有效'));
      expect(firstCheck).toBeDefined();
      expect(firstCheck!.startsWith('❌')).toBe(true);
      expect(firstCheck).toContain('sesion');
      expect(firstCheck).toContain('session');
      expect(firstCheck).toContain('extraKey');
      expect(firstCheck).toContain('该层合法字段');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('lists configured gateway plugins with status and notices, and redacts ${VAR} secrets', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-doctor-gw-plugins-'));
    try {
      const okPlugin = path.join(dir, 'opt-gw', 'demo');
      fs.mkdirSync(path.join(okPlugin, 'dist'), { recursive: true });
      fs.writeFileSync(path.join(okPlugin, 'dist', 'index.mjs'), 'export {};\n');
      fs.writeFileSync(
        path.join(okPlugin, 'fleetherd-gateway-plugin.json'),
        JSON.stringify({
          id: 'demo-gw',
          name: 'Demo',
          version: '0.2.0',
          apiVersion: 1,
          entry: { runtime: 'node', path: 'dist/index.mjs' },
        })
      );
      const disabledPlugin = path.join(dir, 'disabled-missing');
      fs.writeFileSync(path.join(dir, '.env'), 'GW_PLUGIN_SECRET=top-secret-plugin-value-5555\n');
      const cfgFile = path.join(dir, 'config.yaml');
      fs.writeFileSync(
        cfgFile,
        [
          'version: 1',
          'agents:',
          '  - id: claude',
          '    harness: claude',
          'platforms:',
          '  web:',
          '    type: webui',
          '    token: test-token',
          '    host: 127.0.0.1',
          '    port: 19790',
          'routing:',
          '  default: claude',
          'access:',
          '  allowFrom: ["web:owner"]',
          'plugins:',
          `  - path: ${okPlugin}`,
          '    enabled: true',
          `  - path: ${disabledPlugin}`,
          '    enabled: false',
          '  - path: ${GW_PLUGIN_SECRET}',
          '    enabled: true',
        ].join('\n')
      );
      process.env.FLEETHERD_CONFIG_FILE = cfgFile;
      const logs: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((msg: string) => {
        logs.push(String(msg));
      });

      await runDoctor();

      const gwLine = logs.find((l) => l.includes('Gateway plugins'));
      expect(gwLine).toBeDefined();
      expect(gwLine!.startsWith('⚠️')).toBe(true);
      expect(gwLine).toContain('demo-gw@0.2.0 ✓');
      expect(gwLine).toContain(`${disabledPlugin} (disabled)`);
      expect(gwLine).toContain('gateway OS account');
      expect(gwLine).not.toContain('does not start gateway plugins yet');
      expect(logs.join('\n')).not.toContain('top-secret-plugin-value-5555');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports gateway plugin service conflicts, required missing providers, and version mismatches in doctor', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-doctor-gw-services-'));
    try {
      const writePlugin = (name: string, manifest: Record<string, unknown>): string => {
        const pDir = path.join(dir, 'plugins', name);
        fs.mkdirSync(path.join(pDir, 'dist'), { recursive: true });
        fs.writeFileSync(path.join(pDir, 'dist', 'index.mjs'), 'export {};\n');
        fs.writeFileSync(path.join(pDir, 'fleetherd-gateway-plugin.json'), JSON.stringify(manifest));
        return pDir;
      };
      const p1 = writePlugin('p1', {
        id: 'svc-one',
        name: 'One',
        version: '1.0.0',
        apiVersion: 1,
        entry: { runtime: 'node', path: 'dist/index.mjs' },
        services: {
          provides: [{ id: 'notes.store', version: '1.0.0', title: 'Notes 1' }],
        },
      });
      const p2 = writePlugin('p2', {
        id: 'svc-two',
        name: 'Two',
        version: '1.0.0',
        apiVersion: 1,
        entry: { runtime: 'node', path: 'dist/index.mjs' },
        services: {
          provides: [{ id: 'notes.store', version: '2.0.0', title: 'Notes 2' }],
          uses: [
            { id: 'notes.store', version: '^2.0.0' },
            { id: 'required.missing', version: '^1.0.0' },
            { id: 'optional.missing', version: '^1.0.0', optional: true },
          ],
        },
      });
      const cfgFile = path.join(dir, 'config.yaml');
      fs.writeFileSync(
        cfgFile,
        [
          'version: 1',
          'agents:',
          '  - id: claude',
          '    harness: claude',
          'platforms:',
          '  web:',
          '    type: webui',
          '    token: test-token',
          '    host: 127.0.0.1',
          '    port: 19791',
          'routing:',
          '  default: claude',
          'access:',
          '  allowFrom: ["web:owner"]',
          'plugins:',
          `  - path: ${p1}`,
          '    enabled: true',
          `  - path: ${p2}`,
          '    enabled: true',
        ].join('\n')
      );
      process.env.FLEETHERD_CONFIG_FILE = cfgFile;
      const logs: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((msg: string) => {
        logs.push(String(msg));
      });

      await runDoctor();

      const gwLine = logs.find((l) => l.includes('Gateway plugins'));
      expect(gwLine).toBeDefined();
      expect(gwLine!.startsWith('⚠️')).toBe(true);
      expect(gwLine).toContain('notes.store');
      expect(gwLine).toContain('svc-one');
      expect(gwLine).toContain('required.missing');
      expect(gwLine).toContain('^2.0.0');
      expect(gwLine).not.toContain('optional.missing');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('locateCommand', () => {
  it('resolves PATHEXT shims and case-insensitive Path on win32', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-locate-'));
    try {
      const cmdFile = path.join(dir, 'codex-acp.CMD');
      fs.writeFileSync(cmdFile, '@echo off\r\n');
      const env = { Path: dir, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
      expect(locateCommand('codex-acp', env, 'win32')).toBe(cmdFile);
      expect(locateCommand('missing-tool', env, 'win32')).toBeNull();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
