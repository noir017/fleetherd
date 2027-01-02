import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentCatalog } from '../../types.js';
import type { WebEvent, WebMessage } from './protocol.js';
import type { DownloadStore, KeptDownload, UploadStore } from './downloads.js';
import {
  TopicStore,
  WebRoom,
  type Kept,
  type TranscriptStore,
  type WebuiInstance,
} from './room.js';
import { summarizeMessages, type TranscriptSummary } from './transcript-summary.js';
import { countsAsNews } from './unread.js';

const MAX_MESSAGES = 1000;

function instance(): WebuiInstance {
  return {
    id: 'webui',
    type: 'webui',
    chat: { channels: [] },
    port: 0,
    host: '127.0.0.1',
    title: 'Test',
  } as unknown as WebuiInstance;
}

function catalog(): AgentCatalog {
  return {
    current: 'coder',
    groups: [{ name: '', agents: [{ id: 'coder', harness: 'claude', kind: 'Claude Code' }] }],
  };
}

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

interface MemoryTranscripts extends TranscriptStore {
  data: Map<string, Kept[]>;
}

function memoryTranscripts(): MemoryTranscripts {
  const data = new Map<string, Kept[]>();
  const stripView = (list: Kept[]): Kept[] =>
    list.map((k) => {
      if (!k.msg.file) return structuredClone(k);
      const { view: _drop, ...file } = k.msg.file;
      return { text: k.text, msg: { ...structuredClone(k.msg), file } };
    });
  return {
    data,
    load: () => new Map([...data].map(([k, v]) => [k, stripView(v)])),
    save: async (topicId, messages) => {
      data.set(topicId, stripView(messages));
    },
    saveNow: (topicId, messages) => {
      data.set(topicId, stripView(messages));
    },
    drop: (topicId) => {
      data.delete(topicId);
    },
  };
}

interface MemoryDownloads extends DownloadStore {
  kept: KeptDownload[];
  whole: boolean;
}

function memoryDownloads(): MemoryDownloads {
  const store: MemoryDownloads = {
    kept: [],
    whole: true,
    intact: () => store.whole,
    load: () => structuredClone(store.kept),
    save: (entries) => {
      store.kept = structuredClone(entries);
    },
  };
  return store;
}

interface MemoryUploads extends UploadStore {
  discarded: string[];
}

function memoryUploads(): MemoryUploads {
  let n = 0;
  const discarded: string[] = [];
  return {
    discarded,
    save: (name) => ({ path: `/uploads/${++n}-${name}`, ready: Promise.resolve() }),
    copy: async () => `/uploads/copy-${++n}`,
    discard: (p) => void discarded.push(p),
  };
}

interface OracleMsg {
  msg: WebMessage;
  text: string;
}

function oracleShowsToken(msgs: readonly OracleMsg[], token: string): boolean {
  return msgs.some(
    (s) => s.msg.file?.url === `f/${token}` || (s.msg.own === true && (s.msg.html.includes(token) || s.text.includes(token)))
  );
}

function assertSummaryMatchesOracle(actual: Readonly<TranscriptSummary> | undefined, oracle: readonly OracleMsg[]): void {
  const expected = summarizeMessages(oracle);
  if (oracle.length === 0 && actual === undefined) return;
  expect(actual).toBeDefined();
  expect(actual!.count).toBe(expected.count);
  expect(actual!.newsCount).toBe(expected.newsCount);
  expect(actual!.ownCount).toBe(expected.ownCount);
  expect(actual!.maxSeqId).toBe(expected.maxSeqId);
  expect(actual!.fileTokens).toEqual(expected.fileTokens);
  expect(actual!.quietFileTokens).toEqual(expected.quietFileTokens);
  expect(actual!.ownTokens).toEqual(expected.ownTokens);
}

function syncOf(room: WebRoom, topic: string): Extract<WebEvent, { t: 'sync' }> {
  let ev: WebEvent | undefined;
  const unsub = room.subscribe(topic, (_id, e) => {
    if (!ev) ev = e;
  });
  unsub();
  return ev as Extract<WebEvent, { t: 'sync' }>;
}

interface SeedFile {
  url: string;
  token: string;
  readable: boolean;
  quiet: boolean;
}

interface SimState {
  room: WebRoom;
  boot: () => WebRoom;
  rand: () => number;
  seed: number;
  oracle: Map<string, OracleMsg[]>;
  publishedTokens: Set<string>;
  turnsByTopic: Map<string, number[]>;
  seedFiles: SeedFile[];
  turnCounter: number;
}

