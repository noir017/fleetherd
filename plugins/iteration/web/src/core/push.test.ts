import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createPushHub } from './push.js';
import type { IterationSDK, PushEvent, SyncResponse } from './types.js';

function makeFakeSDK(syncImpl: (params: unknown) => Promise<SyncResponse>) {
  const eventHandlers = new Map<string, Set<(data: unknown) => void>>();
  const missedHandlers = new Set<() => void>();
  const visHandlers = new Set<(v: boolean) => void>();
  const calls: Array<{ method: string; params: unknown }> = [];

  const sdk = {
    async call(method: string, params?: unknown) {
      calls.push({ method, params });
      if (method === 'ui.sync') return syncImpl(params);
      throw new Error(`unexpected method ${method}`);
    },
    on(event: string, handler: (data: unknown) => void) {
      let set = eventHandlers.get(event);
      if (!set) {
        set = new Set();
        eventHandlers.set(event, set);
      }
      set.add(handler);
      return () => set.delete(handler);
    },
    onMissedEvents(handler: () => void) {
      missedHandlers.add(handler);
      return () => missedHandlers.delete(handler);
    },
    onVisibilityChange(handler: (v: boolean) => void) {
      visHandlers.add(handler);
      return () => visHandlers.delete(handler);
    },
  } as unknown as IterationSDK;

  return {
    sdk,
    calls,
    emit(event: string, data: unknown) {
      for (const fn of eventHandlers.get(event) ?? []) fn(data);
    },
    fireMissed() {
      for (const fn of missedHandlers) fn();
    },
    fireVisibility(visible: boolean) {
      for (const fn of visHandlers) fn(visible);
    },
  };
}

describe('iteration web push hub', () => {
  it('dispatches state.changed and catches up via ui.sync on missedEvents and visibility resume', async () => {
    const fake = makeFakeSDK(async () => ({
      revision: 5,
      latestSeq: 12,
      events: [],
      resyncRequired: true,
    }));
    const hub = createPushHub(fake.sdk);
    const seen: PushEvent[] = [];
    hub.subscribe((ev) => seen.push(ev));
    hub.recordCursor(2, 4);

    fake.emit('state.changed', { revision: 3, latestSeq: 7 });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.kind, 'state.changed');
    assert.equal(seen[0]?.revision, 3);
    assert.equal(seen[0]?.latestSeq, 7);

    fake.fireMissed();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(fake.calls.length, 1);
    assert.deepEqual(fake.calls[0], {
      method: 'ui.sync',
      params: { sinceSeq: 7, sinceRevision: 3 },
    });
    assert.equal(seen.length, 2);
    assert.equal(seen[1]?.kind, 'sync.caught_up');

    // Visibility hidden -> visible triggers catch-up
    fake.fireVisibility(false);
    fake.fireVisibility(true);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(fake.calls.length, 2);

    hub.dispose();
  });

  it('reports sync errors without throwing unhandled rejections', async () => {
    const fake = makeFakeSDK(async () => {
      throw new Error('network down');
    });
    let errCount = 0;
    const hub = createPushHub(fake.sdk, () => {
      errCount += 1;
    });
    await hub.catchUpNow();
    assert.equal(errCount, 1);
    hub.dispose();
  });
});
