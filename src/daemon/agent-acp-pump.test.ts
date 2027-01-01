import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import {
  type AcpClock,
  autonomousResultOrigin,
  createAcpAgentFactory,
  FOLLOW_UP_QUIET_MS,
  FOLLOW_UP_SEAL_GRACE_MS,
  TOOL_SILENCE_FACTOR,
} from './agent-acp.js';
import { parseConfig, type Config } from '../config/schema.js';
import { settlesFoldedPrompts } from './agent-acp-harness.js';
import type { AgentSession, AgentStreamHandlers } from './agent.js';
import { adapterSource } from './claude-adapter.test-helpers.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';

const makeTempDir = useTempDirs();

/**
 * The ACP runtime's update reader, driven against a real child process.
 *
 * This is the one test that exercises the reported bug end to end, because the bug is entirely
 * about TIMING between a process and the reader: claude-agent-acp answers `session/prompt` as soon
 * as the turn's own answer is done, and keeps sending `session/update` notifications afterwards for
 * work that outlived the turn ("The consumer keeps draining afterward … forwarding any background
 * output", acp-agent.js 0.58.1). A reader that stops at the prompt response sees none of them, and
 * no amount of unit-testing the translation layer catches that — so the fake agent below reproduces
 * exactly that sequence over the wire.
 *
 * Written as a throwaway script rather than a checked-in fixture so the protocol being faked is
 * readable in one place, right next to the assertions about it.
 */

