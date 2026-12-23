import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAcpAgentFactory, resolveHarness } from './agent-acp.js';
import { parseConfig, type AgentDef } from '../config/schema.js';
import { TurnFailure, type AgentSession, type AgentStreamHandlers, type AgentUsage } from './agent.js';
import type { AgyCliRunner } from './agy-cli.js';
import { agyQuota } from './harness/agy.js';
import type { QuotaPool, ToolEvent } from '../types.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';

const makeTempDir = useTempDirs();

/**
 * `harness: agy` in the ACP runtime, driven against a fake `agy acp` that behaves the way agy 1.5.1
 * was measured to (project-scripts/talkcode-agy-acp/, 2026-11-06):
 *
 * - `configOptions.model` offers bare ids, the thinking level is a separate `thought_level` option
 *   that only Gemini has;
 * - `session/load` answers on the DEFAULT model, whatever the session was on;
 * - diagnostics arrive as `agent_message_chunk`s framed `"\n⚠ …\n"`, and a turn that got no model
 *   call through ends `end_turn` with no `usage`;
 * - usage comes once, in the prompt response, summed over the turn's model calls — unless the rig
 *   asks for 1.5.8's `usage_update`s too (measured 2026-11-14, project-scripts/fleetherd-agy-usage-update/):
 *   one after session/new, and one after every model call, that call's total against the model's
 *   1M window;
 * - a tool call of kind `other` is titled `Run <tool name>` (it also carries a `name` field, which
 *   the SDK strips before the gateway sees it);
 * - each model call is a `PLANNER_RESPONSE` line in the session's transcript under HOME, written as
 *   the call completes (agy-transcript.ts).
 *
 * The fake is put on PATH as `agy` through the agent's own env, with HOME pointed at a temp dir so
 * nothing is linked into the real home. Every request it receives is logged for the assertions.
 */

