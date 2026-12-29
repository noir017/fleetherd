import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConversationRegistry } from './conversation.js';
import { REMOTE_LISTING_WAIT_MS, REMOTE_SCAN_TTL_MS } from './conversation-controls.js';
import { remoteHosts } from './remote-hosts.js';
import type { RemoteHost } from '../remote/host.js';
import { ConversationStore } from './conversation-store.js';
import { WorkdirUsageStore } from './workdir-usage.js';
import { resolveConversationCwd } from './agent-common.js';
import { parseConfig, type Config } from '../config/schema.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { AgentFactory, AgentSession } from './agent.js';
import type { ConversationId, InboundMessage } from '../types.js';
import type { WorkdirOption } from '../core/workdir-menu.js';

/**
 * Choosing the directory a conversation works in.
 *
 * Two behaviours are being pinned here, and the second is the subtle one:
 *
 * 1. WHEN the question is asked. A conversation that has never run gets the directory menu from a
 *    bare agent command, because that is the moment the answer is free. One already under way gets
 *    the harness command list it always got — and "under way" is read off the STORE, so an
 *    idle-reclaimed conversation (child gone, session id kept) is NOT asked to re-pick. That case
 *    is the whole reason the predicate is not "is a child running".
 *
 * 2. What a move COSTS. A session is pinned to the directory it started in, so moving drops every
 *    agent's session id and the resident child. Re-picking the directory already in use must cost
 *    nothing at all — the menu marks it with ●, so tapping it is how a user dismisses the menu.
 *
 * The agent commands are exercised across all three harness shapes (`/cc` ACP + picker, `/oc` ACP +
 * picker, `/agy` no picker), because the directory is a property of the conversation and none of
 * this may depend on which runtime is bound.
 */

const root = mkdtempSync(join(tmpdir(), 'workdir-cmd-'));
for (const name of ['shop-api', 'gateway', 'uniagent']) mkdirSync(join(root, name));
const SHOP_API = join(root, 'shop-api');
afterAll(() => rmSync(root, { recursive: true, force: true }));

const parsed = parseConfig({
  platforms: { discord: { type: 'discord', token: 't' } },
  agents: [
    { id: 'cc', harness: 'claude', cwd: root },
    { id: 'oc', harness: 'opencode', cwd: root },
    { id: 'agy', harness: 'agy', cwd: root },
  ],
  routing: {
    default: 'cc',
    pipeline: [
      { when: { command: 'cc' }, use: { agent: 'cc' } },
      { when: { command: 'oc' }, use: { agent: 'oc' } },
      { when: { command: 'agy' }, use: { agent: 'agy' } },
    ],
  },
});
const cfg: Config = {
  ...parsed,
  inbound: { ...parsed.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 },
};

const clock = {
  now: () => Date.now(),
  schedule: (fn: () => void, ms: number) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
};
const drain = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

interface WorkdirMenuCall {
  id: ConversationId;
  agentId: string;
  options: WorkdirOption[];
  current: string;
}

function rig(
  opts: { buttons?: boolean; usage?: WorkdirUsageStore; config?: Config; clock?: typeof clock; onContextCleared?: (id: string) => boolean } = {}
) {
  const buttons = opts.buttons ?? true;
  const sent: string[] = [];
  const prompts: string[] = [];
  const disposed: string[] = [];
  const menus: WorkdirMenuCall[] = [];
  const pickers: string[] = [];
  const sessions = new Map<string, AgentSession>();

  const factory: AgentFactory = {
    getOrCreate(conversationId) {
      let s = sessions.get(conversationId);
      if (!s) {
        s = {
          conversationId,
          runTurn: async (input) => void prompts.push(input.prompt),
          abort: () => {},
          dispose: () => {},
        } as AgentSession;
        sessions.set(conversationId, s);
      }
      return s;
    },
    peek: (id) => sessions.get(id),
    dispose: (id) => {
      disposed.push(id);
      sessions.delete(id);
    },
  };

  const platform = {
    capabilities: { thread: false, editMessage: true, buttons, editButtons: buttons },
    sendMessage: async (address: { channel: string }, text: string) => {
      sent.push(text);
      return { address, messageId: 'm1' };
    },
    sendButtons: async (address: { channel: string }, text: string) => {
      sent.push(text);
      return { address, messageId: 'm1' };
    },
    editMessage: async () => {},
    editButtons: async () => {},
    addReaction: async () => {},
    startTyping: async () => {},
    stopTyping: async () => {},
    measureRendered: (t: string) => t.length,
  } as unknown as PlatformAdapter;

  const file = join(mkdtempSync(join(tmpdir(), 'workdir-store-')), 'conversations.json');
  const store = new ConversationStore(file);
  const usage = opts.usage;
  const reg = new ConversationRegistry(
    opts.config ?? cfg,
    new Map([['discord', platform]]),
    factory,
    opts.clock ?? clock,
    {
      onPickerRequest: (_id, agentId) => void pickers.push(agentId),
      onWorkdirMenuRequest: (id, agentId, _msg, menu) =>
        void menus.push({ id, agentId, options: menu.options, current: menu.current }),
      ...(opts.onContextCleared ? { onContextCleared: opts.onContextCleared } : {}),
    },
    store,
    usage
  );

  let n = 0;
  const send = async (content: string): Promise<void> => {
    reg.route({
      conversation: { platform: 'discord', channel: 'c1', kind: 'direct', user: 'u1' },
      messageId: `m${++n}`,
      content,
      timestamp: 0,
    } as InboundMessage);
    await drain();
  };
  const replies = (): string[] => sent.filter((t) => !t.startsWith('🤖'));
  const key = 'discord#c1#'; // per_thread scope on a DM with no thread
  return { reg, send, replies, prompts, disposed, menus, pickers, store, key, factory };
}

