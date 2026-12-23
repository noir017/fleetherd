import { describe, expect, it } from 'vitest';
import type { SessionUpdate, Stream } from '@agentclientprotocol/sdk';
import { endAllRuns, NativeSubagentRelay, readSubagentStamp, relayNativeSubagents, type SubagentRun } from './acp-native-subagents.js';
import { isReplayHeld, translateUpdate, type TurnState } from './agent-acp-translate.js';
import type { ToolEvent } from '../types.js';
import { BackgroundTaskBoard, type AsyncTaskEvent } from '../core/background-tasks.js';

type Message = Stream['readable'] extends ReadableStream<infer M> ? M : never;

const ROOT = '73f8eb14-3abd-45fc-9525-4972ba0d7e8a';
const SHORT = 'acf11286f4288b701';
const LONG = 'a399f4b9c568bb801';
const SHORT_CALL = 'toolu_011shSuBoc94fURetpQ3F9Lj';
const LONG_CALL = 'toolu_01137oiVhGKRhqDQTexA6HCg';

const note = (sessionId: string, update: Record<string, unknown>): Message => ({
  jsonrpc: '2.0',
  method: 'session/update',
  params: { sessionId, update },
});

/**
 * CONTRACT: what claude-agent-acp 0.81.0 sent a client declaring `nativeSubagentSessions`, for a
 * main agent that put two subagents in the background (project-scripts/fleetherd-subagent-end/
 * probe.mjs, 2026-11-28; long fields shortened, nothing renamed). If the adapter changes these
 * shapes, this is where it shows.
 */
const RECORDED: Message[] = [
  note(ROOT, { sessionUpdate: 'subagent_spawned', subagentSessionId: SHORT, name: 'short one', task: 'Run `sleep 3`…', capabilities: {} }),
  note(ROOT, {
    sessionUpdate: 'tool_call_update',
    toolCallId: SHORT_CALL,
    _meta: { claudeCode: { toolName: 'Agent', toolResponse: { isAsync: true, status: 'async_launched', agentId: SHORT } } },
  }),
  note(ROOT, { sessionUpdate: 'subagent_spawned', subagentSessionId: LONG, name: 'long one', task: 'Run `sleep 40`…', capabilities: {} }),
  note(SHORT, {
    sessionUpdate: 'tool_call',
    toolCallId: 'toolu_short_bash',
    status: 'pending',
    kind: 'execute',
    title: 'sleep 3; echo short-ok',
    rawInput: { command: 'sleep 3; echo short-ok', description: 'Run sleep' },
    _meta: { claudeCode: { toolName: 'Bash', parentToolUseId: SHORT_CALL } },
  }),
  note(LONG, {
    sessionUpdate: 'tool_call',
    toolCallId: 'toolu_long_bash',
    status: 'pending',
    kind: 'execute',
    title: 'sleep 40; echo long-ok',
    rawInput: { command: 'sleep 40; echo long-ok', description: 'Run sleep' },
    _meta: { claudeCode: { toolName: 'Bash', parentToolUseId: LONG_CALL } },
  }),
  note(ROOT, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'launched' } }),
  note(SHORT, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'toolu_short_bash',
    status: 'completed',
    _meta: { claudeCode: { toolName: 'Bash', parentToolUseId: SHORT_CALL } },
  }),
  note(SHORT, {
    sessionUpdate: 'agent_message_chunk',
    content: { type: 'text', text: 'short-ok' },
    _meta: { claudeCode: { parentToolUseId: SHORT_CALL } },
  }),
  note(ROOT, { sessionUpdate: 'subagent_state_update', subagentSessionId: SHORT, state: 'completed' }),
  note(LONG, {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'toolu_long_bash',
    status: 'failed',
    _meta: { claudeCode: { toolName: 'Bash', parentToolUseId: LONG_CALL } },
  }),
  note(ROOT, { sessionUpdate: 'subagent_state_update', subagentSessionId: LONG, state: 'failed' }),
];

function relayAll(msgs: readonly Message[]): Message[] {
  const relay = new NativeSubagentRelay();
  return msgs.flatMap((m) => relay.inbound(m) ?? []);
}

/** What the relayed updates tell the session's board, in order. */
const tasksIn = (msgs: readonly Message[], relay = new NativeSubagentRelay()): unknown[] =>
  msgs.flatMap((m) => {
    const passed = relay.inbound(m);
    return (passed && readSubagentStamp(updateOf(passed)._meta)?.task) ?? [];
  });

