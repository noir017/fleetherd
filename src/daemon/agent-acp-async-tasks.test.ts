import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAcpAgentFactory } from './agent-acp.js';
import { parseConfig } from '../config/schema.js';
import type { AgentSession } from './agent.js';
import type { BackgroundTasksView } from '../types.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';

const makeTempDir = useTempDirs();

/**
 * claude's background tasks (AIR `asyncTasks`) end to end through a real child: the lifecycle the
 * adapter publishes, before, during and after a turn, as claude-agent-acp 0.81.0 sends it once the
 * client declares the capability (and, for the turn the agent runs by itself, as 0.119.2 does) —
 * `async_task_*` notifications, the `backgrounded` marker on the Bash result,
 * `_session/async_task/stop`, and the bold-label line it writes after a stop.
 */
const FAKE_AGENT = /* js */ `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const dir = __dirname;
const whenGo = (name, then) => {
  const poll = setInterval(() => {
    if (!fs.existsSync(path.join(dir, name))) return;
    clearInterval(poll);
    then();
  }, 5);
};
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const notify = (update) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update } });
const text = (t) => notify({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } });
const out = path.join(dir, 'b1.output');

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    fs.writeFileSync(path.join(dir, 'init.json'), JSON.stringify(msg.params.clientCapabilities));
    return reply(msg.id, { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] });
  }
  if (msg.method === 'session/new') return reply(msg.id, { sessionId: 's1' });
  if (msg.method === 'session/prompt' && /^GENERATION/.test(msg.params.prompt[0].text)) {
    // One subagent run after another; a run is left going when the prompt says so.
    const run = (n) => 'agent-1' + (n > 1 ? ':generation:' + n : '');
    const [, n, end] = msg.params.prompt[0].text.split(' ');
    notify({ sessionUpdate: 'subagent_spawned', subagentSessionId: run(n), name: 'worker' });
    if (n === '1') send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: run(n), update: { sessionUpdate: 'tool_call', toolCallId: 'toolu_s',
      title: 'ls', kind: 'execute', status: 'completed', _meta: { claudeCode: { toolName: 'Bash', parentToolUseId: 'toolu_agent' } } } } });
    if (end) notify({ sessionUpdate: 'subagent_state_update', subagentSessionId: run(n), state: 'completed' });
    return reply(msg.id, { stopReason: 'end_turn' });
  }
  if (msg.method === 'session/prompt') {
    text('started');
    notify({ sessionUpdate: 'tool_call', toolCallId: 'toolu_1', title: 'sleep 40 && echo done', kind: 'execute', status: 'pending',
      rawInput: { command: 'sleep 40 && echo done', description: 'Wait for the timer', run_in_background: true } });
    fs.writeFileSync(out, 'line1\\nprogress 10%\\rprogress 100%\\ndone\\n');
    // As 0.81.0 sent it live (2026-12-01): announced from its level of running tasks with no tool
    // call, which a progress names a moment later.
    notify({ sessionUpdate: 'async_task_spawned', asyncTaskId: 'b1', name: 'Wait for the timer', taskType: 'shell',
      description: 'Wait for the timer', showInTranscript: false, canStop: true, outputFilePath: out });
    notify({ sessionUpdate: 'async_task_progress', asyncTaskId: 'b1', outputFilePath: out, toolCallId: 'toolu_1' });
    notify({ sessionUpdate: 'tool_call_update', toolCallId: 'toolu_1', status: 'completed',
      _meta: { air: { asyncTasks: { backgrounded: true } } } });
    notify({ sessionUpdate: 'async_task_spawned', asyncTaskId: 'm1', name: 'watch the log', taskType: 'monitor',
      description: 'watch the log', showInTranscript: true, canStop: true });
    reply(msg.id, { stopReason: 'end_turn' });
    // No turn from here on: progress and the end arrive on their own, then Claude Code's follow-up.
    whenGo('go-1', () => {
      notify({ sessionUpdate: 'async_task_progress', asyncTaskId: 'b1', summary: 'sleeping', usage: { totalTokens: 1500, toolUses: 0, durationMs: 9 } });
      // The level closes it as stopped first; the real end corrects it.
      notify({ sessionUpdate: 'async_task_state_update', asyncTaskId: 'b1', state: 'stopped', outputFilePath: out, toolCallId: 'toolu_1' });
      notify({ sessionUpdate: 'async_task_state_update', asyncTaskId: 'b1', state: 'completed', outputFilePath: out, toolCallId: 'toolu_1' });
      const own = { asyncTaskId: 'autonomous-turn-1' };
      notify({ sessionUpdate: 'async_task_spawned', ...own, name: 'Claude is working', taskType: 'turn',
        description: 'Wait for the timer', showInTranscript: false, canStop: true });
      whenGo('go-2', () => {
        text('the sleep finished: done');
        notify({ sessionUpdate: 'async_task_state_update', ...own, state: 'completed' });
        notify({ sessionUpdate: 'usage_update', used: 10, size: 200000, cost: { amount: 0.01, currency: 'USD' } });
      });
    });
    return;
  }
  if (msg.method === '_session/async_task/stop') {
    fs.writeFileSync(path.join(dir, 'stop.json'), JSON.stringify(msg.params));
    if (msg.params.asyncTaskId !== 'm1') return reply(msg.id, { stopped: false });
    text('**Task stopped by user:** watch the log.');
    notify({ sessionUpdate: 'async_task_state_update', asyncTaskId: 'm1', state: 'stopped' });
    return reply(msg.id, { stopped: true });
  }
  if (msg.id !== undefined) reply(msg.id, {});
});
`;

