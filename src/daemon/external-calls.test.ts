import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decode } from '@toon-format/toon';
import { parseConfig } from '../config/schema.js';
import type { ConversationAddress } from '../core/conversation.js';
import type { TaskListResult } from '../ipc/protocol.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { InboundMessage } from '../types.js';
import { ExternalCalls, MAX_TOPICS_PER_CALLER, type ExternalCallsDeps } from './external-calls.js';
import type { ExternalCaller } from './external-mcp.js';
import { ExternalTopics } from './external-topics.js';
import { HistoryStore } from '../history/store.js';
import { SkillLibrary } from './skill-library.js';
import { createSkill, setResident } from './skills-store.js';

/**
 * What an external caller's calls do (external-calls.ts): its topics opened and recorded, every
 * task command routed to a topic it opened — and refused, in the same words, for any it did not —
 * and the person's messages in such a topic answered instead of reaching an agent. Delegation is
 * faked: what the commands do there is delegation.test.ts's.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const GEM: ExternalCaller = { name: 'gem', tools: ['skills', 'tasks'] };
const OTHER: ExternalCaller = { name: 'other', tools: ['tasks'] };
const keyOf = (a: ConversationAddress): string => `web#${a.channel}#${a.thread ?? ''}`;

function rig(
  opts: {
    skills?: ExternalCallsDeps['skills'];
    sessions?: ExternalCallsDeps['sessions'];
    reverse?: ExternalCallsDeps['reverse'];
    taskList?: TaskListResult;
    sharedKey?: boolean;
    boundAgents?: Record<string, string>;
    /** Threads with a turn going now, the newest first, and what the person said there. */
    running?: Record<string, string>;
    /** Published files by token: the thread that shows each, as the web UI's tree walk would find it. */
    files?: Record<string, { thread: string; name: string; bytes: Buffer }>;
  } = {}
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-external-'));
  dirs.push(dir);
  const file = path.join(dir, 'external-topics.json');
  const topics = new ExternalTopics(file, () => undefined);
  const threads = new Set<string>();
  const parents = new Map<string, string>(); // child thread → parent thread
  const posted: Array<{ to: string; text: string }> = [];
  const handled: Array<{ key: string; kind: string; hosted?: boolean }> = [];
  const searched: unknown[] = [];
  let next = 0;
  let scope = '';
  const adapter = {
    capabilities: { thread: true },
    topics: {
      parentOf: (a: ConversationAddress) => (a.thread && parents.has(a.thread) ? { channel: 'main', thread: parents.get(a.thread)! } : undefined),
      childrenOf: () => [],
      hasThread: (a: ConversationAddress) => threads.has(a.thread ?? ''),
    },
    createThread: async (_r: unknown, name: string) => {
      // e1000000, e2000000, … ef000000, f0000000: unique and eight hex digits up to 31 topics.
      const thread = (0xe0000000 + ++next * 0x1000000).toString(16);
      threads.add(thread);
      posted.push({ to: thread, text: `(created ${name})` });
      return { address: { channel: 'main', thread } };
    },
    sendMessage: async (a: ConversationAddress, text: string) => {
      posted.push({ to: a.thread ?? '', text });
      return { address: a, messageId: 'm' };
    },
  } as unknown as PlatformAdapter;
  const stopped: string[] = [];
  const fetched: Array<{ thread?: string; token: string; max: number }> = [];
  (adapter as { readPublishedFile?: PlatformAdapter['readPublishedFile'] }).readPublishedFile = async (a, token, max) => {
    fetched.push({ thread: a.thread, token, max });
    const f = opts.files?.[token];
    if (!f || f.thread !== a.thread) return undefined;
    if (f.bytes.length > max) throw new Error(`${f.name} is ${f.bytes.length} bytes, over the ${max}-byte limit for a fetched file`);
    return { name: f.name, bytes: f.bytes };
  };
  const deps: ExternalCallsDeps = {
    config: parseConfig({
      platforms: { web: { type: 'webui', token: 't' } },
      agents: [{ id: 'cc', harness: 'claude' }],
      routing: { default: 'cc' },
      mcp: { callers: [{ name: 'gem', tokenEnv: 'T', tools: ['skills', 'tasks'] }] },
    }),
    platforms: new Map([['web', adapter]]),
    topics,
    conversationAt: (_p, a) => {
      const key = opts.sharedKey ? 'web#main' : `${keyOf(a)}${scope}`;
      const agent = a.thread ? opts.boundAgents?.[a.thread] : undefined;
      return { key, ...(agent ? { agent } : {}) };
    },
    runningTurns: () =>
      Object.keys(opts.running ?? {}).map((thread, i) => ({
        key: keyOf({ channel: 'main', thread }),
        platformId: 'web',
        address: { channel: 'main', thread },
        since: Date.UTC(2026, 11, 25, 8, 40 - i),
      })),
    about: (key) => ({ title: `title of ${key}`, asked: opts.running?.[key.split('#')[2] ?? ''] }),
    delegation: {
      handleExternal: async (key, action, _at, callOpts) => {
        handled.push({ key, kind: action.kind, ...(callOpts?.hosted ? { hosted: true } : {}) });
        return action.kind === 'task-list'
          ? (opts.taskList ?? { tasks: [{ stage: 'working' }, { stage: 'review' }], total: 2 })
          : { ok: true };
      },
      externalAgents: () => ({ agents: [] }),
      externalAgent: async (id) => ({
        agent: { id, harness: 'custom', where: 'far', here: false, model: '', root: '/w', dirs: ['a', 'b'], permissions: '', running: 1, cooling: false },
        models: [{ value: 'fast', name: 'Fast', default: true }],
        settings: [{ id: 'account', label: 'Account', value: 'alice@example.com', name: 'Alice', note: '', default: true }],
      }),
      stopOpened: (key) => {
        stopped.push(key);
        return 2;
      },
    },
    skills: opts.skills ?? {
      search: (query, asker) => {
        searched.push({ query, asker });
        return { query, results: [] };
      },
      show: (name) => ({ name }),
      categories: () => ({ total: 0, library: 0, names: [], categories: [] }),
    },
    ...(opts.sessions ? { sessions: opts.sessions } : {}),
    ...(opts.reverse ? { reverse: opts.reverse } : {}),
    render: (action, data) => JSON.stringify({ kind: action.kind, data }),
    now: () => Date.UTC(2026, 10, 19),
  };
  return { calls: new ExternalCalls(deps), topics, file, threads, parents, posted, handled, stopped, searched, fetched, setScope: (s: string) => (scope = s) };
}

