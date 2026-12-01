import { describe, expect, it, vi } from 'vitest';
import type { SessionUpdate } from '@agentclientprotocol/sdk';
import type { PlanStep } from '../types.js';
import type { AgentStreamHandlers } from './agent.js';
import { MAX_PLAN_STEPS, PLAN_STEP_CHARS, planSteps, trackVisibleOutput, translateUpdate, type TurnState } from './agent-acp-translate.js';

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