describe('when the directory question is asked', () => {
  it('offers the menu on a bare agent command in a conversation that has never run', async () => {
    const { send, menus, pickers } = rig();
    await send('/cc');
    expect(menus).toHaveLength(1);
    expect(menus[0]!.agentId).toBe('cc');
    // The root leads, then the projects alphabetically.
    expect(menus[0]!.options.map((o) => o.name)).toEqual([
      menus[0]!.options[0]!.name,
      'gateway',
      'shop-api',
      'uniagent',
    ]);
    expect(menus[0]!.options[0]).toMatchObject({ path: root, root: true });
    expect(menus[0]!.current).toBe(root);
    // The command list is NOT also posted: one question at a time.
    expect(pickers).toEqual([]);
  });

  it('offers it for a harness with no command list of its own (agy) too', async () => {
    const { send, menus, replies } = rig();
    await send('/agy');
    expect(menus).toHaveLength(1);
    expect(menus[0]!.agentId).toBe('agy');
    // Not the plain binding ack it would otherwise have sent.
    expect(replies().join('')).not.toContain('is now answered by');
  });

  it('falls back to the command list once the agent has a session here', async () => {
    const { send, menus, pickers, store, key } = rig();
    await send('/cc hello'); // a turn, after which the runtime records its session id
    store.setAgentSession(key, 'cc', 'acp-session-1');

    await send('/cc');
    expect(menus).toHaveLength(0);
    expect(pickers).toEqual(['cc']);
  });

  // The case the store-based predicate exists for: an idle sweep stops the child but keeps the
  // session id, and the next message resumes it. Asking that user to re-pick a directory would
  // destroy the very context the reclaim was careful to preserve.
  it('still falls back to the command list after an idle reclaim killed the child', async () => {
    const { send, menus, pickers, store, key, factory } = rig();
    await send('/cc hello');
    store.setAgentSession(key, 'cc', 'acp-session-1');
    // What the sweeper does: the child goes, the conversation and its session id stay.
    factory.dispose(key);

    await send('/cc');
    expect(menus).toHaveLength(0);
    expect(pickers).toEqual(['cc']);
  });

  it('asks again after /new, which is the other moment the answer is free', async () => {
    const { send, menus, replies } = rig();
    await send('/cc hello');
    await send('/new');
    expect(replies().at(-1)).toContain('Context cleared');
    expect(menus).toHaveLength(1);
  });

  it('does not ask after /new in a conversation whose directory is not the person\'s to pick', async () => {
    const cleared: string[] = [];
    const { send, menus, replies, key } = rig({ onContextCleared: (id) => Boolean(cleared.push(id)) });
    await send('/cc hello');
    await send('/new');
    expect(cleared).toEqual([key]);
    expect(replies().at(-1)).toContain('Context cleared');
    expect(menus).toEqual([]);
  });

  it('never interrupts a command that carries a prompt', async () => {
    const { send, menus, prompts } = rig();
    await send('/cc look at this');
    expect(prompts).toEqual(['look at this']);
    expect(menus).toHaveLength(0);
  });

  it('answers with text where buttons cannot be posted', async () => {
    const { send, menus, replies } = rig({ buttons: false });
    await send('/cd');
    expect(menus).toHaveLength(0);
    expect(replies().at(-1)).toContain('Working dir:');
    expect(replies().at(-1)).toContain('/cd shop-api');
  });
});

describe('moving a conversation', () => {
  it('refuses to move once a session has started, and allows moving again after /new', async () => {
    const { send, replies, menus, disposed, store, key } = rig();
    await send('/cc hello');
    store.setAgentSession(key, 'cc', 'acp-1');
    store.setAgentSession(key, 'oc', 'oc-1');
    disposed.length = 0;

    await send('/cd');
    expect(menus).toHaveLength(0);
    expect(replies().at(-1)).toContain('/new');

    await send('/cd shop-api');
    expect(store.conversationCwd(key)).toBeUndefined();
    expect(store.agentSession(key, 'cc')).toBe('acp-1');
    expect(store.agentSession(key, 'oc')).toBe('oc-1');
    expect(disposed).toEqual([]);
    expect(replies().at(-1)).toContain('/new');

    await send('/new');
    await send('/cd shop-api');
    expect(store.conversationCwd(key)).toBe(SHOP_API);
    expect(store.agentSession(key, 'cc')).toBeUndefined();
    expect(store.agentSession(key, 'oc')).toBeUndefined();
    expect(replies().at(-1)).toContain('fresh session');
  });

  it('is what the runtimes will read at spawn', async () => {
    const { reg, send, key } = rig();
    await send('/cd shop-api');
    // workdirOf is the same call the runtime makes (resolveConversationCwd), so this is the
    // directory the next child actually starts in — and what the footer reports.
    expect(reg.workdirOf(key, 'cc')).toBe(SHOP_API);
    // …for every agent that answers here, not only the one bound when the move was made.
    expect(reg.workdirOf(key, 'oc')).toBe(SHOP_API);
  });

  it('costs nothing when the directory picked is the one already in use', async () => {
    const { send, replies, disposed } = rig();
    await send('/cd shop-api');
    disposed.length = 0;

    await send('/cd shop-api');
    expect(replies().at(-1)).toContain('nothing reset');
    expect(disposed).toEqual([]);
  });

  it('clears the override when the root is chosen, so config can still move it later', async () => {
    const { send, store, key } = rig();
    await send('/cd shop-api');
    expect(store.conversationCwd(key)).toBe(SHOP_API);
    await send(`/cd ${root}`);
    expect(store.conversationCwd(key)).toBeUndefined();
  });

  it('refuses to guess between two matches, and changes nothing', async () => {
    const { send, replies, store, key } = rig();
    await send('/cd a'); // matches gateway and shop-api (both contain "a")
    expect(replies().at(-1)).toContain('matches');
    expect(store.conversationCwd(key)).toBeUndefined();
  });

  it('says so when nothing matches', async () => {
    const { send, replies, store, key } = rig();
    await send('/cd nowhere-at-all');
    expect(replies().at(-1)).toContain('No directory matches');
    expect(store.conversationCwd(key)).toBeUndefined();
  });

  it('survives /new: a reset clears the context, not the place it happens in', async () => {
    const { send, store, key } = rig();
    await send('/cd shop-api');
    await send('/new');
    expect(store.conversationCwd(key)).toBe(SHOP_API);
  });

  it('never reaches the agent as a prompt', async () => {
    const { send, prompts } = rig();
    await send('/cd');
    await send('/cd shop-api');
    expect(prompts).toEqual([]);
  });
});

