import { describe, expect, it, vi } from 'vitest';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import type { AgentGoal, PlanStep } from '../types.js';
import type { AgentStreamHandlers } from './agent.js';
import { MAX_PLAN_STEPS, PLAN_STEP_CHARS, isRenderableUpdate, isReplayHeld, planSteps, trackVisibleOutput, translateUpdate, type TurnState } from './agent-acp-translate.js';

const sink = (): AgentStreamHandlers =>
  ({ onText: () => {}, onToolStart: () => {}, onImage: () => {} }) as unknown as AgentStreamHandlers;

describe('trackVisibleOutput', () => {
  it('calls onFirst once, at the first output that counts', () => {
    const onFirst = vi.fn();
    const out = trackVisibleOutput(sink(), onFirst);
    out.handlers.onText('  \n');
    expect(onFirst).not.toHaveBeenCalled();
    expect(out.sawOutput()).toBe(false);
    out.handlers.onText('hi');
    out.handlers.onToolStart({} as Parameters<AgentStreamHandlers['onToolStart']>[0]);
    out.handlers.onText('more');
    expect(onFirst).toHaveBeenCalledTimes(1);
    expect(out.sawOutput()).toBe(true);
  });

  it('counts a tool bubble or an image as the first output too', () => {
    const tool = vi.fn();
    trackVisibleOutput(sink(), tool).handlers.onToolStart({} as Parameters<AgentStreamHandlers['onToolStart']>[0]);
    expect(tool).toHaveBeenCalledTimes(1);
    const image = vi.fn();
    trackVisibleOutput(sink(), image).handlers.onImage?.({} as Parameters<NonNullable<AgentStreamHandlers['onImage']>>[0]);
    expect(image).toHaveBeenCalledTimes(1);
  });
});

describe('plan updates', () => {
  function turn(): { st: TurnState; plans: PlanStep[][] } {
    const plans: PlanStep[][] = [];
    const handlers = { ...sink(), onSegmentBreak: () => {}, onToolFinish: () => {}, onPlan: (p: PlanStep[]) => plans.push(p) };
    return { st: { handlers, lastSegment: 'none', toolLedger: new Map(), toolIndexSeq: 0 }, plans };
  }
  // claude-agent-acp 0.81.0 planEntries (dist/tools.js): the in-progress todo under its activeForm, priority always medium.
  const plan = (_meta?: Record<string, unknown>): SessionUpdate => ({
    sessionUpdate: 'plan',
    entries: [
      { content: 'Read the code', status: 'completed', priority: 'medium' },
      { content: 'Writing the fix', status: 'in_progress', priority: 'medium' },
      { content: 'Run the tests', status: 'pending', priority: 'medium' },
    ],
    ...(_meta ? { _meta } : {}),
  });

  it('hands the main agent’s list on, whole, and an empty one as a clear', () => {
    const { st, plans } = turn();
    translateUpdate(plan(), st);
    translateUpdate({ sessionUpdate: 'plan', entries: [] }, st);
    expect(plans).toEqual([
      [
        { content: 'Read the code', status: 'completed' },
        { content: 'Writing the fix', status: 'in_progress' },
        { content: 'Run the tests', status: 'pending' },
      ],
      [],
    ]);
  });

  it('keeps a subagent’s list out, however it is attributed', () => {
    const { st, plans } = turn();
    translateUpdate(plan({ claudeCode: { parentToolUseId: 'toolu_agent' } }), st);
    translateUpdate(plan({ 'fleetherd/subagent': { name: 'probe' } }), st);
    translateUpdate(plan({ 'fleetherd/subagent': {} }), st);
    expect(plans).toEqual([]);
  });

  it('bounds the list and each step, and reads an unknown status as pending', () => {
    const many = Array.from({ length: MAX_PLAN_STEPS + 5 }, (_, i) => ({ content: `step ${i}`, status: 'pending' }));
    expect(planSteps(many)).toHaveLength(MAX_PLAN_STEPS);
    const [long] = planSteps([{ content: `${'x'.repeat(PLAN_STEP_CHARS + 10)}\nmore`, status: 'deleted' }]);
    expect(long?.content).toHaveLength(PLAN_STEP_CHARS);
    expect(long?.content.endsWith('…')).toBe(true);
    expect(long?.status).toBe('pending');
    expect(planSteps([{ content: '  ', status: 'pending' }, { status: 'pending' }, null])).toEqual([]);
  });
});