function pick<T>(rand: () => number, arr: readonly T[]): T {
  return arr[Math.floor(rand() * arr.length)]!;
}

function pushOracle(oracle: Map<string, OracleMsg[]>, topicId: string, msg: WebMessage, text: string): void {
  const list = oracle.get(topicId) ?? [];
  if (list.length >= MAX_MESSAGES) list.shift();
  list.push({ msg, text });
  oracle.set(topicId, list);
}

function ensureTopics(state: SimState): string[] {
  while (state.room.topics.list().length < 4) {
    const t = state.room.topics.create(`t-${state.seed}-${state.room.topics.list().length}`);
    state.oracle.set(t.id, []);
    state.turnsByTopic.set(t.id, []);
  }
  return state.room.topics.list().map((t) => t.id);
}

async function checkAllInvariants(state: SimState, afterRestart = false): Promise<void> {
  for (const t of state.room.topics.list()) {
    const msgs = state.oracle.get(t.id) ?? [];
    assertSummaryMatchesOracle(state.room.topicSummary(t.id), msgs);

    const snap = state.room.snapshot(t.id);
    expect(snap).toBeDefined();
    expect(snap!.totalCount).toBe(msgs.filter((m) => countsAsNews(m.msg)).length);

    const launch = await state.room.launchPanel.launchData(t.id);
    expect(launch.agents !== undefined).toBe(msgs.length === 0);

    if (afterRestart) {
      expect(state.room.topicList().find((row) => row.id === t.id)?.msgCount).toBe(
        msgs.filter((m) => countsAsNews(m.msg)).length
      );
    }

    for (const token of state.publishedTokens) {
      const expectedShown = state.room.downloadTable.resolveDownload(token) !== undefined && oracleShowsToken(msgs, token);
      expect(state.room.downloadTable.publishedIn(t.id, token) !== undefined).toBe(expectedShown);
    }
  }
}

function stepPost(state: SimState, topicId: string, step: number): void {
  const { room, rand, oracle, seedFiles, turnsByTopic, publishedTokens } = state;
  const list = oracle.get(topicId) ?? [];
  const kindRoll = rand();
  if (kindRoll < 0.25) {
    const f = pick(rand, seedFiles);
    const text = rand() < 0.5 ? `see https://gw.example/f/${f.token}` : `hello ${step}`;
    const msg = room.post(topicId, { own: true, html: `<div class="raw">${text}</div>` }, text);
    pushOracle(oracle, topicId, msg, text);
    if (rand() < 0.5) {
      state.turnCounter += 1;
      room.markRewindTurn(topicId, msg.id, state.turnCounter);
      list[list.length - 1]!.msg = { ...list[list.length - 1]!.msg, rewindTurn: state.turnCounter };
      (turnsByTopic.get(topicId) ?? []).push(state.turnCounter);
    }
  } else if (kindRoll < 0.45) {
    const f = pick(rand, seedFiles);
    const name = f.readable ? 'plan.md' : 'report.pdf';
    const msg = room.post(
      topicId,
      {
        own: false,
        html: '',
        ...(f.quiet ? { quiet: true as const } : {}),
        file: { name, url: f.url, ...(f.readable ? { view: room.downloadTable.viewUrl(f.url) } : {}) },
      },
      ''
    );
    pushOracle(oracle, topicId, msg, '');
  } else if (kindRoll < 0.6) {
    const f = pick(rand, seedFiles);
    const text = `agent mentions ${f.url}`;
    const msg = room.post(topicId, { own: false, html: `<p>${text}</p>` }, text);
    pushOracle(oracle, topicId, msg, text);
  } else if (kindRoll < 0.72) {
    const msg = room.post(topicId, { own: false, html: '<p>compacted</p>', kind: 'compaction' }, 'compacted');
    pushOracle(oracle, topicId, msg, 'compacted');
  } else if (kindRoll < 0.84) {
    const msg = room.post(topicId, { own: false, html: '<p>card</p>', card: `c-${step % 3}` }, 'card');
    pushOracle(oracle, topicId, msg, 'card');
  } else {
    room.submit({
      topic: topicId,
      text: `pic ${step}`,
      files: [{ name: 'shot.png', mime: 'image/png', data: 'iVBORw0K' }],
    });
    const posted = syncOf(room, topicId).messages.at(-1)!;
    const shotMatch = /src="(f\/[0-9a-f]{32})"/.exec(posted.html);
    if (shotMatch?.[1]) publishedTokens.add(shotMatch[1].slice(2));
    pushOracle(oracle, topicId, posted, `pic ${step}`);
  }
}