const sessionOf = (m: Message): unknown => ('method' in m ? (m.params as { sessionId?: unknown }).sessionId : undefined);
const updateOf = (m: Message): Record<string, unknown> => (m as { params: { update: Record<string, unknown> } }).params.update;

describe('NativeSubagentRelay', () => {
  it('puts everything back on the conversation’s own session, and drops what the SDK cannot read', () => {
    const out = relayAll(RECORDED);
    expect(out.map(sessionOf).every((s) => s === ROOT)).toBe(true);
    expect(out.map((m) => updateOf(m).sessionUpdate)).toEqual([
      'session_info_update',
      'tool_call_update',
      'session_info_update',
      'tool_call',
      'tool_call',
      'agent_message_chunk',
      'tool_call_update',
      'agent_message_chunk',
      'session_info_update',
      'tool_call_update',
      'session_info_update',
    ]);
  });

  it('keeps the attribution a subagent’s update carried, and stamps its name beside it', () => {
    const bash = relayAll(RECORDED).find((m) => updateOf(m).toolCallId === 'toolu_short_bash');
    const meta = updateOf(bash!)._meta as Record<string, unknown>;
    expect(meta.claudeCode).toEqual({ toolName: 'Bash', parentToolUseId: SHORT_CALL });
    expect(readSubagentStamp(meta)).toMatchObject({ name: 'short one' });
  });

  it('turns each subagent’s end into a record naming the call that started it', () => {
    const ends = relayAll(RECORDED)
      .map((m) => readSubagentStamp(updateOf(m)._meta)?.ended)
      .filter(Boolean);
    expect(ends).toEqual([
      { parent: SHORT_CALL, state: 'completed' },
      { parent: LONG_CALL, state: 'failed' },
    ]);
  });

  it('names no card in the end of a subagent that never ran a tool', () => {
    const out = relayAll([
      note(ROOT, { sessionUpdate: 'subagent_spawned', subagentSessionId: SHORT, name: 'quiet', capabilities: {} }),
      note(ROOT, { sessionUpdate: 'subagent_state_update', subagentSessionId: SHORT, state: 'completed' }),
    ]);
    expect(out.map((m) => readSubagentStamp(updateOf(m)._meta)?.ended)).toEqual([undefined, undefined]);
  });

  it('tells the board of each subagent: its start, the call that started it, and its end', () => {
    // Each later update of one at work says so again (below); here, only what is new.
    const seen = new Set<string>();
    const news = tasksIn(RECORDED).filter((ev) => {
      const { kind, id } = ev as AsyncTaskEvent;
      return !seen.has(`${kind} ${id}`) && seen.add(`${kind} ${id}`);
    });
    expect(news).toEqual([
      { kind: 'spawned', id: SHORT, name: 'short one', taskType: 'agent', description: 'short one', canStop: false },
      { kind: 'spawned', id: LONG, name: 'long one', taskType: 'agent', description: 'long one', canStop: false },
      { kind: 'progress', id: SHORT, toolCallId: SHORT_CALL },
      { kind: 'progress', id: LONG, toolCallId: LONG_CALL },
      { kind: 'state', id: SHORT, state: 'completed' },
      { kind: 'state', id: LONG, state: 'failed' },
    ]);
    const endedAs = (state: string) => tasksIn([note(ROOT, { sessionUpdate: 'subagent_state_update', subagentSessionId: SHORT, state })]);
    // Ends it heard no start of, too: another process may have.
    expect(endedAs('cancelled')).toEqual([{ kind: 'state', id: SHORT, state: 'stopped' }]);
    expect(endedAs('disconnected')).toEqual([{ kind: 'state', id: SHORT, state: 'stopped' }]);
    expect(endedAs('some new word')).toEqual([]);
  });

  it('follows a subagent’s own subagent up to the conversation', () => {
    const nested = 'nested-session';
    const out = relayAll([
      note(ROOT, { sessionUpdate: 'subagent_spawned', subagentSessionId: SHORT, name: 'outer', capabilities: {} }),
      note(SHORT, { sessionUpdate: 'subagent_spawned', subagentSessionId: nested, name: 'inner', capabilities: {} }),
      note(nested, {
        sessionUpdate: 'tool_call',
        toolCallId: 't1',
        kind: 'read',
        rawInput: { file_path: 'a.ts' },
        _meta: { claudeCode: { parentToolUseId: 'inner-call' } },
      }),
      note(SHORT, { sessionUpdate: 'subagent_state_update', subagentSessionId: nested, state: 'cancelled' }),
    ]);
    expect(out.map(sessionOf)).toEqual([ROOT, ROOT, ROOT, ROOT]);
    expect(readSubagentStamp(updateOf(out[2]!)._meta)).toMatchObject({ name: 'inner' });
    expect(readSubagentStamp(updateOf(out[3]!)._meta)?.ended).toEqual({ parent: 'inner-call', state: 'cancelled' });
  });

  it('answers a subagent’s permission request as the conversation’s', () => {
    const relay = new NativeSubagentRelay();
    relay.inbound(note(ROOT, { sessionUpdate: 'subagent_spawned', subagentSessionId: SHORT, name: 'x', capabilities: {} }));
    const ask: Message = { jsonrpc: '2.0', id: 7, method: 'session/request_permission', params: { sessionId: SHORT, options: [] } };
    expect(relay.inbound(ask)).toEqual({ ...ask, params: { sessionId: ROOT, options: [] } });
  });

  it('passes everything else through untouched', () => {
    const relay = new NativeSubagentRelay();
    const plain = note(ROOT, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } });
    const reply: Message = { jsonrpc: '2.0', id: 1, result: { sessionId: ROOT } };
    expect(relay.inbound(plain)).toBe(plain);
    expect(relay.inbound(reply)).toBe(reply);
  });
});