const FAKE_AGENT = /* js */ `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

// Runs \`then\` once the test has written \`name\` beside this script: a step the test paces, because
// its clock is not this process's (see manualClock).
const whenGo = (name, then) => {
  const file = path.join(__dirname, name);
  const poll = setInterval(() => {
    if (!fs.existsSync(file)) return;
    clearInterval(poll);
    then();
  }, 5);
};
// A SLOW prompt still waiting for its answer: a cancel answers it at once.
let slowPrompt = null;

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const notify = (sessionId, update) =>
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });

const text = (sessionId, t) =>
  notify(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } });
// The tool a cancel lands on, whether a turn or a background burst opened it.
let openTool = 'doomed-1';
// The usage snapshot the harness ties to a completed result: 'cost' is what marks it (see
// isResultUsage), and it is how the gateway knows a burst of background output has finished.
const resultUsage = (sessionId, used) =>
  notify(sessionId, {
    sessionUpdate: 'usage_update',
    used,
    size: 200000,
    cost: { amount: 0.01, currency: 'USD' },
  });
// The same marker for a cycle Claude Code started ON ITS OWN (a background task reporting in):
// claude-agent-acp 0.81.x forwards the SDK result's origin in _meta — see autonomousResultOrigin.
const autonomousResultUsage = (sessionId, used) =>
  notify(sessionId, {
    sessionUpdate: 'usage_update',
    used,
    size: 200000,
    cost: { amount: 0.01, currency: 'USD' },
    _meta: { '_claude/origin': { kind: 'task-notification' } },
  });
// A prompt the adapter answered but never settled (claude-agent-acp #1145). It stays pending until
// the next prompt arrives, which is when the real adapter hands it off with end_turn — BEFORE that
// next prompt's own output, which is what makes its stale stop dangerous.
let unsettled = null;
// A typed failure record in the shape claude-agent-acp 0.81.x encodes one (see session-failure.ts):
// a retry warning or a failure with no turn, sent as a session_info_update.
const recordMeta = (record) => ({ jetbrains: { air: { version: 1, sessionFailure: { actions: [], ...record } } } });
const failureRecord = (sessionId, record) =>
  notify(sessionId, { sessionUpdate: 'session_info_update', _meta: recordMeta(record) });
// What the client sent at initialize, so a turn can report whether it asked for those records.
let initCaps = null;
// The session this process resumed (session/load), so a turn can say which child it ran on.
let loadedFrom = null;
// A harness that never acts on session/cancel: the turn goes on (see STOP_GRACE_MS).
let ignoreCancel = false;

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'initialize') {
    initCaps = msg.params.clientCapabilities;
    const agentInfo = process.argv[2] ? { name: '@agentclientprotocol/claude-agent-acp', version: process.argv[2] } : undefined;
    reply(msg.id, { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [], agentInfo });
    return;
  }
  if (msg.method === 'session/new') {
    // A model and an effort, reported here and never again unless they change — which is exactly
    // why the runtime has to hand them on to every stream itself, a background burst included.
    reply(msg.id, {
      sessionId: 's1',
      configOptions: [
        { id: 'model', type: 'select', name: 'Model', currentValue: 'opus', options: [{ value: 'opus', name: 'Opus' }] },
        {
          id: 'effort',
          type: 'select',
          name: 'Effort',
          category: 'thought_level',
          currentValue: 'high',
          options: [{ value: 'high', name: 'High' }],
        },
      ],
    });
    return;
  }
  if (msg.method === 'session/load') {
    // What session/load does: replay the stored conversation as ordinary notifications, BEFORE
    // answering. The client attaches the session first precisely so these land in its queue.
    const sessionId = msg.params.sessionId;
    loadedFrom = sessionId;
    text(sessionId, 'REPLAYED HISTORY that must not be re-posted to the chat');
    notify(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'old-1',
      title: 'a tool from the previous run',
      kind: 'execute',
      status: 'completed',
      rawInput: { command: 'ls' },
    });
    // A LONG history, on request. Size is the whole point: the gate that suppresses replay used to
    // be a race between the reader draining this and the turn setting its "prompted" flag, so a
    // two-message replay was always won and a real conversation's was not.
    if (sessionId.includes('long')) {
      for (let i = 0; i < 300; i++) text(sessionId, 'REPLAYED LINE ' + i);
    }
    // Its subagents too (0.119.2): whatever is not said to have ended, ended with the process that ran it.
    if (sessionId.includes('subagents')) {
      notify(sessionId, { sessionUpdate: 'subagent_spawned', subagentSessionId: 'sa0', name: 'from an earlier process' });
    }
    // A usage-limit failure from the stored history, which the real adapter re-publishes on load.
    if (sessionId.includes('compacted')) {
      notify(sessionId, { sessionUpdate: 'compaction_update', compactionId: 'old', status: 'completed' });
    }
    if (sessionId.includes('failrec')) {
      failureRecord(sessionId, {
        id: sessionId + ':history-error:u1',
        severity: 'error',
        category: 'limit',
        title: 'OLD usage limit from the history',
      });
    }
    reply(msg.id, {});
    return;
  }
  if (msg.method === 'session/cancel') {
    const sessionId = msg.params.sessionId;
    if (ignoreCancel) {
      // Carries on as if nothing was asked: finishes the call it was in, starts another, and never
      // answers the prompt.
      setTimeout(() => {
        notify(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'stubborn-1', status: 'completed' });
        notify(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'after-1',
          title: 'carry on',
          kind: 'execute',
          status: 'in_progress',
          rawInput: { command: './carry-on.sh' },
        });
        text(sessionId, 'still going');
      }, 30);
      return;
    }
    // A cancelled tool still reports in, and it lands after the prompt has settled — or, when
    // what was cancelled was background output, after the gateway has already sealed it.
    const doomed = openTool;
    reply(msg.id, {});
    if (slowPrompt) {
      clearTimeout(slowPrompt.timer);
      reply(slowPrompt.id, { stopReason: 'cancelled' });
      slowPrompt = null;
    }
    setTimeout(() => {
      notify(sessionId, {
        sessionUpdate: 'tool_call_update',
        toolCallId: doomed,
        status: 'failed',
      });
      // The title report that follows a cycle: a test waits for it to know the update above is in.
      notify(sessionId, { sessionUpdate: 'session_info_update', title: 'Cancelled' });
    }, 40);
    if (doomed === 'bg-1') {
      // A DIFFERENT background task finishing later. Stopping one burst must not blind the
      // gateway to the next: this one's tool has to render as usual.
      setTimeout(() => {
        notify(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'bg-2',
          title: 'a later check',
          kind: 'execute',
          status: 'in_progress',
          rawInput: { command: './later.sh' },
        });
        text(sessionId, 'the other job finished too');
        resultUsage(sessionId, 1800);
      }, 120);
    }
    return;
  }
  if (msg.method === 'session/prompt') {
    const sessionId = msg.params.sessionId;
    const asked = JSON.stringify(msg.params.prompt ?? '');
    if (unsettled !== null) {
      reply(unsettled, { stopReason: 'end_turn' });
      unsettled = null;
    }
    if (asked.includes('FOLD_ME')) {
      // #1145 as seen live 2026-09-29: the prompt is folded into a task-notification cycle, which
      // answers it and ends with a result the adapter files as autonomous — and session/prompt is
      // never answered.
      text(sessionId, 'the bridge is reachable; checking the backend. ');
      notify(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'fold-1',
        title: 'broker status',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command: './status.sh' },
      });
      if (!asked.includes('TOOL_OPEN')) {
        notify(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'fold-1', status: 'completed' });
      }
      text(sessionId, 'the bridge is online');
      if (asked.includes('WITH_SUBAGENT')) notify(sessionId, { sessionUpdate: 'subagent_spawned', subagentSessionId: 'sa1', name: 'third one' });
      autonomousResultUsage(sessionId, 1200);
      if (asked.includes('WITH_SUBAGENT')) {
        // Not folded at all: the adapter holds the turn for a subagent still at work (Turn.deferredSettle).
        setTimeout(() => {
          notify(sessionId, { sessionUpdate: 'subagent_state_update', subagentSessionId: 'sa1', state: 'completed' });
          text(sessionId, '. The third report is in');
          reply(msg.id, { stopReason: 'end_turn' });
        }, 450);
        return;
      }
      if (asked.includes('THINK_AFTER')) {
        // Only thinking after the cycle that swallowed the prompt: still not the prompt's own output.
        const think = (t) => notify(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: t } });
        think('Is there anything else to check? ');
        setTimeout(() => think('No. '), 30);
      }
      unsettled = msg.id;
      return;
    }
    if (asked.includes('QUEUED_BEHIND')) {
      // The look-alike that must NOT be cut short: the prompt was only queued behind an autonomous
      // cycle. That cycle ends first; then, after a pause, the prompt runs as a cycle of its own.
      text(sessionId, 'background check done. ');
      autonomousResultUsage(sessionId, 1100);
      whenGo('go-1', () => {
        text(sessionId, 'and here is your answer');
        resultUsage(sessionId, 1300);
        reply(msg.id, { stopReason: 'end_turn' });
      });
      return;
    }
    if (asked.includes('NEXT_PROMPT')) {
      // An ordinary turn whose output lands in one burst right before its response — the shape
      // in which a turn that ends on the WRONG stop finishes before its own tail is read. The
      // loss is a race between the reader and the response, so the burst is sized to lose it
      // every time: at forty chunks the unfixed code failed one run in three.
      setTimeout(() => {
        for (let i = 0; i < 400; i++) text(sessionId, 'part' + i + ' ');
        resultUsage(sessionId, 1400);
        reply(msg.id, { stopReason: 'end_turn' });
      }, 50);
      return;
    }
    if (asked.includes('HANG_SILENT')) return;          // never speaks, never answers
    if (asked.includes('SUBAGENT_QUIET') || asked.includes('SUBAGENT_LEFT')) {
      notify(sessionId, { sessionUpdate: 'subagent_spawned', subagentSessionId: 'sa1', name: 'slow one' });
      if (asked.includes('SUBAGENT_LEFT')) return reply(msg.id, { stopReason: 'end_turn' });
      setTimeout(() => {
        notify(sessionId, { sessionUpdate: 'subagent_state_update', subagentSessionId: 'sa1', state: 'completed' });
        text(sessionId, 'it came back');
        reply(msg.id, { stopReason: 'end_turn' });
      }, 500);
      return;
    }
    if (asked.includes('STUBBORN')) {
      // A long job on a harness that will not stop for a cancel (see ignoreCancel).
      ignoreCancel = true;
      text(sessionId, 'working in ' + process.pid + '. ');
      notify(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'stubborn-1',
        title: 'a long job',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command: './long-job.sh' },
      });
      return;
    }
    if (asked.includes('WHO_ARE_YOU')) {
      text(sessionId, 'pid ' + process.pid + ' resumed ' + loadedFrom);
      reply(msg.id, { stopReason: 'end_turn' });
      return;
    }
    if (asked.includes('RETRY_THEN_ANSWER')) {
      // The 2026-10-06 shape: the API fails and Claude Code retries. Each attempt is a warning
      // record, spaced closer than the test's watchdog but adding up to well past it, and then the
      // provider recovers. A timeout comes first (no HTTP status, so "connection"), then 5xx.
      // The test spaces them: go-1 … go-4 release the records, go-5 the answer.
      const steps = [
        ['connection', 'Reconnecting to Claude, attempt 1 of 10.'],
        ['service', 'Retrying Claude, attempt 2 of 10.'],
        ['service', 'Retrying Claude, attempt 3 of 10.'],
        ['service', 'Retrying Claude, attempt 4 of 10.'],
      ];
      const step = (i) =>
        whenGo('go-' + (i + 1), () => {
          if (i === steps.length) {
            text(sessionId, 'recovered and answered');
            resultUsage(sessionId, 1000);
            reply(msg.id, { stopReason: 'end_turn' });
            return;
          }
          const [category, title] = steps[i];
          failureRecord(sessionId, { id: 'p1:error', revision: i + 1, severity: 'warning', category, title });
          step(i + 1);
        });
      step(0);
      return;
    }
    if (asked.includes('REFUSE_TOOL_THEN_QUOTA')) {
      // A run that got as far as a tool, then the upstream 429. The tool must not make the refused
      // turn look finished.
      notify(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'q1',
        title: 'Bash',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command: './check.sh' },
      });
      notify(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'q1', status: 'completed' });
      reply(msg.id, {
        stopReason: 'refusal',
        _meta: {
          'codebuddy.ai/errorMessage': JSON.stringify({
            code: -32003,
            message: 'Quota exceeded: request rejected by the upstream gateway',
            data: { statusCode: 429, category: 'quota' },
          }),
        },
      });
      return;
    }
    if (asked.includes('REFUSE_TEXT_THEN_QUOTA')) {
      // Same, one streamed sentence earlier.
      text(sessionId, 'Checking the deploy now.');
      reply(msg.id, {
        stopReason: 'refusal',
        _meta: {
          'codebuddy.ai/errorMessage': JSON.stringify({
            code: -32003,
            message: 'Quota exceeded: request rejected by the upstream gateway',
            data: { statusCode: 429, category: 'quota' },
          }),
        },
      });
      return;
    }
    if (asked.includes('REFUSE_EXPLAINED')) {
      // claude-agent-acp's refusal shape: lastRefusalExplanation goes out as an ordinary message
      // chunk, then the prompt answers with stopReason refusal (dist/acp-agent.js 0.81.0). The
      // explanation IS the answer, so this turn must end normally.
      text(sessionId, 'I can’t help with that request.');
      reply(msg.id, { stopReason: 'refusal' });
      return;
    }
    if (asked.includes('REFUSE_QUOTA')) {
      // CodeBuddy's refusal when its upstream rejects the call: no answer, no rejection, and the
      // provider's own error JSON under its private _meta key (see session-failure.ts).
      reply(msg.id, {
        stopReason: 'refusal',
        _meta: {
          'codebuddy.ai/errorMessage': JSON.stringify({
            code: -32003,
            message: 'Quota exceeded: request rejected by the upstream gateway',
            data: { statusCode: 429, category: 'quota' },
          }),
        },
      });
      return;
    }
    if (asked.includes('PICTURE_THEN_STOP')) {
      // An answer that is a picture alone, then a refusal stop with no cause: the person has the
      // picture, so it counts as an answer the way explaining text does.
      notify(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' } });
      reply(msg.id, { stopReason: 'refusal' });
      return;
    }
    if (asked.includes('REFUSE_PLAIN')) {
      // A model's own refusal: finish_reason content_filter/refusal maps to the same stopReason,
      // with no provider error to attach.
      reply(msg.id, { stopReason: 'refusal' });
      return;
    }
    if (asked.includes('FAIL_TYPED')) {
      // Retries ran out: the adapter settles the prompt as end_turn and puts the failure in _meta,
      // instead of rejecting it, because the client asked for records.
      text(sessionId, 'checking the deploy script. ');
      failureRecord(sessionId, { id: 'p2:error', revision: 1, severity: 'warning', category: 'service', title: 'Retrying Claude, attempt 1 of 10.' });
      setTimeout(
        () =>
          reply(msg.id, {
            stopReason: 'end_turn',
            _meta: {
              quota: { token_count: {} },
              ...recordMeta({ id: 'p2:error', revision: 2, severity: 'error', category: 'service', title: 'API Error: 503 no available channel' }),
            },
          }),
        40
      );
      return;
    }
    if (asked.includes('BG_FAILURE')) {
      // A background cycle that fails after the turn is over: no turn to attach it to, so the
      // adapter publishes it as a session-scoped record.
      text(sessionId, 'started it in the background');
      resultUsage(sessionId, 1000);
      reply(msg.id, { stopReason: 'end_turn' });
      setTimeout(
        () => failureRecord(sessionId, { id: 's1:session-error:e:1', severity: 'error', category: 'service', title: 'API Error: 500 Database error' }),
        40
      );
      return;
    }
    if (asked.includes('COMPACTS')) {
      const compaction = (status, extra = {}) =>
        notify(sessionId, { sessionUpdate: 'compaction_update', compactionId: 'c1', status, ...extra });
      text(sessionId, 'before. ');
      compaction('in_progress');
      notify(sessionId, { sessionUpdate: 'compaction_summary_chunk', compactionId: 'c1', content: { type: 'text', text: 'SUMMARY' } });
      compaction('completed');
      text(sessionId, 'after.');
      reply(msg.id, { stopReason: 'end_turn' });
      return;
    }
    if (asked.includes('GOES_IDLE')) {
      // The adapter's own /compact, sent between prompts; the person's next prompt queues behind it.
      text(sessionId, 'done for now');
      resultUsage(sessionId, 260022);
      reply(msg.id, { stopReason: 'end_turn' });
      setTimeout(() => notify(sessionId, { sessionUpdate: 'compaction_update', compactionId: 'idle-1', status: 'in_progress' }), 40);
      return;
    }
    if (asked.includes('BEHIND_COMPACTION')) {
      setTimeout(() => {
        const contextCompaction = { version: 1, trigger: 'idle', preTokens: 260022, postTokens: 2533 };
        notify(sessionId, {
          sessionUpdate: 'compaction_update',
          compactionId: 'idle-1',
          status: 'completed',
          _meta: { jetbrains: { air: { version: 1, contextCompaction } } },
        });
        resultUsage(sessionId, 2533);
        text(sessionId, 'here is your answer');
        resultUsage(sessionId, 2600);
        reply(msg.id, { stopReason: 'end_turn' });
      }, 60);
      return;
    }
    if (asked.includes('ECHO_CAPS')) {
      text(sessionId, initCaps && initCaps._meta ? 'asked for records' : 'did not ask');
      resultUsage(sessionId, 1000);
      reply(msg.id, { stopReason: 'end_turn' });
      return;
    }
    if (asked.includes('HANG_IN_TOOL')) {
      // Opens a tool and then goes quiet — indistinguishable from a long script.
      notify(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'slow-1',
        title: 'a very long script',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command: './very-long.sh' },
      });
      return;
    }
    if (asked.includes('META_ONLY')) {
      // A turn followed by nothing but the post-turn title report — what every conversation looks
      // like between bursts. Metadata opens a follow-up state; it is not background work.
      text(sessionId, 'done');
      resultUsage(sessionId, 1000);
      reply(msg.id, { stopReason: 'end_turn' });
      setTimeout(() => notify(sessionId, { sessionUpdate: 'session_info_update', title: 'Done' }), 20);
      if (asked.includes('THINK_AFTER')) {
        const think = (t) => notify(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: t } });
        setTimeout(() => think('Anything left? '), 40);
        setTimeout(() => think('No.'), 60);
      }
      return;
    }
    if (asked.includes('BG_TOOL')) {
      // The shape of the reported bug: the turn ends promptly, and the background report that
      // follows is still busy — text, then a tool left running — when the user asks it to stop.
      text(sessionId, 'waiting on the release in the background');
      resultUsage(sessionId, 1000);
      reply(msg.id, { stopReason: 'end_turn' });
      setTimeout(() => {
        openTool = 'bg-1';
        text(sessionId, 'the release is out; deploying');
        notify(sessionId, {
          sessionUpdate: 'tool_call',
          toolCallId: 'bg-1',
          title: 'deploy',
          kind: 'execute',
          status: 'in_progress',
          rawInput: { command: './deploy.sh' },
        });
      }, 60);
      return;
    }
    // Every block, not just the first: the runtime prepends a reverse-CLI hint block on a
    // session's first turn, so prompt[0] is not the user's text.
    if (JSON.stringify(msg.params.prompt ?? '').includes('SLOW')) {
      // A turn that opens a tool and then waits to be cancelled.
      openTool = 'doomed-1';
      notify(sessionId, {
        sessionUpdate: 'tool_call',
        toolCallId: 'doomed-1',
        title: 'a long script',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command: './long.sh' },
      });
      slowPrompt = {
        id: msg.id,
        timer: setTimeout(() => {
          slowPrompt = null;
          reply(msg.id, { stopReason: 'cancelled' });
        }, 80),
      };
      return;
    }
    // The turn's own answer, then its result, then the prompt response — in that order, which is
    // what makes 'stop' the only safe signal that a turn's output has all been delivered.
    text(sessionId, 'started the script in the background');
    resultUsage(sessionId, 1000);
    reply(msg.id, { stopReason: 'end_turn' });
    // A trailing notification the gateway does not render, landing between the turn and the
    // background output. Kept in the fake because "an ignored update arrives mid-burst" is exactly
    // the condition under which a reader that dispatches on type can lose the updates after it.
    setTimeout(() => notify(sessionId, { sessionUpdate: 'session_info_update', title: 'The long script' }), 20);
    // ...and then the background work reporting in, with no prompt in flight. THIS is what used to
    // be dropped.
    setTimeout(() => {
      text(sessionId, 'the script finished: all green');
      resultUsage(sessionId, 1500);
    }, 60);
    return;
  }
});
`;