const open = async (r: ReturnType<typeof rig>, caller = GEM, title?: string): Promise<string> => {
  const out = decode(await r.calls.call(caller, { kind: 'open', ...(title ? { title } : {}) })) as { topic: string };
  return out.topic;
};

describe('ExternalCalls: open', () => {
  it('opens a top-level topic named for the caller, records it, and says whose it is there', async () => {
    const r = rig();
    const topic = await open(r, GEM, 'Trip plan');
    expect(topic).toBe('web:main/e1000000');
    expect(r.posted[0]).toEqual({ to: 'e1000000', text: '(created [gem] Trip plan)' });
    expect(r.posted[1]!.text).toMatch(/^Opened by \*\*gem\*\*, outside this gateway/);
    expect(r.topics.get('web', { channel: 'main', thread: 'e1000000' })).toMatchObject({ caller: 'gem', platform: 'web', title: '[gem] Trip plan' });
    // Survives a restart: the record is the file.
    expect(new ExternalTopics(r.file).of('gem').map((t) => t.key)).toEqual(['web:main/e1000000']);
    expect(fs.statSync(r.file).mode & 0o777).toBe(0o600);
  });

  it('holds a caller to MAX_TOPICS_PER_CALLER, so it cannot push the person\'s topics out of the web UI', async () => {
    const r = rig();
    for (let i = 0; i < MAX_TOPICS_PER_CALLER; i++) await open(r, GEM, `job ${i}`);
    await expect(open(r, GEM, 'one more')).rejects.toThrow(/the most a caller may hold/);
    // Another caller has its own allowance, and a deleted topic frees one.
    await open(r, OTHER, 'theirs');
    r.threads.delete('e1000000');
    await expect(open(r, GEM, 'again')).resolves.toMatch(/^web:main\//);
  });
});

describe('ExternalCalls: agents', () => {
  it('answers agents with an agent with that one in full, in a caller\'s words and with no here column', async () => {
    const r = rig();
    const out = decode(await r.calls.call(GEM, { kind: 'task', action: { kind: 'task-agents', agent: 'gt' } })) as {
      agent: Record<string, unknown>;
      models: unknown[];
      settings: Array<Record<string, unknown>>;
      help: string[];
    };
    expect(out.agent).toMatchObject({ id: 'gt', dirs: 'a, b', running: 1, cooling: false });
    expect(out.agent).not.toHaveProperty('here');
    expect(out.settings[0]).toMatchObject({ id: 'account', value: 'alice@example.com' });
    expect(out.help.join(' ')).toMatch(/option \(id=value from settings/);
    expect(out.help.join(' ')).not.toMatch(/--option|task-new/);
    // Needs no topic of its own, like the list.
    expect(r.handled).toEqual([]);
  });
});

describe('ExternalCalls: ownership', () => {
  it('routes new and list to the caller\'s own topic, by full id or bare id', async () => {
    const r = rig();
    const topic = await open(r);
    await r.calls.call(GEM, { kind: 'task', in: topic, action: { kind: 'task-new', agent: 'cc', text: 'x' } });
    await r.calls.call(GEM, { kind: 'task', in: 'e1000000', action: { kind: 'task-list' } });
    expect(r.handled).toEqual([
      { key: 'web#main#e1000000', kind: 'task-new' },
      { key: 'web#main#e1000000', kind: 'task-list' },
    ]);
  });

  it('refuses another caller\'s topic and a topic that does not exist in the same words', async () => {
    const r = rig();
    const topic = await open(r);
    const theirs = r.calls.call(OTHER, { kind: 'task', in: topic, action: { kind: 'task-list' } });
    const none = r.calls.call(GEM, { kind: 'task', in: 'web:main/ffffffff', action: { kind: 'task-list' } });
    await expect(theirs).rejects.toThrow(/is not a topic you opened, or a sub-task under one/);
    await expect(none).rejects.toThrow(/is not a topic you opened, or a sub-task under one/);
    expect(r.handled).toEqual([]);
  });

  it('keeps two callers apart when per_channel gives their topics one shared key', async () => {
    const r = rig({ sharedKey: true });
    const a = await open(r, GEM, 'a');
    const b = await open(r, OTHER, 'b');

    // Ownership is by address and caller, not by the conversation id they now share.
    await expect(r.calls.call(OTHER, { kind: 'task', in: a, action: { kind: 'task-list' } })).rejects.toThrow(
      /is not a topic you opened, or a sub-task under one/
    );
    const listed = decode(await r.calls.call(GEM, { kind: 'topics' })) as { topics: Array<{ topic: string }> };
    expect(listed.topics.map((t) => t.topic)).toEqual([a]);
    expect(b).not.toBe(a);
  });

  it('reaches a sub-task only through its parent, which has to be the caller\'s', async () => {
    const r = rig();
    const topic = await open(r);
    r.threads.add('c1000000');
    r.parents.set('c1000000', 'e1000000');
    r.threads.add('c2000000');
    r.parents.set('c2000000', 'aaaaaaaa'); // a person's topic
    await r.calls.call(GEM, { kind: 'task', action: { kind: 'task-read', topic: 'web:main/c1000000', reply: true } });
    expect(r.handled).toEqual([{ key: 'web#main#e1000000', kind: 'task-read' }]);
    await expect(r.calls.call(GEM, { kind: 'task', action: { kind: 'task-stop', topic: 'c2000000' } })).rejects.toThrow(/not a topic you opened/);
    // A sub-task under gem's topic is still not other's.
    await expect(r.calls.call(OTHER, { kind: 'task', action: { kind: 'task-stop', topic: 'web:main/c1000000' } })).rejects.toThrow(
      /not a topic you opened/
    );
    expect(topic).toBeTruthy();
  });

  it('forgets a topic deleted in the web UI, and lists the ones still there with their counts', async () => {
    const r = rig();
    await open(r, GEM, 'one');
    await open(r, GEM, 'two');
    r.threads.delete('e1000000');
    const listed = decode(await r.calls.call(GEM, { kind: 'topics' })) as { topics: Array<Record<string, unknown>> };
    expect(listed.topics).toEqual([
      { topic: 'web:main/e2000000', title: '[gem] two', opened: '2026-11-19T00:00:00.000Z', subtasks: 2, working: 1 },
    ]);
    expect(r.topics.get('web', { channel: 'main', thread: 'e1000000' })).toBeUndefined();
    expect(decode(await r.calls.call(OTHER, { kind: 'topics' }))).toMatchObject({ count: 0 });
  });

  it('allows acting on a live topic bound to an agent listed in caller.agents (exact or @host)', async () => {
    const r = rig({ boundAgents: { aaaaaaaa: 'gemini-task@uniagent', bbbbbbbb: 'cc' } });
    r.threads.add('aaaaaaaa');
    r.threads.add('bbbbbbbb');
    r.threads.add('c1000000');
    r.parents.set('c1000000', 'aaaaaaaa');
    const hostedCaller: ExternalCaller = { name: 'gem', tools: ['skills', 'tasks'], agents: ['gemini-task'] };

    await r.calls.call(hostedCaller, { kind: 'task', in: 'web:main/aaaaaaaa', action: { kind: 'task-new', agent: 'cc', text: 'do work' } });
    await r.calls.call(hostedCaller, { kind: 'task', action: { kind: 'task-read', topic: 'web:main/c1000000', reply: true } });
    expect(r.handled).toEqual([
      { key: 'web#main#aaaaaaaa', kind: 'task-new', hosted: true },
      { key: 'web#main#aaaaaaaa', kind: 'task-read', hosted: true },
    ]);

    // A topic bound to an unlisted agent, or a caller without `agents`, is refused the same way.
    await expect(
      r.calls.call(hostedCaller, { kind: 'task', in: 'web:main/bbbbbbbb', action: { kind: 'task-list' } })
    ).rejects.toThrow(/is not a topic you opened, or a sub-task under one/);
    await expect(
      r.calls.call(GEM, { kind: 'task', in: 'web:main/aaaaaaaa', action: { kind: 'task-list' } })
    ).rejects.toThrow(/is not a topic you opened, or a sub-task under one/);
  });
});

/**
 * A web agent is told its topic once, in its first message; when the page shortened its context it
 * asked for its topics, read "you have no topics here; open one first", and opened a coordination
 * topic, where no scheduled task may post (2026-12-25).
 */
describe('ExternalCalls: an agent that lost its topic finds it', () => {
  const HOSTED: ExternalCaller = { name: 'gem', tools: ['tasks', 'sessions'], agents: ['gwt'] };
  type Listed = { count?: number; note?: string; answering?: Array<Record<string, string>>; topics?: Array<{ topic: string }>; help?: string[] };
  const list = async (r: ReturnType<typeof rig>, caller: ExternalCaller): Promise<Listed> =>
    decode(await r.calls.call(caller, { kind: 'topics' })) as Listed;
  const busy = (extra: Parameters<typeof rig>[0] = {}): ReturnType<typeof rig> => {
    const r = rig({
      boundAgents: { aaaaaaaa: 'gwt@far', bbbbbbbb: 'gwt@far', cccccccc: 'cc@far' },
      running: { aaaaaaaa: 'post the task\n  to this topic', bbbbbbbb: 'x'.repeat(500), cccccccc: 'for another agent' },
      ...extra,
    });
    for (const t of ['aaaaaaaa', 'bbbbbbbb', 'cccccccc']) r.threads.add(t);
    return r;
  };

  it('lists the topics its agents are answering in, each with what it was asked, and does not send it to open one', async () => {
    const r = busy();
    const out = await list(r, HOSTED);
    expect(out.answering).toEqual([
      { topic: 'web:main/aaaaaaaa', agent: 'gwt@far', title: 'title of web#main#aaaaaaaa', asked: 'post the task to this topic', since: '2026-12-25T08:40:00.000Z' },
      { topic: 'web:main/bbbbbbbb', agent: 'gwt@far', title: 'title of web#main#bbbbbbbb', asked: `${'x'.repeat(199)}…`, since: '2026-12-25T08:39:00.000Z' },
    ]);
    expect(out).not.toHaveProperty('note');
    expect(out.help!.join(' ')).toMatch(/pass it as topic, and open no other/);
    // What it finds there is one it can act from.
    await r.calls.call(HOSTED, { kind: 'task', in: out.answering![0]!.topic, action: { kind: 'task-list' } });
    expect(r.handled).toEqual([{ key: 'web#main#aaaaaaaa', kind: 'task-list', hosted: true }]);
  });

  it('names nothing to a caller that could not act there: no agents, another agent\'s, or a topic that is gone', async () => {
    const nothing = { count: 0, note: 'you have no topics here; open one first' };
    expect(await list(busy(), { name: 'gem', tools: ['tasks', 'sessions'] })).toEqual(nothing);
    expect(await list(busy(), { ...HOSTED, agents: ['muse'] })).toEqual(nothing);
    const r = busy();
    r.threads.delete('aaaaaaaa');
    expect((await list(r, HOSTED)).answering!.map((t) => t.topic)).toEqual(['web:main/bbbbbbbb']);
  });

  it('shows what was said there only to a caller that can read conversations', async () => {
    const out = await list(busy(), { ...HOSTED, tools: ['tasks'] });
    expect(out.answering!.map((t) => t.topic)).toEqual(['web:main/aaaaaaaa', 'web:main/bbbbbbbb']);
    expect(JSON.stringify(out)).not.toMatch(/post the task|xxx/);
  });

  it('lists the topics it opened beside them, and those alone when none of its agents is answering', async () => {
    const r = busy();
    const opened = await open(r, HOSTED, 'job');
    const both = await list(r, HOSTED);
    expect(both.topics!.map((t) => t.topic)).toEqual([opened]);
    expect(both.answering).toHaveLength(2);
    const quiet = busy({ running: {} });
    await open(quiet, HOSTED, 'job');
    const alone = await list(quiet, HOSTED);
    expect(alone).not.toHaveProperty('answering');
    expect(alone.help).toEqual(['list with a topic shows its sub-tasks.']);
  });
});

describe('ExternalCalls: fetch_file', () => {
  const T1 = '0123456789abcdef0123456789abcdef';
  const T2 = 'fedcba9876543210fedcba9876543210';

  it('answers a small text file with its text, and anything else as an embedded resource', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1]);
    const r = rig({ files: { [T1]: { thread: 'e1000000', name: 'notes.md', bytes: Buffer.from('# hi\n') }, [T2]: { thread: 'e1000000', name: 'shot.png', bytes: png } } });
    const topic = await open(r);

    const text = await r.calls.answer(GEM, { kind: 'file', topic, file: T1 });
    expect(text).toMatchObject({ more: [{ type: 'text', text: '# hi\n' }] });
    expect(decode((text as { text: string }).text)).toEqual({ name: 'notes.md', size: 5, mimeType: 'text/plain' });

    const image = await r.calls.answer(GEM, { kind: 'file', topic, file: T2 });
    expect(image).toMatchObject({
      more: [{ type: 'resource', resource: { uri: `fleetherd://f/${T2}/shot.png`, mimeType: 'image/png', blob: png.toString('base64') } }],
    });
    // Asked with the entrance's own cap, below the attachment cap.
    expect(r.fetched[0]).toEqual({ thread: 'e1000000', token: T1, max: 5 * 1024 * 1024 });
  });

  it('reads from a sub-task under its topic, from the topic itself', async () => {
    const r = rig({ files: { [T1]: { thread: 'e1000000', name: 'a.txt', bytes: Buffer.from('x') } } });
    await open(r);
    r.threads.add('c1000000');
    r.parents.set('c1000000', 'e1000000');
    await expect(r.calls.answer(GEM, { kind: 'file', topic: 'web:main/c1000000', file: T1 })).resolves.toMatchObject({ more: [{ text: 'x' }] });
  });

  it('refuses a topic that is not the caller\'s, and a file its topics do not show, in the same words for any token', async () => {
    const r = rig({ files: { [T1]: { thread: 'e1000000', name: 'a.txt', bytes: Buffer.from('x') } } });
    const topic = await open(r);
    await expect(r.calls.answer(OTHER, { kind: 'file', topic, file: T1 })).rejects.toThrow(/is not a topic you opened/);
    expect(r.fetched).toEqual([]);
    await expect(r.calls.answer(GEM, { kind: 'file', topic, file: T2 })).rejects.toThrow(`no file f/${T2} is shown in ${topic}`);
  });
});

