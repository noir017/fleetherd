import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WebuiConfigSchema } from '../../config/platform-schemas.js';
import type { AskCard } from '../../types.js';
import { WebRoom, type WebuiInstance } from './room.js';
import type { TopicNotice } from './topic-stage.js';
import { TopicStore } from './topics.js';

/**
 * What the web UI says needs the operator: the stage each topic is in (core/topic-stage.ts, from the
 * outcome the daemon pushes and when the operator last looked), sub-agent topics nested under the
 * topic that opened them, and the push notifications that go out when one starts needing them.
 */

let dir = '';
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webui-needs-'));
});
afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

function instance(decide: string[] = []): WebuiInstance {
  return { ...WebuiConfigSchema.parse({ type: 'webui', token: 'secret', decide }), id: 'webui' };
}

function rig(decide: string[] = []) {
  const file = path.join(dir, 'topics.json');
  const store = new TopicStore(file);
  const room = new WebRoom(instance(decide), store);
  const topic = store.current().id;
  return { room, store, topic, file, row: (id: string) => room.topicList().find((t) => t.id === id) };
}

describe('WebRoom: the stage of a topic', () => {
  it('a finished reply is "review" until the operator looks, then idle', () => {
    const { room, topic, row } = rig();
    expect(row(topic)?.stage).toBe('idle');
    room.setActivity(topic, { outcome: { kind: 'done', at: Date.now() - 1, line: 'Done: shipped' } });
    expect(row(topic)?.stage).toBe('review');
    expect(row(topic)?.line).toBe('Done: shipped');
    expect(room.markSeen(topic)).toBe(true);
    expect(row(topic)?.stage).toBe('idle');
    expect(room.seenAt(topic)).toBeGreaterThan(0);
  });

  it('a run that failed keeps its stage when a later one of its task fails, and its row says so to the page', () => {
    const { room, row } = rig();
    const run = (): string => room.createTopic('[cc] ⏰ nightly', undefined, { scheduled: true, task: 'a1b2c3' }).id;
    const [first, last] = [run(), run()];
    const failed = (at: number) => ({ outcome: { kind: 'failed' as const, at, line: 'exit 1' } });
    room.setActivity(first, failed(Date.now() - 20));
    room.setActivity(last, failed(Date.now() - 10));
    expect(row(first)).toMatchObject({ stage: 'failed', laterFailed: true });
    expect(row(last)?.stage).toBe('failed');
    expect(row(last)).not.toHaveProperty('laterFailed');
  });

  it('a failure is "failed" until the operator looks, then idle without re-notifying', () => {
    vi.useFakeTimers();
    const { room, topic, row } = rig();
    const sent: TopicNotice[] = [];
    room.useNotifier((n) => sent.push(n));
    room.setActivity(topic, { outcome: { kind: 'failed', at: Date.now(), line: 'upstream 503', reason: 'service' } });
    expect(row(topic)?.stage).toBe('failed');
    vi.advanceTimersByTime(1_000);
    expect(room.markSeen(topic)).toBe(true);
    expect(row(topic)?.stage).toBe('idle');
    vi.advanceTimersByTime(5_000);
    expect(sent).toEqual([]);
  });

  it('a scheduled continue reads as retrying', () => {
    const { room, topic, row } = rig();
    room.setActivity(topic, {
      outcome: { kind: 'failed', at: 1, reason: 'service' },
      retry: { attempt: 1, max: 3, at: Date.now() + 30_000 },
    });
    expect(row(topic)?.stage).toBe('retrying');
  });

  it('a question on screen is "answer", with the question as its line', () => {
    const { room, topic, row } = rig();
    room.post(topic, { own: false, html: '', buttons: [{ id: 'a', label: 'Yes' }] }, 'Ship 2.18.0 now?\n\nIt has the dispatcher.');
    expect(row(topic)?.stage).toBe('answer');
    expect(row(topic)?.line).toBe('Ship 2.18.0 now?');
  });

  /**
   * The menu a new topic gets right after its agent is chosen — a tap on a card types `/agent`,
   * and the daemon answers with where that agent should work. Nobody is blocked on it: no session
   * exists until it is answered (or until a message is sent, which is an answer of its own), so a
   * topic left mid-setup must not pin itself to the top in green or push "Waiting on your answer".
   */
  it('a directory menu is a control, not a question: it neither asks nor notifies', () => {
    vi.useFakeTimers();
    const { room, topic, row } = rig();
    const sent: TopicNotice[] = [];
    room.useNotifier((n) => sent.push(n));
    room.post(
      topic,
      {
        own: false,
        html: '',
        buttons: [
          { id: 'wdr:ab12cd34:0', label: '● workspace' },
          { id: 'wdr:ab12cd34:1', label: 'shop-api' },
        ],
      },
      'Working dir: /home/user/workspace\n2 available — tap one to work there'
    );
    expect(row(topic)?.asking).toBe(false);
    expect(row(topic)?.stage).toBe('idle');
    vi.advanceTimersByTime(10_000);
    expect(sent).toEqual([]);
  });

  it('settings and schedule menus are controls, not questions: they neither ask nor notify', () => {
    vi.useFakeTimers();
    const { room, topic, row } = rig();
    const sent: TopicNotice[] = [];
    room.useNotifier((n) => sent.push(n));

    room.post(
      topic,
      {
        own: false,
        html: '',
        buttons: [{ id: 'stg:ab12cd34:0', label: 'Default model' }],
      },
      'Settings'
    );
    expect(row(topic)?.asking).toBe(false);
    expect(row(topic)?.stage).toBe('idle');

    room.post(
      topic,
      {
        own: false,
        html: '',
        buttons: [{ id: 'sct:ab12cd34:0', label: 'Morning CI' }],
      },
      'Scheduled tasks'
    );
    expect(row(topic)?.asking).toBe(false);
    expect(row(topic)?.stage).toBe('idle');

    vi.advanceTimersByTime(10_000);
    expect(sent).toEqual([]);
  });

  it('keeps the outcome and when it was seen across a restart, but not a scheduled continue', () => {
    const { room, topic, file } = rig();
    room.setActivity(topic, {
      outcome: { kind: 'failed', at: 5, line: 'x', reason: 'hung' },
      retry: { attempt: 1, max: 3, at: 99 },
    });
    room.markSeen(topic);
    const again = new TopicStore(file).get(topic);
    expect(again?.outcome).toEqual({ kind: 'failed', at: 5, line: 'x', reason: 'hung' });
    expect(again?.seenAt).toBeGreaterThan(0);
    expect(again?.retry).toBeUndefined();
  });
});