describe('relayNativeSubagents', () => {
  it('rewrites the stream a connection reads, leaving what it writes alone', async () => {
    const source = new ReadableStream<Message>({
      start(c) {
        for (const m of RECORDED.slice(0, 4)) c.enqueue(m);
        c.close();
      },
    });
    const writable = new WritableStream<Message>();
    const relayed = relayNativeSubagents({ readable: source, writable });
    expect(relayed.writable).toBe(writable);
    const got: Message[] = [];
    for await (const m of relayed.readable as unknown as AsyncIterable<Message>) got.push(m);
    expect(got.map((m) => updateOf(m).sessionUpdate)).toEqual([
      'session_info_update',
      'tool_call_update',
      'session_info_update',
      'tool_call',
    ]);
  });
});

/** The relay's output, as the translator reads it: names on the cards, and each card's own end. */
describe('native subagent sessions, through the translator', () => {
  function run(): { starts: ToolEvent[]; ends: Array<[string, boolean]>; text: string[] } {
    const starts: ToolEvent[] = [];
    const ends: Array<[string, boolean]> = [];
    const text: string[] = [];
    const st: TurnState = {
      handlers: {
        onText: (d) => text.push(d),
        onToolStart: (e) => starts.push(e),
        onToolFinish: () => {},
        onSegmentBreak: () => {},
        onSubagentEnd: (parent, ok) => ends.push([parent, ok]),
      },
      lastSegment: 'none',
      toolLedger: new Map(),
      toolIndexSeq: 0,
      subagents: new Map(),
    };
    for (const m of relayAll(RECORDED)) translateUpdate(updateOf(m) as unknown as SessionUpdate, st);
    return { starts, ends, text };
  }

  it('names each subagent’s tools though the call that started it never arrived', () => {
    expect(run().starts.map((e) => [e.parent, e.agent, e.inputPreview])).toEqual([
      [SHORT_CALL, 'short one', 'sleep 3; echo short-ok'],
      [LONG_CALL, 'long one', 'sleep 40; echo long-ok'],
    ]);
  });

  it('ends each subagent when it ends, not when the turn does', () => {
    expect(run().ends).toEqual([
      [SHORT_CALL, true],
      [LONG_CALL, false],
    ]);
  });

  it('keeps a subagent’s own words out of the reply', () => {
    expect(run().text).toEqual(['launched']);
  });
});

/**
 * A subagent resumed after it ended (SendMessage to its agent id, in a later turn). claude-agent-acp
 * starts a new generation of the same task, `<task>:generation:N`, and the resumed run's own updates
 * keep the FIRST run's call as `parentToolUseId` — 0.81.0 looks them up under the first run, finds it
 * ended and drops them ("ignoring late update for terminal subagent"). So the call that started the
 * subagent is what stays the same, and it is the card's key (SendOptions.series).
 * project-scripts/fleetherd-subagent-resume/probe.mjs, 2026-11-28.
 */
