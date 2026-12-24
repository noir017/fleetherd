import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebuiConfigSchema } from '../../config/platform-schemas.js';
import type { IterateMark } from '../workbench.js';
import { createWebuiAdapter, diskTranscriptStore } from './index.js';
import { fakeIteratePanel } from './iterate.test-helpers.js';
import { WebRoom, type TopicNotice, type WebuiInstance } from './room.js';
import { TopicStore } from './topics.js';

/** The topics of an iteration's jobs in the list, and their cards in the main one. */

let dir = '';
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-iterate-topics-'));
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

function rig(max = 200) {
  const instance: WebuiInstance = { ...WebuiConfigSchema.parse({ type: 'webui', token: 'open-sesame' }), id: 'webui', host: '127.0.0.1' };
  const store = new TopicStore(path.join(dir, 'topics.json'), max);
  const room = new WebRoom(instance, store);
  const marks = new Map<string, IterateMark>();
  const panel = { ...fakeIteratePanel({ evidenceDir: path.join(dir, 'evidence') }), markOf: (ref: { thread?: string }) => marks.get(ref.thread ?? '') };
  room.useIteratePanel(panel);
  const main = room.createTopic('Iteration').id;
  const job = (n: number, state?: IterateMark['state']): { work: string; check: string } => {
    const work = room.createTopic(`Job ${n}`, main).id;
    const check = room.createTopic(`Check of job ${n}`, work).id;
    marks.set(work, { id: 'abc123', role: 'worker', job: n, ...(state ? { state } : {}) });
    marks.set(check, { id: 'abc123', role: 'reviewer', job: n, ...(state ? { state } : {}) });
    return { work, check };
  };
  marks.set(main, { id: 'abc123', role: 'main' });
  return { instance, store, room, marks, main, job, row: (id: string) => room.topicList().find((t) => t.id === id) };
}

describe('the topic of a job that is over', () => {
  it('asks for nobody, whatever is in it, and pushes nothing', () => {
    vi.useFakeTimers();
    const { room, marks, job, row } = rig();
    const sent: TopicNotice[] = [];
    room.useNotifier((n) => sent.push(n));
    const { work } = job(1, 'waiting');
    const ask = (): void => void room.post(work, { own: false, html: '', buttons: [{ id: 'a', label: 'Yes' }] }, 'May I run this?');
    marks.set(work, { ...marks.get(work)!, state: 'over' });
    ask();
    room.setActivity(work, { outcome: { kind: 'failed', at: Date.now(), line: 'API Error' } });
    vi.advanceTimersByTime(60_000);
    expect([row(work)?.stage, sent]).toEqual(['idle', []]);
    marks.set(work, { ...marks.get(work)!, state: 'waiting' });
    room.setActivity(work, { outcome: { kind: 'done', at: Date.now(), line: 'done' } });
    vi.advanceTimersByTime(60_000);
    // One that waits for the person says so on the main one; its own question is still one.
    expect(row(work)?.stage).toBe('answer');
  });

  it('goes only when no page has it and it is not starred, and a starred one is a row like any other', () => {
    const { room, store, job, row } = rig();
    const { work, check } = job(1, 'over');
    const leave = room.subscribeMany([store.current().id, check], () => {});
    expect(room.retireTopic(check)).toBe(false);
    leave();
    room.starTopic(check, true);
    expect(room.retireTopic(check)).toBe(false);
    expect([row(check)?.iterate, row(work)?.iterate]).toEqual([{ id: 'abc123', role: 'reviewer', job: 1 }, { id: 'abc123', role: 'worker', job: 1, state: 'over' }]);
    room.starTopic(check, false);
    expect(room.retireTopic(check)).toBe(true);
    expect([store.has(check), store.has(work)]).toEqual([false, true]);
  });

  it('is the first to make room, from the bottom up, before the oldest of the person\'s own; one that waits is not', () => {
    const { room, store, main, job } = rig(6);
    room.useScheduleLookup((ref) => ref.thread === main || ref.thread === kept.work || ref.thread === kept.check);
    const oldest = room.createTopic('mine').id;
    store.touch(oldest, 1);
    const kept = job(1, 'waiting');
    const over = job(2, 'over');
    room.createTopic('one more');
    expect([store.has(oldest), store.has(over.check), store.has(over.work), store.get(over.work)?.parent]).toEqual([true, false, true, main]);
    room.createTopic('and another');
    expect([store.has(oldest), store.has(over.work)]).toEqual([true, false]);
    room.createTopic('and the last');
    expect([store.has(oldest), store.has(kept.work), store.has(kept.check), store.has(main)]).toEqual([false, true, true, true]);
  });

  it('goes with all the others when the list is cleared, and one that waits stays', () => {
    const { room, store, main, job } = rig();
    const [kept, over] = [job(1, 'waiting'), job(2, 'over')];
    room.clearTopics();
    expect([main, kept.work, kept.check, over.work, over.check].map((id) => store.has(id))).toEqual([true, true, true, false, false]);
  });
});

