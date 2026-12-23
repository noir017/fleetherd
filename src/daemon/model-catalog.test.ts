import { describe, expect, it } from 'vitest';
import { parseConfig, type AgentDef } from '../config/schema.js';
import type { AgentFactory, AgentSession } from './agent.js';
import type { EffortSelector, ModelSelector, SessionModeSelector, SessionOption } from '../types.js';
import { FAILED_PROBE_COOLDOWN_MS, ModelCatalog } from './model-catalog.js';

/**
 * Any agent's model list, for the settings screen: from a live session if one has it, from what was
 * learned before, or by bringing a session up just to ask — once, put away after, and asked again
 * only when the agent's definition changed or the last ask failed.
 */

const SELECTOR: ModelSelector = { current: 'a', options: [{ value: 'a', name: 'A' }, { value: 'b', name: 'B' }] };
/** opencode 2.2.5's, as session/new reported it (2026-11-18). */
const MODES: SessionModeSelector = { current: 'build', options: [{ value: 'build', name: 'Build' }, { value: 'plan', name: 'Plan' }] };

function setup(
  opts: {
    selector?: ModelSelector;
    modes?: SessionModeSelector;
    options?: SessionOption[];
    canFork?: boolean;
    effort?: EffortSelector;
    ensure?: () => Promise<void>;
    now?: () => number;
  } = {}
) {
  const cfg = parseConfig({
    platforms: { tg: { type: 'telegram', token: 't' } },
    agents: [{ id: 'oc', harness: 'opencode' }],
    routing: { default: 'oc' },
  });
  const sessions = new Map<string, AgentSession>();
  const created: string[] = [];
  const forgotten: string[] = [];
  let live: ModelSelector | undefined;
  let liveModes: SessionModeSelector | undefined;
  let liveOptions: SessionOption[] | undefined;
  let liveCanFork: boolean | undefined;
  let liveEffort: EffortSelector | undefined;
  let warmed = false;
  const agents: AgentFactory = {
    getOrCreate(id, agentId) {
      created.push(`${id}→${agentId}`);
      const s = {
        conversationId: id,
        runTurn: async () => {},
        abort: () => {},
        dispose: () => {},
        modelSelector: () => (warmed || !opts.ensure ? opts.selector : undefined),
        permissionModes: () => (warmed || !opts.ensure ? opts.modes : undefined),
        sessionOptions: () => (warmed || !opts.ensure ? opts.options : undefined),
        canFork: () => (warmed || !opts.ensure ? opts.canFork : undefined),
        effortSelector: () => (warmed || !opts.ensure ? opts.effort : undefined),
        ...(opts.ensure
          ? {
              ensureSession: async () => {
                await opts.ensure!();
                warmed = true;
              },
            }
          : {}),
      } as unknown as AgentSession;
      sessions.set(id, s);
      return s;
    },
    peek: (id) => sessions.get(id),
    dispose: (id) => void sessions.delete(id),
  };
  const catalog = new ModelCatalog({
    agents,
    defOf: (id) => cfg.agents.find((a) => a.id === id),
    liveSelector: () => live,
    liveModes: () => liveModes,
    liveOptions: () => liveOptions,
    liveCanFork: () => liveCanFork,
    liveEffort: () => liveEffort,
    tokenFor: (sid) => `tok-${sid}`,
    forget: (sid) => forgotten.push(sid),
    now: opts.now,
  });
  return {
    cfg,
    catalog,
    sessions,
    created,
    forgotten,
    setLive: (s?: ModelSelector) => (live = s),
    setLiveModes: (m?: SessionModeSelector) => (liveModes = m),
    setLiveOptions: (o?: SessionOption[]) => (liveOptions = o),
    setLiveCanFork: (v?: boolean) => (liveCanFork = v),
    setLiveEffort: (e?: EffortSelector) => (liveEffort = e),
  };
}