describe('a subagent resumed after it ended', () => {
  const AGENT = 'ac080fcf96e30cae5';
  const CALL = 'toolu_011jAArTU2WkCBUh1wYyigXz';
  const GEN2 = `${AGENT}:generation:2`;
  const bash = (sid: string, id: string, command: string, status?: string): Message =>
    note(sid, {
      sessionUpdate: status ? 'tool_call_update' : 'tool_call',
      toolCallId: id,
      ...(status ? { status } : { status: 'pending', kind: 'execute', title: command, rawInput: { command } }),
      _meta: { claudeCode: { toolName: 'Bash', parentToolUseId: CALL } },
    });
  const FIRST_RUN: Message[] = [
    note(ROOT, { sessionUpdate: 'subagent_spawned', subagentSessionId: AGENT, name: 'resume probe', capabilities: {} }),
    bash(AGENT, 'toolu_first', 'sleep 3; echo first-ok'),
    bash(AGENT, 'toolu_first', '', 'completed'),
    note(ROOT, { sessionUpdate: 'subagent_state_update', subagentSessionId: AGENT, state: 'completed' }),
    note(ROOT, {
      sessionUpdate: 'tool_call',
      toolCallId: 'toolu_send',
      status: 'pending',
      kind: 'other',
      title: 'SendMessage',
      _meta: { claudeCode: { toolName: 'SendMessage' } },
    }),
  ];
  /**
   * CONTRACT: the resumed run with its tools dropped: 0.81.0 announced and ended it at once, 0.119.2
   * announces it as it starts (2026-12-23), in the process that first ran the subagent.
   */
  const RESUMED_TOOLLESS: Message[] = [
    note(ROOT, { sessionUpdate: 'subagent_spawned', subagentSessionId: GEN2, name: 'resume probe', capabilities: {} }),
    note(ROOT, { sessionUpdate: 'subagent_state_update', subagentSessionId: GEN2, state: 'completed' }),
  ];
  /** The resumed run with its tools: before 3.48.0, and from 0.119.2 after a `session/load`. */
  const RESUMED_WITH_TOOLS: Message[] = [
    note(ROOT, { sessionUpdate: 'subagent_spawned', subagentSessionId: GEN2, name: 'resume probe', capabilities: {} }),
    bash(GEN2, 'toolu_second', 'sleep 3; echo second-ok'),
    bash(GEN2, 'toolu_second', '', 'completed'),
    note(ROOT, { sessionUpdate: 'subagent_state_update', subagentSessionId: GEN2, state: 'completed' }),
  ];

  function translate(
    msgs: readonly Message[],
    relay = new NativeSubagentRelay()
  ): { starts: ToolEvent[]; ends: Array<[string, boolean]>; resumes: string[] } {
    const starts: ToolEvent[] = [];
    const ends: Array<[string, boolean]> = [];
    const resumes: string[] = [];
    const st: TurnState = {
      handlers: {
        onText: () => {},
        onToolStart: (e) => starts.push(e),
        onToolFinish: () => {},
        onSegmentBreak: () => {},
        onSubagentEnd: (parent, ok) => ends.push([parent, ok]),
        onSubagentResume: (parent, name) => resumes.push(`${parent} ${name}`),
      },
      lastSegment: 'none',
      toolLedger: new Map(),
      toolIndexSeq: 0,
      subagents: new Map(),
    };
    for (const m of msgs.flatMap((x) => relay.inbound(x) ?? [])) translateUpdate(updateOf(m) as unknown as SessionUpdate, st);
    return { starts, ends, resumes };
  }

  it('is running again from its announcement to its end, on its first card, with none of its tools sent', () => {
    const { starts, ends, resumes } = translate([...FIRST_RUN, ...RESUMED_TOOLLESS]);
    expect(starts.filter((e) => e.parent).map((e) => [e.parent, e.agent])).toEqual([[CALL, 'resume probe']]);
    expect(resumes).toEqual([`${CALL} resume probe`]);
    expect(ends).toEqual([
      [CALL, true],
      [CALL, true],
    ]);
  });

  it('is left to its first tool when this gateway never saw it run: its card’s key is that call, not its own id', () => {
    const { starts, ends, resumes } = translate(RESUMED_WITH_TOOLS);
    expect(resumes).toEqual([]);
    expect(starts.map((e) => [e.parent, e.agent])).toEqual([[CALL, 'resume probe']]);
    expect(ends).toEqual([[CALL, true]]);
  });

  it('is said once by an adapter that both announces the run and names it in the result (0.81.2)', () => {
    const result = note(ROOT, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'toolu_send',
      _meta: { claudeCode: { toolName: 'SendMessage', toolResponse: { success: true, resumedAgentId: AGENT } } },
    });
    const [announced, end] = RESUMED_TOOLLESS;
    const [cards, tasks] = [new NativeSubagentRelay(), new NativeSubagentRelay()];
    const board = new BackgroundTaskBoard();
    /** Each change of the board, as the states its one entry goes through. */
    const states = (msgs: readonly Message[]): unknown[] =>
      tasksIn(msgs, tasks).flatMap((ev) => {
        const changed = board.apply(ev as AsyncTaskEvent, 0);
        const all = [...board.view().tasks, ...board.view().settled];
        expect(all).toHaveLength(1);
        return changed ? [`${all[0]!.state} ${all[0]!.toolCallId}`] : [];
      });
    const once = { resumes: [`${CALL} resume probe`], ends: [[CALL, true]] };
    translate(FIRST_RUN, cards);
    states(FIRST_RUN);
    // In whichever order: 0.119.2 leaves the result out, and it may come after the end.
    for (const run of [[announced!, result, end!], [result, announced!, end!], [announced!, end!, result], [announced!, end!]]) {
      expect(translate(run, cards)).toMatchObject(once);
      expect(states(run)).toEqual([`running ${CALL}`, `completed ${CALL}`]);
      expect(board.agents()).toBe(0);
    }
  });

  it('keeps what else the second word of it says: the call of the subagent that sent the message', () => {
    const relay = new NativeSubagentRelay();
    translate([...FIRST_RUN, note(ROOT, { sessionUpdate: 'subagent_spawned', subagentSessionId: SHORT, name: 'sender' }), RESUMED_TOOLLESS[0]!], relay);
    const passed = relay.inbound(
      note(SHORT, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'toolu_send',
        _meta: { claudeCode: { toolName: 'SendMessage', parentToolUseId: SHORT_CALL, toolResponse: { resumedAgentId: AGENT } } },
      })
    );
    expect(readSubagentStamp(updateOf(passed!)._meta)).toEqual({ name: 'sender', task: { kind: 'progress', id: SHORT, toolCallId: SHORT_CALL } });
  });

  it('is said again when the process it last ran in died before its end', () => {
    const runs = new Map<string, SubagentRun>();
    translate([...FIRST_RUN, RESUMED_TOOLLESS[0]!], new NativeSubagentRelay(runs));
    endAllRuns(runs);
    expect([...runs.values()].every((run) => run.ended && !run.resumed)).toBe(true);
    expect(translate(RESUMED_TOOLLESS, new NativeSubagentRelay(runs))).toMatchObject({ resumes: [`${CALL} resume probe`], ends: [[CALL, true]] });
  });

  it('runs a third time on the same card, under the name it had if none is given', () => {
    const relay = new NativeSubagentRelay();
    translate([...FIRST_RUN, ...RESUMED_TOOLLESS], relay);
    const third = RESUMED_TOOLLESS.map(
      (m) => JSON.parse(JSON.stringify(m).replaceAll(GEN2, `${AGENT}:generation:3`).replace('"name":"resume probe",', '')) as Message
    );
    expect(JSON.stringify(third)).not.toContain('resume probe');
    expect(translate(third, relay)).toMatchObject({ resumes: [`${CALL} resume probe`], ends: [[CALL, true]] });
  });

  it('is not news when `session/load` replays it', () => {
    const relayed = relayAll([...FIRST_RUN, ...RESUMED_TOOLLESS]).map((m) => updateOf(m) as unknown as SessionUpdate);
    const told = relayed.filter((u) => {
      const stamp = readSubagentStamp(u._meta);
      return stamp?.ended !== undefined || stamp?.resumed !== undefined;
    });
    expect(told).toHaveLength(3);
    expect(told.every(isReplayHeld)).toBe(true);
  });

  it('keys the resumed run’s tools and its end by the call that first started it', () => {
    const { starts, ends } = translate([...FIRST_RUN, ...RESUMED_WITH_TOOLS]);
    expect(starts.filter((e) => e.parent).map((e) => [e.parent, e.agent, e.inputPreview])).toEqual([
      [CALL, 'resume probe', 'sleep 3; echo first-ok'],
      [CALL, 'resume probe', 'sleep 3; echo second-ok'],
    ]);
    expect(ends).toEqual([
      [CALL, true],
      [CALL, true],
    ]);
  });
});

