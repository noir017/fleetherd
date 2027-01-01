import { describe, expect, it } from 'vitest';
import { parseConfig } from './schema.js';

/** The `mcp:` block (docs/external-mcp.md): off unless written, credentials only by variable name. */

function cfg(mcp: unknown, platforms: Record<string, unknown> = { web: { type: 'webui', token: 't', port: 8787 } }) {
  return parseConfig({
    platforms,
    agents: [{ id: 'cc', harness: 'claude' }],
    routing: { default: 'cc' },
    mcp,
  });
}

describe('mcp config', () => {
  it('is off by default', () => {
    expect(cfg(undefined).mcp).toBeUndefined();
  });

  it('listens on loopback by default, with each caller\'s token named by its variable', () => {
    const c = cfg({ callers: [{ name: 'gemini', tokenEnv: 'FLEETHERD_MCP_GEMINI_TOKEN', tools: ['skills', 'tasks'] }] });
    expect(c.mcp).toEqual({
      host: '127.0.0.1',
      port: 8790,
      callers: [{ name: 'gemini', tokenEnv: 'FLEETHERD_MCP_GEMINI_TOKEN', tools: ['skills', 'tasks'] }],
    });
  });

  it('refuses a token written in place of its variable\'s name, an unknown tool, and an unknown field', () => {
    expect(() => cfg({ callers: [{ name: 'g', tokenEnv: 'sk-live 123', tools: ['skills'] }] })).toThrow(/NAME of an environment variable/);
    expect(() => cfg({ callers: [{ name: 'g', tokenEnv: 'T', tools: ['schedule'] }] })).toThrow(/callers/);
    expect(() => cfg({ callers: [{ name: 'g', tokenEnv: 'T', tools: [] }] })).toThrow(/callers/);
    expect(() => cfg({ callers: [{ name: 'g', token: 'secret', tokenEnv: 'T', tools: ['skills'] }] })).toThrow(/token/);
  });

  it('refuses two callers of one name', () => {
    expect(() =>
      cfg({
        callers: [
          { name: 'g', tokenEnv: 'A', tools: ['skills'] },
          { name: 'g', tokenEnv: 'B', tools: ['tasks'] },
        ],
      })
    ).toThrow(/caller ..?g..? is listed twice/);
  });

  it('needs a web UI for tasks, and a platform it names to be one', () => {
    const tg = { tg: { type: 'telegram', token: 'x' } };
    expect(() => cfg({ callers: [{ name: 'g', tokenEnv: 'A', tools: ['tasks'] }] }, tg)).toThrow(/no webui platform is configured/);
    // Skills and sessions alone need no topic to open.
    expect(cfg({ callers: [{ name: 'g', tokenEnv: 'A', tools: ['skills'] }] }, tg).mcp?.callers).toHaveLength(1);
    expect(cfg({ callers: [{ name: 'g', tokenEnv: 'A', tools: ['sessions'] }] }, tg).mcp?.callers).toHaveLength(1);
    expect(cfg({ callers: [{ name: 'g', tokenEnv: 'A', tools: ['skills', 'tasks', 'sessions'] }] }).mcp?.callers[0]?.tools).toEqual([
      'skills',
      'tasks',
      'sessions',
    ]);
    expect(() => cfg({ platform: 'tg', callers: [] }, { ...tg, web: { type: 'webui', token: 't' } })).toThrow(/must name a webui instance/);
  });

  it('refuses a port a platform already binds', () => {
    expect(() => cfg({ host: '0.0.0.0', port: 8787, callers: [] }, { web: { type: 'webui', token: 't' } })).toThrow(
      /mcp and platform instance ..?web..? both bind 0.0.0.0:8787/
    );
  });

  it('requires trusted: true for write/admin tools, and accepts every tool when trusted', () => {
    for (const tool of ['schedule', 'send_file', 'messages', 'gateway', 'plugins']) {
      expect(() => cfg({ callers: [{ name: 'g', tokenEnv: 'A', tools: [tool] }] })).toThrow(/requires trusted: true/);
    }
    const all = ['skills', 'tasks', 'sessions', 'fetch_file', 'schedule', 'send_file', 'messages', 'gateway', 'plugins'];
    const c = cfg({ callers: [{ name: 'gwt', tokenEnv: 'A', trusted: true, tools: all }] });
    expect(c.mcp?.callers[0]).toEqual({ name: 'gwt', tokenEnv: 'A', trusted: true, tools: all });
  });

  it('ignores the removed iterate tool in mcp.callers[].tools while still rejecting unknown tools', () => {
    const mixed = cfg({ callers: [{ name: 'g', tokenEnv: 'A', tools: ['skills', 'iterate'] }] });
    expect(mixed.mcp?.callers[0]?.tools).toEqual(['skills']);
    const only = cfg({ callers: [{ name: 'g', tokenEnv: 'A', tools: ['iterate'] }] });
    expect(only.mcp?.callers[0]?.tools).toEqual([]);
    expect(() => cfg({ callers: [{ name: 'g', tokenEnv: 'A', tools: ['skills', 'no-such-tool'] }] })).toThrow(/callers/);
  });
  it('lets any caller read files with fetch_file: it only reads, and only in topics the caller may act from', () => {
    const c = cfg({ callers: [{ name: 'g', tokenEnv: 'A', tools: ['tasks', 'fetch_file'] }] });
    expect(c.mcp?.callers[0]?.tools).toEqual(['tasks', 'fetch_file']);
  });

  it('accepts wildcard and exclusions in caller.agents, and refuses a bare "!"', () => {
    const c = cfg({ callers: [{ name: 'g', tokenEnv: 'A', tools: ['tasks'], agents: ['*', '!muse'] }] });
    expect(c.mcp?.callers[0]?.agents).toEqual(['*', '!muse']);
    expect(() => cfg({ callers: [{ name: 'g', tokenEnv: 'A', tools: ['tasks'], agents: ['!'] }] })).toThrow(/must name an agent after/);
  });
});