/** Collects everything the runtime reports, in the channels it can report on. */
function collector(): {
  handlers: AgentStreamHandlers;
  turn: string[];
  tools: string[];
  notices: string[];
} {
  const turn: string[] = [];
  const tools: string[] = [];
  const notices: string[] = [];
  return {
    turn,
    tools,
    notices,
    handlers: {
      onText: (d) => void turn.push(d),
      onToolStart: (e) => void tools.push(e.name),
      onToolFinish: () => {},
      onSegmentBreak: () => {},
      onNotice: (t) => void notices.push(t),
    },
  };
}

let live: AgentSession | undefined;
afterEach(() => {
  live?.dispose();
  live = undefined;
});

function rig(opts: { resumeFrom?: string; turnTimeoutMs?: number; clock?: AcpClock; claudeAdapter?: string } = {}): {
  session: AgentSession;
  /** Lets the fake agent take its next paced step (see whenGo). */
  go: (step: number) => void;
} {
  const dir = makeTempDir('aa-acp-pump-');
  const script = join(dir, 'fake-acp-agent.cjs');
  writeFileSync(script, FAKE_AGENT);

  const parsed = parseConfig({
    platforms: { discord: { type: 'discord', token: 't' } },
    agents: [{ id: 'fake', harness: 'custom', command: process.execPath, args: [script, ...(opts.claudeAdapter ? [opts.claudeAdapter] : [])], cwd: dir }],
    routing: { default: 'fake', pipeline: [] },
  });
  // turnTimeoutMs is frozen in EXPERIENCE and deliberately not reachable from config.yaml, so the
  // test patches the runtime Config directly rather than pretending an operator could set it.
  const cfg: Config = opts.turnTimeoutMs
    ? { ...parsed, session: { ...parsed.session, turnTimeoutMs: opts.turnTimeoutMs } }
    : parsed;

  // Only the two members the ACP runtime asks of a store on the way up: which session to resume,
  // and where to record the new one.
  const store = {
    agentSession: () => opts.resumeFrom,
    setAgentSession: () => {},
    conversationCwd: () => undefined,
  } as unknown as Parameters<typeof createAcpAgentFactory>[2];

  const session = createAcpAgentFactory(cfg, join(dir, 'ipc.sock'), store, { provisions: [], clock: opts.clock }).getOrCreate('conv#1', 'fake');
  live = session;
  return { session, go: (step) => writeFileSync(join(dir, `go-${step}`), '') };
}