describe('WebRoom: sub-agent topics (Topic.parent)', () => {
  it('nests a topic under the one that opened it, and lists the children', () => {
    const { room, topic } = rig();
    const child = room.createTopic('[cx] part', topic);
    expect(room.parentOf(child.id)).toBe(topic);
    expect(room.childrenOf(topic)).toEqual([child.id]);
    expect(room.topicList().find((t) => t.id === child.id)?.parent).toBe(topic);
  });

  it('keeps the children as topics of their own when the parent is deleted, or swept', () => {
    const { room, store, topic } = rig();
    const child = room.createTopic('[cx] part', topic);
    store.star(child.id, true);
    room.deleteTopic(topic);
    expect(store.get(child.id)?.parent).toBeUndefined();
    const parent = room.createTopic('again');
    const second = room.createTopic('[oc] part', parent.id);
    store.star(second.id, true);
    room.clearTopics();
    expect(store.get(second.id)?.parent).toBeUndefined();
  });

  it('persists the relation, and drops one that names a topic no longer there', () => {
    const { room, store, topic, file } = rig();
    const child = room.createTopic('[cx] part', topic);
    expect(new TopicStore(file).get(child.id)?.parent).toBe(topic);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, { parent?: string }>;
    raw[child.id]!.parent = 'deadbeef';
    fs.writeFileSync(file, JSON.stringify(raw));
    expect(new TopicStore(file).get(child.id)?.parent).toBeUndefined();
    expect(store.get(child.id)?.parent).toBe(topic);
  });
});