let live: AgentSession | undefined;
afterEach(() => {
  live?.dispose();
  live = undefined;
});

function rig() {
  const dir = makeTempDir('aa-acp-tasks-');
  const script = join(dir, 'fake-acp-agent.cjs');
  writeFileSync(script, FAKE_AGENT);
  const cfg = parseConfig({
    platforms: { discord: { type: 'discord', token: 't' } },
    agents: [{ id: 'fake', harness: 'custom', command: process.execPath, args: [script], cwd: dir }],
    routing: { default: 'fake', pipeline: [] },
  });
  const store = { agentSession: () => undefined, setAgentSession: () => {}, conversationCwd: () => undefined } as unknown as Parameters<
    typeof createAcpAgentFactory
  >[2];
  const session = createAcpAgentFactory(cfg, join(dir, 'ipc.sock'), store, { provisions: [] }).getOrCreate('conv#1', 'fake');
  live = session;

  const views: BackgroundTasksView[] = [];
  session.watchBackgroundTasks?.((v) => void views.push(v));
  const followUp = { handlersAsked: 0, text: [] as string[] };
  session.setFollowUpSink?.({
    handlers: () => {
      followUp.handlersAsked++;
      return { onText: (d) => void followUp.text.push(d), onToolStart: () => {}, onToolFinish: () => {}, onSegmentBreak: () => {} };
    },
    close: () => {},
  });
  return { dir, session, views, followUp, go: (n: number) => writeFileSync(join(dir, `go-${n}`), '') };
}

