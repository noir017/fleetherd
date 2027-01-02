import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebuiConfigSchema } from '../../config/platform-schemas.js';
import type { AskCard, BackgroundTask, PluginCard } from '../../types.js';
import { diskDownloadStore, diskTranscriptStore, diskUploadStore } from './index.js';
import type { WebEvent } from './protocol.js';
import {
  IDLE_UNLOAD_MS,
  TopicStore,
  WebRoom,
  type TranscriptReadResult,
  type TranscriptStore,
  type WebuiInstance,
} from './room.js';

const INSTANCE: WebuiInstance = {
  ...WebuiConfigSchema.parse({
    type: 'webui',
    token: 'test-token',
    host: '127.0.0.1',
    port: 3000,
    title: 'Test',
    autoRenameThread: false,
    maxTopics: 30,
  }),
  id: 'webui',
};

const tempDirs: string[] = [];
function mkTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-idle-unload-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function countingStore(dir: string): TranscriptStore & {
  reads: Map<string, number>;
  savePromises: Promise<boolean | void>[];
} {
  const real = diskTranscriptStore(dir);
  const reads = new Map<string, number>();
  const savePromises: Promise<boolean | void>[] = [];
  return {
    reads,
    savePromises,
    load: () => real.load(),
    listTopics: () => real.listTopics!(),
    loadTopic: (topicId: string): TranscriptReadResult => {
      reads.set(topicId, (reads.get(topicId) ?? 0) + 1);
      return real.loadTopic!(topicId);
    },
    save: (topicId, messages) => {
      const p = real.save(topicId, messages);
      savePromises.push(p);
      return p;
    },
    saveNow: (topicId, messages) => real.saveNow(topicId, messages),
    drop: (topicId) => real.drop(topicId),
  };
}

function eagerStore(dir: string): TranscriptStore & {
  savePromises: Promise<boolean | void>[];
} {
  const real = diskTranscriptStore(dir);
  const savePromises: Promise<boolean | void>[] = [];
  return {
    savePromises,
    load: () => real.load(),
    save: (topicId, messages) => {
      const p = real.save(topicId, messages);
      savePromises.push(p);
      return p;
    },
    saveNow: (topicId, messages) => real.saveNow(topicId, messages),
    drop: (topicId) => real.drop(topicId),
  };
}

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function normalizeSnapshot(v: unknown): unknown {
  return JSON.parse(
    JSON.stringify(v, (key, val: unknown) => {
      if (key === 'epoch') return 0;
      if (key === 'last' && typeof val === 'string') {
        const parts = val.split('.');
        return parts.length === 3 ? `${parts[0]}.RUN.${parts[2]}` : val;
      }
      return val;
    })
  );
}

function snapshotFiles(dir: string): Record<string, unknown> {
  if (!fs.existsSync(dir)) return {};
  const out: Record<string, unknown> = {};
  for (const name of fs.readdirSync(dir).sort()) {
    out[name] = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
  }
  return out;
}

async function flushWrites(room: WebRoom, savePromises: Promise<boolean | void>[]): Promise<void> {
  // Advance past KEEP_MS (3000ms) when using fake timers, or wait for real timers.
  await Promise.all(savePromises.splice(0));
  void room;
}

function makeBgTask(overrides: Partial<BackgroundTask> & Pick<BackgroundTask, 'id' | 'kind' | 'state'>): BackgroundTask {
  return {
    name: 'task',
    startedAt: 1000,
    lastAt: 1000,
    stoppable: false,
    hasOutput: false,
    holds: false,
    ...overrides,
  };
}

function openAsk(variant: 'question' | 'permission' = 'question'): AskCard {
  return {
    variant,
    prompt: 'Proceed with action?',
    options: [{ label: 'Yes' }, { label: 'No' }],
    multi: false,
    acceptsText: true,
    state: 'open',
  };
}

