import { describe, expect, it } from 'vitest';
import {
  BackgroundTaskBoard,
  holdsWork,
  isSleepTimer,
  MAX_SETTLED_TASKS,
  taskKindOf,
  type AsyncTaskEvent,
} from './background-tasks.js';

const spawned = (id: string, over: Partial<Extract<AsyncTaskEvent, { kind: 'spawned' }>> = {}): AsyncTaskEvent => ({
  kind: 'spawned',
  id,
  name: `task ${id}`,
  taskType: 'shell',
  description: `task ${id}`,
  canStop: true,
  ...over,
});

describe('taskKindOf', () => {
  it('reads the adapter friendly types and the SDK raw ones', () => {
    expect(taskKindOf('shell')).toBe('command');
    expect(taskKindOf('local_bash')).toBe('command');
    expect(taskKindOf('workflow')).toBe('workflow');
    expect(taskKindOf('monitor')).toBe('monitor');
    expect(taskKindOf('mcp')).toBe('monitor');
    expect(taskKindOf('remote_agent')).toBe('agent');
    expect(taskKindOf('in_process_teammate')).toBe('agent');
    expect(taskKindOf('task')).toBe('unknown');
    expect(taskKindOf('dream')).toBe('unknown');
  });
});

describe('isSleepTimer (T3 Code ClaudeAdapterV2.test.ts cases)', () => {
  const cases: ReadonlyArray<readonly [string, boolean]> = [
    ['sleep 1740; date', true],
    ['sleep $((29 * 60)); date', true],
    ['sleep "60" && date', true],
    ["sleep '60'; date", true],
    ['sleep "$((29 * 60))"; date', true],
    ['sleep "${DELAY:-60}"; date', true],
    ['sleep 5m && echo "Time to check the build"', true],
    ['sleep .5m; date', true],
    ["sleep '.5m'; date", true],
    ['sleep 60 && echo "Timer finished; check build"', true],
    ['sleep 1m 30s && printf done', true],
    ['sleep 1m 30s && npm run dev', false],
    ['sleep infinity', false],
    ['sleep 5 && npm run dev', false],
    ['sleep 60; echo "$(npm run dev)"', false],
  ];
  it.each(cases)('%s → %s', (command, timer) => {
    expect(isSleepTimer(command)).toBe(timer);
  });

  it('is not a timer without a command, or when it pipes, backgrounds or substitutes', () => {
    expect(isSleepTimer(undefined)).toBe(false);
    expect(isSleepTimer('npm run dev')).toBe(false);
    expect(isSleepTimer('sleep 40 && echo done')).toBe(true);
    expect(isSleepTimer('sleep 5 | cat')).toBe(false);
    expect(isSleepTimer('sleep 5 & npm start')).toBe(false);
    expect(isSleepTimer('sleep 5; echo `rm -rf x`')).toBe(false);
    expect(isSleepTimer('sleep 5; echo "unterminated')).toBe(false);
  });
});

describe('holdsWork (T3 Code backgroundWorkHoldsCompletion)', () => {
  it('holds for a subagent, a workflow or an unnamed kind; not for a command or a monitor', () => {
    expect(holdsWork('agent', undefined)).toBe(true);
    expect(holdsWork('workflow', undefined)).toBe(true);
    expect(holdsWork('unknown', undefined)).toBe(true);
    expect(holdsWork('monitor', 'tail -f log')).toBe(false);
    expect(holdsWork('command', 'npm run dev')).toBe(false);
  });

  it('holds for a command that is only a sleep timer', () => {
    expect(holdsWork('command', 'sleep 40 && echo done')).toBe(true);
  });
});