/**
 * The order the directories come back in.
 *
 * Alphabetical is the ordering guaranteed to ignore what the user does, and on a phone that meant
 * paging to reach the project you reach every day. These pin the two halves of the fix: uses are
 * counted where a move actually happened, and the menu leads with what has been used — while the
 * root keeps the first slot, because it is the way OUT of a project rather than one of them.
 */
describe('ordering by use', () => {
  const usageStore = (): WorkdirUsageStore =>
    new WorkdirUsageStore(join(mkdtempSync(join(tmpdir(), 'workdir-usage-')), 'usage.json'));
  // Ordering by use is opt-in since `workdir.sort` defaults to 'name', so every rig here asks for it.
  const config: Config = { ...cfg, workdir: { ...cfg.workdir, sort: 'frecency' } };

  it('stays alphabetical for a machine with no history', async () => {
    const { send, menus } = rig({ usage: usageStore(), config });
    await send('/cc');
    expect(menus[0]!.options.map((o) => o.name)).toEqual([
      menus[0]!.options[0]!.name,
      'gateway',
      'shop-api',
      'uniagent',
    ]);
  });

  it('leads with the directory that has been used, root still first', async () => {
    const usage = usageStore();
    const { send, menus } = rig({ usage, config });
    // uniagent sorts last alphabetically; using it should bring it to the top of the projects.
    await send('/cd uniagent');
    await send('/new');
    expect(menus).toHaveLength(1);
    const names = menus[0]!.options.map((o) => o.name);
    expect(names[0]).toBe(menus[0]!.options[0]!.name);
    expect(menus[0]!.options[0]!.root).toBe(true);
    expect(names.slice(1)).toEqual(['uniagent', 'gateway', 'shop-api']);
  });

  it('carries the history across daemon restarts, into a conversation that never chose anything', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'workdir-usage-')), 'usage.json');
    const first = rig({ usage: new WorkdirUsageStore(file), config });
    await first.send('/cd uniagent');

    // A different registry, a different store instance, reading the same file: what a restart is.
    const { send, menus } = rig({ usage: new WorkdirUsageStore(file), config });
    await send('/cc');
    expect(menus[0]!.options.map((o) => o.name).slice(1)).toEqual([
      'uniagent',
      'gateway',
      'shop-api',
    ]);
  });

  it('does not count re-picking the directory already in use (that is how a menu is dismissed)', async () => {
    const usage = usageStore();
    const { send } = rig({ usage, config });
    await send('/cd shop-api');
    const after = usage.stat(SHOP_API)!;
    await send('/cd shop-api'); // `unchanged`: nothing moved, nothing reset
    expect(usage.stat(SHOP_API)).toEqual(after);
  });

  it('does not count a directory that turned out not to exist', async () => {
    const usage = usageStore();
    const { reg, send, key } = rig({ usage, config });
    await send('/cc');
    const gone = join(root, 'deleted-since-the-menu-was-drawn');
    expect(reg.applyWorkdirChoice(key, 'cc', gone)).toEqual({ kind: 'missing', path: gone });
    expect(usage.stat(gone)).toBeUndefined();
  });

  it('orders the text list the same way, so both surfaces agree', async () => {
    const usage = usageStore();
    const withButtons = rig({ usage, config });
    await withButtons.send('/cd uniagent');

    const { send, replies } = rig({ buttons: false, usage, config });
    await send('/cd');
    const text = replies().at(-1)!;
    expect(text.indexOf('/cd uniagent')).toBeLessThan(text.indexOf('/cd gateway'));
  });
});

describe('applying a click', () => {  it('moves the conversation the menu was opened for', async () => {
    const { reg, send, store, key } = rig();
    await send('/cc');
    expect(reg.applyWorkdirChoice(key, 'cc', SHOP_API)).toEqual({
      kind: 'applied',
      path: SHOP_API,
    });
    expect(store.conversationCwd(key)).toBe(SHOP_API);
  });

  it('refuses when another agent has taken over since the menu was posted', async () => {
    const { reg, send, key } = rig();
    await send('/cc');
    await send('/oc'); // rebind
    const result = reg.applyWorkdirChoice(key, 'cc', SHOP_API);
    expect(result.kind).toBe('rebound');
  });

  it('reports a directory that disappeared between the menu and the tap', async () => {
    const { reg, send, key } = rig();
    await send('/cc');
    const result = reg.applyWorkdirChoice(key, 'cc', join(root, 'deleted-since'));
    expect(result).toEqual({ kind: 'missing', path: join(root, 'deleted-since') });
  });

  it('refuses a click once a session has started', async () => {
    const { reg, send, store, key } = rig();
    await send('/cc hello');
    const result = reg.applyWorkdirChoice(key, 'cc', SHOP_API);
    expect(result).toEqual({ kind: 'locked', path: root });
    expect(store.conversationCwd(key)).toBeUndefined();
  });
});

/**
 * The other end of the wire: what agent-acp calls at spawn to decide where to put the child.
 * Tested directly because the runtime itself can only be exercised by launching a harness — and
 * this one function is the whole of what `/cd` changes about it.
 */