function stepRestart(state: SimState): void {
  state.room.dispose();
  state.room = state.boot();
  for (const [tid, msgs] of state.oracle) {
    if (!state.room.topics.has(tid)) {
      state.oracle.delete(tid);
      continue;
    }
    for (const m of msgs) {
      m.msg = { ...m.msg, buttons: [] };
      if (m.msg.file) {
        const { view: _v, ...restFile } = m.msg.file;
        m.msg = { ...m.msg, file: restFile };
      }
    }
  }
  let globalMax = 0;
  for (const msgs of state.oracle.values()) {
    globalMax = Math.max(globalMax, summarizeMessages(msgs).maxSeqId);
  }
  const probeTopic = ensureTopics(state)[0]!;
  const probe = state.room.post(probeTopic, { own: false, html: '<p>probe</p>' }, 'probe');
  const probeN = Number(/^w(\d+)$/.exec(probe.id)?.[1] ?? 0);
  expect(probeN).toBeGreaterThan(globalMax);
  pushOracle(state.oracle, probeTopic, probe, 'probe');
}

function stepRewind(state: SimState, topicId: string, list: OracleMsg[]): void {
  const turns = state.turnsByTopic.get(topicId) ?? [];
  if (turns.length === 0) return;
  const turn = pick(state.rand, turns);
  const idx = list.findIndex((m) => m.msg.rewindTurn === turn);
  const ok = state.room.rewindTopic(topicId, turn, 'rewound');
  expect(ok).toBe(idx >= 0);
  if (idx < 0) return;
  const kept = list.slice(0, idx);
  for (let i = idx; i < list.length; i += 1) {
    if (list[i]!.msg.card !== undefined) kept.push(list[i]!);
  }
  state.oracle.set(topicId, kept);
}

function stepClear(state: SimState, currentIds: readonly string[]): void {
  state.room.starTopic(pick(state.rand, currentIds), true);
  const fresh = state.room.clearTopics();
  const surviving = new Set(state.room.topics.list().map((t) => t.id));
  for (const k of [...state.oracle.keys()]) {
    if (!surviving.has(k)) {
      state.oracle.delete(k);
      state.turnsByTopic.delete(k);
    }
  }
  if (!state.oracle.has(fresh.id)) {
    state.oracle.set(fresh.id, []);
    state.turnsByTopic.set(fresh.id, []);
  }
}

async function runRandomStep(state: SimState, step: number): Promise<void> {
  const currentIds = ensureTopics(state);
  const topicId = pick(state.rand, currentIds);
  const list = state.oracle.get(topicId) ?? [];
  const op = state.rand();

  if (op < 0.34) {
    stepPost(state, topicId, step);
  } else if (op < 0.48 && list.length > 0) {
    const target = pick(state.rand, list);
    const f = pick(state.rand, state.seedFiles);
    const nextText = state.rand() < 0.5 ? `edited ${f.token} ${step}` : `edited plain ${step}`;
    state.room.revise(topicId, target.msg.id, nextText);
    target.text = nextText;
    if (target.msg.own) target.msg = { ...target.msg, html: state.room.htmlOf(topicId, target.msg.id) };
  } else if (op < 0.62 && list.length > 0) {
    const idx = Math.floor(state.rand() * list.length);
    state.room.remove(topicId, list[idx]!.msg.id);
    list.splice(idx, 1);
  } else if (op < 0.74) {
    stepRewind(state, topicId, list);
  } else if (op < 0.82) {
    stepClear(state, currentIds);
  } else if (op < 0.90 && currentIds.length > 1) {
    state.room.deleteTopic(topicId);
    state.oracle.delete(topicId);
    state.turnsByTopic.delete(topicId);
  } else {
    stepRestart(state);
    await checkAllInvariants(state, true);
    return;
  }
  await checkAllInvariants(state, false);
}