const FAKE_AGY = /* js */ `
const readline = require('node:readline');
const fs = require('node:fs');
const path = require('node:path');
// argv: [node, script, 'acp', LOG]
const LOG = process.argv[3];
const state = { model: 'gemini-3.8-flash', level: 'high' };
const options = () => [
  {
    id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: state.model,
    options: [
      { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
      { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
    ],
  },
  ...(state.model === 'gemini-3.8-flash'
    ? [{ id: 'thought_level', name: 'Thinking Level', category: 'thought_level', type: 'select', currentValue: state.level,
         options: ['low', 'medium', 'high'].map((v) => ({ value: v, name: v })) }]
    : []),
];
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const update = (sessionId, u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } });
const text = (sid, t) => update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } });
const warn = (sid, t) => text(sid, '\\n\\u26a0 ' + t + '\\n');
// One model call, as agy 1.5.2 writes it to the session's transcript (agy-transcript.ts).
const call = (sid, input, cached) => {
  const file = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'brain', sid, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', input_tokens: input, cache_read_tokens: cached, output_tokens: 10 }) + '\\n');
};
const usage = (input, cached) => ({ inputTokens: input, outputTokens: 10, cachedReadTokens: cached, cachedWriteTokens: 0, thoughtTokens: 0, totalTokens: input + cached + 10 });
const report = (sid, used) => {
  if (process.env.FAKE_AGY_REPORTS === '1') update(sid, { sessionUpdate: 'usage_update', used, size: 1048576 });
};

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (!msg.method) return;
  fs.appendFileSync(LOG, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
  const sid = msg.params && msg.params.sessionId;
  if (msg.method === 'initialize') {
    const ok = () => reply(msg.id, { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } }, authMethods: [] });
    // Like agy at startup: its model list, from wherever CLOUD_CODE_URL points (agy-relay.ts).
    if (!process.env.CLOUD_CODE_URL) return ok();
    return fetch(process.env.CLOUD_CODE_URL + '/v1internal:fetchAvailableModels', { method: 'POST', body: '{}' })
      .then((r) => r.text())
      .then((body) => fs.appendFileSync(LOG, JSON.stringify({ method: 'models', params: { url: process.env.CLOUD_CODE_URL, body } }) + '\\n'))
      .then(ok, ok);
  }
  if (msg.method === 'session/new') {
    reply(msg.id, { sessionId: 'agy-session-1', configOptions: options() });
    return report('agy-session-1', 0);
  }
  // agy 1.5.1: a reload comes back on the default model, whatever the session was on.
  if (msg.method === 'session/load') {
    state.model = 'gemini-3.8-flash';
    return reply(msg.id, { sessionId: msg.params.sessionId, configOptions: options() });
  }
  if (msg.method === 'session/set_config_option') {
    if (msg.params.configId === 'model') state.model = msg.params.value;
    else if (msg.params.configId === 'thought_level') state.level = msg.params.value;
    return reply(msg.id, { configOptions: options() });
  }
  if (msg.method === 'session/prompt') {
    const p = msg.params.prompt.map((b) => b.text || '').join('');
    if (p === 'plain') {
      report(sid, 230 + 5696 + 10);
      text(sid, 'hi');
      return reply(msg.id, { stopReason: 'end_turn', usage: usage(230, 5696) });
    }
    if (p === 'tool' || p === 'tool-bare') {
      // Two model calls: one asked for the tools, one answered. Their sum is what the prompt reports.
      if (p === 'tool') call(sid, 2800, 9000);
      report(sid, 2800 + 9000 + 10);
      const sub = { toolCallId: 'c1', name: 'invoke_subagent', kind: 'other', title: 'Run invoke_subagent', rawInput: { Prompt: 'echo SUB-OK' } };
      update(sid, { sessionUpdate: 'tool_call', status: 'in_progress', ...sub });
      update(sid, { sessionUpdate: 'tool_call_update', status: 'completed', ...sub });
      const mcp = { toolCallId: 'c2', name: 'mcp_chat_send_file', kind: 'other', title: 'Run mcp_chat_send_file', rawInput: { path: 'a.png' } };
      update(sid, { sessionUpdate: 'tool_call', status: 'in_progress', ...mcp });
      update(sid, { sessionUpdate: 'tool_call_update', status: 'completed', ...mcp });
      if (p === 'tool') call(sid, 2801, 9176);
      report(sid, 2801 + 9176 + 10);
      text(sid, 'done');
      return reply(msg.id, { stopReason: 'end_turn', usage: usage(5601, 18176) });
    }
    if (p === 'tool-mcp-call') {
      // agy's generic MCP call: kind execute, title Bash, the server and tool only in the input.
      const call = {
        toolCallId: 'c4',
        kind: 'execute',
        title: 'Bash',
        rawInput: { ServerName: 'notes-server', ToolName: 'list_notes', Arguments: {} },
      };
      update(sid, { sessionUpdate: 'tool_call', status: 'in_progress', ...call });
      update(sid, { sessionUpdate: 'tool_call_update', status: 'completed', ...call });
      text(sid, 'done');
      return reply(msg.id, { stopReason: 'end_turn', usage: usage(300, 6000) });
    }
    if (p === 'slow-tool') {
      // A tool that runs a while: the first call's context is on the strip before the turn ends.
      call(sid, 2800, 9000);
      const run = { toolCallId: 'c3', kind: 'execute', title: 'sleep 1', rawInput: { CommandLine: 'sleep 1' } };
      update(sid, { sessionUpdate: 'tool_call', status: 'in_progress', ...run });
      setTimeout(() => {
        update(sid, { sessionUpdate: 'tool_call_update', status: 'completed', ...run });
        call(sid, 2801, 9176);
        text(sid, 'done');
        reply(msg.id, { stopReason: 'end_turn', usage: usage(5601, 18176) });
      }, 300);
      return;
    }
    if (p === 'quota') {
      warn(sid, 'You have exhausted your quota on this model.');
      return reply(msg.id, { stopReason: 'end_turn' });
    }
    if (p === 'refusal') {
      // The warning lane and the refusal lane on one turn: agy's own reason must win.
      warn(sid, 'You have exhausted your quota on this model.');
      return reply(msg.id, { stopReason: 'refusal' });
    }
    if (p === 'retry') {
      warn(sid, 'API error (attempt 1): INTERNAL (code 500): Internal error encountered.');
      warn(sid, 'API error (attempt 2): INTERNAL (code 500): Internal error encountered.');
      text(sid, 'recovered');
      return reply(msg.id, { stopReason: 'end_turn', usage: usage(300, 6000) });
    }
    if (p === 'invalid') {
      warn(sid, 'Model produced invalid output.');
      text(sid, 'ok');
      return reply(msg.id, { stopReason: 'end_turn', usage: usage(300, 6000) });
    }
    if (p === 'gave-up') {
      text(sid, 'Let me look.');
      warn(sid, 'API error (attempt 8): INTERNAL (code 500): Internal error encountered.');
      warn(sid, 'Agent execution terminated due to error.');
      return reply(msg.id, { stopReason: 'end_turn' });
    }
    return reply(msg.id, { stopReason: 'end_turn' });
  }
  if (msg.id !== undefined) reply(msg.id, {});
});
`;