describe('ModelCatalog', () => {
  it('answers from a live session first, without starting anything', () => {
    const t = setup();
    t.setLive(SELECTOR);
    expect(t.catalog.get('oc')).toEqual({ kind: 'list', options: SELECTOR.options });
    expect(t.catalog.shouldAsk('oc')).toBe(false);
    expect(t.created).toEqual([]);
  });

  it('asks by bringing a session up under its own id, then puts it away', async () => {
    const t = setup({ selector: SELECTOR, ensure: async () => {} });
    expect(t.catalog.get('oc')).toBeUndefined();
    const asking = t.catalog.ask('oc');
    expect(t.catalog.get('oc')).toEqual({ kind: 'loading' });
    expect(await asking).toEqual({ kind: 'list', options: SELECTOR.options });
    expect(t.created).toEqual(['models:oc→oc']);
    expect(t.sessions.size).toBe(0);
    expect(t.forgotten).toEqual(['models:oc']);
    // Kept: the next opening is answered without asking.
    expect(t.catalog.get('oc')).toEqual({ kind: 'list', options: SELECTOR.options });
    expect(t.catalog.shouldAsk('oc')).toBe(false);
  });

  it('asks once however many screens open at the same time', async () => {
    const t = setup({ selector: SELECTOR, ensure: async () => {} });
    const [a, b] = await Promise.all([t.catalog.ask('oc'), t.catalog.ask('oc')]);
    expect(a).toBe(b);
    expect(t.created).toHaveLength(1);
  });

  it('says "none" for a harness that offers no model choice', async () => {
    const t = setup({ ensure: async () => {} });
    expect(await t.catalog.ask('oc')).toEqual({ kind: 'none' });
    expect(t.catalog.shouldAsk('oc')).toBe(false);
  });

  it('says why an agent could not be asked, and asks again next time', async () => {
    const t = setup({ ensure: () => Promise.reject(new Error('opencode: command not found\nmore')) });
    expect(await t.catalog.ask('oc')).toEqual({ kind: 'error', reason: 'opencode: command not found' });
    expect(t.catalog.shouldAsk('oc')).toBe(true);
    expect(t.sessions.size).toBe(0);
    expect(t.forgotten).toEqual(['models:oc']);
  });

  it('forgets what it learned when the agent is redefined (a /reload replaces the definition)', async () => {
    const t = setup({ selector: SELECTOR, ensure: async () => {} });
    await t.catalog.ask('oc');
    const i = t.cfg.agents.findIndex((a) => a.id === 'oc');
    t.cfg.agents[i] = { ...(t.cfg.agents[i] as AgentDef) };
    expect(t.catalog.get('oc')).toBeUndefined();
    expect(t.catalog.shouldAsk('oc')).toBe(true);
  });

  it('keeps the modes the same ask found, for the permission rows', async () => {
    const t = setup({ selector: SELECTOR, modes: MODES, ensure: async () => {} });
    expect(t.catalog.modes('oc')).toBeUndefined();
    expect(t.catalog.shouldAskModes('oc')).toBe(true);
    const asking = t.catalog.ask('oc');
    expect(t.catalog.modes('oc')).toEqual({ kind: 'loading' });
    await asking;
    expect(t.catalog.modes('oc')).toEqual({ kind: 'list', options: MODES.options, current: 'build' });
    expect(t.catalog.shouldAskModes('oc')).toBe(false);
    expect(t.created).toHaveLength(1);
  });

  it('answers modes from a live session first, and says "none" for a harness with no modes', async () => {
    const live = setup();
    live.setLiveModes(MODES);
    expect(live.catalog.modes('oc')).toEqual({ kind: 'list', options: MODES.options, current: 'build' });
    expect(live.created).toEqual([]);

    const none = setup({ selector: SELECTOR, ensure: async () => {} });
    await none.catalog.ask('oc');
    expect(none.catalog.modes('oc')).toEqual({ kind: 'none' });
    expect(none.catalog.shouldAskModes('oc')).toBe(false);
  });

  it('asks again for modes that a list learned elsewhere did not carry', () => {
    const t = setup();
    t.catalog.note('oc', { kind: 'list', options: SELECTOR.options });
    expect(t.catalog.shouldAsk('oc')).toBe(false);
    expect(t.catalog.shouldAskModes('oc')).toBe(true);
  });

  it('knows no agent that is not configured', async () => {
    const t = setup();
    expect(t.catalog.get('nope')).toBeUndefined();
    expect(await t.catalog.ask('nope')).toEqual({ kind: 'error', reason: 'no agent named nope' });
  });
});

/**
 * Which settings of its own an agent has (SessionOption), by name — what a new topic's status line
 * draws before any session of it reports. The same ask answers it, and a failed ask is not repeated:
 * the status line asks unprompted, every time such a topic is drawn.
 */