/**
 * CONTRACT: the SendMessage that resumes a subagent and that run's end, as claude-agent-acp 0.81.0
 * sent them (project-scripts/fleetherd-resumed-subagent/probe.mjs, 2026-12-23; long fields
 * shortened). Nothing in between: the adapter drops the resumed run's own updates. The end's id is
 * `<agent>:generation:2` from the process that first ran it, and the bare agent id from a later one.
 */
describe('a resumed subagent, from its SendMessage to its end', () => {
  const AGENT = 'adbfe78d0514e01a4';
  const CALL = 'toolu_first_run';
  const SEND = 'toolu_01RjFZpewpRR9GGDnoGyU2ej';
  const send = (rest: Record<string, unknown>, response?: Record<string, unknown>): Message =>
    note(ROOT, {
      sessionUpdate: 'tool_call_update',
      toolCallId: SEND,
      ...rest,
      _meta: { claudeCode: { ...(response ? { toolResponse: response } : {}), toolName: 'SendMessage' } },
    });
  const RESUME: Message[] = [
    note(ROOT, {
      sessionUpdate: 'tool_call',
      toolCallId: SEND,
      name: 'SendMessage',
      rawInput: {},
      status: 'pending',
      title: 'SendMessage',
      kind: 'other',
      _meta: { claudeCode: { toolName: 'SendMessage' } },
    }),
    send({ rawInput: { to: AGENT, summary: 'second round', message: 'Run…' }, title: 'SendMessage', kind: 'other' }),
    send({}, { success: true, message: 'Resuming agent adbfe78', resumedAgentId: AGENT, revivedAgentId: AGENT }),
    send({ status: 'completed', rawOutput: [{ type: 'text', text: `{"success":true,"resumedAgentId":"${AGENT}"}` }] }),
  ];
  const end = (id: string): Message[] => [
    note(ROOT, { sessionUpdate: 'subagent_spawned', subagentSessionId: id, name: 'resume probe', task: 'Run…', capabilities: {} }),
    note(ROOT, { sessionUpdate: 'subagent_state_update', subagentSessionId: id, state: 'completed' }),
  ];
  const FIRST: Message[] = [
    note(ROOT, { sessionUpdate: 'subagent_spawned', subagentSessionId: AGENT, name: 'resume probe', capabilities: {} }),
    note(AGENT, {
      sessionUpdate: 'tool_call',
      toolCallId: 't1',
      kind: 'execute',
      rawInput: { command: 'echo first-ok' },
      _meta: { claudeCode: { toolName: 'Bash', parentToolUseId: CALL } },
    }),
    note(ROOT, { sessionUpdate: 'subagent_state_update', subagentSessionId: AGENT, state: 'failed' }),
  ];

  /** What the turn is told, in order. */
  function told(msgs: readonly Message[], relay = new NativeSubagentRelay()): unknown[] {
    const out: unknown[] = [];
    const st: TurnState = {
      handlers: {
        onText: () => {},
        onToolStart: () => {},
        onToolFinish: () => {},
        onSegmentBreak: () => {},
        onSubagentResume: (parent, name) => out.push(['resume', parent, name]),
        onSubagentEnd: (parent, ok, name) => out.push(['end', parent, ok, name]),
      },
      lastSegment: 'none',
      toolLedger: new Map(),
      toolIndexSeq: 0,
      subagents: new Map(),
    };
    for (const m of msgs) {
      const passed = relay.inbound(m);
      if (passed) translateUpdate(updateOf(passed) as unknown as SessionUpdate, st);
    }
    return out;
  }

  it('runs again on its first card, by its own name, and ends there', () => {
    expect(told([...FIRST, ...RESUME, ...end(`${AGENT}:generation:2`)])).toEqual([
      ['end', CALL, false, 'resume probe'],
      ['resume', CALL, 'resume probe'],
      ['end', CALL, true, 'resume probe'],
    ]);
  });

  it('is keyed by its agent id, and called what the message says, when another process first ran it', () => {
    const relay = new NativeSubagentRelay();
    expect(told([...RESUME, ...end(AGENT)], relay)).toEqual([
      ['resume', AGENT, 'second round'],
      ['end', AGENT, true, 'resume probe'],
    ]);
    // Once more: the same card, now by the name its last end gave.
    expect(told([...RESUME, ...end(`${AGENT}:generation:2`)], relay)).toEqual([
      ['resume', AGENT, 'resume probe'],
      ['end', AGENT, true, 'resume probe'],
    ]);
  });

  it('is one task to the board, whichever run it is on', () => {
    const board = new BackgroundTaskBoard();
    const seen = (msgs: readonly Message[], relay: NativeSubagentRelay): Array<[string, string | undefined]> => {
      for (const ev of tasksIn(msgs, relay)) board.apply(ev as AsyncTaskEvent, 0);
      const { tasks, settled } = board.view();
      return [...tasks, ...settled].map((t) => [t.state, t.toolCallId]);
    };
    const relay = new NativeSubagentRelay();
    expect(seen(FIRST, relay)).toEqual([['failed', CALL]]);
    expect(seen(RESUME, relay)).toEqual([['running', CALL]]);
    expect(seen(end(`${AGENT}:generation:2`), relay)).toEqual([['completed', CALL]]);
  });

  it('keeps its card when only the child process was replaced', () => {
    const runs = new Map<string, SubagentRun>();
    told(FIRST, new NativeSubagentRelay(runs));
    expect(told([...RESUME, ...end(AGENT)], new NativeSubagentRelay(runs))).toEqual([
      ['resume', CALL, 'resume probe'],
      ['end', CALL, true, 'resume probe'],
    ]);
  });

  it('is known by its card and its name to the next gateway process', () => {
    const before = new Map<string, SubagentRun>();
    told([...FIRST, ...RESUME], new NativeSubagentRelay(before));
    const handed = JSON.parse(JSON.stringify([...before])) as Array<[string, SubagentRun]>;
    expect(told(end(AGENT), new NativeSubagentRelay(new Map(handed)))).toEqual([['end', CALL, true, 'resume probe']]);
  });

  it('is on the board by its next tool when the board never heard it start, and off it once it ended', () => {
    const before = new Map<string, SubagentRun>();
    told(FIRST.slice(0, 2), new NativeSubagentRelay(before));
    const relay = new NativeSubagentRelay(new Map(JSON.parse(JSON.stringify([...before])) as Array<[string, SubagentRun]>));
    const board = new BackgroundTaskBoard();
    const hear = (msgs: readonly Message[]): boolean[] => tasksIn(msgs, relay).map((ev) => board.apply(ev as AsyncTaskEvent, 0));
    const tool = FIRST[1]!;
    expect(hear([tool])).toEqual([true]);
    expect(board.view().tasks).toMatchObject([{ id: AGENT, kind: 'agent', name: 'resume probe', toolCallId: CALL }]);
    // Every tool after that says it again, and changes nothing.
    expect(hear([tool, tool])).toEqual([false, false]);
    // One that straggles in after its end does not bring it back.
    hear([FIRST[2]!, tool]);
    expect(board.view()).toMatchObject({ tasks: [], settled: [{ id: AGENT, state: 'failed' }] });
  });

  it('says nothing for a message that resumed no one, or for a replayed one', () => {
    const queued = send({}, { success: true, message: `Message queued for delivery to ${AGENT} at its next tool round.` });
    const [open, input, , done] = RESUME;
    expect(told([open!, input!, queued, done!])).toEqual([]);
    expect(told([open!, input!, done!])).toEqual([]);
  });

  it('leaves the SendMessage row itself as it was', () => {
    const relay = new NativeSubagentRelay();
    const out = RESUME.flatMap((m) => relay.inbound(m) ?? []);
    expect(out).toHaveLength(RESUME.length);
    expect(updateOf(out[2]!)._meta).toMatchObject({ claudeCode: { toolName: 'SendMessage' } });
    expect(out[3]).toBe(RESUME[3]);
  });
});