const until = async (cond: () => boolean): Promise<void> => {
  for (let i = 0; i < 400 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  if (!cond()) throw new Error(`never happened: ${cond.toString()}`);
};

async function runTurn(session: AgentSession): Promise<string[]> {
  const text: string[] = [];
  await session.runTurn(
    { prompt: 'start a timer and watch the log', sessionToken: 'tok' },
    { onText: (d) => void text.push(d), onToolStart: () => {}, onToolFinish: () => {}, onSegmentBreak: () => {} }
  );
  return text;
}

describe('background tasks reported by the harness (AIR asyncTasks)', () => {
  it('keeps them per session across the turn, and their lifecycle never opens a follow-up bubble', async () => {
    const r = rig();
    const turnText = await runTurn(r.session);
    expect(turnText.join('')).toBe('started');

    await until(() => (r.views.at(-1)?.tasks.length ?? 0) === 2);
    const tasks = Object.fromEntries(r.views.at(-1)!.tasks.map((t) => [t.id, t]));
    // The timer's command came from its Bash call (the adapter describes it by the call's description).
    expect(tasks.b1).toMatchObject({ kind: 'command', state: 'running', holds: true, stoppable: true, hasOutput: true, toolCallId: 'toolu_1' });
    expect(tasks.m1).toMatchObject({ kind: 'monitor', holds: false, hasOutput: false });

    // With no turn running: progress and the end are recorded, and nothing asked the sink for a bubble.
    r.go(1);
    await until(() => r.views.at(-1)?.settled.some((t) => t.id === 'b1' && t.state === 'completed') === true);
    expect(r.session.backgroundTasks?.()?.tasks.map((t) => t.id)).toEqual(['m1']);
    expect(r.followUp.handlersAsked).toBe(0);
    expect(r.followUp.text).toEqual([]);
    // Claude Code wakes the model for a task that completed: a restart waits for that answer.
    expect(r.session.backgroundActive?.()).toBe(true);
    // From 0.119.2 the adapter says so itself, as a task: known, and not one of the topic's tasks.
    await until(() => r.session.workingAlone?.() === true);
    expect(r.session.backgroundTasks?.()?.tasks.map((t) => t.id)).toEqual(['m1']);
    // Not for good, should its end be lost: only as long as a silent turn would be let run.
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 31 * 60_000);
    expect(r.session.workingAlone?.()).toBe(false);
    clock.mockRestore();
    // Nor alone while a turn of the person's is open, which has its own say in what may end the agent.
    const during: unknown[] = [];
    await r.session.runTurn(
      { prompt: 'GENERATION 1 end', sessionToken: 'tok' },
      { onText: () => {}, onToolStart: () => during.push(r.session.workingAlone?.()), onToolFinish: () => {}, onSegmentBreak: () => {} }
    );
    expect([during, r.session.workingAlone?.()]).toEqual([[false], true]);

    // Claude Code's answer to the finished task still arrives, as a follow-up, exactly as before.
    r.go(2);
    await until(() => r.followUp.text.join('').includes('the sleep finished: done'));
    expect(r.followUp.handlersAsked).toBe(1);
    // Answered and sealed: nothing left to wait for.
    await until(() => r.session.backgroundActive?.() === false);
    expect(r.session.workingAlone?.()).toBe(false);
    expect(r.session.backgroundTasks?.()?.settled.map((t) => t.id).sort()).toEqual(['agent-1', 'b1']);
  });

  it('stops one task with _session/async_task/stop, and holds back the line the adapter writes for it', async () => {
    const r = rig();
    await runTurn(r.session);
    await until(() => (r.views.at(-1)?.tasks.length ?? 0) === 2);

    expect(await r.session.stopBackgroundTask?.('nope')).toBe(false);
    expect(existsSync(join(r.dir, 'stop.json'))).toBe(false);

    expect(await r.session.stopBackgroundTask?.('m1')).toBe(true);
    expect(JSON.parse(readFileSync(join(r.dir, 'stop.json'), 'utf8'))).toEqual({ sessionId: 's1', asyncTaskId: 'm1' });
    await until(() => r.views.at(-1)?.settled.some((t) => t.id === 'm1' && t.state === 'stopped') === true);
    expect(r.followUp.text.join('')).not.toContain('Task stopped by user');
    expect(r.followUp.handlersAsked).toBe(0);
    // A stopped task wakes nobody: the SDK tells the model nothing of it.
    expect(r.session.backgroundActive?.()).toBe(false);
    // Ended, it is no longer something to stop.
    expect(await r.session.stopBackgroundTask?.('m1')).toBe(false);
  });

  it('reads the end of a task output from the file the harness named, and only by task id', async () => {
    const r = rig();
    await runTurn(r.session);
    await until(() => (r.views.at(-1)?.tasks.length ?? 0) === 2);
    expect(await r.session.backgroundTaskOutput?.('b1')).toEqual({ text: 'line1\nprogress 100%\ndone\n', truncated: false, bytes: 38 });
    expect(await r.session.backgroundTaskOutput?.('m1')).toBeUndefined();
    expect(await r.session.backgroundTaskOutput?.('../../etc/passwd')).toBeUndefined();
  });

  it('ends the tasks as stopped when the child goes', async () => {
    const r = rig();
    await runTurn(r.session);
    await until(() => (r.views.at(-1)?.tasks.length ?? 0) === 2);
    r.session.dispose();
    live = undefined;
    expect(r.views.at(-1)?.tasks).toEqual([]);
    expect(r.views.at(-1)?.settled.map((t) => t.state)).toEqual(['stopped', 'stopped']);
  });
});

describe('a subagent run the agent’s process took with it', () => {
  it('does not count as going under the next process: the run after it is said to start', async () => {
    const { session } = rig();
    const said: string[] = [];
    const turn = (prompt: string): Promise<void> =>
      session.runTurn(
        { prompt, sessionToken: 'tok' },
        {
          onText: () => {},
          onToolStart: () => {},
          onToolFinish: () => {},
          onSegmentBreak: () => {},
          onSubagentResume: (parent, name) => said.push(`${parent} ${name}`),
        }
      );
    await turn('GENERATION 1 end');
    await turn('GENERATION 2');
    expect(said).toEqual(['toolu_agent worker']);
    session.dispose();
    await turn('GENERATION 3');
    expect(said).toEqual(['toolu_agent worker', 'toolu_agent worker']);
  });
});