describe('WebRoom: forked topics (Topic.forkOf)', () => {
  it('opens a fork named after its source, beside it rather than under it', () => {
    const { room, store, topic, row } = rig();
    store.rename(topic, '[cc] fix the login bug');
    const fork = room.forkTopic(topic, 4)!;
    expect(fork.title).toBe('[cc] fix the login bug (fork)');
    expect(row(fork.id)).toMatchObject({ forkOf: topic, forkTurn: 4 });
    // The person's own conversation: nothing nests it, so no agent is told about it or stops it.
    expect(row(fork.id)?.parent).toBeUndefined();
    expect(room.parentOf(fork.id)).toBeUndefined();
    expect(room.childrenOf(topic)).toEqual([]);
    // A fork of a fork is not "(fork) (fork)".
    expect(room.forkTopic(fork.id)?.title).toBe('[cc] fix the login bug (fork)');
  });

  it('opens nothing for a source that is gone, and names an unnamed one Untitled', () => {
    const { room, topic } = rig();
    expect(room.forkTopic('deadbeef')).toBeUndefined();
    expect(room.forkTopic(topic)?.title).toBe('Untitled (fork)');
  });

  it('forgets where it came from when the source goes, turn and all, and keeps its work', () => {
    const { room, store, topic } = rig();
    const fork = room.forkTopic(topic, 2)!;
    room.deleteTopic(topic);
    expect(store.get(fork.id)).toBeDefined();
    expect(store.get(fork.id)?.forkOf).toBeUndefined();
    expect(store.get(fork.id)?.forkTurn).toBeUndefined();
  });

  it('persists the relation, and drops one that names a topic no longer there, or itself', () => {
    const { room, topic, file } = rig();
    const fork = room.forkTopic(topic, 3)!;
    expect(new TopicStore(file).get(fork.id)).toMatchObject({ forkOf: topic, forkTurn: 3 });
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, { forkOf?: string; forkTurn?: unknown }>;
    raw[fork.id]!.forkTurn = 'three';
    fs.writeFileSync(file, JSON.stringify(raw));
    // A turn that is not a whole number is dropped; the relation is kept.
    expect(new TopicStore(file).get(fork.id)).toMatchObject({ forkOf: topic });
    expect(new TopicStore(file).get(fork.id)?.forkTurn).toBeUndefined();
    raw[fork.id]!.forkOf = 'deadbeef';
    raw[fork.id]!.forkTurn = 3;
    fs.writeFileSync(file, JSON.stringify(raw));
    expect(new TopicStore(file).get(fork.id)?.forkOf).toBeUndefined();
    expect(new TopicStore(file).get(fork.id)?.forkTurn).toBeUndefined();
    raw[fork.id]!.forkOf = fork.id;
    fs.writeFileSync(file, JSON.stringify(raw));
    expect(new TopicStore(file).get(fork.id)?.forkOf).toBeUndefined();
  });
});

