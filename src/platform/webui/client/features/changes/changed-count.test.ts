import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChangedCounts, COUNT_DELAY_MS } from './changed-count.js';

const answer = (body: unknown, ok = true): Response => ({ ok, json: async () => body }) as Response;

function rig() {
  const state = { topic: { id: 'aaaa0001', running: false } as { id: string; running: boolean } | undefined, visible: true };
  const get = vi.fn(async (_path: string) => answer({ ok: true, turns: [{ turn: 2, files: 2 }, { turn: 1, files: 1 }] }));
  const counts = new ChangedCounts({ api: { get }, activeTopic: () => state.topic, visible: () => state.visible });
  const changed = vi.fn();
  counts.onDidChange(changed);
  return { state, get, counts, changed, wait: () => vi.advanceTimersByTimeAsync(COUNT_DELAY_MS) };
}

describe('ChangedCounts', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('reads the topic in front once, however often the lists are drawn', async () => {
    const r = rig();
    r.counts.sync();
    r.counts.sync();
    await r.wait();
    r.counts.sync();
    await r.wait();
    expect(r.get).toHaveBeenCalledTimes(1);
    expect(r.get.mock.calls[0]![0]).toBe('/api/turn-changes/turns?t=aaaa0001&own=1');
    expect(r.counts.get('aaaa0001')).toBe(2);
    expect(r.changed).toHaveBeenCalledTimes(1);
  });

  it('does not ask about a topic only passed through', async () => {
    const r = rig();
    r.counts.sync();
    r.state.topic = { id: 'bbbb0002', running: false };
    r.counts.sync();
    await r.wait();
    expect(r.get.mock.calls.map(([p]) => p)).toEqual(['/api/turn-changes/turns?t=bbbb0002&own=1']);
  });

  it('reads again when the turn ends, and not while it runs', async () => {
    const r = rig();
    r.state.topic = { id: 'aaaa0001', running: true };
    r.counts.sync();
    await r.wait();
    expect(r.get).not.toHaveBeenCalled();
    r.state.topic = { id: 'aaaa0001', running: false };
    r.counts.sync();
    await r.wait();
    expect(r.get).toHaveBeenCalledTimes(1);
  });

  it('asks nothing while the page is hidden', async () => {
    const r = rig();
    r.state.visible = false;
    r.counts.sync();
    await r.wait();
    expect(r.get).not.toHaveBeenCalled();
    r.state.visible = true;
    r.counts.sync();
    await r.wait();
    expect(r.get).toHaveBeenCalledTimes(1);
  });

  it('shows no number for a directory that is no repository, and none for a request that failed', async () => {
    const r = rig();
    r.get.mockResolvedValueOnce(answer({ ok: false, reason: 'not-git', text: '' }));
    r.counts.sync();
    await r.wait();
    expect(r.counts.get('aaaa0001')).toBe(0);
    r.state.topic = { id: 'bbbb0002', running: false };
    r.get.mockRejectedValueOnce(new Error('offline'));
    r.counts.sync();
    await r.wait();
    expect(r.counts.get('bbbb0002')).toBeNull();
  });

  it('counts only the active topic turns and ignores sub-agent turns', async () => {
    const r = rig();
    r.get.mockResolvedValueOnce(
      answer({
        ok: true,
        turns: [
          { turn: 1, files: 5, topicId: 'child001', topicTitle: 'Worker A' },
          { turn: 2, files: 2 },
        ],
      }),
    );
    r.counts.sync();
    await r.wait();
    expect(r.counts.get('aaaa0001')).toBe(2);

    r.state.topic = { id: 'bbbb0002', running: false };
    r.get.mockResolvedValueOnce(
      answer({
        ok: true,
        turns: [{ turn: 1, files: 4, topicId: 'child002', topicTitle: 'Worker B' }],
      }),
    );
    r.counts.sync();
    await r.wait();
    expect(r.counts.get('bbbb0002')).toBe(0);
  });
});