describe('resolveConversationCwd (read by the runtime at spawn)', () => {
  const def = cfg.agents.find((a) => a.id === 'cc')!;
  const file = () => join(mkdtempSync(join(tmpdir(), 'workdir-resolve-')), 'conversations.json');

  it('falls back to the agent root when the conversation has chosen nothing', () => {
    expect(resolveConversationCwd(def, 'k', new ConversationStore(file()))).toBe(root);
    // …and with no store at all (a deployment or test that runs without one).
    expect(resolveConversationCwd(def, 'k')).toBe(root);
  });

  it('honours the recorded directory', () => {
    const store = new ConversationStore(file());
    store.setConversationCwd('k', 'cc', SHOP_API);
    expect(resolveConversationCwd(def, 'k', store)).toBe(SHOP_API);
  });

  // A spawn that died on a missing cwd would strand the conversation with an error nobody can act
  // on from a phone; the agent's own workspace is still a place it can answer from.
  it('falls back to the root when the recorded directory has since been deleted', () => {
    const store = new ConversationStore(file());
    store.setConversationCwd('k', 'cc', join(root, 'deleted-since'));
    expect(resolveConversationCwd(def, 'k', store)).toBe(root);
  });

  // The page's topic list asks for every topic each time it is drawn: one line per topic and drawing filled the log.
  it('says once that a directory is gone, and again when it came back in between', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dir = join(root, 'comes-and-goes');
    const store = new ConversationStore(file());
    store.setConversationCwd('k', 'cc', dir);
    const ask = (times: number) => {
      for (let i = 0; i < times; i++) resolveConversationCwd(def, 'k', store);
      return warn.mock.calls.length;
    };
    expect(ask(3)).toBe(1);
    mkdirSync(dir);
    expect(ask(1)).toBe(1);
    rmSync(dir, { recursive: true });
    expect(ask(3)).toBe(2);
    warn.mockRestore();
  });
});

/**
 * `workdirForRef` — the lookup handed to a platform that can SHOW where a conversation works
 * (`WorkbenchHost.useWorkdirLookup`, implemented only by the web UI's topic list).
 *
 * The reason it exists rather than the platform forming a key itself: the key depends on the
 * session scope and on the alias table, and a platform that guessed would be right about the
 * default scope and quietly wrong about the rest.
 */
describe('workdirForRef (what a platform is told to display)', () => {
  const ref = (over: Partial<Parameters<ConversationRegistry['workdirForRef']>[0]> = {}) => ({
    platform: 'discord',
    channel: 'c1',
    kind: 'direct' as const,
    user: 'u1',
    ...over,
  });

  it('answers the agent root for a conversation that has never chosen one', () => {
    const { reg } = rig();
    expect(reg.workdirForRef(ref())).toEqual({ path: root });
  });

  it('follows a /cd, so the label a page shows is the directory the child will start in', () => {
    const { reg, send } = rig();
    return send('/cd shop-api').then(() => {
      expect(reg.workdirForRef(ref())?.path).toBe(SHOP_API);
      // The same answer the runtimes read at spawn, by construction — one resolver, not two.
      expect(reg.workdirForRef(ref())?.path).toBe(reg.workdirOf('discord#c1#', 'cc'));
    });
  });

  it('separates lanes, because under the default scope they are separate conversations', async () => {
    const { reg, send } = rig();
    await send('/cd shop-api');
    // Same channel, a lane of its own: it has chosen nothing and must not inherit the move.
    expect(reg.workdirForRef(ref({ thread: 't7' }))?.path).toBe(root);
    expect(reg.workdirForRef(ref())?.path).toBe(SHOP_API);
  });

  it('answers for an address nothing has ever been said at', () => {
    // Every topic in the switcher after a restart, and most of them at any time: the list is
    // rendered for conversations with no in-memory state, and a blank second line for all of
    // them would make the feature look broken rather than empty.
    const { reg } = rig();
    expect(reg.workdirForRef(ref({ channel: 'never-used', thread: 'nor-this' }))?.path).toBe(root);
  });

  it('names the machine an agent on a host works on: its group, else its host', () => {
    // Two agy agents on two hosts with the same home layout: the path is the same string on both,
    // so the machine is the only part of the answer that tells their topics apart.
    const remote = parseConfig({
      platforms: { discord: { type: 'discord', token: 't' } },
      hosts: { box: { ssh: 'u@box' }, aws: { ssh: 'u@aws' } },
      agents: [
        { id: 'ag', harness: 'agy', host: 'box', cwd: '/home/u/workspace' },
        { id: 'ag2', harness: 'agy', host: 'aws', group: 'sydney', cwd: '/home/u/workspace' },
        { id: 'cc', harness: 'claude', cwd: root },
      ],
      routing: {
        default: 'ag',
        pipeline: [
          { when: { command: 'ag2' }, use: { agent: 'ag2' } },
          { when: { command: 'cc' }, use: { agent: 'cc' } },
        ],
      },
    });
    const { reg, send } = rig({ config: { ...remote, inbound: { ...remote.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 } } });
    expect(reg.workdirForRef(ref())).toEqual({ path: '/home/u/workspace', host: 'box' });
    // `group` wins, because it is the name the `/agent` menu already shows for that machine.
    return send('/ag2').then(async () => {
      expect(reg.workdirForRef(ref())).toEqual({ path: '/home/u/workspace', host: 'sydney', agent: { id: 'ag2', harness: 'agy' } });
      // And an agent on the gateway's own machine has no machine to name.
      await send('/cc');
      expect(reg.workdirForRef(ref())).toEqual({ path: root, agent: { id: 'cc', harness: 'claude' } });
    });
  });

  it('names the bound agent and its harness, and no agent while none is bound', async () => {
    // The web UI labels each topic with this. Unbound, the path and host fall back to the default
    // agent's — a fair guess for a directory — but a label saying who answers must not guess.
    const { reg, send } = rig();
    expect(reg.workdirForRef(ref())).not.toHaveProperty('agent');
    await send('/agent oc');
    expect(reg.workdirForRef(ref())?.agent).toEqual({ id: 'oc', harness: 'opencode' });
    // A lane nothing has bound stays unlabelled beside it.
    expect(reg.workdirForRef(ref({ thread: 't7' }))).not.toHaveProperty('agent');
  });
});