/** A TurnState whose handlers write each call down; `thoughts` gives it an onThought, as the web UI's render has. */
function recording(thoughts: boolean): { st: TurnState; calls: string[]; goals: Array<AgentGoal | null> } {
  const calls: string[] = [];
  const goals: Array<AgentGoal | null> = [];
  const handlers: AgentStreamHandlers = {
    onText: (d) => void calls.push(`text:${d}`),
    onToolStart: (e) => void calls.push(`tool:${e.name}`),
    onToolFinish: () => {},
    onSegmentBreak: () => void calls.push('break'),
    onGoal: (g) => void goals.push(g),
    ...(thoughts ? { onThought: (d: string) => void calls.push(`thought:${d}`) } : {}),
  };
  return { st: { handlers, lastSegment: 'none', toolLedger: new Map(), toolIndexSeq: 0, subagents: new Map() }, calls, goals };
}

const feed = (st: TurnState, u: unknown): void => translateUpdate(u as SessionUpdate, st);
const text = (t: string) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } });
const thought = (t: string, meta?: unknown) => ({
  sessionUpdate: 'agent_thought_chunk',
  content: { type: 'text', text: t },
  ...(meta ? { _meta: meta } : {}),
});

describe('agent_thought_chunk', () => {
  const TURN = [text('Looking.'), thought('Which file? '), thought('The store.'), text('Found it.')];

  it('goes to onThought, between the text around it, where the render shows thoughts', () => {
    const { st, calls } = recording(true);
    for (const u of TURN) feed(st, u);
    expect(calls).toEqual(['text:Looking.', 'break', 'thought:Which file? ', 'thought:The store.', 'break', 'text:Found it.']);
  });

  it('changes nothing at all where it does not — not even where the reply breaks', () => {
    const withThoughts = recording(false);
    for (const u of TURN) feed(withThoughts.st, u);
    const without = recording(false);
    for (const u of TURN.filter((u) => u.sessionUpdate !== 'agent_thought_chunk')) feed(without.st, u);
    expect(withThoughts.calls).toEqual(without.calls);
    expect(withThoughts.calls).toEqual(['text:Looking.', 'text:Found it.']);
  });

  it("leaves out a subagent's thinking, as its text is", () => {
    const { st, calls } = recording(true);
    feed(st, thought('mine'));
    feed(st, thought('theirs', { claudeCode: { parentToolUseId: 'toolu_1' } }));
    expect(calls).toEqual(['thought:mine']);
  });

  it('is held back from a session/load replay like text, but is not renderable output', () => {
    expect(isReplayHeld(thought('x') as SessionUpdate)).toBe(true);
    expect(isRenderableUpdate(thought('x') as SessionUpdate)).toBe(false);
  });
});

describe('a goal in session_info_update', () => {
  it('is handed on as reported, cleared as null, and nothing is said for an update without one', () => {
    const { st, goals } = recording(false);
    feed(st, { sessionUpdate: 'session_info_update', _meta: { goal: { objective: 'ship it', status: 'active', controlMethod: '_session/goal' } } });
    feed(st, { sessionUpdate: 'session_info_update', title: 'a title' });
    feed(st, { sessionUpdate: 'session_info_update', _meta: { goal: null } });
    expect(goals).toEqual([{ objective: 'ship it', status: 'active' }, null]);
  });
});
