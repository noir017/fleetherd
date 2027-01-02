import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebuiConfigSchema } from '../../config/platform-schemas.js';
import { diskDownloadStore, diskTranscriptStore, diskUploadStore } from './index.js';
import type { WebEvent } from './protocol.js';
import {
  TopicStore,
  WebRoom,
  type Kept,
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-ondemand-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

/** Wrap a real `diskTranscriptStore` to force the legacy eager `load()` path for differential comparison. */
function eagerStore(dir: string): TranscriptStore {
  const real = diskTranscriptStore(dir);
  return {
    load: () => real.load(),
    save: (topicId, messages) => real.save(topicId, messages),
    saveNow: (topicId, messages) => real.saveNow(topicId, messages),
    drop: (topicId) => real.drop(topicId),
  };
}

/** Wrap a `diskTranscriptStore` to count `loadTopic` calls per topic. */
function countingStore(dir: string): TranscriptStore & { reads: Map<string, number> } {
  const real = diskTranscriptStore(dir);
  const reads = new Map<string, number>();
  return {
    reads,
    load: () => real.load(),
    listTopics: () => real.listTopics!(),
    loadTopic: (topicId: string): TranscriptReadResult => {
      reads.set(topicId, (reads.get(topicId) ?? 0) + 1);
      return real.loadTopic!(topicId);
    },
    save: (topicId, messages) => real.save(topicId, messages),
    saveNow: (topicId, messages) => real.saveNow(topicId, messages),
    drop: (topicId) => real.drop(topicId),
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

function snapshotFiles(dir: string): Record<string, string> {
  if (!fs.existsSync(dir)) return {};
  const out: Record<string, string> = {};
  for (const name of fs.readdirSync(dir).sort()) {
    out[name] = fs.readFileSync(path.join(dir, name), 'utf8');
  }
  return out;
}

describe('on-demand transcript loading', () => {
  it('scans summaries at startup, reads body once on first access, and never overwrites unloaded topics on dispose', () => {
    const dir = mkTempDir();
    const topicsFile = path.join(dir, 'topics.json');
    const txDir = path.join(dir, 'transcripts');

    const topics1 = new TopicStore(topicsFile, 30);
    const room1 = new WebRoom(INSTANCE, topics1);
    room1.useTranscripts(diskTranscriptStore(txDir));
    const t1 = topics1.create('alpha').id;
    const t2 = topics1.create('beta').id;
    const t3 = topics1.create('gamma').id;
    room1.post(t1, { own: true, html: '<p>a1</p>' }, 'a1');
    room1.post(t1, { own: false, html: '<p>a2</p>', card: 'status-card' }, 'a2');
    room1.post(t2, { own: true, html: '<p>b1</p>' }, 'b1');
    room1.post(t3, { own: true, html: '<p>c1</p>' }, 'c1');
    room1.dispose();

    const t2Before = fs.readFileSync(path.join(txDir, `${t2}.json`), 'utf8');
    const t3Before = fs.readFileSync(path.join(txDir, `${t3}.json`), 'utf8');

    const store2 = countingStore(txDir);
    const topics2 = new TopicStore(topicsFile, 30);
    const room2 = new WebRoom(INSTANCE, topics2);
    room2.useTranscripts(store2);

    // Startup scanned each topic once to build summaries.
    expect(store2.reads.get(t1)).toBe(1);
    expect(store2.reads.get(t2)).toBe(1);
    expect(store2.reads.get(t3)).toBe(1);

    // Global queries do not trigger any body reads.
    const list = room2.topicList();
    expect(list.find((t) => t.id === t1)?.msgCount).toBe(2);
    expect(list.find((t) => t.id === t2)?.msgCount).toBe(1);
    expect(store2.reads.get(t1)).toBe(1);
    expect(store2.reads.get(t2)).toBe(1);

    // First body access loads t1 once; repeated accesses do not re-read disk.
    const snap1 = room2.snapshot(t1);
    expect(snap1?.messages.map((m) => m.id)).toEqual(['w1', 'w2']);
    expect(store2.reads.get(t1)).toBe(2);
    expect(room2.history(t1, {}).map((m) => m.content)).toEqual(['a1', 'a2']);
    expect(room2.recard(t1, 'status-card', 'a2-updated')).toBe('w2');
    expect(store2.reads.get(t1)).toBe(2);
    expect(store2.reads.get(t2)).toBe(1);
    expect(store2.reads.get(t3)).toBe(1);

    // Disposing without touching t2/t3 must not overwrite their disk files.
    room2.dispose();
    expect(fs.readFileSync(path.join(txDir, `${t2}.json`), 'utf8')).toBe(t2Before);
    expect(fs.readFileSync(path.join(txDir, `${t3}.json`), 'utf8')).toBe(t3Before);
  });

  it('matches eager startup-load mode byte-for-byte on API responses and final disk files across randomized operations', () => {
    const compareViews = (rE: WebRoom, rL: WebRoom, tid: string) => {
      expect(normalizeSnapshot(rL.snapshot(tid))).toEqual(normalizeSnapshot(rE.snapshot(tid)));
      expect(rL.messagesPage(tid, 1_000_000, 10)).toEqual({
        ...rE.messagesPage(tid, 1_000_000, 10),
        epoch: rL.messagesPage(tid, 1_000_000, 10)?.epoch,
      });
      expect(rL.history(tid, { limit: 15 })).toEqual(rE.history(tid, { limit: 15 }));
      const evE: WebEvent[] = [];
      const evL: WebEvent[] = [];
      const uE = rE.subscribe(tid, (_id, ev) => evE.push(ev));
      const uL = rL.subscribe(tid, (_id, ev) => evL.push(ev));
      uE();
      uL();
      expect(normalizeSnapshot(evL)).toEqual(normalizeSnapshot(evE));
    };

    const runSeed = (seed: number) => {
      const rng = makeRng(seed);
      const dirEager = mkTempDir();
      const dirLazy = mkTempDir();
      const topicsFileEager = path.join(dirEager, 'topics.json');
      const topicsFileLazy = path.join(dirLazy, 'topics.json');
      const txEager = path.join(dirEager, 'tx');
      const txLazy = path.join(dirLazy, 'tx');

      let now = 1_767_200_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => {
        now += 10;
        return now;
      });

      const bootPair = () => {
        const bootNow = now;
        const tsE = new TopicStore(topicsFileEager, 20);
        const rE = new WebRoom(INSTANCE, tsE);
        rE.useTranscripts(eagerStore(txEager));
        now = bootNow;
        const tsL = new TopicStore(topicsFileLazy, 20);
        const rL = new WebRoom(INSTANCE, tsL);
        rL.useTranscripts(diskTranscriptStore(txLazy));
        return { tsE, tsL, rE, rL };
      };

      let { tsE, tsL, rE, rL } = bootPair();
      const topicIds: string[] = [];
      const msgIds = new Map<string, string[]>();
      const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)]!;

      for (let i = 0; i < 6; i += 1) {
        const t = tsE.create(`topic-${i}`);
        tsL.restore([{ id: t.id, lastAt: t.lastAt, said: [`topic-${i}`] }]);
        tsL.rename(t.id, `topic-${i}`);
        topicIds.push(t.id);
        msgIds.set(t.id, []);
      }
      tsE.save();
      fs.copyFileSync(topicsFileEager, topicsFileLazy);
      rE.dispose();
      rL.dispose();
      ({ tsE, tsL, rE, rL } = bootPair());

      let turnCounter = 0;
      const runMutation = (op: number, step: number, tid: string, ids: string[]) => {
        if (op < 0.34) {
          const own = rng() < 0.4;
          const card = !own && rng() < 0.2 ? `card-${step % 3}` : undefined;
          const text = `msg-${step}-${own ? 'u' : 'a'}`;
          const part = { own, html: `<p>${text}</p>`, ...(card ? { card } : {}) };
          const savedNow = now;
          const mE = rE.post(tid, part, text);
          now = savedNow;
          const mL = rL.post(tid, part, text);
          expect(mL).toEqual(mE);
          ids.push(mE.id);
          if (own && rng() < 0.3) {
            turnCounter += 1;
            rE.markRewindTurn(tid, mE.id, turnCounter);
            rL.markRewindTurn(tid, mE.id, turnCounter);
          }
        } else if (op < 0.48 && ids.length > 0) {
          const id = pick(ids);
          const text = `edited-${step}`;
          let errE: unknown;
          let errL: unknown;
          try { rE.revise(tid, id, text); } catch (e) { errE = e; }
          try { rL.revise(tid, id, text); } catch (e) { errL = e; }
          expect(Boolean(errL)).toBe(Boolean(errE));
        } else if (op < 0.58 && ids.length > 0) {
          const id = pick(ids);
          const on = rng() < 0.7;
          rE.react(tid, id, '✅', on);
          rL.react(tid, id, '✅', on);
        } else if (op < 0.66 && ids.length > 0) {
          const id = pick(ids);
          rE.remove(tid, id);
          rL.remove(tid, id);
        } else if (op < 0.73) {
          const card = `card-${step % 3}`;
          expect(rL.recard(tid, card, `card-text-${step}`)).toBe(rE.recard(tid, card, `card-text-${step}`));
        } else if (op < 0.79 && turnCounter > 0) {
          const t = Math.max(1, turnCounter - Math.floor(rng() * 3));
          expect(rL.rewindTopic(tid, t, `rewind-${step}`)).toBe(rE.rewindTopic(tid, t, `rewind-${step}`));
        }
      };

      for (let step = 0; step < 120; step += 1) {
        const op = rng();
        const tid = pick(topicIds);
        const ids = msgIds.get(tid) ?? [];
        if (op < 0.79) {
          runMutation(op, step, tid, ids);
        } else if (op < 0.90) {
          compareViews(rE, rL, tid);
        } else {
          rE.dispose();
          rL.dispose();
          ({ tsE, tsL, rE, rL } = bootPair());
        }
      }

      for (const tid of topicIds) {
        expect(normalizeSnapshot(rL.snapshot(tid))).toEqual(normalizeSnapshot(rE.snapshot(tid)));
        expect(rL.history(tid, {})).toEqual(rE.history(tid, {}));
      }
      rE.dispose();
      rL.dispose();
      expect(snapshotFiles(txLazy)).toEqual(snapshotFiles(txEager));
    };

    for (const seed of [101, 202, 303]) runSeed(seed);
  });

  it('preserves damaged transcript files on read failure, exposes transcriptDamaged, and sets aside on write', () => {
    const dir = mkTempDir();
    const topicsFile = path.join(dir, 'topics.json');
    const txDir = path.join(dir, 'transcripts');
    fs.mkdirSync(txDir, { recursive: true });

    const topics1 = new TopicStore(topicsFile, 30);
    const tDamaged = topics1.create('broken').id;
    const tLateDamaged = topics1.create('breaks-later').id;
    topics1.save();

    const rawBroken = '[{"text":"cut-off';
    fs.writeFileSync(path.join(txDir, `${tDamaged}.json`), rawBroken, { mode: 0o600 });
    const validKept: Kept[] = [
      { text: 'ok', msg: { id: 'w1', own: true, html: '<p>ok</p>', at: 100, g: 1, buttons: [], reactions: [] } },
    ];
    fs.writeFileSync(path.join(txDir, `${tLateDamaged}.json`), JSON.stringify(validKept), { mode: 0o600 });

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const topics2 = new TopicStore(topicsFile, 30);
    const room2 = new WebRoom(INSTANCE, topics2);
    room2.useTranscripts(diskTranscriptStore(txDir));

    // Startup read failure: file stays untouched, UI gets transcriptDamaged: true (not stale).
    const snap = room2.snapshot(tDamaged);
    expect(snap?.transcriptDamaged).toBe(true);
    expect(snap?.stale).toBeUndefined();
    expect(fs.readFileSync(path.join(txDir, `${tDamaged}.json`), 'utf8')).toBe(rawBroken);

    // On-demand read failure: file corrupted AFTER startup, before opening.
    const rawLateBroken = '{not-json';
    fs.writeFileSync(path.join(txDir, `${tLateDamaged}.json`), rawLateBroken, { mode: 0o600 });
    const lateSnap = room2.snapshot(tLateDamaged);
    expect(lateSnap?.transcriptDamaged).toBe(true);
    expect(fs.readFileSync(path.join(txDir, `${tLateDamaged}.json`), 'utf8')).toBe(rawLateBroken);

    // Posting a new message and saving sets aside the damaged file as `.damaged-*` instead of overwriting it.
    room2.post(tDamaged, { own: true, html: '<p>fresh</p>' }, 'fresh');
    room2.dispose();

    const copies = fs.readdirSync(txDir).filter((n) => n.startsWith(`${tDamaged}.json.damaged-`));
    expect(copies).toHaveLength(1);
    expect(fs.readFileSync(path.join(txDir, copies[0]!), 'utf8')).toBe(rawBroken);
    const freshKept = JSON.parse(fs.readFileSync(path.join(txDir, `${tDamaged}.json`), 'utf8')) as Kept[];
    expect(freshKept.map((k) => k.text)).toEqual(['fresh']);

    // Untouched late-damaged topic still has its original file intact on disk.
    expect(fs.readFileSync(path.join(txDir, `${tLateDamaged}.json`), 'utf8')).toBe(rawLateBroken);
    expect(errSpy).toHaveBeenCalled();
  });

  it('refuses to overwrite a damaged transcript when it cannot be set aside', () => {
    const dir = mkTempDir();
    const topicsFile = path.join(dir, 'topics.json');
    const txDir = path.join(dir, 'transcripts');
    fs.mkdirSync(txDir, { recursive: true });

    const topics1 = new TopicStore(topicsFile, 30);
    const tid = topics1.create('unmovable').id;
    topics1.save();

    const rawBroken = 'not-json-at-all';
    const filePath = path.join(txDir, `${tid}.json`);
    fs.writeFileSync(filePath, rawBroken, { mode: 0o600 });

    vi.spyOn(console, 'error').mockImplementation(() => {});
    const store = diskTranscriptStore(txDir);
    const topics2 = new TopicStore(topicsFile, 30);
    const room2 = new WebRoom(INSTANCE, topics2);
    room2.useTranscripts(store);

    // Simulate rename failing when trying to set aside the damaged file.
    const realRename = fs.renameSync.bind(fs);
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(from) === filePath && String(to).includes('.damaged-')) {
        const err = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        throw err;
      }
      return realRename(from, to);
    });

    room2.post(tid, { own: true, html: '<p>new</p>' }, 'new');
    room2.dispose();

    // Original damaged file must still be untouched, and no .tmp left behind.
    expect(fs.readFileSync(filePath, 'utf8')).toBe(rawBroken);
    expect(fs.readdirSync(txDir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('recovers cleanly from killed mid-write .tmp files without losing messages', () => {
    const dir = mkTempDir();
    const topicsFile = path.join(dir, 'topics.json');
    const txDir = path.join(dir, 'transcripts');
    fs.mkdirSync(txDir, { recursive: true });

    const topics1 = new TopicStore(topicsFile, 30);
    const tid = topics1.create('killed-write').id;
    topics1.save();

    const validKept: Kept[] = [
      { text: 'kept-1', msg: { id: 'w1', own: true, html: '<p>kept-1</p>', at: 100, g: 1, buttons: [], reactions: [] } },
      { text: 'kept-2', msg: { id: 'w2', own: false, html: '<p>kept-2</p>', at: 200, g: 1, buttons: [], reactions: [] } },
    ];
    fs.writeFileSync(path.join(txDir, `${tid}.json`), JSON.stringify(validKept), { mode: 0o600 });
    fs.writeFileSync(path.join(txDir, `${tid}.json.tmp`), '[{"text":"half-written', { mode: 0o600 });
    fs.writeFileSync(path.join(txDir, `${tid}.json.exit.tmp`), '[', { mode: 0o600 });

    const topics2 = new TopicStore(topicsFile, 30);
    const room2 = new WebRoom(INSTANCE, topics2);
    room2.useTranscripts(diskTranscriptStore(txDir));

    expect(fs.readdirSync(txDir)).toEqual([`${tid}.json`]);
    expect(room2.history(tid, {}).map((m) => m.content)).toEqual(['kept-1', 'kept-2']);
    room2.dispose();
  });

  it('hydrates an unloaded topic before applying a new message so old messages and seq numbers are preserved', () => {
    const dir = mkTempDir();
    const topicsFile = path.join(dir, 'topics.json');
    const txDir = path.join(dir, 'transcripts');

    const topics1 = new TopicStore(topicsFile, 30);
    const room1 = new WebRoom(INSTANCE, topics1);
    room1.useTranscripts(diskTranscriptStore(txDir));
    const tid = topics1.create('busy').id;
    room1.post(tid, { own: true, html: '<p>old-1</p>' }, 'old-1');
    room1.post(tid, { own: false, html: '<p>old-2</p>' }, 'old-2');
    room1.dispose();

    // Restart: topic is unloaded. A new message arrives before any browser opens it.
    const topics2 = new TopicStore(topicsFile, 30);
    const room2 = new WebRoom(INSTANCE, topics2);
    room2.useTranscripts(diskTranscriptStore(txDir));
    const m3 = room2.post(tid, { own: false, html: '<p>new-3</p>' }, 'new-3');
    expect(m3.id).toBe('w3');

    const page = room2.messagesPage(tid, 100, 10);
    expect(page?.messages.map((m) => m.id)).toEqual(['w1', 'w2', 'w3']);
    expect(page?.oldestSeq).toBe(1);
    room2.dispose();

    // Restart again: all 3 messages persisted cleanly.
    const topics3 = new TopicStore(topicsFile, 30);
    const room3 = new WebRoom(INSTANCE, topics3);
    room3.useTranscripts(diskTranscriptStore(txDir));
    expect(room3.history(tid, {}).map((m) => m.content)).toEqual(['old-1', 'old-2', 'new-3']);
    room3.dispose();
  });

  it('deletes, clears, and evicts unloaded topics from disk without loading their bodies', () => {
    const dir = mkTempDir();
    const topicsFile = path.join(dir, 'topics.json');
    const txDir = path.join(dir, 'transcripts');

    const topics1 = new TopicStore(topicsFile, 4);
    const room1 = new WebRoom({ ...INSTANCE, maxTopics: 4 }, topics1);
    room1.useTranscripts(diskTranscriptStore(txDir));
    const tDel = topics1.create('to-delete').id;
    const tEvict = topics1.create('to-evict').id;
    const tClear = topics1.create('to-clear').id;
    const tStar = topics1.create('starred').id;
    topics1.star(tStar, true);
    for (const tid of [tDel, tEvict, tClear, tStar]) {
      room1.post(tid, { own: true, html: `<p>${tid}</p>` }, tid);
    }
    room1.dispose();

    // Restart with counting store.
    const store2 = countingStore(txDir);
    const topics2 = new TopicStore(topicsFile, 4);
    const room2 = new WebRoom({ ...INSTANCE, maxTopics: 4 }, topics2);
    room2.useTranscripts(store2);
    expect(fs.readdirSync(txDir).sort()).toEqual([tClear, tDel, tEvict, tStar].map((id) => `${id}.json`).sort());

    // Delete unloaded topic: file removed without a second loadTopic.
    room2.deleteTopic(tDel);
    expect(fs.existsSync(path.join(txDir, `${tDel}.json`))).toBe(false);
    expect(store2.reads.get(tDel)).toBe(1);

    // Clear topics: unstarred unloaded topics deleted; starred unloaded topic kept!
    room2.clearTopics();
    expect(fs.existsSync(path.join(txDir, `${tEvict}.json`))).toBe(false);
    expect(fs.existsSync(path.join(txDir, `${tClear}.json`))).toBe(false);
    expect(fs.existsSync(path.join(txDir, `${tStar}.json`))).toBe(true);
    expect(store2.reads.get(tEvict)).toBe(1);
    expect(store2.reads.get(tClear)).toBe(1);
    expect(store2.reads.get(tStar)).toBe(1);

    // Starred topic still opens with its original message intact.
    expect(room2.history(tStar, {}).map((m) => m.content)).toEqual([tStar]);
    room2.dispose();
  });

  it('strips buttons and workdir and restores file.view when an unloaded topic is opened on demand', async () => {
    const dir = mkTempDir();
    const topicsFile = path.join(dir, 'topics.json');
    const txDir = path.join(dir, 'transcripts');
    const upDir = path.join(dir, 'uploads');
    const dlFile = path.join(dir, 'downloads.json');

    const topics1 = new TopicStore(topicsFile, 30);
    const room1 = new WebRoom(INSTANCE, topics1);
    room1.downloadTable.useUploads(diskUploadStore(upDir));
    room1.useTranscripts(diskTranscriptStore(txDir));
    room1.downloadTable.useDownloads(diskDownloadStore(dlFile, upDir));
    const tid = topics1.create('with-file').id;
    const saved = diskUploadStore(upDir).save('report.md', Buffer.from('# hi\n').toString('base64'));
    await saved.ready;
    const url = room1.downloadTable.publish(saved.path, 'report.md', { ready: saved.ready });
    room1.post(
      tid,
      {
        own: false,
        html: '<p>here</p>',
        file: { name: 'report.md', url },
        buttons: [{ id: 'b1', label: 'Click' }],
        workdir: {
          agentId: 'codex',
          root: '/tmp',
          current: '/tmp',
          browsing: '/tmp',
          breadcrumbs: [],
          selectCurrent: { path: '/tmp', buttonId: 'pick', current: true, root: true },
          entries: [],
          truncated: 0,
        },
      },
      'here'
    );
    room1.dispose();

    // Restart: topic is unloaded; downloads stay alive via summary, and opening restores `file.view`.
    const topics2 = new TopicStore(topicsFile, 30);
    const room2 = new WebRoom(INSTANCE, topics2);
    room2.downloadTable.useUploads(diskUploadStore(upDir));
    room2.useTranscripts(diskTranscriptStore(txDir));
    room2.downloadTable.useDownloads(diskDownloadStore(dlFile, upDir));

    const snap = room2.snapshot(tid);
    expect(snap?.messages).toHaveLength(1);
    const msg = snap!.messages[0]!;
    expect(msg.buttons).toEqual([]);
    expect(msg.workdir).toBeUndefined();
    expect(msg.file?.url).toBe(url);
    expect(msg.file?.view).toBe(`view/${url.slice(2)}`);
    room2.dispose();
  });
});