/**
 * `agentCatalogForRef` — the lookup the web UI's empty topic lays out as a choice of agent
 * (`WorkbenchHost.useAgentCatalog`). What it pins is when the question is still open: until the
 * agent a first message would reach has a session here, since chooseAgent refuses to move one.
 */
describe('agentCatalogForRef (what a new topic offers)', () => {
  const ref = { platform: 'discord', channel: 'c1', kind: 'direct' as const, user: 'u1' };

  it('offers every agent, grouped, with the route default as the one that answers', () => {
    const { reg } = rig();
    expect(reg.agentCatalogForRef(ref)).toEqual({
      current: 'cc',
      groups: [
        {
          name: 'this machine',
          agents: [
            { id: 'cc', harness: 'claude', kind: 'Claude Code' },
            { id: 'oc', harness: 'opencode', kind: 'OpenCode' },
            { id: 'agy', harness: 'agy', kind: 'Antigravity' },
          ],
        },
      ],
    });
  });

  it('follows a binding made before the first turn, and is still open there', async () => {
    const { reg, send } = rig();
    await send('/agent oc');
    const cat = reg.agentCatalogForRef(ref);
    expect(cat?.current).toBe('oc');
    expect(cat?.agentChosen).toBe(true);
    expect(cat?.cwdChosen).toBeUndefined();
  });

  it('closes once the answering agent has a session here', async () => {
    const { reg, send, store, key } = rig();
    await send('hello');
    store.setAgentSession(key, 'cc', 'acp-session-1');
    expect(reg.agentCatalogForRef(ref)).toBeUndefined();
    // Another lane of the same channel is another conversation, still open.
    expect(reg.agentCatalogForRef({ ...ref, thread: 't7' })?.current).toBe('cc');
  });

  it('is never offered with a single agent: a choice of one is not a choice', () => {
    const one = parseConfig({
      platforms: { discord: { type: 'discord', token: 't' } },
      agents: [{ id: 'cc', harness: 'claude', cwd: root }],
      routing: { default: 'cc' },
    });
    const { reg } = rig({ config: one });
    expect(reg.agentCatalogForRef(ref)).toBeUndefined();
  });

  it('names as default the agent a channel rule routes to, not routing.default', () => {
    const ruled = parseConfig({
      platforms: { discord: { type: 'discord', token: 't' } },
      agents: [
        { id: 'cc', harness: 'claude', cwd: root },
        { id: 'oc', harness: 'opencode', cwd: root },
      ],
      routing: { default: 'cc', pipeline: [{ when: { platform: 'discord' }, use: { agent: 'oc' } }] },
    });
    const { reg } = rig({ config: ruled });
    expect(reg.agentCatalogForRef(ref)?.current).toBe('oc');
  });

  it('sets up a new topic’s agent and working directory in one step without touching any prompt', async () => {
    const { reg, send, prompts } = rig();
    const target = join(root, 'shop-api');
    const res = reg.setupTopicForRef(ref, { agent: 'oc', cwd: target });
    expect(res).toEqual({ ok: true, agent: 'oc', cwd: target });
    const cat = reg.agentCatalogForRef(ref);
    expect(cat?.current).toBe('oc');
    expect(cat?.agentChosen).toBe(true);
    expect(cat?.cwdChosen).toBe(true);
    expect(reg.workdirForRef(ref)?.path).toBe(target);
    // Nothing was sent to any agent; the first real user message arrives verbatim.
    expect(prompts).toEqual([]);
    await send('hello');
    expect(prompts).toEqual(['hello']);
  });

  it('rejects unknown agent, missing directory, or a topic that already has a session', async () => {
    const { reg, store, key } = rig();
    expect(reg.setupTopicForRef(ref, { agent: 'nope' }).ok).toBe(false);
    expect(reg.setupTopicForRef(ref, { cwd: join(root, 'missing-dir') }).ok).toBe(false);
    store.setAgentSession(key, 'cc', 'acp-session-1');
    expect(reg.setupTopicForRef(ref, { agent: 'oc' }).ok).toBe(false);
  });

  it('rejects relative/traversal cwd and leaves agent binding untouched when cwd setup fails', () => {
    const { reg, store, key } = rig();
    expect(reg.setupTopicForRef(ref, { agent: 'oc', cwd: '.' }).ok).toBe(false);
    expect(reg.setupTopicForRef(ref, { agent: 'oc', cwd: `${root}/../shop-api` }).ok).toBe(false);
    expect(reg.setupTopicForRef(ref, { agent: 'oc', cwd: join(root, 'missing-dir') }).ok).toBe(false);
    expect(store.boundAgent(key)).toBeUndefined();
    expect(reg.agentCatalogForRef(ref)?.current).toBe('cc');

    // Dry-run validates without mutating store or memory state.
    const dry = reg.setupTopicForRef(ref, { agent: 'oc', cwd: join(root, 'shop-api'), dryRun: true });
    expect(dry).toEqual({ ok: true, agent: 'oc', cwd: join(root, 'shop-api') });
    expect(store.boundAgent(key)).toBeUndefined();

    // Without a store, cwd cannot be remembered; agent binding must not be modified either.
    const noStore = new ConversationRegistry(
      cfg,
      new Map(),
      { create: () => { throw new Error('unused'); } } as never,
      { now: () => 0, schedule: () => () => {} } as never
    );
    expect(noStore.setupTopicForRef(ref, { agent: 'oc', cwd: join(root, 'shop-api') }).ok).toBe(false);
    expect(noStore.agentCatalogForRef(ref)?.current).toBe('cc');
  });
});

