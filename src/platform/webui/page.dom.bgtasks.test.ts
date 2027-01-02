import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { face, message, open, opens, sync, tick, webMessageHtml, within, type Harness } from './page.dom.test-helpers.js';

/**
 * The harness's background tasks (claude's AIR asyncTasks — background commands, monitors,
 * workflows) in the bar above the status line, beside the subagents (subagent-tray.ts), and the
 * sidebar's `monitoring` dot. Driven through the `bgtasks` state the room pushes (room.ts
 * setBackgroundTasks) and the two routes the bar posts to.
 */
describe('webui page: background tasks', () => {
  const T = 'a1b2c3d4';
  const NOW = Date.now();
  // The page's clock stands still at NOW, or a slow machine reads `1m 10s` where a test says 1m 05s.
  beforeEach(() => void vi.setSystemTime(NOW));
  afterEach(() => void vi.useRealTimers());

  const task = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({
    id,
    kind: 'command',
    name: id,
    state: 'running',
    startedAt: NOW - 65_000,
    lastAt: NOW,
    stoppable: true,
    hasOutput: true,
    holds: false,
    ...over,
  });
  const TASKS = {
    tasks: [
      task('b1', { description: 'sleep 40 && echo done', holds: true, totalTokens: 1500 }),
      task('m1', { kind: 'monitor', description: 'watch the log', hasOutput: false }),
    ],
    settled: [task('s1', { description: 'npm run build', state: 'completed', endedAt: NOW - 1_000, stoppable: false })],
  };

  const tray = (h: Harness): HTMLElement => h.el('subagents');
  const head = (h: Harness): HTMLElement | null => tray(h).querySelector<HTMLElement>('.sat-h');
  const rows = (h: Harness): string[] => Array.from(tray(h).querySelectorAll('.sat-list .sa-h .sa-n')).map(face);

  it('counts what is running, folded, and opens to a row each with its kind, time, tokens and Stop', async () => {
    const h = await open();
    await h.emit(sync(T, [message('w1', '<p>hi</p>')], [T], { bgtasks: TASKS }));
    await tick();
    expect(tray(h).hidden).toBe(false);
    expect(face(head(h))).toBe('2 running, 3 in all[chevronDown]');

    await h.click('#subagents .sat-h');
    expect(rows(h)).toEqual(['sleep 40 && echo done', 'watch the log', 'npm run build']);
    const b1 = tray(h).querySelector('[data-sat-k="t:b1"]');
    expect(face(b1?.querySelector('.sa-h'))).toBe('sleep 40 && echo donebackground command · Waiting1m 05s');
    expect(b1?.querySelector('.sa-i')?.getAttribute('aria-label')).toBe('Running');
    expect(face(tray(h).querySelector('[data-sat-k="t:m1"] .sa-h'))).toBe('watch the logmonitor1m 05s');
    // Only a live task the harness can stop gets the button; an ended one says how it ended.
    expect(Array.from(tray(h).querySelectorAll('[data-bt-stop]')).map((b) => b.getAttribute('data-bt-stop'))).toEqual(['b1', 'm1']);
    expect(face(tray(h).querySelector('[data-sat-k="t:s1"] .sa-h'))).toBe('[check]npm run buildbackground command1m 04s');
  });

  it('stops one with the topic and its id, nothing else', async () => {
    const h = await open({ replies: { 'api/tasks/stop': { ok: true, stopped: true } } });
    await h.emit(sync(T, [], [T], { bgtasks: TASKS }));
    await h.click('#subagents .sat-h');
    await h.click('#subagents [data-bt-stop="m1"]');
    await tick();
    expect(h.calls.filter((c) => c.path === 'api/tasks/stop').map((c) => c.body)).toEqual([{ topic: T, task: 'm1' }]);
  });

  it('reads the end of the output when a row is opened, and again on request', async () => {
    const h = await open({ replies: { 'api/tasks/output': { ok: true, text: 'line1\ndone\n', truncated: true, bytes: 90_000 } } });
    await h.emit(sync(T, [], [T], { bgtasks: TASKS }));
    await h.click('#subagents .sat-h');
    await h.click('#subagents [data-sat="t:b1"]');
    await tick();
    await tick();
    expect(h.calls.filter((c) => c.path === 'api/tasks/output').map((c) => c.body)).toEqual([{ topic: T, task: 'b1' }]);
    expect(face(tray(h).querySelector('[data-sat-k="t:b1"] .sa-f'))).toBe('1.5k tokens');
    expect(tray(h).querySelector('[data-sat-k="t:b1"] .bt-pre')?.textContent).toBe('line1\ndone\n');
    expect(face(tray(h).querySelector('[data-sat-k="t:b1"] .bt-note'))).toBe('Showing the last 32 KB.');

    await h.click('#subagents [data-bt-reload="b1"]');
    await tick();
    expect(h.calls.filter((c) => c.path === 'api/tasks/output')).toHaveLength(2);

    // A task that named no file says so, and asks nothing.
    await h.click('#subagents [data-sat="t:m1"]');
    await tick();
    expect(face(tray(h).querySelector('[data-sat-k="t:m1"] .bt-note'))).toBe('No output file for this one.');
    expect(h.calls.filter((c) => c.path === 'api/tasks/output')).toHaveLength(2);
  });

  it('follows the state the room pushes: one that ends is counted out, all ended folds to a count', async () => {
    const h = await open();
    await h.emit(sync(T, [], [T], { bgtasks: TASKS }));
    await h.emit({ t: 'bgtasks', tasks: { tasks: [TASKS.tasks[1]], settled: [task('b1', { state: 'stopped', stoppable: false }), ...TASKS.settled] } });
    await tick();
    expect(face(head(h))).toBe('1 running, 3 in all[chevronDown]');
    await h.emit({ t: 'bgtasks', tasks: { tasks: [], settled: TASKS.settled } });
    await tick();
    expect(face(head(h))).toBe('[activity]1 background item · ended[chevronDown]');
  });

  it("merges a task into the subagent row its call started (by toolCallId), as one row", async () => {
    const h = await open();
    const card = { ...message('m1', webMessageHtml('subagent', '↳ back end\n💻 Bash: "go test"')), kind: 'subagent', series: 'toolu_A', at: NOW };
    // The bar's clock is the page's: a task an agent call started a minute ago reads as such.
    await h.emit(sync(T, [card], [T], { bgtasks: { tasks: [task('a1', { kind: 'agent', toolCallId: 'toolu_A', totalTokens: 2000 })], settled: [] } }));
    await h.click('#subagents .sat-h');
    expect(tray(h).querySelectorAll('.sat-list > .sa')).toHaveLength(1);
    const row = tray(h).querySelector('[data-sat-k="1:m1"]');
    expect(face(row?.querySelector('.sa-h'))).toBe('back endBash1m 05s');
    expect(row?.querySelector('[data-bt-stop="a1"]')).not.toBeNull();
    expect(face(head(h))).toBe('1 subagent running[chevronDown]');
    await h.click('#subagents [data-sat="1:m1"]');
    expect(face(row?.querySelector('.sa-f'))).toBe('1 tool · 2.0k tokens');
  });

  it("says an ended subagent's time once, and counts one with no card yet as a subagent", async () => {
    const h = await open();
    const card = { ...message('m1', webMessageHtml('subagent', '↳ back end ✓ 12.0s\n💻 Bash: "go test" ✓ 1.0s')), kind: 'subagent', series: 'toolu_A', at: NOW };
    const agent = (id: string, over: Record<string, unknown>) => task(id, { kind: 'agent', stoppable: false, hasOutput: false, holds: true, ...over });
    await h.emit(
      sync(T, [card], [T], {
        bgtasks: { tasks: [agent('a2', { name: 'front end' })], settled: [agent('a1', { toolCallId: 'toolu_A', state: 'completed', endedAt: NOW })] },
      })
    );
    expect(face(head(h))).toBe('1 subagent running, 2 in all[chevronDown]');
    await h.click('#subagents .sat-h');
    expect(face(tray(h).querySelector('[data-sat-k="1:m1"] .sa-h'))).toBe('[check]back end1m 05s');
    expect(face(tray(h).querySelector('[data-sat-k="t:a2"] .sa-h'))).toBe('front endsubagent1m 05s');
  });

  it('counts a resumed subagent as running beside ended tasks, with no tool count it does not know', async () => {
    const h = await open();
    const card = (src: string, id: string): Record<string, unknown> => ({ ...message(id, webMessageHtml('subagent', src)), kind: 'subagent', series: 'agent-1', at: NOW });
    const ended = { tasks: [], settled: TASKS.settled };
    const again = { ...ended, tasks: [task('agent-1', { kind: 'agent', toolCallId: 'agent-1', stoppable: false, hasOutput: false })] };
    await h.emit(sync(T, [card('↳ second round', 'm1')], [T], { bgtasks: again }));
    await tick();
    expect(face(head(h))).toBe('1 running, 2 in all[chevronDown]');
    expect(face(h.doc.querySelector('#log .sa-line .steps-sum'))).toBe('Started subagent second round[chevronRight]');

    await h.emit(sync(T, [card('↳ probe ✓ 12.0s', 'm1')], [T], { bgtasks: ended }));
    await tick();
    expect(face(head(h))).toBe('[activity]2 background items · all ended[chevronDown]');
    expect(face(h.doc.querySelector('#log .sa-line .steps-sum'))).toBe('Started subagent probe[chevronRight]');
  });

  it('draws a scheduled run as one row with its limit, a Stop, and where its output will go', async () => {
    const run = task('schedule:a1', {
      kind: 'scheduled',
      name: 'nightly build',
      limitMs: 3_600_000,
      hasOutput: false,
      summary: '#a1 · box · make release',
    });
    const h = await open({ replies: { 'api/tasks/stop': { ok: true, stopped: true } } });
    await h.emit(sync(T, [], [T], { bgtasks: { tasks: [run], settled: [] } }));
    await tick();
    expect(face(head(h))).toBe('1 running[chevronDown]');
    await h.click('#subagents .sat-h');
    const row = tray(h).querySelector('[data-sat-k="t:schedule:a1"]');
    expect(face(row?.querySelector('.sa-n'))).toBe('nightly build');
    expect(face(row?.querySelector('.sa-w'))).toBe('scheduled task');
    expect(face(row?.querySelector('.sa-m'))).toBe('1m 05s / 1h 00m');

    await h.click('#subagents [data-sat="t:schedule:a1"]');
    await tick();
    expect(face(row?.querySelector('.bt-sum'))).toBe('#a1 · box · make release');
    expect(face(row?.querySelector('.bt-note'))).toBe('Its output is posted in this conversation when it ends.');
    expect(h.calls.filter((c) => c.path === 'api/tasks/output')).toHaveLength(0);

    await h.click('#subagents [data-bt-stop="schedule:a1"]');
    await tick();
    expect(h.calls.filter((c) => c.path === 'api/tasks/stop').map((c) => c.body)).toEqual([{ topic: T, task: 'schedule:a1' }]);

    // Ended, it says what became of the output, and no longer counts toward its limit.
    await h.emit({ t: 'bgtasks', tasks: { tasks: [], settled: [{ ...run, state: 'stopped', endedAt: NOW, stoppable: false }] } });
    await tick();
    const ended = tray(h).querySelector('[data-sat-k="t:schedule:a1"]');
    expect(face(ended?.querySelector('.bt-note'))).toBe('Stopped before it ended; nothing was posted.');
    expect(face(ended?.querySelector('.sa-h'))).toBe('[stop]nightly buildStopped1m 05s');
    await h.emit({ t: 'bgtasks', tasks: { tasks: [], settled: [{ ...run, state: 'completed', endedAt: NOW, stoppable: false }] } });
    await tick();
    expect(face(tray(h).querySelector('[data-sat-k="t:schedule:a1"] .bt-note'))).toBe('Its output was posted in this conversation.');
  });

  it('marks a topic whose agent has background work and no turn with a pulse and how many', async () => {
    const h = await open();
    const topics = [
      { id: T, title: 'Topic a', lastAt: 1000, running: false, stage: 'monitoring', bg: 2, live: true },
      { id: 'b2c3d4e5', title: 'Topic b', lastAt: 999, running: false, stage: 'idle', live: true },
    ];
    await h.emit(sync(T, [], [T, 'b2c3d4e5'], { topics }));
    await tick();
    const dot = h.doc.querySelector(`[data-t="${T}"] .topic-dot, [data-topic="${T}"] .topic-dot, [data-id="${T}"] .topic-dot`);
    expect(dot?.classList.contains('monitoring')).toBe(true);
    expect(face(dot)).toBe('[activity]2');
    expect(dot?.getAttribute('title')).toBe('2 background tasks running');
    const other = Array.from(h.doc.querySelectorAll('.topic-dot')).find((d) => d !== dot && d.closest('[data-t="b2c3d4e5"], [data-topic="b2c3d4e5"], [data-id="b2c3d4e5"]'));
    expect(other?.classList.contains('monitoring')).toBe(false);
  });

  it('marks the topic that opened a sub-agent as running while that sub-agent waits on background work', async () => {
    // 2026-12-21: a sub-agent put an hour of training in the background; its own row pulsed, and the
    // conversation that handed it the job sat in the list as idle.
    const h = await open();
    const K = 'c9d8e7f6';
    const topics = [
      { id: T, title: 'Topic a', lastAt: 1000, running: false, stage: 'idle', live: true },
      { id: K, title: 'Training', lastAt: 999, running: false, stage: 'monitoring', bg: 1, live: true, parent: T },
    ];
    await h.emit(sync(T, [], [T, K], { topics }));
    await tick();
    const dotOf = (id: string) => h.doc.querySelector(`[data-t="${id}"] .topic-dot, [data-topic="${id}"] .topic-dot, [data-id="${id}"] .topic-dot`);
    expect(dotOf(T)?.classList.contains('running')).toBe(true);
  });

  it("shows each topic's own tasks across a switch that resumes from cache, with no sync to repaint it", async () => {
    // A resumed topic with no background tasks gets no `bgtasks` event (room.ts deliverResume), so
    // the bar must be right from the switch itself, not from whatever the server sends next.
    const U = 'b2c3d4e5';
    const h = await open();
    const emitId = async (ev: Record<string, unknown>, id: string): Promise<void> => {
      await within('a stream to deliver to', 1000, () => h.streams.some((s) => !s.closed));
      h.live().onmessage?.({ data: JSON.stringify(ev), lastEventId: id });
      await tick();
    };
    await emitId(sync(T, [message('m1', '<p>in A</p>')], [T, U], { tv: 7 }), `${T}.1.5`);
    expect(tray(h).hidden).toBe(true);

    await h.click(`[data-topic="${U}"]`);
    await opens(h, `api/events?t=${U}`);
    await emitId(sync(U, [message('m2', '<p>in B</p>')], [T, U], { tv: 7, bgtasks: TASKS }), `${U}.1.2`);
    expect(face(head(h))).toBe('2 running, 3 in all[chevronDown]');

    await h.click(`[data-topic="${T}"]`);
    await tick();
    expect(h.live().url).toContain(`last=${T}.1.5`);
    expect(tray(h).hidden).toBe(true);

    await h.click(`[data-topic="${U}"]`);
    await tick();
    expect(h.live().url).toContain(`last=${U}.1.2`);
    expect(tray(h).hidden).toBe(false);
    expect(face(head(h))).toBe('2 running, 3 in all[chevronDown]');
  });
});
