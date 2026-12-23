import { describe, expect, it } from 'vitest';
import type { BackgroundTask } from '../../../../../../types.js';
import { standing, type SubagentCard } from './markup.js';

const card = (mark?: 'ok' | 'err'): SubagentCard => ({ name: 'probe', body: '', tools: 0, dur: mark ? '12.0s' : '', ...(mark ? { mark } : {}) });
const task = (state: BackgroundTask['state'], endedAt?: number): BackgroundTask => ({
  id: 'a1', kind: 'agent', name: 'probe', state, startedAt: 0, lastAt: 1_000, stoppable: false, hasOutput: false, holds: true,
  ...(endedAt !== undefined ? { endedAt } : {}),
});
const says = (...args: Parameters<typeof standing>): string => {
  const { st, dur } = standing(...args);
  return `${st} ${dur}`.trim();
};

describe('what a subagent is doing', () => {
  it('runs only while the topic lists it at work, whatever its card or its message says', () => {
    for (const c of [card(), card('ok'), card('err')]) {
      expect(says(c, undefined, task('running'), true)).toBe('run');
      expect(says(c, { state: 'completed', ms: 5_000 }, task('paused'), true)).toBe('run');
      expect(says(c, undefined, undefined, true)).not.toBe('run');
    }
  });

  it('takes how it ended from its task, then its message, then its card', () => {
    expect(says(card('ok'), { state: 'completed', ms: 5_000 }, task('stopped', 65_000), true)).toBe('stop 1m 05s');
    expect(says(card('ok'), { state: 'failed', ms: 5_000 }, undefined, true)).toBe('err 5s');
    expect(says(card('ok'), undefined, undefined, true)).toBe('ok 12.0s');
  });

  it('was interrupted when nothing says how it ended, and is not judged before the topic has told', () => {
    expect(says(card(), undefined, undefined, true)).toBe('stop');
    expect(says(card(), undefined, undefined, false)).toBe('unknown');
  });
});