describe('setupTopicForRef across hosts', () => {
  const ref = { platform: 'discord', channel: 'c1', kind: 'direct' as const, user: 'u1' };
  const multiHostCfg = parseConfig({
    platforms: { discord: { type: 'discord', token: 't' } },
    hosts: { hostA: { ssh: 'u@hostA' }, hostB: { ssh: 'u@hostB' } },
    agents: [
      { id: 'a1', harness: 'claude', host: 'hostA', cwd: '/home/me/projects' },
      { id: 'a2', harness: 'opencode', host: 'hostA', cwd: '/home/me/projects' },
      { id: 'b1', harness: 'claude', host: 'hostB', cwd: '/home/me/work' },
      { id: 'local', harness: 'claude', cwd: root },
    ],
    routing: { default: 'a1' },
  });

  beforeEach(() => {
    const hostA = { conn: { welcome: { home: '/home/me' } } } as unknown as RemoteHost;
    const hostB = { conn: { welcome: { home: '/home/me' } } } as unknown as RemoteHost;
    vi.spyOn(remoteHosts, 'hostFor').mockImplementation((def) =>
      def?.host === 'hostA' ? hostA : def?.host === 'hostB' ? hostB : undefined
    );
  });
  afterEach(() => vi.restoreAllMocks());

  it('clears the remembered directory when switching to an agent on another host without cwd', () => {
    const { reg, store, key } = rig({ config: multiHostCfg });
    expect(reg.setupTopicForRef(ref, { agent: 'a1', cwd: '/home/me/projects/app' })).toEqual({
      ok: true,
      agent: 'a1',
      cwd: '/home/me/projects/app',
    });

    expect(reg.setupTopicForRef(ref, { agent: 'b1', dryRun: true })).toEqual({
      ok: true,
      agent: 'b1',
      cwd: '/home/me/work',
    });
    expect(store.conversationCwd(key)).toBe('/home/me/projects/app');

    expect(reg.setupTopicForRef(ref, { agent: 'b1' })).toEqual({
      ok: true,
      agent: 'b1',
      cwd: '/home/me/work',
    });
    expect(reg.workdirForRef(ref)?.path).toBe('/home/me/work');
    expect(store.conversationCwd(key)).toBeUndefined();
  });

  it('keeps the remembered directory when switching to another agent on the same host', () => {
    const { reg } = rig({ config: multiHostCfg });
    reg.setupTopicForRef(ref, { agent: 'a1', cwd: '/home/me/projects/app' });
    expect(reg.setupTopicForRef(ref, { agent: 'a2' })).toEqual({
      ok: true,
      agent: 'a2',
      cwd: '/home/me/projects/app',
    });
    expect(reg.workdirForRef(ref)?.path).toBe('/home/me/projects/app');
  });

  it('uses the provided cwd when switching to an agent on another host with cwd', () => {
    const { reg } = rig({ config: multiHostCfg });
    reg.setupTopicForRef(ref, { agent: 'a1', cwd: '/home/me/projects/app' });
    expect(reg.setupTopicForRef(ref, { agent: 'b1', cwd: '/home/me/work/svc' })).toEqual({
      ok: true,
      agent: 'b1',
      cwd: '/home/me/work/svc',
    });
    expect(reg.workdirForRef(ref)?.path).toBe('/home/me/work/svc');
  });

  it('clears the remembered directory on a new topic with no state when switching from the default agent to another host', () => {
    const { reg, store, key } = rig({ config: multiHostCfg });
    expect(reg.setupTopicForRef(ref, { cwd: '/home/me/projects/app' })).toEqual({
      ok: true,
      agent: 'a1',
      cwd: '/home/me/projects/app',
    });
    expect(reg.setupTopicForRef(ref, { agent: 'b1' })).toEqual({
      ok: true,
      agent: 'b1',
      cwd: '/home/me/work',
    });
    expect(reg.workdirForRef(ref)?.path).toBe('/home/me/work');
    expect(store.conversationCwd(key)).toBeUndefined();
  });

  it('clears a remote directory when switching to a local agent', () => {
    const { reg, store, key } = rig({ config: multiHostCfg });
    reg.setupTopicForRef(ref, { agent: 'a1', cwd: '/home/me/projects/app' });
    expect(reg.setupTopicForRef(ref, { agent: 'local' })).toEqual({
      ok: true,
      agent: 'local',
      cwd: root,
    });
    expect(store.conversationCwd(key)).toBeUndefined();
  });
});

/**
 * An agent on a host (fleetherd 2.9.0): its directories can only be listed over the link, which is
 * asynchronous, while the menu decides on the spot. Until 2.9.2 the menus on the side read ahead and
 * declined when nothing was listed yet — and the list lives in the process, so after every restart
 * a host's first new conversation got Claude's command list for `/cc` instead of the directory menu
 * (2026-10-29, the first day every agent ran on a host).
 */