function openPluginCard(): PluginCard {
  return {
    cardId: 'card-1',
    pluginId: 'demo',
    title: 'Approve plugin step',
    actions: [{ id: 'ok', label: 'OK' }],
    state: 'open',
    version: 1,
  };
}

describe('idle topic transcript unloading', () => {
  it('unloads idle topics after IDLE_UNLOAD_MS and reloads identical state including seq, files, reactions, quotes, rewind, subagentEnd, wasSettings', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));

    const dir = mkTempDir();
    const topicsFile = path.join(dir, 'topics.json');
    const txDir = path.join(dir, 'tx');
    const upDir = path.join(dir, 'uploads');
    const dlFile = path.join(dir, 'downloads.json');

    const store = countingStore(txDir);
    const topics = new TopicStore(topicsFile, 30);
    const room = new WebRoom(INSTANCE, topics);
    room.downloadTable.useUploads(diskUploadStore(upDir));
    room.useTranscripts(store);
    room.downloadTable.useDownloads(diskDownloadStore(dlFile, upDir));

    const t1 = topics.create('rich-topic').id;
    const m1 = room.post(t1, { own: true, html: '<p>hello</p>', nonce: 'n1' }, 'hello');
    room.markRewindTurn(t1, m1.id, 1);
    const m2 = room.post(t1, { own: false, html: '<p>to be deleted</p>' }, 'to be deleted');
    const m3 = room.post(
      t1,
      {
        own: false,
        html: '<p>reply</p>',
        quote: { html: 'hello', id: m1.id },
        series: 'call-1',
        kind: 'subagent',
      },
      'reply'
    );
    room.react(t1, m3.id, '✅', true);
    room.setBackgroundTasks(t1, {
      tasks: [],
      settled: [makeBgTask({ id: 'bg1', kind: 'agent', name: 'sub', state: 'completed', startedAt: 1000, endedAt: 2500, lastAt: 2500, toolCallId: 'call-1' })],
    });
    // Post a file with view URL
    const samplePath = path.join(dir, 'note.md');
    fs.writeFileSync(samplePath, '# hi\n', 'utf8');
    const fileUrl = await room.downloadTable.publishCopy(samplePath, 'note.md');
    room.post(t1, { own: false, html: '<p>file</p>', file: { name: 'note.md', url: fileUrl, view: room.downloadTable.viewUrl(fileUrl) } }, 'note.md');
    // Post a settings screen and retire it so wasSettings is set
    const mSet = room.post(
      t1,
      {
        own: false,
        html: '<p>settings</p>',
        buttons: [{ id: 'set:close', label: 'Close' }],
        settings: { level: 'list', groups: [], rows: [] },
      },
      'settings'
    );
    room.revise(t1, mSet.id, 'closed', []);
    // Delete m2 to create a gap in rec.seq (1, 3, 4, 5)
    room.remove(t1, m2.id);

    // Let debounce/flush and KEEP_MS write complete
    await vi.advanceTimersByTimeAsync(10_000);
    await flushWrites(room, store.savePromises);

    const snapBefore = room.snapshot(t1);
    const pageBefore = room.messagesPage(t1, 1_000_000, 10);
    const histBefore = room.history(t1, {});
    const readsBefore = store.reads.get(t1) ?? 0;

    // Not idle yet (< IDLE_UNLOAD_MS)
    await vi.advanceTimersByTimeAsync(IDLE_UNLOAD_MS - 60_000);
    expect(room.unloadIdle()).toBe(0);
    expect(store.reads.get(t1) ?? 0).toBe(readsBefore);

    // Advance past IDLE_UNLOAD_MS + sweep interval -> automatically unloaded by timer
    await vi.advanceTimersByTimeAsync(120_000);
    const snapAfter = room.snapshot(t1);
    expect(store.reads.get(t1)).toBe(readsBefore + 1);
    expect(snapAfter).toEqual(snapBefore);
    expect(room.messagesPage(t1, 1_000_000, 10)).toEqual(pageBefore);
    expect(room.history(t1, {})).toEqual(histBefore);

    // Current-run messages must not gain an extraneous `g` field
    expect(snapAfter?.messages.every((m) => m.g === undefined)).toBe(true);
    // File view must still be present
    const fileMsg = snapAfter?.messages.find((m) => m.file?.name === 'note.md');
    expect(fileMsg?.file?.view).toBe(room.downloadTable.viewUrl(fileUrl));
    // wasSettings must survive unload/reload
    const setMsg = snapAfter?.messages.find((m) => m.id === mSet.id);
    expect(setMsg?.wasSettings).toBe(true);

    room.dispose();
  });

  it('does not unload while a page is subscribed; unloads only after the last subscriber leaves and goes idle', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));

    const dir = mkTempDir();
    const store = countingStore(path.join(dir, 'tx'));
    const topics = new TopicStore(path.join(dir, 'topics.json'), 30);
    const room = new WebRoom(INSTANCE, topics);
    room.useTranscripts(store);

    const t1 = topics.create('watched').id;
    room.post(t1, { own: true, html: '<p>hi</p>' }, 'hi');
    await vi.advanceTimersByTimeAsync(5_000);
    await flushWrites(room, store.savePromises);

    const unsub1 = room.subscribe(t1, () => {});
    const unsub2 = room.subscribe(t1, () => {});

    await vi.advanceTimersByTimeAsync(IDLE_UNLOAD_MS * 3);
    expect(room.unloadIdle()).toBe(0);

    // Close first tab; second tab still open -> still not unloaded
    unsub1();
    await vi.advanceTimersByTimeAsync(IDLE_UNLOAD_MS * 2);
    expect(room.unloadIdle()).toBe(0);

    // Close second tab -> idle clock starts from now, so not unloaded immediately
    unsub2();
    expect(room.unloadIdle()).toBe(0);
    await vi.advanceTimersByTimeAsync(IDLE_UNLOAD_MS - 10_000);
    expect(room.unloadIdle()).toBe(0);

    // After full IDLE_UNLOAD_MS -> unloads (advance system time without firing sweep yet to test return count)
    vi.setSystemTime(Date.now() + 20_000);
    expect(room.unloadIdle()).toBe(1);
    room.dispose();
  });

  it('does not unload while a turn is running (typing=true) or background tasks are active', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));

    const dir = mkTempDir();
    const store = countingStore(path.join(dir, 'tx'));
    const topics = new TopicStore(path.join(dir, 'topics.json'), 30);
    const room = new WebRoom(INSTANCE, topics);
    room.useTranscripts(store);

    const t1 = topics.create('typing-topic').id;
    const t2 = topics.create('bg-topic').id;
    room.post(t1, { own: true, html: '<p>1</p>' }, '1');
    room.post(t2, { own: true, html: '<p>2</p>' }, '2');
    await vi.advanceTimersByTimeAsync(5_000);
    await flushWrites(room, store.savePromises);

    room.setTyping(t1, true);
    room.setBackgroundTasks(t2, {
      tasks: [makeBgTask({ id: 'bg1', kind: 'command', name: 'build', state: 'running', startedAt: Date.now(), lastAt: Date.now() })],
      settled: [],
    });

    await vi.advanceTimersByTimeAsync(IDLE_UNLOAD_MS * 2);
    expect(room.unloadIdle()).toBe(0);

    room.setTyping(t1, false);
    room.setBackgroundTasks(t2, { tasks: [], settled: [] });
    // Idle timer restarts when turn/bg finishes
    expect(room.unloadIdle()).toBe(0);
    vi.setSystemTime(Date.now() + IDLE_UNLOAD_MS + 1_000);
    expect(room.unloadIdle()).toBe(2);
    room.dispose();
  });

  it('does not unload while question, permission, plugin card, or clickable buttons remain on any message', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));

    const dir = mkTempDir();
    const store = countingStore(path.join(dir, 'tx'));
    const topics = new TopicStore(path.join(dir, 'topics.json'), 30);
    const room = new WebRoom(INSTANCE, topics);
    room.useTranscripts(store);

    const tAsk = topics.create('ask').id;
    const tPerm = topics.create('perm').id;
    const tPlugin = topics.create('plugin').id;
    const tMenu = topics.create('menu-ignored').id;

    const mAsk = room.post(tAsk, { own: false, html: '<p>q</p>', buttons: [{ id: 'a:1', label: 'Yes' }], ask: openAsk('question') }, 'q');
    room.post(tPerm, { own: false, html: '<p>p</p>', buttons: [{ id: 'p:1', label: 'Allow' }], ask: openAsk('permission') }, 'p');
    // Plugin card open even without raw buttons
    room.post(tPlugin, { own: false, html: '<p>pc</p>', buttons: [], pluginCard: openPluginCard() }, 'pc');
    // Control menu whose awaiting was cleared when user typed a message, yet its buttons remain clickable
    const mMenu = room.post(tMenu, { own: false, html: '<p>model</p>', buttons: [{ id: 'model:pick:a', label: 'Model A' }] }, 'model');
    room.post(tMenu, { own: true, html: '<p>hello anyway</p>' }, 'hello anyway');

    await vi.advanceTimersByTimeAsync(5_000);
    await flushWrites(room, store.savePromises);

    await vi.advanceTimersByTimeAsync(IDLE_UNLOAD_MS * 3);
    expect(room.unloadIdle()).toBe(0);

    // Buttons on the ignored menu must still be clickable
    let clicked = '';
    room.onButton((ev) => { clicked = ev.buttonId; });
    expect(room.click({ topic: tMenu, messageId: mMenu.id, buttonId: 'model:pick:a' })).toBe(true);
    expect(clicked).toBe('model:pick:a');

    // Retiring the ask allows tAsk to unload once idle
    room.revise(tAsk, mAsk.id, 'answered', [], undefined, { ask: { ...openAsk('question'), state: 'answered', picked: [0] } });
    await vi.advanceTimersByTimeAsync(5_000);
    await flushWrites(room, store.savePromises);
    vi.setSystemTime(Date.now() + IDLE_UNLOAD_MS + 1_000);
    expect(room.unloadIdle()).toBe(1);

    room.dispose();
  });

  it('does not unload while changes are unsaved, a write is in flight, or the last write failed', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));

    const dir = mkTempDir();
    const real = diskTranscriptStore(path.join(dir, 'tx'));
    let mode: 'ok' | 'hang' | 'fail' = 'hang';
    let releaseHang: (() => void) | null = null;
    const savePromises: Promise<boolean | void>[] = [];
    const store: TranscriptStore = {
      load: () => real.load(),
      listTopics: () => real.listTopics!(),
      loadTopic: (id) => real.loadTopic!(id),
      save: (id, msgs) => {
        let p: Promise<boolean | void>;
        if (mode === 'hang') {
          p = new Promise<boolean>((resolve) => {
            releaseHang = () => {
              void real.save(id, msgs).then((ok) => resolve(ok !== false));
            };
          });
        } else if (mode === 'fail') {
          p = Promise.resolve(false);
        } else {
          p = real.save(id, msgs);
        }
        savePromises.push(p);
        return p;
      },
      saveNow: (id, msgs) => real.saveNow(id, msgs),
      drop: (id) => real.drop(id),
    };

    const topics = new TopicStore(path.join(dir, 'topics.json'), 30);
    const room = new WebRoom(INSTANCE, topics);
    room.useTranscripts(store);

    const t1 = topics.create('write-states').id;
    room.post(t1, { own: true, html: '<p>m1</p>' }, 'm1');

    // 1. Unsaved (before KEEP_MS): cannot unload even if future `now` is passed
    expect(room.unloadIdle(Date.now() + IDLE_UNLOAD_MS * 2)).toBe(0);

    // 2. Write in flight (after KEEP_MS, promise still pending): cannot unload
    await vi.advanceTimersByTimeAsync(4_000);
    expect(room.unloadIdle(Date.now() + IDLE_UNLOAD_MS * 2)).toBe(0);

    // Release the hung write -> succeeds
    releaseHang!();
    await flushWrites(room, savePromises);

    // 3. Next write fails -> cannot unload
    mode = 'fail';
    room.post(t1, { own: false, html: '<p>m2</p>' }, 'm2');
    await vi.advanceTimersByTimeAsync(4_000);
    await flushWrites(room, savePromises);
    expect(room.unloadIdle(Date.now() + IDLE_UNLOAD_MS * 2)).toBe(0);

    // 4. Subsequent write succeeds -> can unload after idle
    mode = 'ok';
    room.post(t1, { own: false, html: '<p>m3</p>' }, 'm3');
    await vi.advanceTimersByTimeAsync(4_000);
    await flushWrites(room, savePromises);
    vi.setSystemTime(Date.now() + IDLE_UNLOAD_MS + 1_000);
    expect(room.unloadIdle()).toBe(1);

    room.dispose();
  });

  it('does not unload while outgoing messages are pending or edits are held in the debounce queue', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));

    const dir = mkTempDir();
    const store = countingStore(path.join(dir, 'tx'));
    const topics = new TopicStore(path.join(dir, 'topics.json'), 30);
    const room = new WebRoom(INSTANCE, topics);
    room.useTranscripts(store);

    const tPending = topics.create('pending').id;
    const tHeld = topics.create('held-edit').id;

    room.post(tPending, { own: true, html: '<p>p1</p>' }, 'p1');
    const mHeld = room.post(tHeld, { own: false, html: '<p>stream 1</p>' }, 'stream 1');
    await vi.advanceTimersByTimeAsync(5_000);
    await flushWrites(room, store.savePromises);

    // Add a pending queued message on tPending AND a held text-only edit on tHeld
    room.setPendingQueue(tPending, [{ id: 'q1', content: 'queued msg', at: Date.now(), canSendNow: false, reason: 'turn' }]);
    room.revise(tHeld, mHeld.id, 'stream 2');
    expect(room.unloadIdle(Date.now() + IDLE_UNLOAD_MS * 2)).toBe(0);

    // Clear pending and let held edit flush & write
    room.setPendingQueue(tPending, []);
    await vi.advanceTimersByTimeAsync(10_000);
    await flushWrites(room, store.savePromises);

    vi.setSystemTime(Date.now() + IDLE_UNLOAD_MS + 1_000);
    expect(room.unloadIdle()).toBe(2);

    room.dispose();
  });

  it('handles new message, open/reconnect, delete, and dispose right after unload without losing messages or buttons', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));

    const dir = mkTempDir();
    const txDir = path.join(dir, 'tx');
    const store = countingStore(txDir);
    const topics = new TopicStore(path.join(dir, 'topics.json'), 30);
    const room = new WebRoom(INSTANCE, topics);
    room.useTranscripts(store);

    const tMsg = topics.create('new-msg').id;
    const tOpen = topics.create('reopen').id;
    const tDel = topics.create('delete').id;
    const tExit = topics.create('exit').id;

    for (const id of [tMsg, tOpen, tDel, tExit]) {
      room.post(id, { own: true, html: `<p>init-${id}</p>` }, `init-${id}`);
    }
    const lastIdOpen = room.snapshot(tOpen)!.last;

    await vi.advanceTimersByTimeAsync(5_000);
    await flushWrites(room, store.savePromises);
    vi.setSystemTime(Date.now() + IDLE_UNLOAD_MS + 1_000);
    expect(room.unloadIdle()).toBe(4);

    // 1. New message with buttons arrives on unloaded topic -> keeps old messages + new buttons work
    const btnMsg = room.post(tMsg, { own: false, html: '<p>pick</p>', buttons: [{ id: 'b:1', label: 'Go' }] }, 'pick');
    expect(room.snapshot(tMsg)?.messages.map((m) => m.id)).toHaveLength(2);
    let clicked = '';
    room.onButton((ev) => { clicked = ev.buttonId; });
    expect(room.click({ topic: tMsg, messageId: btnMsg.id, buttonId: 'b:1' })).toBe(true);
    expect(clicked).toBe('b:1');

    // 2. Reconnect with lastEventId on unloaded topic -> resumes cleanly without full resync
    const events: WebEvent[] = [];
    const unsub = room.subscribe(tOpen, (_id, ev) => events.push(ev), lastIdOpen);
    unsub();
    expect(events.some((e) => e.t === 'resumed')).toBe(true);

    // 3. Delete unloaded topic -> disk file deleted
    room.deleteTopic(tDel);
    expect(fs.existsSync(path.join(txDir, `${tDel}.json`))).toBe(false);

    // 4. Dispose while tExit is still unloaded -> disk file untouched and intact
    const exitBefore = fs.readFileSync(path.join(txDir, `${tExit}.json`), 'utf8');
    room.dispose();
    expect(fs.readFileSync(path.join(txDir, `${tExit}.json`), 'utf8')).toBe(exitBefore);
    expect(JSON.parse(exitBefore)).toHaveLength(1);
  });

  it('matches never-unloaded room byte-for-byte across randomized operations with frequent idle unloads and restarts', async () => {
    const compareViews = (rRef: WebRoom, rTest: WebRoom, tid: string, sinceRef?: string, sinceTest?: string) => {
      expect(normalizeSnapshot(rTest.snapshot(tid))).toEqual(normalizeSnapshot(rRef.snapshot(tid)));
      if (sinceRef && sinceTest) {
        expect(normalizeSnapshot(rTest.snapshot(tid, sinceTest))).toEqual(normalizeSnapshot(rRef.snapshot(tid, sinceRef)));
      }
      expect(rTest.messagesPage(tid, 1_000_000, 10)).toEqual({
        ...rRef.messagesPage(tid, 1_000_000, 10),
        epoch: rTest.messagesPage(tid, 1_000_000, 10)?.epoch,
      });
      expect(rTest.history(tid, { limit: 15 })).toEqual(rRef.history(tid, { limit: 15 }));
      const evRef: WebEvent[] = [];
      const evTest: WebEvent[] = [];
      const uRef = rRef.subscribe(tid, (_id, ev) => evRef.push(ev));
      const uTest = rTest.subscribe(tid, (_id, ev) => evTest.push(ev));
      uRef();
      uTest();
      expect(normalizeSnapshot(evTest)).toEqual(normalizeSnapshot(evRef));
    };

    const runSeed = async (seed: number) => {
      vi.useFakeTimers();
      let now = 1_767_200_000_000;
      vi.setSystemTime(now);

      const rng = makeRng(seed);
      const dirRef = mkTempDir();
      const dirTest = mkTempDir();
      const topicsFileRef = path.join(dirRef, 'topics.json');
      const topicsFileTest = path.join(dirTest, 'topics.json');
      const txRef = path.join(dirRef, 'tx');
      const txTest = path.join(dirTest, 'tx');

      const bootPair = () => {
        const tsRef = new TopicStore(topicsFileRef, 20);
        const rRef = new WebRoom(INSTANCE, tsRef);
        const sRef = eagerStore(txRef);
        rRef.useTranscripts(sRef);

        const tsTest = new TopicStore(topicsFileTest, 20);
        const rTest = new WebRoom(INSTANCE, tsTest);
        const sTest = countingStore(txTest);
        rTest.useTranscripts(sTest);
        return { tsRef, tsTest, rRef, rTest, sRef, sTest };
      };

      let { tsRef, tsTest, rRef, rTest, sRef, sTest } = bootPair();
      const topicIds: string[] = [];
      const lastIdsRef = new Map<string, string>();
      const lastIdsTest = new Map<string, string>();
      const msgIds = new Map<string, string[]>();

      const seedEntries = Array.from({ length: 6 }, (_, i) => ({
        id: `a000000${i}`,
        lastAt: now,
        said: [`topic-${i}`],
      }));
      tsRef.restore(seedEntries);
      tsTest.restore(seedEntries);
      for (const e of seedEntries) {
        topicIds.push(e.id);
        msgIds.set(e.id, []);
      }

      const mutatePair = (pick: number, step: number, tid: string, ids: string[]): void => {
        if (pick < 0.5) {
          const own = rng() < 0.45;
          const text = `msg-${seed}-${step}`;
          const quoteId = ids.length > 0 && rng() < 0.25 ? ids[Math.floor(rng() * ids.length)] : undefined;
          const payload = {
            own,
            html: `<p>${text}</p>`,
            ...(quoteId ? { quote: { html: 'q', id: quoteId } } : {}),
            ...(step % 9 === 0 ? { card: `card-${step % 3}` } : {}),
          };
          const mR = rRef.post(tid, payload, text);
          const mT = rTest.post(tid, payload, text);
          expect(mT.id).toBe(mR.id);
          ids.push(mR.id);
          if (own && rng() < 0.3) {
            rRef.markRewindTurn(tid, mR.id, step + 1);
            rTest.markRewindTurn(tid, mT.id, step + 1);
          }
        } else if (pick < 0.72 && ids.length > 0) {
          const id = ids[Math.floor(rng() * ids.length)]!;
          const text = `edited-${step}`;
          rRef.revise(tid, id, text, []);
          rTest.revise(tid, id, text, []);
        } else if (pick < 0.86 && ids.length > 0) {
          const id = ids[Math.floor(rng() * ids.length)]!;
          const on = rng() < 0.7;
          rRef.react(tid, id, '👍', on);
          rTest.react(tid, id, '👍', on);
        } else if (ids.length > 1) {
          const idx = Math.floor(rng() * ids.length);
          const [id] = ids.splice(idx, 1);
          rRef.remove(tid, id!);
          rTest.remove(tid, id!);
        }
      };

      let unloadedTotal = 0;

      for (let step = 0; step < 120; step += 1) {
        const pick = rng();
        const tid = topicIds[Math.floor(rng() * topicIds.length)]!;
        const ids = msgIds.get(tid)!;

        if (pick < 0.68) {
          mutatePair(pick / 0.68, step, tid, ids);
        } else if (pick < 0.78) {
          // Flush writes, advance time past IDLE_UNLOAD_MS, and unload idle topics on rTest only
          await vi.advanceTimersByTimeAsync(4_000);
          await Promise.all([
            flushWrites(rRef, sRef.savePromises),
            flushWrites(rTest, sTest.savePromises),
          ]);
          now = Date.now() + IDLE_UNLOAD_MS + 5_000;
          vi.setSystemTime(now);
          unloadedTotal += rTest.unloadIdle();
        } else if (pick < 0.92) {
          const sR = rRef.snapshot(tid);
          const sT = rTest.snapshot(tid);
          compareViews(rRef, rTest, tid, lastIdsRef.get(tid), lastIdsTest.get(tid));
          if (sR && sT) {
            lastIdsRef.set(tid, sR.last);
            lastIdsTest.set(tid, sT.last);
          }
        } else {
          // Restart both
          await Promise.all([
            flushWrites(rRef, sRef.savePromises),
            flushWrites(rTest, sTest.savePromises),
          ]);
          rRef.dispose();
          rTest.dispose();
          now = Date.now() + 5_000;
          vi.setSystemTime(now);
          ({ tsRef, tsTest, rRef, rTest, sRef, sTest } = bootPair());
          lastIdsRef.clear();
          lastIdsTest.clear();
        }
      }

      expect(unloadedTotal).toBeGreaterThan(0);

      for (const tid of topicIds) {
        compareViews(rRef, rTest, tid);
      }

      await Promise.all([
        flushWrites(rRef, sRef.savePromises),
        flushWrites(rTest, sTest.savePromises),
      ]);
      rRef.dispose();
      rTest.dispose();
      expect(snapshotFiles(txTest)).toEqual(snapshotFiles(txRef));
      vi.useRealTimers();
    };

    await runSeed(101);
    await runSeed(202);
    await runSeed(303);
  });

  it('matches control after restart and simulated kill -9 following idle unloads', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2027-01-01T00:00:00.000Z'));

    const dirCtrl = mkTempDir();
    const dirTest = mkTempDir();
    const txCtrl = path.join(dirCtrl, 'tx');
    const txTest = path.join(dirTest, 'tx');

    const tsCtrl = new TopicStore(path.join(dirCtrl, 'topics.json'), 30);
    const rCtrl = new WebRoom(INSTANCE, tsCtrl);
    const sCtrl = eagerStore(txCtrl);
    rCtrl.useTranscripts(sCtrl);

    const tsTest = new TopicStore(path.join(dirTest, 'topics.json'), 30);
    const rTest = new WebRoom(INSTANCE, tsTest);
    const sTest = countingStore(txTest);
    rTest.useTranscripts(sTest);

    const t1 = 'c0000001';
    const t2 = 'c0000002';
    const initEntries = [
      { id: t1, lastAt: Date.now(), said: ['one'] },
      { id: t2, lastAt: Date.now(), said: ['two'] },
    ];
    tsCtrl.restore(initEntries);
    tsTest.restore(initEntries);
    for (const id of [t1, t2]) {
      rCtrl.post(id, { own: true, html: `<p>hi ${id}</p>` }, `hi ${id}`);
      rTest.post(id, { own: true, html: `<p>hi ${id}</p>` }, `hi ${id}`);
    }

    // Wait for routine async write (KEEP_MS) so files are on disk, then unload t1/t2 in rTest
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all([
      flushWrites(rCtrl, sCtrl.savePromises),
      flushWrites(rTest, sTest.savePromises),
    ]);
    vi.setSystemTime(Date.now() + IDLE_UNLOAD_MS + 1_000);
    expect(rTest.unloadIdle()).toBe(2);

    // Post another message to t2, let routine write land, then simulate kill -9 (no dispose(), leftover .tmp)
    rCtrl.post(t2, { own: false, html: '<p>after unload</p>' }, 'after unload');
    rTest.post(t2, { own: false, html: '<p>after unload</p>' }, 'after unload');
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.all([
      flushWrites(rCtrl, sCtrl.savePromises),
      flushWrites(rTest, sTest.savePromises),
    ]);
    tsCtrl.save();
    tsTest.save();
    fs.writeFileSync(path.join(txTest, `${t2}.json.tmp`), '[{"partial":', 'utf8');

    // Boot fresh processes (simulating restart after kill -9)
    vi.setSystemTime(Date.now() + 10_000);
    const rCtrl2 = new WebRoom(INSTANCE, new TopicStore(path.join(dirCtrl, 'topics.json'), 30));
    rCtrl2.useTranscripts(eagerStore(txCtrl));

    const rTest2 = new WebRoom(INSTANCE, new TopicStore(path.join(dirTest, 'topics.json'), 30));
    rTest2.useTranscripts(diskTranscriptStore(txTest));

    for (const id of [t1, t2]) {
      expect(normalizeSnapshot(rTest2.snapshot(id))).toEqual(normalizeSnapshot(rCtrl2.snapshot(id)));
      expect(rTest2.history(id, {})).toEqual(rCtrl2.history(id, {}));
    }
    expect(fs.existsSync(path.join(txTest, `${t2}.json.tmp`))).toBe(false);

    rCtrl2.dispose();
    rTest2.dispose();
  });
});