describe('WebRoom: push notifications', () => {
  it('notify for a topic that starts needing the operator and still does after the grace', () => {
    vi.useFakeTimers();
    const { room, topic } = rig();
    const sent: TopicNotice[] = [];
    room.useNotifier((n) => sent.push(n));
    room.setActivity(topic, { outcome: { kind: 'done', at: Date.now() + 1, line: 'All green' } });
    vi.advanceTimersByTime(2_999);
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(sent).toEqual([{ topic, title: 'Done · Untitled', body: 'All green' }]);
  });

  it('do not repeat themselves when the agent works again by itself and says nothing; what it does say is news', () => {
    vi.useFakeTimers();
    const { room, topic, row } = rig();
    const sent: TopicNotice[] = [];
    room.useNotifier((n) => sent.push(n));
    room.setActivity(topic, { outcome: { kind: 'done', at: Date.now() + 1, line: 'All green' } });
    vi.advanceTimersByTime(3_000);
    const unread = row(topic)?.msgCount;
    room.setTyping(topic, true);
    expect(row(topic)?.stage).toBe('working');
    room.setTyping(topic, false);
    vi.advanceTimersByTime(10_000);
    expect([row(topic)?.stage, row(topic)?.msgCount]).toEqual(['review', unread]);
    expect(sent).toHaveLength(1);

    room.setTyping(topic, true);
    room.post(topic, { own: false, html: 'And the docs are up.' }, 'And the docs are up.');
    room.setTyping(topic, false);
    vi.advanceTimersByTime(3_000);
    expect(sent).toHaveLength(2);
  });

  it('do not notify about what the operator read within the grace', () => {
    vi.useFakeTimers();
    const { room, topic } = rig();
    const sent: TopicNotice[] = [];
    room.useNotifier((n) => sent.push(n));
    room.setActivity(topic, { outcome: { kind: 'done', at: Date.now() } });
    vi.advanceTimersByTime(1_000);
    room.markSeen(topic);
    vi.advanceTimersByTime(5_000);
    expect(sent).toEqual([]);
  });

  it('for a sub-agent’s topic, only a question of its own — its reply goes to the agent that opened it', () => {
    vi.useFakeTimers();
    const { room, topic } = rig();
    const sent: TopicNotice[] = [];
    room.useNotifier((n) => sent.push(n));
    const child = room.createTopic('[cx] part', topic);
    room.setActivity(child.id, { outcome: { kind: 'done', at: Date.now() + 1, line: 'done' } });
    room.setActivity(topic, { outcome: { kind: 'done', at: Date.now() + 1, line: 'All three finished' } });
    vi.advanceTimersByTime(3_000);
    expect(sent.map((n) => n.topic)).toEqual([topic]);
  });

  it('say what is asked of the person in the title, and the thing itself under it', () => {
    vi.useFakeTimers();
    const { room, store } = rig(['开工']);
    const sent: TopicNotice[] = [];
    room.useNotifier((n) => sent.push(n));
    const open = (title: string): string => store.create(title).id;
    const ask = (id: string, card: Partial<AskCard>, text = '') =>
      room.post(id, { own: false, html: '', buttons: [{ id: 'ask:1:0', label: 'a' }], ask: { variant: 'question', prompt: '', options: [], multi: false, acceptsText: true, state: 'open', ...card } }, text);

    const permission = open('release');
    ask(permission, { variant: 'permission', prompt: 'kubectl  apply -f `cat x`__y__', options: [{ label: 'Allow', allows: true }] }, 'The agent wants to run…');
    const question = open('login');
    ask(question, { prompt: 'Where should the **session** live?', options: [{ label: 'Cookie' }, { label: 'Redis' }] });
    const relay = open('icons');
    const heading = '**Message to another topic**\nTarget: Logo (`web:main/b2c3d4e5` · cc)\n\nDrop the old set.';
    ask(relay, { variant: 'relay', prompt: 'Drop the old set.', target: { title: 'Logo', agent: 'cc' }, options: [{ label: 'Send', allows: true }, { label: 'Cancel', allows: false }] }, heading);
    const form = open('billing');
    const fields: AskCard['fields'] = [
      { key: 'account', label: 'Account', required: true, kind: 'text' },
      { key: 'port', label: 'Port', required: false, kind: 'number', integer: true },
    ];
    const buttons = [{ id: 'ask:2:0', label: 'Submit' }, { id: 'ask:2:1', label: 'Cancel' }];
    room.post(form, { own: false, html: '', buttons, ask: { variant: 'form', prompt: 'Sign in to **example.com**', options: [], multi: false, acceptsText: false, state: 'open', fields } }, 'Sign in');
    const proposal = open('checkout');
    room.setActivity(proposal, { outcome: { kind: 'done', at: Date.now() + 1, line: '可以加。' } }, '改 4 个文件。没问题就回「开工」。');
    const failed = open('import');
    room.setActivity(failed, { outcome: { kind: 'failed', at: Date.now() + 1, line: 'upstream 529 {"type":"error"}', reason: 'service' } });
    const odd = open('odd');
    room.setActivity(odd, { outcome: { kind: 'failed', at: Date.now() + 1, line: 'exit code 3', reason: 'other' } });
    vi.advanceTimersByTime(3_000);
    expect(sent).toEqual([
      { topic: permission, title: 'Needs your approval · release', body: 'kubectl apply -f `cat x`__y__' },
      { topic: question, title: 'Question for you · login', body: 'Where should the session live? (Cookie / Redis)' },
      // Never the message alone, which would read as said to the person.
      { topic: relay, title: 'Question for you · icons', body: 'Message to another topic (Send / Cancel)' },
      { topic: form, title: 'Form to fill in · billing', body: 'Sign in to example.com (Account and Port)' },
      { topic: proposal, title: 'Needs your decision · checkout', body: '改 4 个文件。' },
      { topic: failed, title: 'Failed · import', body: 'the model provider failed' },
      { topic: odd, title: 'Failed · odd', body: 'exit code 3' },
    ]);
    expect(sent.every((n) => Object.keys(n).sort().join() === 'body,title,topic')).toBe(true);
    expect(room.topicList().find((t) => t.id === permission)).toMatchObject({ asks: 'permission', line: 'kubectl apply -f `cat x`__y__' });
    expect(room.topicList().find((t) => t.id === question)?.asks).toBeUndefined();
    expect(room.topicList().find((t) => t.id === relay)).toMatchObject({ stage: 'answer', line: 'Message to another topic' });
    expect(room.topicList().find((t) => t.id === form)).toMatchObject({ stage: 'answer', line: 'Sign in to example.com' });
  });

  it('are not sent for a proposal read within the grace, though it goes on waiting', () => {
    vi.useFakeTimers();
    const { room, topic, row } = rig(['开工']);
    const sent: TopicNotice[] = [];
    room.useNotifier((n) => sent.push(n));
    room.setActivity(topic, { outcome: { kind: 'done', at: Date.now() } }, '没问题就回「开工」。');
    vi.advanceTimersByTime(1_000);
    room.markSeen(topic);
    vi.advanceTimersByTime(5_000);
    expect(sent).toEqual([]);
    expect(row(topic)?.stage).toBe('decide');
  });

  it('wait for the sub-agents: a reply given while they still run is not the end', () => {
    vi.useFakeTimers();
    const { room, topic } = rig();
    const sent: TopicNotice[] = [];
    room.useNotifier((n) => sent.push(n));
    const child = room.createTopic('[cx] part', topic);
    const grandchild = room.createTopic('[cx] sub-part', child.id);
    room.setTyping(grandchild.id, true);
    room.setActivity(topic, { outcome: { kind: 'done', at: Date.now() + 1, line: 'Handed out' } });
    vi.advanceTimersByTime(3_000);
    expect(sent).toEqual([]);
    room.setTyping(grandchild.id, false);
    room.setActivity(topic, {});
    vi.advanceTimersByTime(10);
    room.setActivity(topic, { outcome: { kind: 'done', at: Date.now() + 1, line: 'All in' } });
    vi.advanceTimersByTime(3_000);
    expect(sent.map((n) => n.body)).toEqual(['All in']);
  });

  it('do not re-notify pre-existing unread topics after a restart', () => {
    vi.useFakeTimers();
    const { room, store, file } = rig(['开工']);
    const before: TopicNotice[] = [];
    room.useNotifier((n) => before.push(n));

    const doneIds = ['one', 'two', 'three'].map((title) => store.create(title).id);
    const failedId = store.create('broken').id;
    const decideId = store.create('proposal').id;
    const at = Date.now() + 1;
    for (const id of doneIds) room.setActivity(id, { outcome: { kind: 'done', at, line: 'Finished' } });
    room.setActivity(failedId, { outcome: { kind: 'failed', at, line: 'exit 1', reason: 'other' } });
    room.setActivity(decideId, { outcome: { kind: 'done', at, line: '方案如下。' } }, '没问题就回「开工」。');
    vi.advanceTimersByTime(3_000);
    expect(before).toHaveLength(5);

    const restarted = new WebRoom(instance(['开工']), new TopicStore(file));
    const after: TopicNotice[] = [];
    restarted.useNotifier((n) => after.push(n));
    restarted.createTopic('trigger');
    vi.advanceTimersByTime(10_000);
    expect(after).toEqual([]);

    // An agent briefly typing without saying anything new must not re-notify the pre-restart outcome either.
    restarted.setTyping(doneIds[0]!, true);
    restarted.setTyping(doneIds[0]!, false);
    vi.advanceTimersByTime(10_000);
    expect(after).toEqual([]);
  });

  it('notify once for topics that finish, fail, or ask after restart, including a turn that was running at restart', () => {
    vi.useFakeTimers();
    const { room, store, file } = rig();
    const before: TopicNotice[] = [];
    room.useNotifier((n) => before.push(n));

    const oldUnread = store.create('old-unread').id;
    const inFlight = store.create('in-flight').id;
    const afterDone = store.create('after-done').id;
    const afterFail = store.create('after-fail').id;
    const afterAsk = store.create('after-ask').id;

    room.setActivity(oldUnread, { outcome: { kind: 'done', at: Date.now() + 1, line: 'Old reply' } });
    // A running turn clears any prior outcome before the restart.
    room.setActivity(inFlight, {});
    room.setTyping(inFlight, true);
    vi.advanceTimersByTime(3_000);
    expect(before.map((n) => n.topic)).toEqual([oldUnread]);

    const restarted = new WebRoom(instance(), new TopicStore(file));
    const after: TopicNotice[] = [];
    restarted.useNotifier((n) => after.push(n));
    restarted.setTyping(inFlight, true);
    vi.advanceTimersByTime(10_000);
    expect(after).toEqual([]);

    const now = Date.now() + 1;
    restarted.setTyping(inFlight, false);
    restarted.setActivity(inFlight, { outcome: { kind: 'done', at: now, line: 'Resumed and finished' } });
    restarted.setActivity(afterDone, { outcome: { kind: 'done', at: now + 1, line: 'Fresh reply' } });
    restarted.setActivity(afterFail, { outcome: { kind: 'failed', at: now + 2, line: 'boom', reason: 'other' } });
    restarted.post(
      afterAsk,
      {
        own: false,
        html: '',
        buttons: [{ id: 'ask:1:0', label: 'Yes' }],
        ask: { variant: 'question', prompt: 'Continue?', options: [{ label: 'Yes' }], multi: false, acceptsText: false, state: 'open' },
      },
      'Continue?'
    );
    vi.advanceTimersByTime(3_000);
    expect(after.map((n) => n.topic)).toEqual([inFlight, afterDone, afterFail, afterAsk]);
  });
});