describe('ExternalCalls: skills', () => {
  it('asks the library as from no host and no harness, and as a caller outside it', async () => {
    const r = rig();
    await r.calls.call(GEM, { kind: 'skills', action: { kind: 'skills', action: 'search', query: 'deploy' } });
    expect(r.searched).toEqual([
      { query: 'deploy', asker: { agent: 'external:gem', host: 'external', harness: 'external', external: true } },
    ]);
    await expect(r.calls.call(GEM, { kind: 'skills', action: { kind: 'skills', action: 'archive', name: 'x' } })).rejects.toThrow(
      /only search and show/
    );
  });

  it('answers a search with no path and no resident note, and points at show', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-external-skills-'));
    dirs.push(dir);
    createSkill({ name: 'server-ops', description: 'Use when operating a fleet server over SSH', body: 'x', now: 0 }, dir);
    setResident('server-ops', true, dir, 0);
    const r = rig({ skills: new SkillLibrary(() => dir) });
    const out = JSON.parse(
      await r.calls.call(GEM, { kind: 'skills', action: { kind: 'skills', action: 'search', query: 'fleet server' } })
    ) as { data: { results: Array<Record<string, unknown>>; help?: string } };
    expect(out.data.results[0]).toEqual({ name: 'server-ops', description: 'Use when operating a fleet server over SSH', resident: true });
    expect(out.data.help).toMatch(/skills show <name>/);
  });
});