const QUOTA_OUTPUT = [
  'Gemini Models\tWeekly Limit Remaining\t1%\t2099-11-07T04:24:11Z',
  'Claude and GPT models\tWeekly Limit Remaining\t99%\t2099-11-11T13:55:21Z',
].join('\n');

let live: AgentSession | undefined;
afterEach(() => {
  live?.dispose();
  live = undefined;
});

function rig(
  opts: {
    model?: string;
    stored?: string;
    contextWindow?: number;
    contextBudget?: number;
    /** The agent's own CLOUD_CODE_URL — what its relay forwards to. */
    cloudCodeUrl?: string;
    /** Hold every `agy -p=/usage` until this settles — a one-shot slower than the turn. */
    quotaGate?: Promise<void>;
    /** Behave like agy 1.5.8, which sends `usage_update`s of its own. */
    reports?: boolean;
  } = {}
): {
  session: AgentSession;
  log: () => Array<{ method: string; params: Record<string, unknown> }>;
  writes: () => string[];
  quota: () => QuotaPool[] | undefined;
  quotaRuns: () => number;
} {
  const dir = makeTempDir('aa-acp-agy-');
  const bin = join(dir, 'bin');
  const home = join(dir, 'home');
  mkdirSync(bin);
  mkdirSync(home);
  const script = join(dir, 'fake-agy.cjs');
  const logPath = join(dir, 'requests.jsonl');
  writeFileSync(script, FAKE_AGY);
  writeFileSync(join(bin, 'agy'), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(join(bin, 'agy'), 0o755);

  const cfg = parseConfig({
    platforms: { discord: { type: 'discord', token: 't' } },
    agents: [
      {
        id: 'agy',
        harness: 'agy',
        args: [logPath],
        cwd: dir,
        env: {
          PATH: `${bin}:${process.env.PATH ?? ''}`,
          HOME: home,
          ...(opts.cloudCodeUrl ? { CLOUD_CODE_URL: opts.cloudCodeUrl } : {}),
          ...(opts.reports ? { FAKE_AGY_REPORTS: '1' } : {}),
        },
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.contextWindow ? { contextWindow: opts.contextWindow } : {}),
        ...(opts.contextBudget ? { contextBudget: opts.contextBudget } : {}),
      },
    ],
    routing: { default: 'agy', pipeline: [] },
  });

  let stored: string | undefined = opts.stored;
  const store = {
    agentSession: () => stored,
    setAgentSession: (_c: string, _a: string, id: string) => {
      stored = id;
    },
    conversationCwd: () => undefined,
    conversationChoice: () => undefined,
  } as unknown as Parameters<typeof createAcpAgentFactory>[2];

  let runs = 0;
  const cli: AgyCliRunner = async (name) => {
    runs++;
    await opts.quotaGate;
    return name === 'usage' ? { ok: true, output: QUOTA_OUTPUT } : { ok: false, error: `unexpected /${name}` };
  };
  const factory = createAcpAgentFactory(cfg, join(dir, 'ipc.sock'), store, { harnessQuota: () => agyQuota(cli), provisions: [] });
  const session = factory.getOrCreate('conv#1', 'agy');
  live = session;
  /** What the conversation's status strip would show now (quota-hub.ts). */
  const quota = (): QuotaPool[] | undefined => factory.quota?.view(cfg.agents[0]!, 'conv#1', Date.now());
  const log = () =>
    existsSync(logPath)
      ? readFileSync(logPath, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as { method: string; params: Record<string, unknown> })
      : [];
  const writes = () =>
    log()
      .filter((r) => r.method === 'session/set_config_option')
      .map((r) => `${String(r.params.configId)}=${String(r.params.value)}`);
  return { session, log, writes, quota, quotaRuns: () => runs };
}