describe('TranscriptSummary', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-summary-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('matches full-transcript scan across randomized posts, edits, deletes, rewinds, overflow, clears, files, and restarts', async () => {
    const seeds = [1, 7, 42, 1337, 9001];
    for (const seed of seeds) {
      const topicFile = path.join(dir, `topics-${seed}.json`);
      const transcripts = memoryTranscripts();
      const downloads = memoryDownloads();
      const uploads = memoryUploads();

      const boot = (): WebRoom => {
        const r = new WebRoom(instance(), new TopicStore(topicFile));
        r.useAgentCatalog(() => catalog());
        r.downloadTable.useUploads(uploads);
        r.useTranscripts(transcripts);
        r.downloadTable.useDownloads(downloads);
        return r;
      };

      const state: SimState = {
        room: boot(),
        boot,
        rand: makeRng(seed),
        seed,
        oracle: new Map(),
        publishedTokens: new Set(),
        turnsByTopic: new Map(),
        seedFiles: [],
        turnCounter: 0,
      };
      const ids = ensureTopics(state);
      for (let i = 0; i < 6; i += 1) {
        const readable = i % 2 === 0;
        const quiet = i === 5;
        const name = readable ? `doc-${i}.md` : `bin-${i}.pdf`;
        const url = (await state.room.downloadTable.publishCopy(`/work/${name}`, name, quiet))!;
        const token = url.slice(2);
        state.publishedTokens.add(token);
        state.seedFiles.push({ url, token, readable, quiet });
      }

      for (let step = 0; step < 180; step += 1) {
        await runRandomStep(state, step);
      }

      // Overflow eviction (> MAX_MESSAGES) in one topic: push 1015 messages including early files & own messages
      const overflowTopic = ids[0] && state.room.topics.has(ids[0]) ? ids[0] : ensureTopics(state)[0]!;
      const earlyFile = (await state.room.downloadTable.publishCopy('/work/early.md', 'early.md'))!;
      state.publishedTokens.add(earlyFile.slice(2));
      const earlyMsg = state.room.post(
        overflowTopic,
        { own: false, html: '', file: { name: 'early.md', url: earlyFile } },
        ''
      );
      pushOracle(state.oracle, overflowTopic, earlyMsg, '');
      const earlyOwn = state.room.post(overflowTopic, { own: true, html: `<div class="raw">${earlyFile}</div>` }, earlyFile);
      pushOracle(state.oracle, overflowTopic, earlyOwn, earlyFile);
      for (let i = 0; i < MAX_MESSAGES + 5; i += 1) {
        const msg = state.room.post(overflowTopic, { own: false, html: `<p>m${i}</p>` }, `m${i}`);
        pushOracle(state.oracle, overflowTopic, msg, `m${i}`);
      }
      await checkAllInvariants(state, false);
      expect(state.room.topicSummary(overflowTopic)?.count).toBe(MAX_MESSAGES);
      expect(state.room.topicSummary(overflowTopic)?.ownCount).toBe(0);
      expect(state.room.downloadTable.publishedIn(overflowTopic, earlyFile.slice(2))).toBeUndefined();

      state.room.dispose();
    }
  });

  it('keeps referenced uploads/downloads across restart, drops unreferenced ones, and deletes nothing when topic list is damaged', async () => {
    const topicFile = path.join(dir, 'topics-files.json');
    const transcripts = memoryTranscripts();
    const downloads = memoryDownloads();
    const uploads = memoryUploads();

    const boot = (): WebRoom => {
      const r = new WebRoom(instance(), new TopicStore(topicFile));
      r.downloadTable.useUploads(uploads);
      r.useTranscripts(transcripts);
      r.downloadTable.useDownloads(downloads);
      return r;
    };

    const before = boot();
    const t1 = before.topics.create('active').id;
    const t2 = before.topics.create('deleted-later').id;

    // 1. Uploaded picture in own message -> must survive
    before.submit({ topic: t1, text: 'pic', files: [{ name: 'pic.png', mime: 'image/png', data: 'iVBORw0K' }] });
    const picUrl = /src="(f\/[0-9a-f]{32})"/.exec(syncOf(before, t1).messages.at(-1)!.html)![1]!;

    // 2. Gateway-posted readable file -> must survive with view restored
    const planUrl = (await before.downloadTable.publishCopy('/work/plan.md', 'plan.md'))!;
    before.post(t1, { own: false, html: '', file: { name: 'plan.md', url: planUrl, view: before.downloadTable.viewUrl(planUrl) } }, '');

    // 3. Pasted link in own message -> must survive
    const pastedUrl = (await before.downloadTable.publishCopy('/work/notes.txt', 'notes.txt'))!;
    before.submit({ topic: t1, text: `check ${pastedUrl}` });

    // 4. File referenced only by agent text -> must be discarded
    const agentQuotedUrl = (await before.downloadTable.publishCopy('/work/secret.txt', 'secret.txt'))!;
    before.post(t1, { own: false, html: `<p>${agentQuotedUrl}</p>` }, agentQuotedUrl);

    // 5. File whose message was deleted -> must be discarded
    const deletedMsgUrl = (await before.downloadTable.publishCopy('/work/gone.md', 'gone.md'))!;
    const goneMsg = before.post(t1, { own: false, html: '', file: { name: 'gone.md', url: deletedMsgUrl } }, '');
    before.remove(t1, goneMsg.id);

    // 6. File on a deleted topic -> must be discarded
    const deletedTopicUrl = (await before.downloadTable.publishCopy('/work/old.md', 'old.md'))!;
    before.post(t2, { own: false, html: '', file: { name: 'old.md', url: deletedTopicUrl } }, '');
    before.deleteTopic(t2);

    before.dispose();

    const after = boot();
    for (const url of [picUrl, planUrl, pastedUrl]) {
      expect(after.downloadTable.resolveDownload(url.slice(2))).toBeDefined();
      expect(after.downloadTable.publishedIn(t1, url.slice(2))).toBeDefined();
    }
    for (const url of [agentQuotedUrl, deletedMsgUrl, deletedTopicUrl]) {
      expect(after.downloadTable.resolveDownload(url.slice(2))).toBeUndefined();
    }
    const planMsg = syncOf(after, t1).messages.find((m) => m.file?.url === planUrl);
    expect(planMsg?.file?.view).toBe(planUrl.replace(/^f\//, 'view/'));

    // Now corrupt the topic list on disk and add an orphan download: nothing may be deleted!
    const orphanUrl = (await after.downloadTable.publishCopy('/work/orphan.txt', 'orphan.txt'))!;
    after.dispose();
    const discardedBeforeDamage = uploads.discarded.length;
    fs.writeFileSync(topicFile, '{not valid json');

    const damaged = boot();
    expect(damaged.topics.complete).toBe(false);
    expect(damaged.downloadTable.resolveDownload(orphanUrl.slice(2))).toBeDefined();
    expect(uploads.discarded.length).toBe(discardedBeforeDamage);
    damaged.dispose();
  });

  it('settles spoken from summary, staying inconclusive on a full 1000-message ring with no own messages', () => {
    const topicFile = path.join(dir, 'topics-spoken.json');
    const transcripts = memoryTranscripts();
    const [tEmpty, tBotOnly, tSpoken, tFullBot, tFullSpoken] = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc', 'dddddddd', 'eeeeeeee'];
    const row = (title: string): Record<string, unknown> => ({ title, lastAt: 1, scheduled: true, task: 't1' });
    fs.writeFileSync(
      topicFile,
      JSON.stringify({
        [tEmpty!]: row('empty'),
        [tBotOnly!]: row('bot-only'),
        [tSpoken!]: row('spoken'),
        [tFullBot!]: row('full-bot'),
        [tFullSpoken!]: row('full-spoken'),
      })
    );

    const makeMsg = (n: number, own: boolean): Kept => ({
      text: `m${n}`,
      msg: { id: `w${n}`, own, html: `<p>m${n}</p>`, at: 1000 + n, g: 1, buttons: [], reactions: [] },
    });
    transcripts.data.set(tBotOnly!, [makeMsg(1, false), makeMsg(2, false)]);
    transcripts.data.set(tSpoken!, [makeMsg(3, false), makeMsg(4, true)]);
    transcripts.data.set(
      tFullBot!,
      Array.from({ length: MAX_MESSAGES }, (_, i) => makeMsg(10 + i, false))
    );
    transcripts.data.set(
      tFullSpoken!,
      Array.from({ length: MAX_MESSAGES }, (_, i) => makeMsg(2000 + i, i === MAX_MESSAGES - 1))
    );

    const room = new WebRoom(instance(), new TopicStore(topicFile));
    room.useTranscripts(transcripts);

    expect(room.topics.get(tEmpty!)?.spoken).toBeUndefined();
    expect(room.topics.get(tBotOnly!)?.spoken).toBe(false);
    expect(room.topics.get(tSpoken!)?.spoken).toBe(true);
    expect(room.topics.get(tFullBot!)?.spoken).toBeUndefined();
    expect(room.topics.get(tFullSpoken!)?.spoken).toBe(true);
    room.dispose();
  });
});
