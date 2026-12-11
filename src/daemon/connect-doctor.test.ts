import { describe, expect, it } from 'vitest';
import type { AgentDef, Config } from '../config/schema.js';
import { checkConnectAgents, type ConnectDoctorDeps } from './connect-doctor.js';

/**
 * What doctor says about the agents reached over `connect`: the three places one needs, side by side,
 * and a warning with the fixing line only where the config contradicts itself.
 */

const URL = 'tcp://driver:7790';
const pod = (id: string, connect: Record<string, unknown>, extra: Partial<AgentDef> = {}): AgentDef =>
  ({ id: `${id}@laptop`, host: 'laptop', harness: 'custom', args: [], env: {}, options: {}, connect: { url: URL, ...connect }, ...extra }) as AgentDef;

function config(agents: AgentDef[], callers?: Array<{ name: string; tools: string[]; agents?: string[] }>): Config {
  return { agents, ...(callers ? { mcp: { host: '127.0.0.1', port: 8790, callers: callers.map((c) => ({ tokenEnv: 'T', ...c })) } } : {}) } as unknown as Config;
}

function deps(files: Record<string, string> = {}, dirs: string[] = ['/cfg/instructions']): ConnectDoctorDeps {
  return {
    instructionsDir: '/cfg/instructions',
    exists: (p) => p in files || dirs.includes(p),
    read: (p) => files[p],
    home: '/home/op',
  };
}

describe('doctor: connect agents', () => {
  it('flags an agent sent no token where another on the same server sends one, and shows the other two places beside it', () => {
    const cfg = config(
      [pod('main', { tokenFile: '~/.driver/token' }), pod('spare', {})],
      [{ name: 'proxy', tools: ['skills', 'tasks'], agents: ['main'] }]
    );
    const r = checkConnectAgents(cfg, deps({ '/cfg/instructions/main.md': 'x' }), 'en');
    expect(r.level).toBe('warn');
    const [main, spare] = r.detail.split('; ');
    expect(main).toBe(
      `main@laptop → ${URL}: token from ~/.driver/token (read on laptop when a session starts), MCP tools skills, tasks (via proxy), instructions common.md + main.md`
    );
    expect(spare).toContain('token ✗ no connect.tokenFile, while main@laptop sends ~/.driver/token to the same server');
    expect(spare).toContain('add `tokenFile: ~/.driver/token` under its connect in ~/.fleetherd/pod.yaml on laptop');
    expect(spare).toContain('add "spare" to mcp.callers[proxy].agents in config.yaml');
    expect(spare).toContain('instructions common.md only (for text of its own, create /cfg/instructions/spare.md)');
  });

  it('does not warn about what may be meant: a server with no token, an agent no caller lists', () => {
    const r = checkConnectAgents(config([pod('chat', {})], [{ name: 'proxy', tools: ['tasks'], agents: [] }]), deps(), 'en');
    expect(r.level).toBeUndefined();
    expect(r.detail).toContain('no token (no connect.tokenFile: fine only if its server checks none)');
    expect(r.detail).toContain('no MCP tools: no mcp.callers[].agents lists it');
  });

  it('reads a local agent\'s token file, and warns when it is not there', () => {
    const local = (tokenFile: string) => ({ id: 'web', harness: 'custom', connect: { url: URL, tokenFile } }) as AgentDef;
    const ok = checkConnectAgents(config([local('~/.driver/token')]), deps({ '/home/op/.driver/token': 'secret\n' }), 'en');
    expect(ok.level).toBeUndefined();
    expect(ok.detail).toContain('token from ~/.driver/token, no MCP tools (no mcp: block)');
    const missing = checkConnectAgents(config([local('/srv/token')]), deps({ '/srv/token': '  \n' }), 'en');
    expect(missing.level).toBe('warn');
    expect(missing.detail).toContain('token ✗ /srv/token is missing or empty on this machine');
  });

  it('flags a caller naming no agent, which matches by base id or <id>@<host>', () => {
    const cfg = config([pod('main', {})], [{ name: 'proxy', tools: ['tasks'], agents: ['main', 'main@laptop', 'mian'] }]);
    const r = checkConnectAgents(cfg, deps(), 'en');
    expect(r.level).toBe('warn');
    expect(r.detail).toContain('mcp.callers[proxy].agents names "mian", which is no agent here');
    expect(r.detail).not.toContain('names "main"');
  });

  it('handles wildcard * and ! exclusions without false stale warnings, while still flagging typos', () => {
    const ok = checkConnectAgents(
      config([pod('gwt', {}), pod('muse', {})], [{ name: 'proxy', tools: ['skills', 'tasks'], agents: ['*', '!muse'] }]),
      deps(),
      'en'
    );
    expect(ok.level).toBeUndefined();
    const [gwt, muse] = ok.detail.split('; ');
    expect(gwt).toContain('MCP tools skills, tasks (via proxy)');
    expect(muse).toContain('no MCP tools: no mcp.callers[].agents lists it');

    const typo = checkConnectAgents(
      config([pod('gwt', {}), pod('muse', {})], [{ name: 'proxy', tools: ['tasks'], agents: ['*', '!msue'] }]),
      deps(),
      'en'
    );
    expect(typo.level).toBe('warn');
    expect(typo.detail).toContain('mcp.callers[proxy].agents names "!msue", which is no agent here');
  });

  it('says when instructions are off, and what a private agent gets', () => {
    const off = checkConnectAgents(config([pod('main', {})]), deps({}, []), 'en');
    expect(off.detail).toContain('instructions off (no /cfg/instructions)');
    const priv = checkConnectAgents(config([pod('own', {}, { private: true })]), deps({ '/cfg/instructions/own.md': 'x' }), 'en');
    expect(priv.detail).toContain('instructions own.md');
    expect(priv.detail).not.toContain('common.md');
  });

  it('says so when there is nothing to check, in either language', () => {
    expect(checkConnectAgents(config([]), deps(), 'en')).toEqual({ ok: true, detail: 'none configured' });
    expect(checkConnectAgents(config([pod('main', {})]), deps(), 'zh-CN').detail).toContain('不带令牌');
  });
});
