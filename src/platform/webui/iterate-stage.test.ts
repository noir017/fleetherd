import { describe, expect, it } from 'vitest';
import type { IteratePanelRow } from '../workbench.js';
import { iterateStanding } from './iterate-stage.js';

/** The line under the name of an iteration's topic, for a command of the person's that failed. */
const line = (note: string): string => {
  const row = { status: 'paused', pause: { why: 'after', at: 1, note }, asks: [], project: { dir: '/p', branch: 'main' }, waiting: 0 } as unknown as IteratePanelRow;
  return iterateStanding({ id: 'abc123', row } as never, { stage: 'idle' }, 'en').line!.replace(/^The iteration has paused: the command that runs once work is in did not go through\. /, '');
};

describe('the line for a command that did not go through', () => {
  it('has how it ended and the end of what it printed, not the beginning', () => {
    expect(line('exit 9')).toBe('exit 9');
    expect(line(`exit 9\n${'connecting\n'.repeat(300)}no route to the server\n`)).toBe('exit 9: no route to the server');
    expect(line('(stopped after 30 minutes)\nstep 2 of 3')).toBe('(stopped after 30 minutes): step 2 of 3');
    expect(line('The gateway went away while it ran, so nobody knows.')).toBe('The gateway went away while it ran, so nobody knows.');
  });

  it('stays one short line, whatever was printed', () => {
    const long = line(`exit 9\n${'a'.repeat(3_000)} no route`);
    expect([long.length, long.startsWith('exit 9: …aaa'), long.endsWith('aaa no route')]).toEqual([120, true, true]);
    const both = line(`It was not started: ${'x'.repeat(500)}\n${'y'.repeat(500)}z`);
    expect([both.length, both.endsWith('yyz')]).toEqual([120, true]);
  });
});