describe('WebRoom: a proposal waiting for a go-ahead (platforms.<id>.decide)', () => {
  const PROPOSAL = '可以加。\n\n改 4 个文件，改完要部署一次。\n\n要我按这个做，请回「开工」。';
  const done = (at = Date.now() - 1) => ({ outcome: { kind: 'done' as const, at, line: '可以加。' } });

  it('is its own stage, with what is being approved as its line and a button per word', () => {
    const { room, topic, row } = rig(['开工', '按推荐，开工', '开工']);
    expect(room.endingChars()).toBe(320);
    room.setActivity(topic, done(), PROPOSAL);
    expect(row(topic)).toMatchObject({ stage: 'decide', line: '改 4 个文件，改完要部署一次。', decide: ['开工', '按推荐，开工'] });
    expect(row(topic)).not.toHaveProperty('proposal');
  });

  it('is not cleared by being read, and is still there after a restart', () => {
    const { room, topic, file, row } = rig(['开工']);
    room.setActivity(topic, done(), PROPOSAL);
    room.markSeen(topic);
    expect(row(topic)?.stage).toBe('decide');
    const again = new WebRoom(instance(['开工']), new TopicStore(file));
    expect(again.topicList().find((t) => t.id === topic)).toMatchObject({ stage: 'decide', line: '改 4 个文件，改完要部署一次。' });
  });

  it('goes with the next turn, and with /new', () => {
    const { room, topic, file, row } = rig(['开工']);
    room.setActivity(topic, done(), PROPOSAL);
    room.setActivity(topic, {});
    expect(row(topic)?.stage).toBe('idle');
    room.setActivity(topic, done(), 'All done.');
    expect(row(topic)?.stage).toBe('review');
    room.setActivity(topic, done(), PROPOSAL);
    room.setActivity(topic, undefined);
    expect(new TopicStore(file).get(topic)?.proposal).toBeUndefined();
  });

  it('is put aside by "Not now", which never drops a newer one', () => {
    const { room, topic, file, row } = rig(['开工']);
    const first = Date.now() - 100;
    room.setActivity(topic, done(first), PROPOSAL);
    room.setActivity(topic, done(first + 50), PROPOSAL);
    expect(room.putAside(topic, first)).toBe(false);
    expect(row(topic)?.stage).toBe('decide');
    expect(room.putAside(topic, first + 50)).toBe(true);
    expect(row(topic)?.stage).toBe('idle');
    expect(row(topic)).not.toHaveProperty('decide');
    expect(new TopicStore(file).get(topic)?.proposal).toBeUndefined();
    expect(room.putAside('deadbeef', first)).toBe(false);
  });

  it('is never a sub-agent’s, whose reply is its parent’s to answer; a scheduled run’s it can be', () => {
    const { room, topic, row } = rig(['开工']);
    const child = room.createTopic('[cx] part', topic);
    room.setActivity(child.id, done(), PROPOSAL);
    expect(row(child.id)?.stage).toBe('review');
    const run = room.createTopic('nightly', undefined, { scheduled: true });
    room.setActivity(run.id, done(), PROPOSAL);
    expect(row(run.id)?.stage).toBe('decide');
  });

  it('is nothing at all without words: no reply is asked for, and one given is not read', () => {
    const { room, topic, file, row } = rig();
    expect(room.endingChars()).toBe(0);
    room.setActivity(topic, done(), PROPOSAL);
    expect(row(topic)).toMatchObject({ stage: 'review', line: '可以加。' });
    expect(row(topic)).not.toHaveProperty('decide');
    expect(fs.readFileSync(file, 'utf8')).not.toContain('proposal');
  });

  it('follows a reload: new words reach the buttons, and none left turns it off', () => {
    const { room, topic, row } = rig(['开工']);
    room.setActivity(topic, done(), PROPOSAL);
    room.setDecideWords(['开工', '改完再说']);
    expect(row(topic)?.decide).toEqual(['开工', '改完再说']);
    room.setDecideWords([]);
    expect(room.endingChars()).toBe(0);
    expect(row(topic)?.stage).toBe('review');
    room.markSeen(topic);
    expect(row(topic)?.stage).toBe('idle');
  });
});
