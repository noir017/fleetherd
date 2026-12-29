import type { IterationSDK, PushEvent } from './types.js';

export interface PushHub {
  recordCursor(revision: number, latestSeq: number): void;
  subscribe(handler: (ev: PushEvent) => void): () => void;
  catchUpNow(): Promise<void>;
  dispose(): void;
}

export function createPushHub(
  sdk: IterationSDK,
  onSyncError?: (err: unknown) => void,
): PushHub {
  let revision = 0;
  let latestSeq = 0;
  let syncing = false;
  let pendingSync = false;
  let wasHidden = false;
  const listeners = new Set<(ev: PushEvent) => void>();

  const dispatch = (ev: PushEvent): void => {
    for (const fn of [...listeners]) {
      try {
        fn(ev);
      } catch {
        // Isolate listener failures so other subscribers still receive updates.
      }
    }
  };

  const recordCursor = (nextRevision: number, nextSeq: number): void => {
    if (nextRevision > 0) revision = nextRevision;
    if (nextSeq > latestSeq) latestSeq = nextSeq;
  };

  const catchUpNow = async (): Promise<void> => {
    if (syncing) {
      pendingSync = true;
      return;
    }
    syncing = true;
    try {
      const res = await sdk.call('ui.sync', {
        sinceSeq: latestSeq,
        sinceRevision: revision,
      });
      const changed = res.resyncRequired || res.latestSeq !== latestSeq || res.revision !== revision;
      revision = res.revision;
      latestSeq = res.latestSeq;
      if (changed) {
        dispatch({
          kind: 'sync.caught_up',
          event: 'sync.caught_up',
          revision: res.revision,
          latestSeq: res.latestSeq,
          data: res,
        });
      }
    } catch (err) {
      onSyncError?.(err);
    } finally {
      syncing = false;
      if (pendingSync) {
        pendingSync = false;
        void catchUpNow();
      }
    }
  };

  const unsubState = sdk.on('state.changed', (data) => {
    if (data && typeof data === 'object') {
      const rev = typeof data.revision === 'number' ? data.revision : revision;
      const seq = typeof data.latestSeq === 'number' ? data.latestSeq : latestSeq;
      revision = rev;
      if (seq > latestSeq) latestSeq = seq;
    }
    dispatch({
      kind: 'state.changed',
      event: 'state.changed',
      revision,
      latestSeq,
      data,
    });
  });

  const unsubMissed = sdk.onMissedEvents(() => {
    void catchUpNow();
  });

  const unsubVis = sdk.onVisibilityChange((visible) => {
    if (!visible) {
      wasHidden = true;
      return;
    }
    if (wasHidden) {
      wasHidden = false;
      void catchUpNow();
    }
  });

  return {
    recordCursor,
    subscribe(handler) {
      listeners.add(handler);
      return () => {
        listeners.delete(handler);
      };
    },
    catchUpNow,
    dispose() {
      unsubState();
      unsubMissed();
      unsubVis();
      listeners.clear();
    },
  };
}