describe('ExternalCalls: tasks list', () => {
  it('answers an empty list in words a caller has, not a conversation it never had', async () => {
    const r = rig({ taskList: { tasks: [], total: 0 } });
    const topic = await open(r);
    const out = decode(await r.calls.call(GEM, { kind: 'task', in: topic, action: { kind: 'task-list' } })) as {
      count: number;
      note: string;
    };
    expect(out).toEqual({ count: 0, note: 'this topic has no sub-tasks yet; propose one with action new' });
  });

  it('says how many a limit hid, in the caller\'s words and with the right singular', async () => {
    const cases: Array<[number, string]> = [
      [3, '3 sub-tasks in this topic; raise limit to list them'],
      [1, '1 sub-task in this topic; raise limit to list it'],
    ];
    for (const [total, note] of cases) {
      const r = rig({ taskList: { tasks: [], total } });
      const topic = await open(r);
      const out = decode(
        await r.calls.call(GEM, { kind: 'task', in: topic, action: { kind: 'task-list', limit: 0 } })
      ) as { count: number; note: string };
      expect(out).toEqual({ count: 0, note });
    }
  });
});

describe('ExternalCalls: what the person types in a coordination topic', () => {
  const msg = (thread: string, content: string): InboundMessage =>
    ({
      conversation: { platform: 'web', channel: 'main', thread, kind: 'direct', user: 'owner' },
      messageId: 'm1',
      content,
      timestamp: 0,
    }) as unknown as InboundMessage;

  it('is answered, never routed, and /stop stops what is under it', async () => {
    const r = rig();
    await open(r);
    expect(r.calls.intercept(msg('e1000000', 'please also book a car'))).toBe(true);
    expect(r.posted.at(-1)!.text).toMatch(/has no agent: nothing typed here reaches one/);
    expect(r.calls.intercept(msg('e1000000', '/stop'))).toBe(true);
    expect(r.stopped).toEqual(['web#main#e1000000']);
    expect(r.posted.at(-1)!.text).toBe('⏹ Stopped 2 sub-agents under this topic.');
    // Any other topic goes on to routing.
    expect(r.calls.intercept(msg('aaaaaaaa', 'hello'))).toBe(false);
  });

  it('keeps answering and owning the topic after a scope change', async () => {
    const r = rig();
    const topic = await open(r, GEM, 'one');
    // `/reload` with another session.scope: the same address now maps to a different conversation.
    r.setScope('@scope2');

    // The person typing is still answered, never routed to an agent.
    expect(r.calls.intercept(msg('e1000000', 'hello'))).toBe(true);
    expect(r.posted.at(-1)!.text).toMatch(/has no agent: nothing typed here reaches one/);
    // Ownership is still found by the topic's own id, and delegation gets the key the new scope gives it.
    await r.calls.call(GEM, { kind: 'task', in: topic, action: { kind: 'task-list' } });
    expect(r.handled).toEqual([{ key: 'web#main#e1000000@scope2', kind: 'task-list' }]);
    const listed = decode(await r.calls.call(GEM, { kind: 'topics' })) as { topics: unknown[] };
    expect(listed.topics).toHaveLength(1);
    expect(r.handled.at(-1)).toEqual({ key: 'web#main#e1000000@scope2', kind: 'task-list' });
  });
});