describe('BackgroundTaskBoard', () => {
  it('follows a task from spawn through progress to its end, then keeps it apart', () => {
    const b = new BackgroundTaskBoard();
    expect(b.apply(spawned('t1', { outputFilePath: '/tmp/t1.output', toolCallId: 'toolu_1' }), 1_000)).toBe(true);
    expect(b.running()).toBe(1);
    expect(b.view().tasks[0]).toMatchObject({ id: 't1', kind: 'command', state: 'running', startedAt: 1_000, stoppable: true, hasOutput: true, toolCallId: 'toolu_1' });

    b.apply({ kind: 'progress', id: 't1', totalTokens: 1234, toolUses: 3, summary: 'half way' }, 2_000);
    expect(b.view().tasks[0]).toMatchObject({ totalTokens: 1234, toolUses: 3, summary: 'half way', lastAt: 2_000 });

    b.apply({ kind: 'state', id: 't1', state: 'completed', summary: 'done' }, 3_000);
    expect(b.running()).toBe(0);
    const v = b.view();
    expect(v.tasks).toEqual([]);
    expect(v.settled[0]).toMatchObject({ id: 't1', state: 'completed', endedAt: 3_000, summary: 'done', stoppable: false, holds: false });
    // The output stays readable after the task ended.
    expect(b.outputPathOf('t1')).toBe('/tmp/t1.output');
  });

  it('survives a gateway restart as data: live tasks stay live, ended ones stay apart', () => {
    const b = new BackgroundTaskBoard();
    b.apply(spawned('t1', { outputFilePath: '/tmp/t1.output' }), 1_000);
    b.apply(spawned('t2'), 1_100);
    b.apply({ kind: 'state', id: 't2', state: 'completed' }, 2_000);
    const next = new BackgroundTaskBoard();
    next.restore(JSON.parse(JSON.stringify(b.snapshot())) as ReturnType<BackgroundTaskBoard['snapshot']>);
    expect(next.view()).toEqual(b.view());
    expect(next.outputPathOf('t1')).toBe('/tmp/t1.output');
    // And it goes on from there: the task the agent finishes after the restart ends here.
    expect(next.apply({ kind: 'state', id: 't1', state: 'completed' }, 3_000)).toBe(true);
    expect(next.running()).toBe(0);
  });

  it('never hands the output path out in a view', () => {
    const b = new BackgroundTaskBoard();
    b.apply(spawned('t1', { outputFilePath: '/secret/path.output' }), 0);
    expect(JSON.stringify(b.view())).not.toContain('/secret/path.output');
  });

  it('keeps a task across any number of events with no turn: only its own end removes it', () => {
    const b = new BackgroundTaskBoard();
    b.apply(spawned('t1'), 0);
    for (let i = 1; i < 50; i++) b.apply({ kind: 'progress', id: 't1', summary: `beat ${i}` }, i);
    expect(b.running()).toBe(1);
  });

  it('runs a subagent again under its id, and nothing else', () => {
    const b = new BackgroundTaskBoard();
    b.apply(spawned('a1', { taskType: 'agent' }), 0);
    b.apply(spawned('t1'), 0);
    expect(b.agents()).toBe(1);
    for (const id of ['a1', 't1']) b.apply({ kind: 'state', id, state: 'failed' }, 5);
    expect([b.agents(), b.running()]).toEqual([0, 0]);

    expect(b.apply(spawned('a1', { taskType: 'agent' }), 9)).toBe(true);
    expect(b.apply(spawned('t1'), 9)).toBe(false);
    expect(b.view().tasks).toMatchObject([{ id: 'a1', kind: 'agent', state: 'running', startedAt: 9, holds: true }]);
    expect(b.view().settled.map((t) => t.id)).toEqual(['t1']);
  });

  it('takes the adapter correcting a best-effort stopped into the real end', () => {
    const b = new BackgroundTaskBoard();
    b.apply(spawned('t1'), 0);
    b.apply({ kind: 'state', id: 't1', state: 'stopped' }, 1);
    b.apply({ kind: 'state', id: 't1', state: 'completed' }, 2);
    expect(b.view().settled[0]?.state).toBe('completed');
  });

  it('ignores events for tasks it never heard spawn, and a second spawn of one it has', () => {
    const b = new BackgroundTaskBoard();
    expect(b.apply({ kind: 'progress', id: 'x' }, 0)).toBe(false);
    expect(b.apply({ kind: 'state', id: 'x', state: 'completed' }, 0)).toBe(false);
    b.apply(spawned('t1'), 0);
    expect(b.apply(spawned('t1', { name: 'again' }), 1)).toBe(false);
    expect(b.view().tasks[0]?.name).toBe('task t1');
  });

  it('decides holding from the command the caller knew, not the Bash description', () => {
    const b = new BackgroundTaskBoard();
    b.apply(spawned('timer', { description: 'Wait before the next check' }), 0, 'sleep 1740; date');
    b.apply(spawned('server', { description: 'Start the dev server' }), 0, 'npm run dev');
    b.apply(spawned('wf', { taskType: 'workflow' }), 0);
    b.apply(spawned('mon', { taskType: 'monitor' }), 0);
    expect(b.holding()).toBe(2);
    expect(b.running()).toBe(4);
    const holds = Object.fromEntries(b.view().tasks.map((t) => [t.id, t.holds]));
    expect(holds).toEqual({ timer: true, server: false, wf: true, mon: false });
  });

  it('learns the command from a later event, when the call that started it was named late', () => {
    // As 0.81.0 does for a task it first announces from its level of running tasks: no toolCallId at
    // spawn, then a progress carrying it — which is when the caller can look the command up.
    const b = new BackgroundTaskBoard();
    b.apply(spawned('timer', { description: 'Sleep 40 seconds then print done' }), 0);
    expect(b.holding()).toBe(0);
    b.apply({ kind: 'progress', id: 'timer', toolCallId: 'toolu_1' }, 1, 'sleep 40 && echo done');
    expect(b.holding()).toBe(1);
    expect(b.view().tasks[0]?.holds).toBe(true);
  });

  it('says how an ended task ended', () => {
    const b = new BackgroundTaskBoard();
    b.apply(spawned('a'), 0);
    expect(b.endedAs('a')).toBeUndefined();
    b.apply({ kind: 'state', id: 'a', state: 'stopped' }, 1);
    expect(b.endedAs('a')).toBe('stopped');
  });

  it('offers a stop only for a live task the harness said it can stop', () => {
    const b = new BackgroundTaskBoard();
    b.apply(spawned('a', { canStop: false }), 0);
    b.apply(spawned('b'), 0);
    expect(b.isStoppable('a')).toBe(false);
    expect(b.isStoppable('b')).toBe(true);
    b.apply({ kind: 'state', id: 'b', state: 'failed' }, 1);
    expect(b.isStoppable('b')).toBe(false);
    expect(b.isStoppable('nope')).toBe(false);
  });

  it('ends every live task as stopped when the child goes', () => {
    const b = new BackgroundTaskBoard();
    b.apply(spawned('a'), 0);
    b.apply(spawned('b'), 0);
    expect(b.endAll(5)).toBe(true);
    expect(b.running()).toBe(0);
    expect(b.view().settled.map((t) => [t.id, t.state])).toEqual([
      ['b', 'stopped'],
      ['a', 'stopped'],
    ]);
    expect(b.endAll(6)).toBe(false);
  });

  it('keeps only the last few that ended, newest first', () => {
    const b = new BackgroundTaskBoard();
    for (let i = 0; i < MAX_SETTLED_TASKS + 5; i++) {
      b.apply(spawned(`t${i}`), i);
      b.apply({ kind: 'state', id: `t${i}`, state: 'completed' }, i);
    }
    const settled = b.view().settled;
    expect(settled).toHaveLength(MAX_SETTLED_TASKS);
    expect(settled[0]?.id).toBe(`t${MAX_SETTLED_TASKS + 4}`);
  });

  it('keeps a turn the agent runs by itself out of every view and count, and says while it lasts', () => {
    const board = new BackgroundTaskBoard();
    const turn = 'autonomous-turn-1';
    expect(board.inOwnTurn()).toBe(false);
    expect(
      board.apply({ kind: 'spawned', id: turn, name: 'Claude is working', taskType: 'turn', description: 'A task ended.', canStop: true }, 1)
    ).toBe(false);
    expect(board.apply({ kind: 'progress', id: turn, description: 'A wakeup fired.' }, 2)).toBe(false);
    expect([board.inOwnTurn(), board.running(), board.holding(), board.isLive(turn), board.isStoppable(turn)]).toEqual([true, 0, 0, false, false]);
    expect(board.view()).toEqual({ tasks: [], settled: [] });

    // Over a gateway restart, where its end is the next process's to hear.
    const next = new BackgroundTaskBoard();
    next.restore(JSON.parse(JSON.stringify(board.snapshot())) as ReturnType<BackgroundTaskBoard['snapshot']>);
    expect(next.inOwnTurn()).toBe(true);
    expect(next.apply({ kind: 'state', id: turn, state: 'completed' }, 3)).toBe(false);
    expect(next.inOwnTurn()).toBe(false);
    expect(next.reportsOwnTurns()).toBe(true);
    expect(next.view()).toEqual({ tasks: [], settled: [] });

    // Gone with the child, too, and the next one may be of a version that never says so.
    expect(board.endAll(4)).toBe(false);
    expect([board.inOwnTurn(), board.reportsOwnTurns()]).toEqual([false, false]);
  });

  it('keeps a turn of its own and a subagent apart, whatever the order they start and end in', () => {
    const board = new BackgroundTaskBoard();
    const turn = { kind: 'spawned', id: 'autonomous-turn-1', name: 'Claude is working', taskType: 'turn', description: '', canStop: true } as const;
    const end = (id: string): boolean => board.apply({ kind: 'state', id, state: 'completed' }, 1);
    const now = (): unknown[] => [board.inOwnTurn(), board.agents(), board.view().settled.map((t) => t.id)];
    for (let round = 0; round < 2; round++) {
      board.apply(turn, 0);
      board.apply(spawned('a1', { taskType: 'agent' }), 0);
      expect(now()).toEqual([true, 1, []]);
      end('a1');
      expect(now()).toEqual([true, 0, ['a1']]);
      board.apply(spawned('a1', { taskType: 'agent' }), 0);
      end(turn.id);
      expect(now()).toEqual([false, 1, []]);
      end('a1');
    }
  });

  it('ends one that a gateway of 3.105.0 or before had filed as a task, and hands over', () => {
    const board = new BackgroundTaskBoard();
    const old = new BackgroundTaskBoard();
    old.apply(spawned('autonomous-turn-1', { taskType: 'something else' }), 0);
    const { live, ended } = old.snapshot();
    board.restore({ live, ended });
    expect([board.inOwnTurn(), board.running()]).toEqual([false, 1]);
    board.apply({ kind: 'state', id: 'autonomous-turn-1', state: 'completed' }, 1);
    expect([board.inOwnTurn(), board.running()]).toEqual([false, 0]);
  });

  it('names the live tasks nobody has heard from for a while', () => {
    const b = new BackgroundTaskBoard();
    b.apply(spawned('quiet'), 0);
    b.apply(spawned('chatty'), 0);
    b.apply({ kind: 'progress', id: 'chatty', summary: 'still here' }, 9_000);
    expect(b.quietFor(10_000, 5_000).map((t) => t.id)).toEqual(['quiet']);
  });
});