interface Recorded {
  handlers: AgentStreamHandlers;
  text: () => string;
  notices: string[];
  usage: AgentUsage[];
  tools: ToolEvent[];
}

function record(): Recorded {
  const chunks: string[] = [];
  const r: Recorded = {
    notices: [],
    usage: [],
    tools: [],
    text: () => chunks.join(''),
    handlers: {
      onText: (t) => chunks.push(t),
      onToolStart: (e) => r.tools.push(e),
      onToolFinish: () => {},
      onSegmentBreak: () => {},
      onNotice: (t) => r.notices.push(t),
      onUsage: (u) => r.usage.push(u),
    },
  };
  return r;
}

const turn = (session: AgentSession, prompt: string, r: Recorded): Promise<void> =>
  session.runTurn({ prompt, sessionToken: 'tok' } as Parameters<AgentSession['runTurn']>[0], r.handlers);

describe('agy over ACP: launch', () => {
  it('is `agy acp` plus the agent’s own args, here and on a host', () => {
    const def = { harness: 'agy', args: ['--sandbox'] } as unknown as AgentDef;
    expect(resolveHarness(def)).toEqual({ command: 'agy', args: ['acp', '--sandbox'] });
    expect(resolveHarness(def, true)).toEqual({ command: 'agy', args: ['acp', '--sandbox'] });
  });
});

describe('agy over ACP: models', () => {
  it('splits a model named the `agy models` way into the model and its thinking level', async () => {
    const { session, writes } = rig({ model: 'gemini-3.8-flash-low' });
    await session.ensureSession!('tok');
    // Already on gemini-3.8-flash, so only the level is written — not refused as an unknown model.
    expect(writes()).toEqual(['thought_level=low']);
    expect(session.modelSelector!()?.current).toBe('gemini-3.8-flash');
    expect(session.effortSelector!()?.current).toBe('low');
  });

  it('puts the configured model back after session/load, which agy answers on its default', async () => {
    const { session, log, writes } = rig({ model: 'gpt-oss-120b-medium', stored: 'agy-old' });
    await session.ensureSession!('tok');
    const methods = log().map((r) => r.method);
    expect(methods).toContain('session/load');
    expect(methods).not.toContain('session/new');
    expect(writes()).toEqual(['model=gpt-oss-120b-medium']);
    expect(session.modelSelector!()?.current).toBe('gpt-oss-120b-medium');
  });
});

