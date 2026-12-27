import { describe, expect, it } from 'vitest';
import { newIteration, type IterateRecord, type Iteration } from './iterate.js';
import { listFinishedSubagents, summarizeSubagents } from './iterate-subagents.js';

const NOW = 1_700_000_000_000;

function makeIteration(patch: Partial<Iteration> = {}): Iteration {
  const base = newIteration(
    {
      id: 'iter01',
      name: 'demo',
      project: { host: 'local', dir: '/repo', branch: 'main' },
      home: '/home/iter01',
      platform: 'web',
      direction: 'Improve tests.',
    },
    NOW,
  );
  return {
    ...base,
    status: 'running',
    topics: { main: { channel: 'main', thread: 't-main' } },
    ...patch,
  };
}

describe('iterate-subagents', () => {
  it('deduplicates shared pick topics, excludes main topic, counts distinct job topics separately, and skips jobs without topics', () => {
    const it = makeIteration({
      round: { n: 2, at: NOW + 1000, items: 4 },
      pick: {
        topic: { channel: 'main', thread: 't-pick-2' },
        turn: { role: 'pick', kind: 'opening', sent: true, nudges: 0 },
        jobs: [],
        fails: 0,
        gen: 1,
      },
      lines: [{ n: 3, phase: 'work', turn: { role: 'worker', kind: 'opening', sent: true, nudges: 0 }, fails: 0, gen: 2 }],
      entries: [
        // Job 3: doing, worker running, picked in shared t-pick-1, plus a prior reworked worker topic
        {
          n: 3,
          title: 'Active job',
          state: 'doing',
          source: 'main',
          at: NOW + 200,
          checks: 0,
          sentBack: 1,
          conflicts: 0,
          rechecks: 0,
          pickedIn: 't-pick-1',
          topics: { worker: { channel: 'main', thread: 't-work-3b' } },
          priorTopics: [{ id: 't-work-3a', role: 'worker', at: NOW + 500 }],
        },
        // Job 4: queued, never opened a worker/reviewer topic, picked in shared t-pick-1
        {
          n: 4,
          title: 'Queued job',
          state: 'queued',
          source: 'main',
          at: NOW + 210,
          checks: 0,
          sentBack: 0,
          conflicts: 0,
          rechecks: 0,
          pickedIn: 't-pick-1',
        },
        // Job 5: queued, added by person, never opened any topic
        {
          n: 5,
          title: 'Person job without topic',
          state: 'queued',
          source: 'person',
          at: NOW + 220,
          checks: 0,
          sentBack: 0,
          conflicts: 0,
          rechecks: 0,
        },
      ],
    });

    const records: IterateRecord[] = [
      {
        key: 'r1',
        at: NOW + 150,
        outcome: 'picked',
        title: '#1, #2, #3, #4',
        topics: { pick: 't-pick-1' },
      },
      {
        key: '1',
        at: NOW + 300,
        outcome: 'landed',
        title: 'First job',
        topics: { pick: 't-pick-1', worker: 't-work-1', reviewer: 't-rev-1' },
      },
      {
        key: '2',
        at: NOW + 400,
        outcome: 'skipped',
        title: 'Skipped before topic opened',
        topics: { pick: 't-pick-1' },
      },
    ];

    // Distinct sub-agent topics:
    // t-pick-2 (running), t-work-3b (running), t-work-3a (finished rework),
    // t-pick-1 (finished, shared across r1/#1/#2/#3/#4 -> counted once),
    // t-work-1 (finished), t-rev-1 (finished).
    // Main topic t-main excluded; job 2 and job 5 never opened job topics.
    const counts = summarizeSubagents(it, records);
    expect(counts).toEqual({ total: 6, running: 2, finished: 4 });

    const page = listFinishedSubagents(it, records);
    expect(page.total).toBe(4);
    expect(page.items.map((x) => x.id)).toEqual(['t-work-3a', 't-rev-1', 't-work-1', 't-pick-1']);
    expect(page.items[0]).toMatchObject({ id: 't-work-3a', role: 'worker', job: 3, title: 'Active job', finishedAt: NOW + 500 });
    expect(page.items[3]).toMatchObject({ id: 't-pick-1', role: 'pick', round: 1, title: '#1, #2, #3, #4', finishedAt: NOW + 150 });
  });

  it('excludes active, waiting, and running topics from finished list and respects live isRunning', () => {
    const it = makeIteration({
      entries: [
        {
          n: 10,
          title: 'Waiting job',
          state: 'waiting',
          shelf: 'waiting',
          source: 'person',
          at: NOW + 100,
          doneAt: NOW + 600,
          checks: 1,
          sentBack: 0,
          conflicts: 0,
          rechecks: 0,
          topics: {
            worker: { channel: 'main', thread: 't-wait-w' },
            reviewer: { channel: 'main', thread: 't-wait-r' },
          },
        },
      ],
    });
    const records: IterateRecord[] = [
      {
        key: '10',
        at: NOW + 600,
        outcome: 'waiting',
        title: 'Waiting job',
        topics: { worker: 't-wait-w', reviewer: 't-wait-r' },
      },
      {
        key: '9',
        at: NOW + 500,
        outcome: 'landed',
        title: 'Done job',
        topics: { worker: 't-done-w' },
      },
    ];

    // Even though record '10' is in records, job 10 is still in entries (waiting), so its topics are active, not finished.
    const counts = summarizeSubagents(it, records, { isRunning: (id) => id === 't-wait-w' });
    expect(counts).toEqual({ total: 3, running: 1, finished: 1 });
    expect(listFinishedSubagents(it, records).items.map((x) => x.id)).toEqual(['t-done-w']);
  });

  it('paginates large finished sets newest-first without omissions or duplicates', () => {
    const it = makeIteration();
    const records: IterateRecord[] = [];
    for (let i = 1; i <= 30; i++) {
      // Deliberately give pairs identical timestamps to test deterministic tie-breaking.
      const at = NOW + Math.floor(i / 2) * 1000;
      records.push({
        key: String(i),
        at,
        outcome: 'landed',
        title: `Job ${i}`,
        topics: { worker: `t-w-${String(i).padStart(2, '0')}`, reviewer: `t-r-${String(i).padStart(2, '0')}` },
      });
    }

    const all = listFinishedSubagents(it, records, { limit: 100 });
    expect(all.total).toBe(60);
    expect(all.items).toHaveLength(60);
    expect(all.hasMore).toBe(false);

    const collected: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    while (true) {
      const page = listFinishedSubagents(it, records, { before: cursor, limit: 13 });
      pages++;
      collected.push(...page.items.map((x) => x.id));
      if (!page.hasMore) break;
      expect(page.nextCursor).toBeTruthy();
      cursor = page.nextCursor;
      expect(pages).toBeLessThan(10);
    }

    expect(collected).toEqual(all.items.map((x) => x.id));
    expect(new Set(collected).size).toBe(60);
  });
});
