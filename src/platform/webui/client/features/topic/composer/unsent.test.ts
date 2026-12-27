// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComposerTopic, LocalBubbleMessage } from './types.js';
import {
  createUnsentController,
  createUnsentStore,
  framed,
  localBody,
  parseStoredUnsent,
  shouldQueueOptimistically,
  UNSENT_STORAGE_KEY,
} from './unsent.js';

describe('composer/unsent', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('parses stored unsent records and marks non-failed entries as unsure', () => {
    const raw = JSON.stringify({
      n1: { t: 't1', x: 'hi', n: ['a.png'], at: 100, s: 'sending', g: 2 },
      n2: { t: 't1', x: 'err', n: [], at: 200, s: 'failed', g: 2 },
      bad: { t: 123 },
    });
    expect(parseStoredUnsent(raw)).toEqual({
      n1: { t: 't1', x: 'hi', n: ['a.png'], at: 100, s: 'unsure', g: 2 },
      n2: { t: 't1', x: 'err', n: [], at: 200, s: 'failed', g: 2 },
    });
  });

  it('encodes framed binary payloads with 4-byte big-endian JSON header + raw bytes', () => {
    const bytes = framed({
      topic: 't1',
      text: 'hello',
      nonce: 'abc',
      files: [{ name: 'a.txt', mime: 'text/plain', data: btoa('XYZ') }],
    });
    const headLen = ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
    const meta = JSON.parse(new TextDecoder().decode(bytes.slice(4, 4 + headLen))) as {
      topic: string;
      text: string;
      nonce: string;
      files: { name: string; mime: string; size: number }[];
    };
    expect(meta).toEqual({
      topic: 't1',
      text: 'hello',
      nonce: 'abc',
      files: [{ name: 'a.txt', mime: 'text/plain', size: 3 }],
    });
    expect(new TextDecoder().decode(bytes.slice(4 + headLen))).toBe('XYZ');
  });

  it('decides optimistic mid-turn queueing only for non-command text on running non-asking topics', () => {
    expect(shouldQueueOptimistically('next step', { id: 't1', running: true, asking: false })).toBe(true);
    expect(shouldQueueOptimistically('/stop', { id: 't1', running: true, asking: false })).toBe(false);
    expect(shouldQueueOptimistically('answer', { id: 't1', running: true, asking: true })).toBe(false);
    expect(shouldQueueOptimistically('hi', { id: 't1', running: false })).toBe(false);
  });

  it('builds escaped local bubble HTML with file chips', () => {
    const html = localBody('<script>x</script>', ['a<b>.png']);
    expect(html).toContain('&lt;script&gt;x&lt;/script&gt;');
    expect(html).toContain('<span class="chip">a&lt;b&gt;.png</span>');
  });

  it('dispatches, fails on network error, settles unsure on matching epoch, and claims echo', async () => {
    const msgs: Record<string, LocalBubbleMessage> = {};
    const els = new Set<string>();
    const pending = new Set<string>();
    const settleAdopted = vi.fn();
    const postFn = vi.fn().mockRejectedValueOnce(new Error('offline'));
    let epoch = 3;
    const topic: ComposerTopic = { id: 't1', running: false };

    const ctrl = createUnsentController({
      doc: document,
      storage: localStorage,
      getTopic: () => 't1',
      topicById: (id) => (id === 't1' ? topic : undefined),
      getEpoch: () => epoch,
      settleAdopted,
      cacheSave: vi.fn(),
      copyText: (_v, done) => done(true),
      topicStatus: {
        addLocalPending: (item) => pending.add(item.nonce),
        hasLocalPending: (nonce) => pending.has(nonce),
        removeLocalPending: (nonce) => pending.delete(nonce),
      },
      transcript: {
        getMessage: (key) => msgs[key],
        setMessage: (key, msg) => {
          msgs[key] = msg;
          els.add(key);
        },
        deleteMessage: (key) => {
          delete msgs[key];
        },
        hasElement: (key) => els.has(key),
        removeElement: (key) => {
          els.delete(key);
        },
        adoptElement: (fromKey, toKey) => {
          els.delete(fromKey);
          els.add(toKey);
        },
        paint: vi.fn(),
        drop: (key) => {
          delete msgs[key];
          els.delete(key);
        },
        sinkLocals: vi.fn(),
        syncEmptyNote: vi.fn(),
        atBottom: () => true,
        toBottom: vi.fn(),
        onBtwAsked: vi.fn(),
        onClaimKeyMoved: vi.fn(),
      },
      postFn,
      now: () => 1000,
    });

    ctrl.dispatch('ping', []);
    await Promise.resolve();
    await Promise.resolve();

    const pk = Object.keys(msgs)[0]!;
    const nonce = pk.slice(2);
    expect(msgs[pk]?._state).toBe('failed');
    expect(ctrl.hasOutbox(nonce)).toBe(true);
    expect(localStorage.getItem(UNSENT_STORAGE_KEY)).toContain(nonce);

    ctrl.claim({ id: '42', nonce, g: 3 });
    expect(ctrl.hasOutbox(nonce)).toBe(false);
    expect(els.has('3:42')).toBe(true);
    expect(settleAdopted).toHaveBeenCalledWith('t1', 'ping');

    // Simulate restored unsure record on same epoch -> transitions to failed.
    localStorage.setItem(
      UNSENT_STORAGE_KEY,
      JSON.stringify({ r1: { t: 't1', x: 'restored', n: [], at: 500, s: 'sending', g: 3 } }),
    );
    const ctrl2 = createUnsentController({
      doc: document,
      storage: localStorage,
      getTopic: () => 't1',
      topicById: () => topic,
      getEpoch: () => epoch,
      settleAdopted: vi.fn(),
      cacheSave: vi.fn(),
      copyText: (_v, done) => done(true),
      topicStatus: {
        addLocalPending: vi.fn(),
        hasLocalPending: () => false,
        removeLocalPending: () => false,
      },
      transcript: {
        getMessage: (key) => msgs[key],
        setMessage: (key, msg) => {
          msgs[key] = msg;
        },
        deleteMessage: (key) => {
          delete msgs[key];
        },
        hasElement: () => false,
        removeElement: vi.fn(),
        adoptElement: vi.fn(),
        paint: vi.fn(),
        drop: vi.fn(),
        sinkLocals: vi.fn(),
        syncEmptyNote: vi.fn(),
        atBottom: () => true,
        toBottom: vi.fn(),
        onBtwAsked: vi.fn(),
        onClaimKeyMoved: vi.fn(),
      },
    });
    ctrl2.showUnsent('t1');
    expect(msgs['p:r1']?._state).toBe('unsure');
    epoch = 3;
    ctrl2.settleUnsure();
    expect(msgs['p:r1']?._state).toBe('failed');
  });

  it('counts the person\'s words as an answer from the tap until they fail, are discarded, or arrive; never a command', async () => {
    const moved: [string, boolean][] = [];
    const answers: ((ok: boolean) => void)[] = [];
    const ctrl = createUnsentController({
      doc: document,
      storage: localStorage,
      getTopic: () => 't1',
      topicById: () => ({ id: 't1', running: false }),
      getEpoch: () => 3,
      settleAdopted: vi.fn(),
      cacheSave: vi.fn(),
      copyText: (_v, done) => done(true),
      topicStatus: { addLocalPending: vi.fn(), hasLocalPending: () => false, removeLocalPending: () => false },
      transcript: {
        getMessage: () => undefined,
        setMessage: vi.fn(),
        deleteMessage: vi.fn(),
        hasElement: () => false,
        removeElement: vi.fn(),
        adoptElement: vi.fn(),
        paint: vi.fn(),
        drop: vi.fn(),
        sinkLocals: vi.fn(),
        syncEmptyNote: vi.fn(),
        atBottom: () => true,
        toBottom: vi.fn(),
        onBtwAsked: vi.fn(),
        onClaimKeyMoved: vi.fn(),
      },
      postFn: () =>
        new Promise((resolve, reject) => {
          answers.push((ok) => (ok ? resolve(new Response('{}')) : reject(new Error('offline'))));
        }),
      onSendMoved: (id, accepted) => moved.push([id, accepted]),
    });

    ctrl.dispatch('/model opus', []);
    expect(ctrl.isAnswering('t1')).toBe(false);
    ctrl.dispatch('go', []);
    expect(ctrl.isAnswering('t1')).toBe(true);
    expect(ctrl.isAnswering('t2')).toBe(false);
    answers[1]!(false);
    await vi.waitFor(() => expect(ctrl.isAnswering('t1')).toBe(false));
    expect(moved.some(([, accepted]) => accepted)).toBe(false);

    ctrl.dispatch('go', []);
    const nonce = Object.keys(JSON.parse(localStorage.getItem(UNSENT_STORAGE_KEY)!) as object).at(-1)!;
    ctrl.claim({ id: '9', nonce, g: 3 });
    expect(moved.at(-1)).toEqual(['t1', true]);
    expect(ctrl.isAnswering('t1')).toBe(false);
  });

  it('shares unsent records across controllers via UnsentStore while keeping transcripts, callbacks, and attachment outbox isolated', async () => {
    const store = createUnsentStore(localStorage);
    const msgs1: Record<string, LocalBubbleMessage> = {};
    const msgs2: Record<string, LocalBubbleMessage> = {};
    const moved1: [string, boolean][] = [];
    const moved2: [string, boolean][] = [];
    const post1 = vi.fn().mockRejectedValue(new Error('offline'));
    const post2 = vi.fn().mockResolvedValue(new Response('{}'));

    const makeTranscript = (msgs: Record<string, LocalBubbleMessage>) => ({
      getMessage: (key: string) => msgs[key],
      setMessage: (key: string, msg: LocalBubbleMessage) => {
        msgs[key] = msg;
      },
      deleteMessage: (key: string) => {
        delete msgs[key];
      },
      hasElement: (key: string) => Boolean(msgs[key]),
      removeElement: (key: string) => {
        delete msgs[key];
      },
      adoptElement: vi.fn(),
      paint: vi.fn(),
      drop: (key: string) => {
        delete msgs[key];
      },
      sinkLocals: vi.fn(),
      syncEmptyNote: vi.fn(),
      atBottom: () => true,
      toBottom: vi.fn(),
      onBtwAsked: vi.fn(),
      onClaimKeyMoved: vi.fn(),
    });

    const ctrl1 = createUnsentController({
      doc: document,
      storage: localStorage,
      unsent: store,
      getTopic: () => 't1',
      topicById: () => ({ id: 't1', running: false }),
      getEpoch: () => 3,
      settleAdopted: vi.fn(),
      cacheSave: vi.fn(),
      copyText: (_v, done) => done(true),
      topicStatus: { addLocalPending: vi.fn(), hasLocalPending: () => false, removeLocalPending: () => false },
      transcript: makeTranscript(msgs1),
      postFn: post1,
      onSendMoved: (id, accepted) => moved1.push([id, accepted]),
      now: () => 1000,
    });

    const ctrl2 = createUnsentController({
      doc: document,
      storage: localStorage,
      unsent: store,
      getTopic: () => 't1',
      topicById: () => ({ id: 't1', running: false }),
      getEpoch: () => 3,
      settleAdopted: vi.fn(),
      cacheSave: vi.fn(),
      copyText: (_v, done) => done(true),
      topicStatus: { addLocalPending: vi.fn(), hasLocalPending: () => false, removeLocalPending: () => false },
      transcript: makeTranscript(msgs2),
      postFn: post2,
      onSendMoved: (id, accepted) => moved2.push([id, accepted]),
      now: () => 2000,
    });

    // Fail one text-only send and one attachment send in ctrl1.
    ctrl1.dispatch('retryable text', []);
    ctrl1.dispatch('with file', [{ name: 'a.txt', mime: 'text/plain', data: btoa('hi') }]);
    await vi.waitFor(() => {
      const vals = Object.values(msgs1);
      expect(vals).toHaveLength(2);
      expect(vals.every((m) => m._state === 'failed')).toBe(true);
    });

    const textNonce = Object.values(msgs1).find((m) => m._text === 'retryable text')!._nonce;
    const fileNonce = Object.values(msgs1).find((m) => m._text === 'with file')!._nonce;

    // ctrl2 displays both for t1 without auto-sending, offers outbox retry only for text-only.
    ctrl2.showUnsent('t1');
    expect(post2).not.toHaveBeenCalled();
    expect(msgs2[`p:${textNonce}`]?._state).toBe('failed');
    expect(msgs2[`p:${fileNonce}`]?._state).toBe('failed');
    expect(ctrl2.hasOutbox(textNonce)).toBe(true);
    expect(ctrl2.hasOutbox(fileNonce)).toBe(false);
    expect(moved2).toEqual([]);

    // Retry text-only via ctrl2 reuses original nonce and triggers only ctrl2's callback.
    ctrl2.deliver(textNonce);
    await vi.waitFor(() => expect(moved2).toEqual([['t1', false], ['t1', true]]));
    expect(post2).toHaveBeenCalledWith('api/send', { topic: 't1', text: 'retryable text', nonce: textNonce }, 2, expect.any(Number));
    expect(moved1.some(([, accepted]) => accepted)).toBe(false);

    // Discard attachment failure in ctrl2 clears it from shared store so ctrl1 won't resurrect it.
    ctrl2.discardLocal(fileNonce);
    delete msgs1[`p:${fileNonce}`];
    ctrl1.showUnsent('t1');
    expect(msgs1[`p:${fileNonce}`]).toBeUndefined();
    expect(localStorage.getItem(UNSENT_STORAGE_KEY)).toBeNull();
  });
});