describe('the directory question for an agent on a host', () => {
  const remoteCfg = parseConfig({
    platforms: { discord: { type: 'discord', token: 't' } },
    hosts: { box: { ssh: 'u@box' } },
    agents: [
      { id: 'rc', harness: 'claude', host: 'box', cwd: '/srv/work' },
      { id: 'ro', harness: 'opencode', host: 'box', cwd: '/srv/work' },
      { id: 'rg', harness: 'agy', host: 'box', cwd: '/srv/other' },
    ],
    routing: { default: 'rc' },
  });
  const config: Config = { ...remoteCfg, inbound: { ...remoteCfg.inbound, mergeWindowMs: 1, maxMergeWindowMs: 1 } };

  let listDir: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    listDir = vi.fn(async () => [
      { name: 'proj', dir: true },
      { name: 'notes.txt', dir: false },
    ]);
    const host = { conn: { welcome: { home: '/home/u' } }, ready: async () => ({}), listDir } as unknown as RemoteHost;
    vi.spyOn(remoteHosts, 'hostFor').mockImplementation((def) => (def?.host ? host : undefined));
  });
  afterEach(() => vi.restoreAllMocks());

  it('waits for the first listing instead of answering a bare /cc with the command list', async () => {
    const { send, menus, pickers } = rig({ config });
    await send('/cc');
    expect(listDir).toHaveBeenCalledWith('/srv/work', 15_000);
    expect(pickers).toEqual([]);
    expect(menus).toHaveLength(1);
    expect(menus[0]!.agentId).toBe('rc');
    expect(menus[0]!.options.map((o) => o.path)).toEqual(['/srv/work', '/srv/work/proj']);
  });

  it('reads every remote root ahead when asked to warm up, once per host and directory', async () => {
    const { reg, send, menus } = rig({ config });
    reg.warmRemoteScans();
    await drain();
    // rc and ro share /srv/work on box; rg has a root of its own.
    expect(listDir.mock.calls.map((c) => c[0]).sort()).toEqual(['/srv/other', '/srv/work']);

    await send('/cc');
    expect(menus).toHaveLength(1);
    // Offered from what was read, and read again behind it so a new project shows up next time.
    expect(listDir).toHaveBeenCalledTimes(3);
  });

  it('answers the way it would without a list when the host does not answer in time', async () => {
    listDir.mockImplementation(() => new Promise(() => {}));
    // The same clock, with the listing wait cut short so the test does not sit through it.
    const quick = { ...clock, schedule: (fn: () => void, ms: number) => clock.schedule(fn, ms === REMOTE_LISTING_WAIT_MS ? 1 : ms) };
    const { send, menus, pickers } = rig({ config, clock: quick });
    await send('/cc');
    expect(menus).toHaveLength(0);
    expect(pickers).toEqual(['rc']);
  });

  it('reads a listing that failed again before answering, rather than answering from the failure', async () => {
    // 2.11.1: the reread behind the menu fixed only the next `/cc`, so this one got the command list.
    const { reg, send, menus, pickers } = rig({ config });
    listDir.mockRejectedValueOnce(new Error('fleetherd-remote on host "box" restarted'));
    reg.warmRemoteScans();
    await drain();
    expect(listDir.mock.calls[0]![0]).toBe('/srv/work');

    await send('/cc');
    expect(pickers).toEqual([]);
    expect(menus).toHaveLength(1);
    expect(menus[0]!.options.map((o) => o.path)).toEqual(['/srv/work', '/srv/work/proj']);
  });

  it('waits after /new too', async () => {
    const { send, menus, replies } = rig({ config });
    await send('/cc hello');
    await send('/new');
    expect(replies().at(-1)).toContain('Context cleared');
    expect(menus).toHaveLength(1);
    expect(menus[0]!.options.map((o) => o.name)).toContain('proj');
  });

  it('serves remote scanWorkdirAt from cache across agents on the same host, refreshes stale entries in background, and coalesces concurrent scans', async () => {
    let now = 1_000;
    const controlledClock = { ...clock, now: () => now };
    const { reg } = rig({ config, clock: controlledClock });

    // Cold cachedOnly does not wait for listDir, but starts warming the cache in background.
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    listDir.mockImplementationOnce(async () => {
      await gate;
      return [{ name: 'proj', dir: true }];
    });
    const coldOnly = await reg.scanWorkdirAt('rc', '/srv/work', { cachedOnly: true });
    expect(coldOnly.ok).toBe(false);
    expect(listDir).toHaveBeenCalledTimes(1);

    // Concurrent live scans for the same (host, dir) coalesce onto the in-flight RPC.
    const p1 = reg.scanWorkdirAt('rc', '/srv/work');
    const p2 = reg.scanWorkdirAt('ro', '/srv/work');
    expect(listDir).toHaveBeenCalledTimes(1);
    release();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.ok && r2.ok).toBe(true);
    expect(listDir).toHaveBeenCalledTimes(1);

    // Fresh cache hit serves immediately with zero extra RPCs (even for another agent on the same host).
    const hit = await reg.scanWorkdirAt('ro', '/srv/work', { cachedOnly: true });
    expect(hit.ok).toBe(true);
    if (hit.ok) expect(hit.options.map((o) => o.path)).toEqual(['/srv/work', '/srv/work/proj']);
    expect(listDir).toHaveBeenCalledTimes(1);

    // Past TTL: still returns the cached listing immediately and refreshes in the background.
    now += REMOTE_SCAN_TTL_MS + 1;
    listDir.mockResolvedValueOnce([{ name: 'proj', dir: true }, { name: 'new-app', dir: true }]);
    const stale = await reg.scanWorkdirAt('rc', '/srv/work');
    expect(stale.ok).toBe(true);
    if (stale.ok) expect(stale.options.map((o) => o.name)).toEqual(['work', 'proj']);
    expect(listDir).toHaveBeenCalledTimes(2);
    await drain();

    const refreshed = await reg.scanWorkdirAt('rc', '/srv/work');
    expect(refreshed.ok).toBe(true);
    if (refreshed.ok) expect(refreshed.options.map((o) => o.name)).toEqual(['work', 'new-app', 'proj']);
    expect(listDir).toHaveBeenCalledTimes(2);

    // Explicit refresh bypasses the fresh cache immediately and updates it with the live listing.
    listDir.mockResolvedValueOnce([
      { name: 'proj', dir: true },
      { name: 'new-app', dir: true },
      { name: 'fresh-dir', dir: true },
    ]);
    const forced = await reg.scanWorkdirAt('rc', '/srv/work', { refresh: true });
    expect(forced.ok).toBe(true);
    if (forced.ok) expect(forced.options.map((o) => o.name)).toEqual(['work', 'fresh-dir', 'new-app', 'proj']);
    expect(listDir).toHaveBeenCalledTimes(3);
  });
});