/**
 * The runtime's own deadlines (follow-up seal, /stop grace, silence watchdog) on a clock the test
 * moves by hand, so nothing waits on the wall clock and no load on the machine can make one fire
 * early or late. The fake agent still runs in real time; the tests wait for what it sends.
 */
function manualClock() {
  let now = 0;
  let timers: Array<{ at: number; ms: number; fn: () => void; live: boolean }> = [];
  return {
    clock: {
      schedule(fn: () => void, ms: number) {
        const timer = { at: now + ms, ms, fn, live: true };
        timers = [...timers.filter((t) => t.live), timer];
        return () => void (timer.live = false);
      },
    } satisfies AcpClock,
    now: () => now,
    /** A deadline of `ms` was set at the present moment and is still pending. */
    armedNow: (ms: number) => timers.some((t) => t.live && t.ms === ms && t.at === now + ms),
    /** Move time on by `ms`, firing every deadline that falls due, in order. */
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = timers.filter((t) => t.live && t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        due.live = false;
        now = due.at;
        due.fn();
      }
      now = end;
    },
  };
}

/** Poll for what the fake agent sends rather than guessing how long its process takes to send it. */
const until = async (cond: () => boolean): Promise<void> => {
  for (let i = 0; i < 400 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  if (!cond()) throw new Error(`never happened: ${cond.toString()}`);
};

/** A sink that records what it is handed, shaped like the real one. */
function sinkSpy(): {
  install(session: AgentSession): void;
  text: string[];
  tools: string[];
  /** Model and effort names each burst was told, in order. */
  facts: string[];
  /** How each tool bubble ended: true for ✓, false for ✗. */
  finishes: boolean[];
  /** Notices sent while no turn was running. */
  notices: string[];
  /** Thinking handed to the burst (onThought). */
  thoughts: string[];
  closes: () => number;
} {
  const text: string[] = [];
  const tools: string[] = [];
  const facts: string[] = [];
  const finishes: boolean[] = [];
  const notices: string[] = [];
  const thoughts: string[] = [];
  let closes = 0;
  return {
    text,
    tools,
    facts,
    finishes,
    notices,
    thoughts,
    closes: () => closes,
    install: (session) =>
      session.setFollowUpSink?.({
        handlers: () => ({
          onText: (d) => void text.push(d),
          onToolStart: (e) => void tools.push(e.name),
          onToolFinish: (e) => void finishes.push(e.ok),
          onSegmentBreak: () => {},
          onModel: (m) => void facts.push(`model:${m}`),
          onEffort: (e) => void facts.push(`effort:${e}`),
          onNotice: (t) => void notices.push(t),
          onThought: (t) => void thoughts.push(t),
        }),
        close: () => void closes++,
      }),
  };
}

/** The default turn's background report, which the fake sends after everything else it sends. */
const BACKGROUND_REPORT = 'the script finished: all green';

describe('the ACP update reader keeps reading after a turn ends', () => {
  it('delivers post-turn output to the follow-up sink, not into the void', async () => {
    const time = manualClock();
    const { session } = rig({ clock: time.clock });
    const captured: { text: string[]; closes: number } = {
      text: [],
      closes: 0,
    };
    session.setFollowUpSink?.({
      handlers: () => ({
        onText: (d) => void captured.text.push(d),
        onToolStart: () => {},
        onToolFinish: () => {},
        onSegmentBreak: () => {},
      }),
      close: () => void captured.closes++,
    });

    const turn = collector();
    await session.runTurn({ prompt: 'run the long script', sessionToken: 'tok' }, turn.handlers);

    // The turn resolved on its own answer only — the background work has not reported yet.
    expect(turn.turn.join('')).toBe('started the script in the background');
    expect(captured.text).toEqual([]);

    // The report's result marker is the last thing it sends; it is in once the grace is armed.
    await until(() => time.armedNow(FOLLOW_UP_SEAL_GRACE_MS));

    // The whole point: output produced after the turn settled reached the conversation.
    expect(captured.text.join('')).toBe(BACKGROUND_REPORT);
    // Not sealed yet — the result marker only shortens the timer, because `usage_update.cost` is
    // documented as a cumulative total and a harness may report it on every snapshot.
    time.advance(FOLLOW_UP_SEAL_GRACE_MS - 1);
    expect(captured.closes).toBe(0);

    time.advance(1);

    // And the burst IS eventually closed, which is what makes it visible at all in the default
    // `once` delivery mode (nothing is sent until the buffer completes).
    expect(captured.closes).toBe(1);
  });

  it('routes a later turn\'s output back to that turn, not to the sink', async () => {
    const { session } = rig();
    const strayed: string[] = [];
    session.setFollowUpSink?.({
      handlers: () => ({
        onText: (d) => void strayed.push(d),
        onToolStart: () => {},
        onToolFinish: () => {},
        onSegmentBreak: () => {},
      }),
      close: () => {},
    });

    await session.runTurn({ prompt: 'first', sessionToken: 'tok' }, collector().handlers);
    await until(() => strayed.join('') === BACKGROUND_REPORT);
    strayed.length = 0;

    // The handover a between-turns drain could not do safely: the SDK's queue has exactly one
    // reader, and an abandoned waiter still swallows the next value that arrives.
    const second = collector();
    await session.runTurn({ prompt: 'second', sessionToken: 'tok' }, second.handlers);
    expect(second.turn.join('')).toBe('started the script in the background');
    expect(strayed).toEqual([]);
  });
});

/**
 * Two things the old pre-prompt drain was quietly doing, which a permanent reader has to do
 * deliberately instead. Both were caught by review rather than by use, and both would have been
 * embarrassing in production: one re-narrates your previous conversation on every restart, the
 * other answers `/stop` with a bubble for the tool you just stopped.
 */
describe('what must NOT be rendered as background output', () => {
  it('does not re-post the history that session/load replays', async () => {
    const { session } = rig({ resumeFrom: 'stored-session-id' });
    const sink = sinkSpy();
    sink.install(session);

    // The replay is emitted during startup, i.e. before this turn's prompt is even sent.
    const turn = collector();
    await session.runTurn({ prompt: 'carry on', sessionToken: 'tok' }, turn.handlers);
    await until(() => sink.text.join('') === BACKGROUND_REPORT);

    const everything = [...sink.text, ...turn.turn].join(' ');
    expect(everything).not.toContain('REPLAYED HISTORY');
    expect(sink.tools).not.toContain('Bash'); // the replayed tool_call must not open a bubble either
    // ...and the live turn is unaffected: its own answer still arrives.
    expect(turn.turn.join('')).toBe('started the script in the background');
  });

  it('does not re-post a LONG replayed history either — the case the old gate lost', async () => {
    // The regression, 2026-09-11: on a conversation with hours of history, a daemon restart
    // re-sent the whole thing to Telegram as one turn's reply. The suppression gate was a race —
    // the reader dropped whatever it reached before runTurn set the "prompted" flag (five updates,
    // in the live incident) and rendered everything after. Two replayed messages always won that
    // race, which is why the test above passed throughout. Three hundred do not.
    const { session } = rig({ resumeFrom: 'stored-session-id-long' });
    const sink = sinkSpy();
    sink.install(session);

    const turn = collector();
    await session.runTurn({ prompt: 'carry on', sessionToken: 'tok' }, turn.handlers);
    await until(() => sink.text.join('') === BACKGROUND_REPORT);

    const everything = [...sink.text, ...turn.turn].join(' ');
    expect(everything).not.toContain('REPLAYED HISTORY');
    expect(everything).not.toContain('REPLAYED LINE');
    // The live turn is still delivered in full — the fence delays the flag, it does not swallow
    // this turn's own output.
    expect(turn.turn.join('')).toBe('started the script in the background');
  });

  it('drops a cancelled tool\'s trailing update instead of opening a follow-up for it', async () => {
    const { session } = rig();
    const sink = sinkSpy();
    sink.install(session);

    const turn = collector();
    const running = session.runTurn({ prompt: 'SLOW: run the long script', sessionToken: 'tok' }, turn.handlers);
    // Wait for the tool to actually be RUNNING rather than for a wall-clock guess: the child has
    // to spawn and handshake first, and a fixed sleep here was long enough to abort before the
    // ledger had anything in it — which is a real window the runtime has to cover too.
    await until(() => turn.tools.length > 0);
    expect(turn.tools).toEqual(['Bash']); // the turn itself did render the tool it was running
    session.abort();
    await running;
    // The title report right behind the trailing update opens the (silent) follow-up state.
    await until(() => sink.facts.length > 0);

    // The trailing `tool_call_update` for the killed tool arrived with no turn running; rendering
    // it would have posted a "background update" about the tool the user just stopped.
    expect(sink.tools).toEqual([]);
    expect(sink.finishes).toEqual([]);
    expect(sink.closes()).toBe(0);
  });
});

/**
 * `/stop` while background work is reporting in. The merger sees no turn, so the runtime answers
 * this itself — and it has to do two things a turn's abort never had to: stop output that has no
 * prompt to cancel, and leave the conversation able to hear the NEXT background report.
 */
describe('stopping background output', () => {
  it('cancels a burst that is still running, seals it, and still hears the next one', async () => {
    const { session } = rig();
    const sink = sinkSpy();
    sink.install(session);

    await session.runTurn({ prompt: 'BG_TOOL: wait for the release', sessionToken: 'tok' }, collector().handlers);
    await until(() => sink.tools.length > 0);
    expect(sink.tools).toEqual(['Bash']);
    expect(sink.closes()).toBe(0);

    // What a restart waits for (ConversationRegistry.turnsInProgress): the merger is idle now.
    expect(session.backgroundActive?.()).toBe(true);
    expect(session.stopBackground?.()).toBe(true);
    expect(session.backgroundActive?.()).toBe(false);
    // Sealed at once rather than when the quiet timer gets round to it: the user has just been
    // told it stopped, and in `once` mode an unsealed burst has not even been sent.
    expect(sink.closes()).toBe(1);
    // And the deploy it was running ends as ✗, not as the ✓ an ordinary seal would give it: the
    // harness's own "failed" update for it is about to be dropped, so this is the last word.
    expect(sink.finishes).toEqual([false]);

    await until(() => sink.text.join('').includes('the other job finished too'));
    // Exactly one more bubble, and it is the LATER job's. The deploy's trailing update was dropped
    // as wreckage rather than opening a burst of its own; the unrelated report that followed was
    // not — which is what reusing the turn's `aborting` flag would have got wrong, and kept wrong
    // until the next turn.
    expect(sink.tools).toEqual(['Bash', 'Bash']);
    expect(sink.text.join('')).toContain('the other job finished too');
  });

  it('claims nothing between bursts, where only metadata has arrived', async () => {
    const { session } = rig();
    const sink = sinkSpy();
    sink.install(session);
    expect(session.stopBackground?.()).toBe(false); // nothing has ever run

    await session.runTurn({ prompt: 'META_ONLY', sessionToken: 'tok' }, collector().handlers);
    await until(() => sink.facts.length > 0);
    // The post-turn title report opened a follow-up state — it does on every conversation after
    // every turn — but nothing is working, so "stopped the background work" would be untrue.
    expect(session.stopBackground?.()).toBe(false);
    expect(session.backgroundActive?.()).toBe(false);
    expect(sink.closes()).toBe(0);
  });

  it('does not count thinking as background work: no burst begun, no quiet timer armed, as before thoughts were read', async () => {
    const time = manualClock();
    const { session } = rig({ clock: time.clock });
    const sink = sinkSpy();
    sink.install(session);
    await session.runTurn({ prompt: 'META_ONLY THINK_AFTER', sessionToken: 'tok' }, collector().handlers);
    await until(() => sink.thoughts.length === 2);
    // Shown where the sink shows thoughts, and nothing more: what the reader decides is unchanged.
    expect(sink.thoughts).toEqual(['Anything left? ', 'No.']);
    expect(session.backgroundActive?.()).toBe(false);
    expect(time.armedNow(FOLLOW_UP_QUIET_MS)).toBe(false);
    expect(sink.closes()).toBe(0);
  });

  it('leaves a running turn to abort()', async () => {
    const { session } = rig();
    sinkSpy().install(session);
    const turn = collector();
    const running = session.runTurn({ prompt: 'SLOW: run the long script', sessionToken: 'tok' }, turn.handlers);
    await until(() => turn.tools.length > 0);
    expect(session.stopBackground?.()).toBe(false);
    // Counted as the turn it is, not twice.
    expect(session.backgroundActive?.()).toBe(false);
    await running;
  });

  it('tells a burst the model and effort it is running on', async () => {
    const { session } = rig();
    const sink = sinkSpy();
    sink.install(session);

    await session.runTurn({ prompt: 'run the long script', sessionToken: 'tok' }, collector().handlers);
    await until(() => sink.text.join('') === BACKGROUND_REPORT);
    // Reported by session/new and never again: without the runtime handing them on, the burst's
    // footer fell back to config — which for the `claude` harness names no model at all.
    expect(sink.facts).toEqual(['model:Opus', 'effort:high']);
  });
});

/**
 * `/stop` that does not stop the agent — #214115 (2026-11-13): the first `/stop` landed during the
 * cold start and never reached the harness, the turn ran for eleven minutes with every tool it called
 * dropped as the cancel's wreckage, and the later `/stop`s looked like they did nothing (CodeBuddy
 * takes 10–12 s to act on a cancel; see STOP_GRACE_MS). The fake below never acts on one at all.
 */
describe('a turn the harness will not stop', () => {
  /** turnTimeoutMs 600 → a 300 ms stop grace (STOP_GRACE_MS is capped at half the watchdog). */
  const TIMEOUT = 600;
  const GRACE = TIMEOUT / 2;
  /** Like collector(), but keeping each tool start whole: the after-stop mark is what is under test. */
  function recorder() {
    const base = collector();
    const starts: Array<{ name: string; preview: string; afterStop?: boolean }> = [];
    return {
      ...base,
      starts,
      handlers: {
        ...base.handlers,
        onToolStart: (e: Parameters<AgentStreamHandlers['onToolStart']>[0]) => {
          base.tools.push(e.name);
          starts.push({ name: e.name, preview: e.inputPreview, ...(e.afterStop ? { afterStop: true } : {}) });
        },
      },
    };
  }

  it('shows what it does after the stop, ends its process after the grace, and resumes on the next message', async () => {
    const time = manualClock();
    const { session } = rig({ turnTimeoutMs: TIMEOUT, resumeFrom: 'stored-1', clock: time.clock });
    const turn = recorder();
    const running = session.runTurn({ prompt: 'STUBBORN', sessionToken: 'tok' }, turn.handlers);
    await until(() => turn.tools.length > 0);
    const before = turn.turn.join('');

    session.abort();
    // Shown, and marked: the tool it STARTED after the stop says so; the one it was in does not.
    // The tool call and the text after it are two notifications: wait for both.
    await until(() => turn.starts.some((s) => s.preview.includes('carry-on')) && turn.turn.join('').includes('still going'));
    expect(turn.starts).toEqual([
      { name: 'Bash', preview: './long-job.sh' },
      { name: 'Bash', preview: './carry-on.sh', afterStop: true },
    ]);
    expect(turn.turn.join('')).toContain('still going');

    // A second /stop does not restart the clock: the grace still ends GRACE after the first.
    time.advance(GRACE / 2);
    session.abort();
    time.advance(GRACE / 2 - 1);
    expect(turn.notices).toEqual([]);
    expect(session.reclaimState?.()).toBe('resumable');
    time.advance(1);

    await running; // a stop, not a failure
    expect(turn.notices).toEqual([expect.stringMatching(/^⏹ fake was still running \ds after \/stop, so its process was ended\. The conversation is kept/)]);
    expect(session.reclaimState?.()).toBe('no-child');

    // The next message starts a new process that resumes the stored session.
    const pid = /working in (\d+)/.exec(before)?.[1];
    const next = collector();
    await session.runTurn({ prompt: 'WHO_ARE_YOU', sessionToken: 'tok' }, next.handlers);
    const answer = next.turn.join('');
    expect(answer).toMatch(/^pid \d+ resumed stored-1$/);
    expect(answer).not.toContain(`pid ${pid} `);
  });

  it('leaves a harness that cannot resume running, and says how to end it', async () => {
    // No stored session id: ending the child would start the conversation over.
    const time = manualClock();
    const { session } = rig({ turnTimeoutMs: TIMEOUT, clock: time.clock });
    const turn = recorder();
    const running = session.runTurn({ prompt: 'STUBBORN', sessionToken: 'tok' }, turn.handlers);
    await until(() => turn.tools.length > 0);
    session.abort();
    time.advance(GRACE);
    expect(turn.notices).toEqual([expect.stringContaining('cannot resume a stored session')]);
    expect(session.reclaimState?.()).toBe('unresumable'); // still up
    session.dispose();
    await running;
  });

  it('changes nothing for a harness that does stop: no notice, no process ended', async () => {
    const time = manualClock();
    const { session } = rig({ turnTimeoutMs: TIMEOUT, resumeFrom: 'stored-1', clock: time.clock });
    const turn = collector();
    const running = session.runTurn({ prompt: 'SLOW: run the long script', sessionToken: 'tok' }, turn.handlers);
    await until(() => turn.tools.length > 0);
    session.abort();
    await running;
    time.advance(GRACE * 10); // well past where the deadline would have fired
    expect(turn.notices).toEqual([]);
    expect(session.reclaimState?.()).toBe('resumable');
  });

  it('does not send the prompt at all when the stop lands while the agent is starting', async () => {
    // #214115's first `/stop` came one second into a cold start, before there was a session to send
    // `session/cancel` to.
    const { session } = rig({ turnTimeoutMs: TIMEOUT });
    const turn = collector();
    const running = session.runTurn({ prompt: 'STUBBORN', sessionToken: 'tok' }, turn.handlers);
    session.abort();
    await running;

    // The session itself is fine: the next message is answered as usual.
    const next = collector();
    await session.runTurn({ prompt: 'WHO_ARE_YOU', sessionToken: 'tok' }, next.handlers);
    expect(next.turn.join('')).toMatch(/^pid \d+ resumed null$/);
    // Anything a STUBBORN prompt had set off would have come in ahead of that answer.
    expect(turn.turn).toEqual([]);
    expect(turn.tools).toEqual([]);
  });
});

/**
 * The silence watchdog has to separate "wedged" from "running a long script", and those look
 * identical from outside: a tool call emits nothing for exactly as long as it takes. The collision
 * was guaranteed rather than unlucky — Claude Code's Bash tool allows up to 600000ms, which is
 * precisely the watchdog's default — so a tool call at the harness's own limit failed the turn with
 * "sent no update for 600000ms" while the script was still running fine.
 */
describe('the silence watchdog distinguishes a hang from a long tool call', () => {
  const TIMEOUT = 200;

  it('fails a turn that goes quiet with nothing running', async () => {
    const { session } = rig({ turnTimeoutMs: TIMEOUT });
    await expect(
      session.runTurn({ prompt: 'HANG_SILENT', sessionToken: 'tok' }, collector().handlers)
    ).rejects.toThrow(`sent no update for ${TIMEOUT}ms; treating it as hung`);
  });

  it('does not end the process under a subagent that says nothing while it works', async () => {
    const { session } = rig({ turnTimeoutMs: TIMEOUT });
    const turn = collector();
    await session.runTurn({ prompt: 'SUBAGENT_QUIET', sessionToken: 'tok' }, turn.handlers);
    expect(turn.turn.join('')).toBe('it came back');
    expect(session.backgroundTasks?.()).toMatchObject({ tasks: [], settled: [{ id: 'sa1', state: 'completed' }] });
  });

  it('gives a turn with an open tool call more time, then still fails it', async () => {
    const { session } = rig({ turnTimeoutMs: TIMEOUT });
    const started = Date.now();
    await expect(
      session.runTurn({ prompt: 'HANG_IN_TOOL', sessionToken: 'tok' }, collector().handlers)
    ).rejects.toThrow(/tool call still open/);
    // Past the first deadline — the tool bought it the extension...
    expect(Date.now() - started).toBeGreaterThanOrEqual(TIMEOUT * (1 + TOOL_SILENCE_FACTOR));
    // ...but the ceiling is finite, which is what keeps a wedged tool from pinning the
    // conversation in `running` forever.
  });
});

/**
 * `stopReason: "refusal"` (see session-failure.ts). Before this the prompt resolved normally and
 * the gateway logged `turn complete`: the sub-agent card said finished with no reply, the chat got
 * no ❌, and `hooks.turnFailed.continue` never saw a failure. Reproduced against CodeBuddy, whose
 * harness reports an upstream 429 exactly this way.
 */
describe('a prompt the agent refused', () => {
  it('fails the turn with the cause the harness attached', async () => {
    const { session } = rig();
    const turn = collector();
    await expect(session.runTurn({ prompt: 'REFUSE_QUOTA', sessionToken: 'tok' }, turn.handlers)).rejects.toMatchObject(
      {
        name: 'TurnFailure',
        reason: 'limit',
        message: 'the agent refused this request: Quota exceeded: request rejected by the upstream gateway',
      }
    );
    expect(turn.turn.join('')).toBe('');
  });

  it('fails an unexplained refusal too, naming the stop reason', async () => {
    const { session } = rig();
    const turn = collector();
    await expect(session.runTurn({ prompt: 'REFUSE_PLAIN', sessionToken: 'tok' }, turn.handlers)).rejects.toMatchObject(
      {
        name: 'TurnFailure',
        reason: 'request',
        message: 'the agent refused this request (stopReason: refusal)',
      }
    );
  });

  it('still fails a refusal that names a cause after a tool bubble', async () => {
    // The reported shape: work got going, then the upstream rejected the turn. A tool bubble is
    // visible output, but it is not an answer — the turn must still fail.
    const { session } = rig();
    const turn = collector();
    await expect(
      session.runTurn({ prompt: 'REFUSE_TOOL_THEN_QUOTA', sessionToken: 'tok' }, turn.handlers)
    ).rejects.toMatchObject({ name: 'TurnFailure', reason: 'limit' });
    expect(turn.tools).toEqual(['Bash']);
  });

  it('still fails a refusal that names a cause after streamed text', async () => {
    // Same for one sentence already on screen: the provider rejected the turn, so what it said
    // before is a partial reply, not an answer.
    const { session } = rig();
    const turn = collector();
    await expect(
      session.runTurn({ prompt: 'REFUSE_TEXT_THEN_QUOTA', sessionToken: 'tok' }, turn.handlers)
    ).rejects.toMatchObject({ name: 'TurnFailure', reason: 'limit' });
    expect(turn.turn.join('')).toBe('Checking the deploy now.');
  });

  it('keeps a refusal that explains itself a normal end, the way Claude sends one', async () => {
    // Claude's safety refusal: the explanation arrives as an agent_message_chunk first, then the
    // prompt reports refusal. The person already has an answer, so no ❌ and no turnFailed.
    const { session } = rig();
    const turn = collector();
    const refused: string[] = [];
    await session.runTurn(
      { prompt: 'REFUSE_EXPLAINED', sessionToken: 'tok' },
      { ...turn.handlers, onRefused: (message) => void refused.push(message) }
    );
    expect(turn.turn.join('')).toBe('I can’t help with that request.');
    // Not a failure, but not an answer either: the turn is told, so a sub-agent's parent and a
    // scheduled task's history can say it was refused (sub-agent #484016, 2026-12-08).
    expect(refused).toEqual(['the agent refused this request (stopReason: refusal)']);
  });

  it('keeps a refusal after a picture a normal end, and hands the picture on', async () => {
    const { session } = rig();
    const turn = collector();
    const pictures: string[] = [];
    await session.runTurn(
      { prompt: 'PICTURE_THEN_STOP', sessionToken: 'tok' },
      { ...turn.handlers, onImage: (image) => void pictures.push(`${image.mimeType}:${image.data}`) }
    );
    expect(pictures).toEqual(['image/png:iVBORw0KGgo=']);
  });

  it('still ends an ordinary turn normally', async () => {
    // Control: reading the stop reason must not turn every successful turn into a failure.
    const { session } = rig();
    const turn = collector();
    const refused: string[] = [];
    await session.runTurn({ prompt: 'META_ONLY', sessionToken: 'tok' }, { ...turn.handlers, onRefused: (m) => void refused.push(m) });
    expect(turn.turn.join('')).toBe('done');
    expect(refused).toEqual([]);
  });
});

/**
 * claude-agent-acp's typed failure records (see session-failure.ts). Reported 2026-10-06: the API
 * gateway failed, Claude Code retried for ten minutes without the gateway hearing a word, and the
 * turn failed as "hung". Once records are asked for, each retry is an update, so the watchdog
 * measures real silence again, and a failed turn arrives as end_turn and must still fail.
 */
describe('failure records from the harness', () => {
  const TIMEOUT = 200;

  it('keeps a retrying turn alive past the watchdog, and says so once per cause', async () => {
    const time = manualClock();
    const { session, go } = rig({ turnTimeoutMs: TIMEOUT, clock: time.clock });
    const turn = collector();
    const running = session.runTurn({ prompt: 'RETRY_THEN_ANSWER', sessionToken: 'tok' }, turn.handlers);

    // Four records SPACED under the watchdog and adding up to well past it: each must re-arm it.
    const SPACING = (TIMEOUT * 3) / 4;
    await until(() => time.armedNow(TIMEOUT)); // the prompt is out
    for (let record = 1; record <= 4; record++) {
      time.advance(SPACING);
      go(record);
      await until(() => time.armedNow(TIMEOUT));
    }
    time.advance(SPACING);
    go(5);
    await running;

    // Longer than the watchdog allows any silence, so it was the records that kept it alive.
    expect(time.now()).toBeGreaterThan(TIMEOUT * 2);
    expect(turn.turn.join('')).toBe('recovered and answered');
    // Four attempts, two causes: one notice each, never folded into the reply.
    expect(turn.notices).toEqual([
      '⚠️ fake: Reconnecting to Claude, attempt 1 of 10.',
      '⚠️ fake: Retrying Claude, attempt 2 of 10.',
    ]);
  });

  it('fails a turn the harness settled as end_turn with an error record', async () => {
    // The watchdog on a clock nobody moves: what fails this turn must be the record, never silence.
    const { session } = rig({ turnTimeoutMs: TIMEOUT, clock: manualClock().clock });
    const turn = collector();
    await expect(session.runTurn({ prompt: 'FAIL_TYPED', sessionToken: 'tok' }, turn.handlers)).rejects.toThrow(
      /^API Error: 503 no available channel$/
    );
    // What it said before failing is still the turn's; turn-runner delivers it ahead of the ❌.
    expect(turn.turn.join('')).toBe('checking the deploy script. ');
    expect(turn.notices).toEqual(['⚠️ fake: Retrying Claude, attempt 1 of 10.']);
  });

  it('announces a background failure without opening a follow-up message for it', async () => {
    const time = manualClock();
    const { session } = rig({ clock: time.clock });
    const sink = sinkSpy();
    sink.install(session);
    await session.runTurn({ prompt: 'BG_FAILURE', sessionToken: 'tok' }, collector().handlers);
    await until(() => sink.notices.length > 0);

    expect(sink.notices).toEqual(['❌ fake: API Error: 500 Database error']);
    expect(sink.text).toEqual([]);
    time.advance(60 * 60_000); // past every deadline that could seal a burst
    expect(sink.closes()).toBe(0);
  });

  it('does not announce failures replayed from the history by session/load', async () => {
    const { session } = rig({ resumeFrom: 'failrec-1' });
    const sink = sinkSpy();
    sink.install(session);
    const turn = collector();
    await session.runTurn({ prompt: 'an ordinary question', sessionToken: 'tok' }, turn.handlers);
    await until(() => sink.text.join('') === BACKGROUND_REPORT);

    expect([...turn.notices, ...sink.notices].join('\n')).not.toContain('OLD usage limit');
  });

  it('asks only the claude harness for records', async () => {
    // The rig's agent is a `custom` harness. Positive coverage of the shape it would send is the
    // contract test in session-failure.test.ts, against the installed adapter.
    const { session } = rig();
    const turn = collector();
    await session.runTurn({ prompt: 'ECHO_CAPS', sessionToken: 'tok' }, turn.handlers);
    expect(turn.turn.join('')).toBe('did not ask');
  });
});

describe('compaction updates over the wire', () => {
  it('hands each report of a compaction to the turn, and none of its summary', async () => {
    const { session } = rig();
    const turn = collector();
    const seen: string[] = [];
    await session.runTurn({ prompt: 'COMPACTS', sessionToken: 'tok' }, {
      ...turn.handlers,
      onCompaction: (c) => void seen.push(`${c.id} ${c.status} after "${turn.turn.join('')}"`),
    });
    expect(seen).toEqual(['c1 in_progress after "before. "', 'c1 completed after "before. "']);
    expect(turn.turn.join('')).toBe('before. after.');
  });

  it('takes one the agent starts between turns as no turn, and answers a message sent during it', async () => {
    const { session } = rig();
    const seen: string[] = [];
    let said = '';
    session.setFollowUpSink?.({
      handlers: () => ({
        ...collector().handlers,
        onText: (d) => void (said += d),
        onCompaction: (c) => void seen.push(`between turns: ${c.id} ${c.status}`),
      }),
      close: () => {},
    });
    await session.runTurn({ prompt: 'GOES_IDLE', sessionToken: 'tok' }, collector().handlers);
    await until(() => seen.length > 0);
    // Not work in flight: nothing reads as running, and /stop has nothing to stop.
    expect(session.backgroundActive?.()).toBe(false);
    expect(session.stopBackground?.()).toBe(false);

    const turn = collector();
    await session.runTurn({ prompt: 'BEHIND_COMPACTION', sessionToken: 'tok' }, {
      ...turn.handlers,
      onCompaction: (c) => void seen.push(`in the turn: ${c.id} ${c.status}`),
    });
    expect(turn.turn.join('')).toBe('here is your answer');
    expect(seen).toEqual(['between turns: idle-1 in_progress', 'in the turn: idle-1 completed']);
    expect(said).toBe('');
  });

  it('calls one off when the agent goes away in the middle, and only then', async () => {
    const seen: string[] = [];
    const sink = { handlers: () => ({ ...collector().handlers, onCompaction: (c: { status: string }) => void seen.push(c.status) }), close: () => {} };
    const { session } = rig();
    session.setFollowUpSink?.(sink);
    await session.runTurn({ prompt: 'GOES_IDLE', sessionToken: 'tok' }, collector().handlers);
    await until(() => seen.length > 0);
    session.dispose();
    expect(seen).toEqual(['in_progress', 'cancelled']);

    const { session: other } = rig();
    await other.runTurn({ prompt: 'COMPACTS', sessionToken: 'tok' }, sink.handlers());
    other.dispose();
    expect(seen.slice(2)).toEqual(['in_progress', 'completed']);
  });

  it('does not repeat one replayed from the history by session/load', async () => {
    const { session } = rig({ resumeFrom: 'compacted-1' });
    const sink = sinkSpy();
    sink.install(session);
    const seen: string[] = [];
    await session.runTurn({ prompt: 'an ordinary question', sessionToken: 'tok' }, {
      ...collector().handlers,
      onCompaction: (c) => void seen.push(c.id),
    });
    await until(() => sink.text.join('') === BACKGROUND_REPORT);
    expect(seen).toEqual([]);
  });
});

describe('a subagent on the board of background work', () => {
  it('is not one that session/load replays: it would run there for good', async () => {
    const { session } = rig({ resumeFrom: 'subagents-1' });
    await session.runTurn({ prompt: 'SUBAGENT_LEFT', sessionToken: 'tok' }, collector().handlers);
    expect(session.backgroundTasks?.()?.tasks.map((t) => t.id)).toEqual(['sa1']);
  });

  it('runs until its process is gone, and is stopped with it', async () => {
    const { session } = rig();
    await session.runTurn({ prompt: 'SUBAGENT_LEFT', sessionToken: 'tok' }, collector().handlers);
    expect(session.backgroundTasks?.()).toMatchObject({ tasks: [{ id: 'sa1', kind: 'agent', name: 'slow one', holds: true }], settled: [] });
    session.dispose();
    expect(session.backgroundTasks?.()).toMatchObject({ tasks: [], settled: [{ id: 'sa1', state: 'stopped' }] });
  });
});

/**
 * claude-agent-acp #1145: a prompt folded into a cycle Claude Code started on its own is answered
 * but never settled, so `session/prompt` does not return. Before the workaround the watchdog failed
 * such a turn ten minutes after its answer had arrived — and the answer's last segment, which in
 * `once` mode is only sent when the turn ends, went down with it (see turn-failure.test.ts).
 *
 * TIMEOUT is chosen so the fold is decided at half of it (see FOLDED_PROMPT_GRACE_MS): every
 * "ended in time" assertion below is therefore also an assertion that the watchdog did not win.
 */
describe('a prompt folded into an autonomous cycle (claude-agent-acp #1145)', () => {
  const TIMEOUT = 600;

  it('ends the turn once that cycle has gone quiet, instead of failing it as hung', async () => {
    const { session } = rig({ turnTimeoutMs: TIMEOUT });
    const turn = collector();
    await session.runTurn({ prompt: 'FOLD_ME', sessionToken: 'tok' }, turn.handlers);

    expect(turn.turn.join('')).toBe('the bridge is reachable; checking the backend. the bridge is online');
  });

  it('still ends the turn when the cycle sends nothing after it but thinking', async () => {
    // Thinking is not the prompt's own output: it must not call off the wait the way text or a
    // tool does, or the turn sits until the watchdog fails it as hung — the bug this watch fixed.
    const { session } = rig({ turnTimeoutMs: TIMEOUT });
    const turn = collector();
    await session.runTurn({ prompt: 'FOLD_ME THINK_AFTER', sessionToken: 'tok' }, turn.handlers);

    expect(turn.turn.join('')).toBe('the bridge is reachable; checking the backend. the bridge is online');
  });

  it("does not let that prompt's late stop end the next turn", async () => {
    const { session } = rig({ turnTimeoutMs: TIMEOUT });
    const sink = sinkSpy();
    sink.install(session);
    await session.runTurn({ prompt: 'FOLD_ME', sessionToken: 'tok' }, collector().handlers);

    // The adapter settles the stale prompt the moment the next one arrives, ahead of that prompt's
    // output. A turn that took any `stop` as its own would end right there and leave its reply to
    // be posted as a "background update".
    const next = collector();
    await session.runTurn({ prompt: 'NEXT_PROMPT', sessionToken: 'tok' }, next.handlers);

    const whole = Array.from({ length: 400 }, (_, i) => `part${i} `).join('');
    expect(next.turn.join('')).toBe(whole);
    expect(sink.text).toEqual([]);
  });

  it('waits for a prompt that was only queued behind the cycle', async () => {
    const time = manualClock();
    const { session, go } = rig({ turnTimeoutMs: TIMEOUT, clock: time.clock });
    const sink = sinkSpy();
    sink.install(session);
    const turn = collector();
    const pending = session.runTurn({ prompt: 'QUEUED_BEHIND', sessionToken: 'tok' }, turn.handlers);

    await until(() => time.armedNow(TIMEOUT / 2));
    time.advance(TIMEOUT / 4);
    go(1);
    await pending;

    // Its own output cancelled the wait, and it ended on its own stop — all of it in the turn.
    expect(turn.turn.join('')).toBe('background check done. and here is your answer');
    expect(sink.text).toEqual([]);
  });

  it('does not take a turn held for a running subagent for a folded prompt', async () => {
    const { session } = rig({ turnTimeoutMs: TIMEOUT });
    const turn = collector();
    await session.runTurn({ prompt: 'FOLD_ME WITH_SUBAGENT', sessionToken: 'tok' }, turn.handlers);
    expect(turn.turn.join('')).toMatch(/the bridge is online\. The third report is in$/);
  });

  it('is not guessed at with an adapter that settles such a prompt itself, however late the reply begins', async () => {
    // Reproduced 2026-12-23 with 0.119.2: the reply began after the grace, so the turn had ended without
    // it and the answer came as a background update.
    for (const [claudeAdapter, inTurn] of [['0.119.2', true], ['0.81.2', false]] as const) {
      const time = manualClock();
      const { session, go } = rig({ turnTimeoutMs: 2000, clock: time.clock, claudeAdapter });
      const turn = collector();
      const pending = session.runTurn({ prompt: 'QUEUED_BEHIND', sessionToken: 'tok' }, turn.handlers);

      await until(() => turn.turn.join('').includes('background check done. ') && (inTurn || time.armedNow(1000)));
      if (inTurn) expect(time.armedNow(1000)).toBe(false);
      time.advance(1300);
      go(1);
      await pending;
      expect(turn.turn.join('').includes('and here is your answer')).toBe(inTurn);
      session.dispose();
    }
  });

  it('is settled by the adapter from 0.97.0 on, as far as its name and version say', () => {
    const claude = (version?: string): Parameters<typeof settlesFoldedPrompts>[0] => ({ name: '@agentclientprotocol/claude-agent-acp', version });
    expect(['0.97.0', '0.119.2', '1.0.0'].map((v) => settlesFoldedPrompts(claude(v)))).toEqual([true, true, true]);
    expect(['0.81.2', '0.96.9', '', 'next'].map((v) => settlesFoldedPrompts(claude(v)))).toEqual([false, false, false, false]);
    expect([undefined, null, claude(), { name: 'other', version: '9.9.9' }].map(settlesFoldedPrompts)).toEqual([false, false, false, false]);
  });

  it('leaves a turn with a tool still open to the watchdog', async () => {
    // A cycle that claims to be over while a tool it opened never reported back is not something
    // to guess about: the turn keeps its old outcome rather than ending on a maybe.
    const { session } = rig({ turnTimeoutMs: 200 });
    await expect(
      session.runTurn({ prompt: 'FOLD_ME TOOL_OPEN', sessionToken: 'tok' }, collector().handlers)
    ).rejects.toThrow(/sent no update/);
  });
});

describe('autonomousResultOrigin', () => {
  const usage = (meta?: Record<string, unknown>, cost = true): SessionUpdate =>
    ({
      sessionUpdate: 'usage_update',
      used: 1,
      size: 2,
      ...(cost ? { cost: { amount: 0.01, currency: 'USD' } } : {}),
      ...(meta ? { _meta: meta } : {}),
    }) as SessionUpdate;

  it('names a cycle the harness started on its own', () => {
    expect(autonomousResultOrigin(usage({ '_claude/origin': { kind: 'task-notification' } }))).toBe(
      'task-notification'
    );
    expect(autonomousResultOrigin(usage({ '_claude/origin': { kind: 'peer' } }))).toBe('peer');
  });

  it('says nothing about a prompt’s own cycle, or about anything that is not a result', () => {
    // The user's own origins, as the adapter classifies them — these settle the prompt normally.
    expect(autonomousResultOrigin(usage({ '_claude/origin': { kind: 'human' } }))).toBeUndefined();
    expect(autonomousResultOrigin(usage({ '_claude/origin': { kind: 'channel' } }))).toBeUndefined();
    expect(autonomousResultOrigin(usage())).toBeUndefined();
    // A mid-stream snapshot carries no cost, whatever else it says.
    expect(
      autonomousResultOrigin(usage({ '_claude/origin': { kind: 'task-notification' } }, false))
    ).toBeUndefined();
    expect(autonomousResultOrigin(usage({ '_claude/origin': 'task-notification' }))).toBeUndefined();
  });

  it('reads the field the installed claude-agent-acp actually sends (contract)', () => {
    // Hyrum's Law guard for a private extension: if the adapter stops forwarding the result's
    // origin, folded prompts silently fall back to the ten-minute watchdog. Fail here instead.
    const dist = adapterSource('v1/acp-agent.js');
    const send = dist.indexOf('_meta: { "_claude/origin": message.origin }');
    expect(send).toBeGreaterThan(0);
    // ...and it is the result-tied usage_update that carries it, cost and all.
    const before = dist.slice(Math.max(0, send - 600), send);
    expect(before).toContain('sessionUpdate: "usage_update"');
    expect(before).toContain('cost: {');
  });
});