describe('a card that is kept up to date', () => {
  const adapterOf = () => {
    process.env['FLEETHERD_CONFIG_DIR'] = dir;
    return createWebuiAdapter({ ...WebuiConfigSchema.parse({ type: 'webui', token: 'open-sesame' }), id: 'webui', host: '127.0.0.1' } as never);
  };

  it('is one message, that is edited where it stands and posted again where it is gone', async () => {
    const adapter = adapterOf();
    const { address } = await adapter.createThread({ address: { channel: 'main' }, messageId: '' }, 'Iteration');
    const say = (text: string, card = 'iterate:abc123:1') => adapter.sendMessage(address, text, { kind: 'dispatch', card });
    const first = await say('Work: under way');
    await adapter.sendMessage(address, 'a reply');
    const again = await say('Work done');
    expect(again.messageId).toBe(first.messageId);
    const other = await say('Job 2', 'iterate:abc123:2');
    expect(other.messageId).not.toBe(first.messageId);
    await adapter.deleteMessage(first);
    expect((await say('In main')).messageId).not.toBe(first.messageId);
    const said = (await adapter.fetchHistory(address, { limit: 10 })).map((m) => m.content);
    expect(said.sort()).toEqual(['In main', 'Job 2', 'a reply']);
  });

  it('is there after a restart under the same name, and a rewind of the conversation leaves it', () => {
    const { room, store, main, instance } = rig();
    const kept = diskTranscriptStore(path.join(dir, 'transcripts'));
    room.useTranscripts(kept);
    const events: string[] = [];
    const ask = room.post(main, { own: true, html: 'pick' }, 'pick');
    room.markRewindTurn(main, ask.id, 1);
    room.post(main, { own: false, html: 'picked' }, 'picked');
    const card = room.post(main, { own: false, html: 'Job 1', card: 'iterate:abc123:1' }, 'Job 1');
    room.subscribe(main, (_id, ev) => void events.push(ev.t === 'msg' ? `msg ${ev.msg.id}` : ev.t));
    expect(room.rewindTopic(main, 1, 'pick')).toBe(true);
    expect(room.snapshot(main)!.messages.map((m) => m.id)).toEqual([card.id]);
    // The page drops everything from the rewound message on, so it is sent the card again.
    expect(events.filter((e) => e.startsWith('msg') || e === 'rewound')).toEqual(['rewound', `msg ${card.id}`]);
    room.dispose();
    const next = new WebRoom(instance, store);
    next.useTranscripts(diskTranscriptStore(path.join(dir, 'transcripts')));
    expect(next.recard(main, 'iterate:abc123:1', 'Job 1 is in')).toBe(card.id);
    expect(next.recard(main, 'iterate:abc123:2', 'Job 2')).toBeUndefined();
    next.dispose();
  });
});