describe('scanWorkdirAt (parent and subfolder browsing)', () => {
  it('scans nested subdirectories and parent directories while marking the agent root', async () => {
    const parentDir = mkdtempSync(join(tmpdir(), 'workdir-parent-'));
    try {
      const agentRoot = join(parentDir, 'workspace');
      const shopApi = join(agentRoot, 'shop-api');
      const nested = join(shopApi, 'packages');
      mkdirSync(nested, { recursive: true });
      const cfg = parseConfig({
        platforms: { discord: { type: 'discord', token: 't' } },
        agents: [{ id: 'cc', harness: 'claude', cwd: agentRoot }],
        routing: { default: 'cc' },
      });
      const { reg } = rig({ config: cfg });

      const sub = await reg.scanWorkdirAt('cc', shopApi);
      expect(sub.ok).toBe(true);
      if (sub.ok) {
        expect(sub.options[0]).toEqual({ path: shopApi, name: 'shop-api' });
        expect(sub.options.slice(1).map((o) => o.path)).toEqual([nested]);
      }

      const up = await reg.scanWorkdirAt('cc', parentDir);
      expect(up.ok).toBe(true);
      if (up.ok) {
        const rootEntry = up.options.find((o) => o.path === agentRoot);
        expect(rootEntry?.root).toBe(true);
      }
    } finally {
      rmSync(parentDir, { recursive: true, force: true });
    }
  });
});

describe('createWorkdirForRef', () => {
  it('creates a local subdirectory, rejects duplicates/invalid names/locked sessions, and returns the new screen', async () => {
    const root = mkdtempSync(join(tmpdir(), 'workdir-mkdir-'));
    try {
      const existingFile = join(root, 'README.md');
      writeFileSync(existingFile, 'hi');
      const cfg = parseConfig({
        platforms: { discord: { type: 'discord', token: 't' } },
        agents: [{ id: 'cc', harness: 'claude', cwd: root }],
        routing: { default: 'cc' },
      });
      const { reg, store } = rig({ config: cfg });
      const ref = { platform: 'discord', channel: 'c1', user: 'u1', kind: 'group' as const };

      // Invalid names are rejected before touching disk.
      expect(await reg.createWorkdirForRef(ref, { agent: 'cc', dir: root, name: '   ' })).toMatchObject({ ok: false });
      expect(await reg.createWorkdirForRef(ref, { agent: 'cc', dir: root, name: 'a/b' })).toMatchObject({ ok: false });
      expect(await reg.createWorkdirForRef(ref, { agent: 'cc', dir: root, name: '..' })).toMatchObject({ ok: false });

      // Existing file is refused.
      const fileConflict = await reg.createWorkdirForRef(ref, { agent: 'cc', dir: root, name: 'README.md' });
      expect(fileConflict.ok).toBe(false);

      // Creating a fresh directory succeeds and returns a WorkdirScreen browsing into it.
      const created = await reg.createWorkdirForRef(ref, { agent: 'cc', dir: root, name: 'new-proj' });
      expect(created.ok).toBe(true);
      const expectedPath = join(root, 'new-proj');
      if (created.ok) {
        expect(created.path).toBe(expectedPath);
        expect(created.screen.browsing).toBe(expectedPath);
        expect(created.screen.parent?.path).toBe(root);
      }

      // Duplicate directory is refused.
      const dup = await reg.createWorkdirForRef(ref, { agent: 'cc', dir: root, name: 'new-proj' });
      expect(dup.ok).toBe(false);

      // Locked conversation refuses directory creation.
      store.setAgentSession('discord#c1#', 'cc', 'sess-1');
      const locked = await reg.createWorkdirForRef(ref, { agent: 'cc', dir: root, name: 'after-lock' });
      expect(locked.ok).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('creates a remote subdirectory via stat + mkdirp and invalidates the cached parent listing', async () => {
    const listDir = vi.fn(async (p: string) =>
      p === '/srv/work' ? [{ name: 'existing', dir: true }] : [],
    );
    const stat = vi.fn(async (p: string) => {
      if (p === '/srv/work') return { exists: true, dir: true };
      if (p === '/srv/work/existing') return { exists: true, dir: true };
      return { exists: false };
    });
    const mkdirp = vi.fn(async () => {});
    const host = {
      conn: { welcome: { home: '/home/u' } },
      ready: async () => ({}),
      listDir,
      stat,
      mkdirp,
    } as unknown as RemoteHost;
    const spy = vi.spyOn(remoteHosts, 'hostFor').mockReturnValue(host);
    try {
      const cfg = parseConfig({
        platforms: { discord: { type: 'discord', token: 't' } },
        hosts: { box: { ssh: 'u@box' } },
        agents: [{ id: 'rc', harness: 'claude', host: 'box', cwd: '/srv/work' }],
        routing: { default: 'rc' },
      });
      const { reg } = rig({ config: cfg });
      const ref = { platform: 'discord', channel: 'c1', user: 'u1', kind: 'group' as const };

      // Prime the parent cache.
      await reg.scanWorkdirAt('rc', '/srv/work');
      expect(listDir).toHaveBeenCalledTimes(1);

      // Existing remote directory is refused without calling mkdirp.
      const conflict = await reg.createWorkdirForRef(ref, { agent: 'rc', dir: '/srv/work', name: 'existing' });
      expect(conflict.ok).toBe(false);
      expect(mkdirp).not.toHaveBeenCalled();

      // New remote directory calls mkdirp, returns its screen, and invalidates parent cache.
      const res = await reg.createWorkdirForRef(ref, { agent: 'rc', dir: '/srv/work', name: 'demo' });
      expect(res.ok).toBe(true);
      expect(mkdirp).toHaveBeenCalledWith('/srv/work/demo', undefined, 15_000);
      if (res.ok) {
        expect(res.path).toBe('/srv/work/demo');
        expect(res.screen.browsing).toBe('/srv/work/demo');
      }

      // Scanning parent again must hit live listDir (cache was invalidated).
      listDir.mockResolvedValueOnce([{ name: 'demo', dir: true }, { name: 'existing', dir: true }]);
      const parentScan = await reg.scanWorkdirAt('rc', '/srv/work');
      expect(parentScan.ok).toBe(true);
      if (parentScan.ok) {
        expect(parentScan.options.map((o) => o.name)).toEqual(['work', 'demo', 'existing']);
      }
    } finally {
      spy.mockRestore();
    }
  });
});