describe('ModelCatalog: the agent’s own settings', () => {
  const ACCOUNT: SessionOption = {
    id: 'account',
    name: 'Account',
    current: 'work',
    options: [
      { value: 'work', name: 'Work' },
      { value: 'home', name: 'Home' },
    ],
  };
  const LOCKED_ACCOUNT: SessionOption = { id: 'account', name: 'Account', current: 'home', options: [{ value: 'home', name: 'Home' }] };

  it('answers from an unlocked live session first, without starting anything', async () => {
    const t = setup();
    t.setLiveOptions([ACCOUNT]);
    expect(t.catalog.options('oc')).toEqual([{ id: 'account', name: 'Account', defaultValue: 'Work' }]);
    expect(await t.catalog.learnOptions('oc')).toEqual([{ id: 'account', name: 'Account', defaultValue: 'Work' }]);
    expect(t.created).toEqual([]);
  });

  it('probes once when a live session has locked its setting, so a new topic learns the fresh defaults', async () => {
    const t = setup({ options: [ACCOUNT], selector: SELECTOR, ensure: async () => {} });
    t.setLiveOptions([LOCKED_ACCOUNT]);
    expect(t.catalog.options('oc')).toEqual([{ id: 'account', name: 'Account' }]);
    expect(await t.catalog.learnOptions('oc')).toEqual([{ id: 'account', name: 'Account', defaultValue: 'Work' }]);
    expect(t.catalog.defaultModel('oc')).toBe('A');
    expect(t.created).toEqual(['models:oc→oc']);
  });

  it('asks once when nothing is known, and the same ask answers the models and defaults', async () => {
    const t = setup({ options: [ACCOUNT], selector: SELECTOR, ensure: async () => {} });
    expect(t.catalog.options('oc')).toBeUndefined();
    expect(await t.catalog.learnOptions('oc')).toEqual([{ id: 'account', name: 'Account', defaultValue: 'Work' }]);
    expect(await t.catalog.learnOptions('oc')).toEqual([{ id: 'account', name: 'Account', defaultValue: 'Work' }]);
    expect(t.created).toEqual(['models:oc→oc']);
    expect(t.catalog.get('oc')).toEqual({ kind: 'list', options: SELECTOR.options });
    expect(t.catalog.defaultModel('oc')).toBe('A');
  });

  it('updates a cached option default when the person changes it', async () => {
    const t = setup({ options: [ACCOUNT], selector: SELECTOR, ensure: async () => {} });
    expect(await t.catalog.learnOptions('oc')).toEqual([{ id: 'account', name: 'Account', defaultValue: 'Work' }]);
    t.catalog.noteOptionDefault('oc', { ...ACCOUNT, current: 'home' });
    expect(await t.catalog.learnOptions('oc')).toEqual([{ id: 'account', name: 'Account', defaultValue: 'Home' }]);
  });

  it('backs off after a failed probe, then recovers via live session or once the cooldown elapses', async () => {
    let clock = 1_000;
    let offline = true;
    const t = setup({
      options: [ACCOUNT],
      now: () => clock,
      ensure: async () => {
        if (offline) throw new Error('host offline');
      },
    });
    expect(await t.catalog.learnOptions('oc')).toEqual([]);
    // Within the cooldown window, unprompted status peeks do not hammer the offline agent.
    expect(await t.catalog.learnOptions('oc')).toEqual([]);
    expect(t.created).toEqual(['models:oc→oc']);

    // Once the cooldown passes and the agent is reachable again, probing succeeds and caches options.
    offline = false;
    clock += FAILED_PROBE_COOLDOWN_MS;
    expect(await t.catalog.learnOptions('oc')).toEqual([{ id: 'account', name: 'Account', defaultValue: 'Work' }]);
    expect(t.created).toEqual(['models:oc→oc', 'models:oc→oc']);
    // Subsequent peeks use the cached result without probing again.
    expect(await t.catalog.learnOptions('oc')).toEqual([{ id: 'account', name: 'Account', defaultValue: 'Work' }]);
    expect(t.created).toEqual(['models:oc→oc', 'models:oc→oc']);
  });

  it('recovers immediately from a failed probe when a live session reports options', async () => {
    const t = setup({ ensure: async () => Promise.reject(new Error('host offline')) });
    expect(await t.catalog.learnOptions('oc')).toEqual([]);
    t.setLiveOptions([ACCOUNT]);
    expect(t.catalog.options('oc')).toEqual([{ id: 'account', name: 'Account', defaultValue: 'Work' }]);
    expect(await t.catalog.learnOptions('oc')).toEqual([{ id: 'account', name: 'Account', defaultValue: 'Work' }]);
    expect(t.created).toEqual(['models:oc→oc']);
  });

  it('caches canFork from a live session and from a probe, and drops it on reload', async () => {
    const t = setup({ canFork: false, selector: SELECTOR, ensure: async () => {} });
    expect(t.catalog.canFork('oc')).toBeUndefined();

    // Learned from a probe and retained after the probe session is disposed.
    await t.catalog.ask('oc');
    expect(t.catalog.canFork('oc')).toBe(false);

    // A config reload replaces the AgentDef object, clearing the cache.
    t.cfg.agents = [{ ...t.cfg.agents[0]! }];
    expect(t.catalog.canFork('oc')).toBeUndefined();

    // Learned from a live session and retained even after that session goes away.
    t.setLiveCanFork(true);
    expect(t.catalog.canFork('oc')).toBe(true);
    t.setLiveCanFork(undefined);
    expect(t.catalog.canFork('oc')).toBe(true);
  });
});