describe('agy over ACP: a turn', () => {
  it('reports the context of a one-call turn over the point where agy compacts, and the quota', async () => {
    const { session, quota } = rig();
    const r = record();
    await turn(session, 'plain', r);
    expect(r.text()).toBe('hi');
    // 256k, not Gemini's 1M window: that is where agy compacts (agy-meters.ts COMPACTION_POINTS).
    expect(r.usage).toEqual([{ used: 230 + 5696, size: 256_000 }]);
    await vi.waitFor(() => expect(quota()).toBeDefined());
    const pools = quota()!;
    expect(pools.map((p) => [p.id, p.active])).toEqual([
      ['3p-weekly', false],
      ['gemini-weekly', true],
    ]);
  });

  it('prefers a configured window to the table', async () => {
    const { session } = rig({ contextWindow: 200_000 });
    const r = record();
    await turn(session, 'plain', r);
    expect(r.usage).toEqual([{ used: 5926, size: 200_000 }]);
  });

  it('behind its relay, gets the budget it was given, and reports its context against that', async () => {
    // Google's model list as agy 1.5.2 gets it, cut to one model (agy-relay.test.ts has more).
    const list = {
      models: {
        'gemini-3.8-flash-high': {
          displayName: 'Gemini 3.8 Flash (High)',
          maxTokens: 1_048_576,
          maxOutputTokens: 65_536,
          modelExperiments: { experiments: { CASCADE_USE_EXPERIMENT_CHECKPOINTER: { stringValue: '{\n    "max_token_limit": "256000"\n}' } } },
        },
      },
    };
    const upstream = createServer((_req, res) => res.end(JSON.stringify(list)));
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    try {
      const direct = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
      const { session, log } = rig({ contextBudget: 700_000, cloudCodeUrl: direct });
      const r = record();
      await turn(session, 'plain', r);
      const seen = log().find((x) => x.method === 'models')!.params;
      // agy was pointed at the relay, which forwarded to the agent's own CLOUD_CODE_URL.
      expect(String(seen.url)).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(seen.url).not.toBe(direct);
      expect(String(seen.body)).toContain('\\"max_token_limit\\": \\"700000\\"');
      expect(r.usage).toEqual([{ used: 230 + 5696, size: 700_000 }]);
    } finally {
      upstream.close();
    }
  });

  it('reads the context of a turn that ran tools off its transcript, not the summed usage', async () => {
    const { session } = rig();
    const r = record();
    await turn(session, 'tool', r);
    expect(r.text()).toBe('done');
    // The last call's input plus cache reads — not 5601 + 18176, the sum over both calls.
    expect(r.usage.at(-1)).toEqual({ used: 2801 + 9176, size: 256_000 });
    // A mid-turn reading may land first, but only ever one of the calls' own figures.
    expect(r.usage.every((u) => u.used === 2800 + 9000 || u.used === 2801 + 9176)).toBe(true);
  });

  it('follows a long turn mid-way, as its model calls end', async () => {
    const { session } = rig();
    const r = record();
    await turn(session, 'slow-tool', r);
    expect(r.usage.map((u) => u.used)).toEqual([2800 + 9000, 2801 + 9176]);
  });

  it('reports no context for a turn that ran tools when there is no transcript to read', async () => {
    const { session } = rig();
    const r = record();
    await turn(session, 'tool-bare', r);
    expect(r.usage).toEqual([]);
    expect(r.text()).toBe('done');
  });

  it('labels a subagent as a Task and the gateway’s own MCP tool by its name', async () => {
    const { session } = rig();
    const r = record();
    await turn(session, 'tool-bare', r);
    expect(r.tools.map((t) => t.name)).toEqual(['Task', 'send_file']);
  });

  it('labels a `call_mcp_tool` as an MCP call, naming the tool and the server', async () => {
    const { session } = rig();
    const r = record();
    await turn(session, 'tool-mcp-call', r);
    // agy sends kind `execute` / title `Bash`; without the input this row read `Bash: {"ServerName":…}`.
    expect(r.tools).toHaveLength(1);
    expect(r.tools[0]?.name).toBe('MCP list_notes');
    expect(r.tools[0]?.inputPreview).toBe('notes-server');
  });

  it('does not hold the turn for a slow quota reading, and reports it when it lands', async () => {
    // On a remote host the one-shot runs over the link beside the reloading agy (3.3-4.0 s), and a
    // short first turn after a restart used to end without it — the strip then had no quota.
    let release!: () => void;
    const { session, quota } = rig({ quotaGate: new Promise<void>((r) => (release = r)) });
    const r = record();
    await turn(session, 'plain', r);
    expect(r.text()).toBe('hi');
    expect(quota()).toBeUndefined();
    release();
    await new Promise((res) => setTimeout(res, 20));
    expect(quota()?.map((p) => p.id)).toEqual(['3p-weekly', 'gemini-weekly']);
  });

  it('keeps a reading that lands after the session was let go: it is the agent’s quota, not the session’s', async () => {
    let release!: () => void;
    const { session, quota } = rig({ quotaGate: new Promise<void>((r) => (release = r)) });
    await turn(session, 'plain', record());
    session.dispose(); // a /new or a /cd, before the reading came back
    release();
    await new Promise((res) => setTimeout(res, 20));
    expect(quota()?.map((p) => p.id)).toEqual(['3p-weekly', 'gemini-weekly']);
  });

  it('still reads the quota and its context after the agent was reclaimed and started again', async () => {
    const { session, quota, quotaRuns } = rig();
    await turn(session, 'plain', record());
    expect(quotaRuns()).toBe(1);
    session.dispose(); // what the idle sweeper does
    const real = Date.now;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + 3_600_000);
    try {
      const r = record();
      await turn(session, 'tool', r);
      expect(r.usage.at(-1)).toEqual({ used: 2801 + 9176, size: 256_000 });
      expect(quotaRuns()).toBe(2);
      expect(quota()?.map((p) => p.id)).toEqual(['3p-weekly', 'gemini-weekly']);
    } finally {
      clock.mockRestore();
    }
  });

  it('reads the quota once for turns close together: at the first output, the turn ends reuse it', async () => {
    const { session, quotaRuns } = rig();
    await turn(session, 'plain', record());
    await turn(session, 'plain', record());
    expect(quotaRuns()).toBe(1);
  });
});