describe('ExternalCalls: sessions', () => {
  it('fails clearly when conversation history is not enabled', async () => {
    const r = rig();
    await expect(r.calls.call(GEM, { kind: 'sessions', action: { kind: 'sessions-list' } })).rejects.toThrow(
      /conversation history is not enabled/
    );
  });

  it('routes list, search, and read (including 8-char short topic id) through HistoryStore', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-external-history-'));
    dirs.push(dir);
    const history = new HistoryStore(path.join(dir, 'history.db'), () => undefined);
    const now = Date.now();
    const sid = history.session({
      key: 'web#main#2e233c24',
      platform: 'web',
      title: 'Fix MCP reload',
      agent: 'cc',
      at: now,
    });
    const turnId = history.startTurn(sid!, { agent: 'cc', generation: 0, trigger: 'person', at: now });
    history.message(sid, { ts: now, role: 'user', kind: 'normal', text: 'check gateway reload path', turn: turnId });
    history.message(sid, { ts: now + 1, role: 'agent', kind: 'normal', text: 'SIGHUP triggers reloadAll cleanly', turn: turnId });
    history.endTurn(turnId, { outcome: 'done', at: now + 2 });

    const r = rig({
      sessions: (action) => {
        if (action.kind === 'sessions-list') return { sessions: history.list({ days: action.days, limit: action.limit }), days: action.days ?? 7, limit: action.limit ?? 30 };
        if (action.kind === 'sessions-search') return { hits: history.search(action.query, { agent: action.agent, days: action.days, limit: action.limit, tools: action.tools }), limit: action.limit ?? 10 };
        return history.read(action.session, { role: action.role, turn: action.turn });
      },
    });
    try {
      const listed = JSON.parse(await r.calls.call(GEM, { kind: 'sessions', action: { kind: 'sessions-list' } })) as {
        kind: string;
        data: { sessions: Array<{ key: string; title: string }> };
      };
      expect(listed.kind).toBe('sessions-list');
      expect(listed.data.sessions[0]).toMatchObject({ key: 'web#main#2e233c24', title: 'Fix MCP reload' });

      const searched = JSON.parse(await r.calls.call(GEM, { kind: 'sessions', action: { kind: 'sessions-search', query: 'SIGHUP' } })) as {
        kind: string;
        data: { hits: Array<{ session: number; excerpt: string }> };
      };
      expect(searched.kind).toBe('sessions-search');
      expect(searched.data.hits).toHaveLength(1);

      const readByShortId = JSON.parse(
        await r.calls.call(GEM, { kind: 'sessions', action: { kind: 'sessions-read', session: '2e233c24', role: 'agent', turn: 'done' } })
      ) as { kind: string; data: { session: { key: string }; messages: Array<{ text: string }> } };
      expect(readByShortId.kind).toBe('sessions-read');
      expect(readByShortId.data.session.key).toBe('web#main#2e233c24');
      expect(readByShortId.data.messages.map((m) => m.text)).toEqual(['SIGHUP triggers reloadAll cleanly']);
    } finally {
      history.close();
    }
  });

  it('routes trusted callers through reverse commands and passes trusted=true to delegation', async () => {
    const reversed: Array<{ kind: string; platformId: string; channel: string; thread?: string }> = [];
    const r = rig({
      reverse: async (action, target) => {
        reversed.push({ kind: action.kind, platformId: target.platformId, channel: target.address.channel, thread: target.address.thread });
        return { ok: true };
      },
    });
    const trustedCaller = { name: 'gwt', tools: ['skills', 'tasks', 'schedule', 'send_file', 'messages', 'gateway'] as const, trusted: true };
    // Untrusted caller is still refused on skills writes and reverse actions.
    await expect(
      r.calls.call(GEM, { kind: 'skills', action: { kind: 'skills', action: 'create', name: 'x', description: 'd' } })
    ).rejects.toThrow(/only search and show/);
    await expect(
      r.calls.call(GEM, { kind: 'reverse', action: { kind: 'reload-config' } })
    ).rejects.toThrow(/requires a trusted caller/);

    await r.calls.call({ ...trustedCaller, tools: [...trustedCaller.tools] }, {
      kind: 'skills',
      action: { kind: 'skills', action: 'create', name: 'x', description: 'd' },
    });
    await r.calls.call({ ...trustedCaller, tools: [...trustedCaller.tools] }, {
      kind: 'reverse',
      topic: 'web:main/e1000000',
      action: { kind: 'send-file', path: '/tmp/a.txt' },
    });
    await r.calls.call({ ...trustedCaller, tools: [...trustedCaller.tools] }, {
      kind: 'reverse',
      action: { kind: 'reload-config' },
    });
    expect(reversed).toEqual([
      { kind: 'skills', platformId: 'web', channel: '', thread: undefined },
      { kind: 'send-file', platformId: 'web', channel: 'main', thread: 'e1000000' },
      { kind: 'reload-config', platformId: 'web', channel: '', thread: undefined },
    ]);
  });

  it('says of a reverse command that it comes from a hosted topic only where the caller may act as the agent there (security invariant 11)', async () => {
    const hosted: Array<boolean | undefined> = [];
    const r = rig({
      boundAgents: { aaaaaaaa: 'gemini-task', bbbbbbbb: 'cc' },
      reverse: async (_action, target) => {
        hosted.push(target.hosted);
        return { ok: true };
      },
    });
    r.threads.add('aaaaaaaa').add('bbbbbbbb');
    const caller: ExternalCaller = { name: 'gwt', tools: ['tasks', 'sessions'], agents: ['gemini-task'], trusted: true };
    await r.calls.call(caller, { kind: 'open', title: 'mine' });
    const opened = r.topics.of('gwt')[0]!.address.thread!;
    const send = { kind: 'sessions-send', session: 'web:main/cccccccc', text: 'hello' } as const;
    for (const topic of ['web:main/aaaaaaaa', 'web:main/bbbbbbbb', `web:main/${opened}`, undefined]) {
      await r.calls.call(caller, { kind: 'reverse', ...(topic ? { topic } : {}), action: send });
    }
    expect(hosted).toEqual([true, undefined, undefined, undefined]);
  });

  it('routes iterate only for trusted callers on hosted topics, with identical refusal for non-hosted topics', async () => {
    const seen: Array<{ kind: string; hosted?: boolean; thread?: string }> = [];
    const r = rig({
      boundAgents: { aaaaaaaa: 'gemini-task', bbbbbbbb: 'cc' },
      reverse: async (action, target) => {
        seen.push({ kind: action.kind, hosted: target.hosted, thread: target.address.thread });
        return { iterations: [] };
      },
    });
    r.threads.add('aaaaaaaa').add('bbbbbbbb');
    const caller: ExternalCaller = { name: 'gwt', tools: ['tasks', 'iterate'], agents: ['gemini-task'], trusted: true };
    const untrusted: ExternalCaller = { name: 'gem', tools: ['tasks'], agents: ['gemini-task'] };
    await r.calls.call(caller, { kind: 'open', title: 'coord' });
    const coord = r.topics.of('gwt')[0]!.address.thread!;

    // Hosted topic succeeds with hosted: true.
    await r.calls.call(caller, { kind: 'iterate', topic: 'web:main/aaaaaaaa', action: { kind: 'iterate-list' } });
    expect(seen).toEqual([{ kind: 'iterate-list', hosted: true, thread: 'aaaaaaaa' }]);

    // Untrusted caller is refused.
    await expect(
      r.calls.call(untrusted, { kind: 'iterate', topic: 'web:main/aaaaaaaa', action: { kind: 'iterate-list' } })
    ).rejects.toThrow(/requires a trusted caller/);

    // Hand-in actions succeed on hosted topics for trusted callers.
    await r.calls.call(caller, { kind: 'iterate', topic: 'web:main/aaaaaaaa', action: { kind: 'iterate-hand-in', words: ['verdict', 'pass'], text: 'ok' } });
    expect(seen).toEqual([
      { kind: 'iterate-list', hosted: true, thread: 'aaaaaaaa' },
      { kind: 'iterate-hand-in', hosted: true, thread: 'aaaaaaaa' },
    ]);

    // Someone else's topic, coordination topic, and non-existent topic all get the exact same refusal shape and never reach reverse.
    const normalize = (msg: string, t: string) => msg.replaceAll(t, '<TOPIC>');
    const errOther = await r.calls
      .call(caller, { kind: 'iterate', topic: 'web:main/bbbbbbbb', action: { kind: 'iterate-list' } })
      .then(() => '', (e: Error) => normalize(e.message, 'web:main/bbbbbbbb'));
    const errCoord = await r.calls
      .call(caller, { kind: 'iterate', topic: `web:main/${coord}`, action: { kind: 'iterate-list' } })
      .then(() => '', (e: Error) => normalize(e.message, `web:main/${coord}`));
    const errMissing = await r.calls
      .call(caller, { kind: 'iterate', topic: 'web:main/deadbeef', action: { kind: 'iterate-list' } })
      .then(() => '', (e: Error) => normalize(e.message, 'web:main/deadbeef'));
    expect(errOther).toBeTruthy();
    expect(errCoord).toBe(errOther);
    expect(errMissing).toBe(errOther);
    expect(seen).toHaveLength(2);
  });

  it('routes plugins only for trusted callers on hosted topics, with identical refusal for non-hosted topics', async () => {
    const seen: Array<{ kind: string; hosted?: boolean; thread?: string }> = [];
    const r = rig({
      boundAgents: { aaaaaaaa: 'gemini-task', bbbbbbbb: 'cc' },
      reverse: async (action, target) => {
        seen.push({ kind: action.kind, hosted: target.hosted, thread: target.address.thread });
        if (action.kind === 'plugin-tools') return { tools: [{ name: 'demo_ping', pluginId: 'demo', toolName: 'ping', action: 'ping', description: 'Ping', inputSchema: { type: 'object' } }] };
        return { ok: true, result: { pong: true } };
      },
    });
    r.threads.add('aaaaaaaa').add('bbbbbbbb');
    const caller: ExternalCaller = { name: 'gwt', tools: ['tasks', 'plugins'], agents: ['gemini-task'], trusted: true };
    const untrusted: ExternalCaller = { name: 'gem', tools: ['tasks'], agents: ['gemini-task'] };
    await r.calls.call(caller, { kind: 'open', title: 'coord' });
    const coord = r.topics.of('gwt')[0]!.address.thread!;

    await r.calls.call(caller, { kind: 'plugin', topic: 'web:main/aaaaaaaa', action: { kind: 'plugin-tools' } });
    await r.calls.call(caller, { kind: 'plugin', topic: 'web:main/aaaaaaaa', action: { kind: 'plugin-call', plugin: 'demo', action: 'ping', params: {} } });
    await r.calls.call(caller, { kind: 'plugin', topic: 'web:main/aaaaaaaa', action: { kind: 'plugin-actions', plugin: 'demo' } });
    expect(seen).toEqual([
      { kind: 'plugin-tools', hosted: true, thread: 'aaaaaaaa' },
      { kind: 'plugin-call', hosted: true, thread: 'aaaaaaaa' },
      { kind: 'plugin-actions', hosted: true, thread: 'aaaaaaaa' },
    ]);

    // Untrusted caller is refused.
    await expect(
      r.calls.call(untrusted, { kind: 'plugin', topic: 'web:main/aaaaaaaa', action: { kind: 'plugin-tools' } })
    ).rejects.toThrow(/requires a trusted caller/);

    // Non-hosted topic, coordination topic, and missing topic get the exact same refusal and never reach reverse.
    const normalize = (msg: string, t: string) => msg.replaceAll(t, '<TOPIC>');
    const errOther = await r.calls
      .call(caller, { kind: 'plugin', topic: 'web:main/bbbbbbbb', action: { kind: 'plugin-tools' } })
      .then(() => '', (e: Error) => normalize(e.message, 'web:main/bbbbbbbb'));
    const errCoord = await r.calls
      .call(caller, { kind: 'plugin', topic: `web:main/${coord}`, action: { kind: 'plugin-tools' } })
      .then(() => '', (e: Error) => normalize(e.message, `web:main/${coord}`));
    const errMissing = await r.calls
      .call(caller, { kind: 'plugin', topic: 'web:main/deadbeef', action: { kind: 'plugin-tools' } })
      .then(() => '', (e: Error) => normalize(e.message, 'web:main/deadbeef'));
    expect(errOther).toBeTruthy();
    expect(errCoord).toBe(errOther);
    expect(errMissing).toBe(errOther);
    expect(seen).toHaveLength(3);
  });
});