describe('ModelCatalog: the reasoning effort', () => {
  const EFFORT: EffortSelector = {
    id: 'reasoning_effort',
    current: 'medium',
    options: [
      { value: 'low', name: 'low' },
      { value: 'medium', name: 'medium' },
      { value: 'high', name: 'high' },
    ],
  };

  it('takes only the option from a live session elsewhere: its level is that conversation’s', () => {
    const t = setup();
    expect(t.catalog.effort('oc')).toBeUndefined();
    t.setLiveEffort({ ...EFFORT, current: 'high' });
    expect(t.catalog.effort('oc')).toEqual({ id: 'reasoning_effort', options: EFFORT.options });
    expect(t.created).toEqual([]);
  });

  it('asks once for what a fresh session starts at, even when a live session already gave the option', async () => {
    const t = setup({ effort: EFFORT, selector: SELECTOR, ensure: async () => {} });
    t.setLiveEffort({ ...EFFORT, current: 'high' });
    expect(await t.catalog.learnEffort('oc')).toEqual(EFFORT);
    expect(await t.catalog.learnEffort('oc')).toEqual(EFFORT);
    expect(t.catalog.effort('oc')).toEqual(EFFORT);
    expect(t.created).toEqual(['models:oc→oc']);
  });

  it('says null when the configured model offers no levels, and shares the ask the options made', async () => {
    const t = setup({ selector: SELECTOR, ensure: async () => {} });
    await t.catalog.learnOptions('oc');
    expect(await t.catalog.learnEffort('oc')).toBeNull();
    expect(t.created).toEqual(['models:oc→oc']);
  });

  it('does not ask again inside the cooldown after a failed ask', async () => {
    const t = setup({ effort: EFFORT, ensure: async () => Promise.reject(new Error('host offline')), now: () => 5_000 });
    expect(await t.catalog.learnEffort('oc')).toBeUndefined();
    expect(await t.catalog.learnEffort('oc')).toBeUndefined();
    expect(t.created).toEqual(['models:oc→oc']);
  });

  it('answers a setting whose value is a level: unknown, being asked, the list, none, or why not', async () => {
    const t = setup({ effort: EFFORT, selector: SELECTOR, ensure: async () => {} });
    expect(t.catalog.efforts('oc')).toBeUndefined();
    expect(t.catalog.shouldAskEfforts('oc')).toBe(true);
    const asking = t.catalog.ask('oc');
    expect(t.catalog.efforts('oc')).toEqual({ kind: 'loading' });
    expect(t.catalog.shouldAskEfforts('oc')).toBe(false);
    await asking;
    expect(t.catalog.efforts('oc')).toEqual({ kind: 'list', options: EFFORT.options });

    const plain = setup({ selector: SELECTOR, ensure: async () => {} });
    await plain.catalog.ask('oc');
    expect(plain.catalog.efforts('oc')).toEqual({ kind: 'none' });
    expect(plain.catalog.shouldAskEfforts('oc')).toBe(false);

    const broken = setup({ ensure: async () => Promise.reject(new Error('host offline')) });
    await broken.catalog.ask('oc');
    expect(broken.catalog.efforts('oc')).toEqual({ kind: 'error', reason: 'host offline' });
    expect(broken.catalog.shouldAskEfforts('oc')).toBe(true);
  });
});