describe('agy over ACP: 1.5.8, which reports its context itself', () => {
  /**
   * The model calls' reports. The one agy sends after session/new reaches the turn or comes just
   * before it, by timing — and before it there is no turn to take it — so it is left out.
   */
  const calls = (r: Recorded): AgentUsage[] => r.usage.filter((u) => u.used > 0);

  it('shows each report against where agy compacts, not the 1M window it names', async () => {
    const { session } = rig({ reports: true });
    const r = record();
    await turn(session, 'plain', r);
    // agy's report alone: not also the turn's end, which leaves the call's output out (5926).
    expect(calls(r)).toEqual([{ used: 5936, size: 256_000 }]);
    expect(r.usage.every((u) => u.size === 256_000)).toBe(true);
  });

  it('follows its reports through a turn that ran tools, and leaves the transcript unread', async () => {
    const { session } = rig({ reports: true });
    const r = record();
    await turn(session, 'tool', r);
    // A transcript read is not waited for mid-turn; give a stray one the time to land.
    await new Promise((res) => setTimeout(res, 100));
    // The transcript would have said 11800 and 11977.
    expect(calls(r)).toEqual([
      { used: 11_810, size: 256_000 },
      { used: 11_987, size: 256_000 },
    ]);
    expect(r.usage.every((u) => u.size === 256_000)).toBe(true);
  });

  it('prefers a configured window to both', async () => {
    const { session } = rig({ reports: true, contextWindow: 200_000 });
    const r = record();
    await turn(session, 'plain', r);
    expect(r.usage.at(-1)).toEqual({ used: 5936, size: 200_000 });
  });
});

describe('agy over ACP: its warnings', () => {
  it('fails a turn that ended in one — a spent quota is not an answer', async () => {
    const { session } = rig();
    const r = record();
    const err = await turn(session, 'quota', r).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(TurnFailure);
    expect((err as TurnFailure).reason).toBe('provider');
    expect((err as Error).message).toContain('You have exhausted your quota on this model.');
    expect(r.text()).toBe('');
    expect(r.notices).toEqual([]);
  });

  it('keeps its own reason when the prompt ends in a refusal after a warning', async () => {
    // settleAgyTurn runs before the refusal check, so the warning's `provider` wins over the
    // generic unnamed-refusal `request` the gateway would otherwise report.
    const { session } = rig();
    const err = await turn(session, 'refusal', record()).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(err).toBeInstanceOf(TurnFailure);
    expect((err as TurnFailure).reason).toBe('provider');
    expect((err as Error).message).toBe('agy: You have exhausted your quota on this model.');
  });

  it('fails a turn whose retries ran out, even after it had started to answer', async () => {
    const { session } = rig();
    const err = await turn(session, 'gave-up', record()).then(
      () => undefined,
      (e: unknown) => e
    );
    expect((err as Error).message).toContain('Agent execution terminated due to error.');
  });

  it('says a retry once, as a notice, and keeps it out of the reply', async () => {
    const { session } = rig();
    const r = record();
    await turn(session, 'retry', r);
    expect(r.text()).toBe('recovered');
    expect(r.notices).toEqual([
      '⚠️ agy hit an error and is retrying: API error (attempt 1): INTERNAL (code 500): Internal error encountered.',
    ]);
  });

  it('says a warning the agent got past as recovered, at the end of the turn', async () => {
    const { session } = rig();
    const r = record();
    await turn(session, 'invalid', r);
    expect(r.text()).toBe('ok');
    expect(r.notices).toEqual(['⚠️ agy hit an error and recovered: Model produced invalid output.']);
  });
});
