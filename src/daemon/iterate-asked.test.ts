import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ConversationAddress } from '../core/conversation.js';
import type { IterateAskedAction } from '../ipc/protocol.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { ConversationId, IterateTyped } from '../types.js';
import { GatewayStopping } from './daemon-context.js';
import { askIteration, type AskedDeps } from './iterate-asked.js';
import { DOCS, JOB, LONG, useWorlds, willing, World } from './iterate-world.test-helpers.js';

/** Security invariant 6: what an agent may do with an iteration for the person, who has it done at once, who has them asked, and who is refused. */

useWorlds();

type Answer = 'yes' | 'no' | 'late' | 'typed' | 'gone' | 'broken' | 'stopping';
interface Card {
  text: string;
  labels: string[];
  acceptsText?: boolean;
  thread?: string;
}

/** Conversations that run `fleetherd iterate …`, over a world with an iteration in it. */
class Desk {
  /** Those with a person, or a plugin, in the turn that runs. */
  readonly asked = new Set<string>();
  readonly plugin = new Set<string>();
  readonly parents = new Map<string, string>();
  readonly outside = new Set<string>();
  readonly agents = new Map<string, string>();
  readonly cards: Card[] = [];
  readonly told: string[] = [];
  readonly models = vi.fn(async (_agent: string, { model }: { model?: string }) => (model === 'nope' ? { ok: false as const, error: 'no model "nope"' } : { ok: true as const, value: { model: model === 'Big One' ? 'big-1' : model! } }));
  answer: Answer = 'yes';
  buttons = true;
  /** Happens while the card waits. */
  meanwhile?: () => unknown;

  constructor(readonly w: World) {}

  private get ctx(): AskedDeps {
    const { config, platforms } = this.w.service.deps;
    return {
      config,
      platforms: new Map([...platforms, ['tg', { platformType: 'telegram', capabilities: {} } as unknown as PlatformAdapter]]),
      registry: {
        askedByPerson: (k) => this.asked.has(k.split('#').at(-1)!),
        askedByPlugin: (k) => this.plugin.has(k.split('#').at(-1)!),
        boundAgentOf: (k) => this.agents.get(k.split('#').at(-1)!) ?? 'alpha',
        conversationAt: (_p, a) => ({ key: `web#main#${a.thread}` as ConversationId }),
        conversationTitle: () => 'My [notes]',
        scheduledChoices: this.models as never,
      },
      externalTopics: { get: (_p: string, a: ConversationAddress) => (this.outside.has(a.thread ?? '') ? ({} as never) : undefined) },
      iterates: this.w.service,
      askButtons: async (_adapter, address, text, labels, _ms, _key, opts) => {
        this.cards.push({ text, labels, acceptsText: opts?.acceptsText, thread: address.thread });
        await this.meanwhile?.();
        if (this.answer === 'broken') throw new Error('message is too long');
        if (this.answer === 'stopping') throw new GatewayStopping();
        if (this.answer === 'late') return { kind: 'timeout' };
        if (this.answer === 'typed') return { kind: 'text', text: labels[0]! };
        return this.answer === 'gone' ? null : { kind: 'option', labels: [labels[this.answer === 'yes' ? 0 : 1]!] };
      },
    };
  }

  run(thread: string, action: IterateAskedAction, external = false): Promise<string> {
    const adapter = {
      platformType: 'webui',
      capabilities: { buttons: this.buttons },
      sendMessage: async (_a: ConversationAddress, text: string) => void this.told.push(text),
      topics: { parentOf: (a: ConversationAddress) => (this.parents.has(a.thread!) ? { channel: 'main', thread: this.parents.get(a.thread!) } : undefined) },
    } as unknown as PlatformAdapter;
    const source = { conversationId: `web#main#${thread}` as ConversationId, platformId: 'web', adapter, address: { channel: 'main', thread }, external };
    return askIteration(this.ctx, action, source).then((r) => r.text);
  }

  /** The same, for what came of it: `now`, `card` where the person was asked, or why it was refused. */
  async try(thread: string, action: IterateAskedAction, external = false): Promise<string> {
    const [cards, before] = [this.cards.length, this.state];
    const said = await this.run(thread, action, external).then(
      () => (this.cards.length > cards ? 'card' : 'now'),
      (e: Error) => (this.cards.length > cards ? `card, then: ${e.message}` : e.message)
    );
    if (said !== 'now' && said !== 'card') expect(this.state, 'refused, and nothing is another').toBe(before);
    return said;
  }
  private get state(): string {
    return JSON.stringify(this.w.service.deps.store.list().map(({ status, settings, roles, name }) => [status, settings, roles, name]));
  }
}

const set = (typed: Extract<IterateAskedAction, { kind: 'iterate-set' }>['typed'], id?: string): IterateAskedAction => ({ kind: 'iterate-set', typed, ...(id !== undefined ? { id } : {}) });

async function drafted(over: Record<string, unknown> = {}): Promise<{ w: World; d: Desk; id: string }> {
  const w = new World();
  await w.create(over);
  return { w, d: new Desk(w), id: w.id };
}

/** Every one of the three at its desk, with a sub-agent's topic under each. */
async function staffed(): Promise<{ w: World; d: Desk; id: string; at: Record<'main' | 'pick' | 'worker' | 'reviewer', string> }> {
  const w = new World();
  await w.create();
  await w.staffed();
  w.service.dispatch(w.id, { type: 'start' });
  w.service.hold();
  await w.service.topics.open(w.it, 'pick').catch(() => undefined);
  const d = new Desk(w);
  const thread = (role: 'main' | 'pick' | 'worker' | 'reviewer'): string => w.key(role).split('#').at(-1)!;
  const at = { main: thread('main'), pick: w.it.pick?.topic?.thread ?? '', worker: w.placeOf(1, 'worker')!, reviewer: w.placeOf(1, 'reviewer')! };
  d.parents.set(at.pick, at.main).set(at.worker, at.main).set(at.reviewer, at.worker);
  for (const role of ['main', 'pick', 'worker', 'reviewer'] as const) d.parents.set(`sub-${role}`, at[role]).set(`deep-${role}`, `sub-${role}`);
  return { w, d, id: w.id, at };
}

describe('who may', () => {
  it('is any agent in a topic of the person\'s, at once, in the turn they said something in', async () => {
    const { w, d, id } = await drafted();
    d.asked.add('notes');
    expect(await d.try('notes', set({ lines: '2', 'quota-floor': '0', merge: 'src,test' }, id))).toBe('now');
    expect(w.it.settings).toMatchObject({ lines: 2, quotaFloor: 0, merge: 'paths', paths: ['src', 'test'] });
    expect(await d.try('notes', { kind: 'iterate-start', id })).toBe('now');
    expect(w.it.status).toBe('running');
    await w.op({ op: 'pause' });
    expect(await d.try('notes', { kind: 'iterate-resume', id })).toBe('now');
    expect(w.it.status).toBe('running');
    expect(await d.try('notes', { kind: 'iterate-new', dir: w.dir, typed: { name: 'second' } })).toBe('now');
    expect(w.service.deps.store.list().map((it) => [it.name, it.status])).toEqual([['app', 'running'], ['second', 'draft']]);
    expect(d.cards).toEqual([]);
  }, LONG);

  it('is nobody once the gateway stops while the card waits, and what asked is told that, not that no card can be shown', async () => {
    const { d, id } = await drafted();
    d.answer = 'stopping';
    expect(await d.try('nightly', set({ lines: '2' }, id))).toMatch(/^card, then: the gateway is stopping.*not a yes/);
  }, LONG);

  it('is, in a turn nobody wrote anything in, the person who taps the card, and without that nobody', async () => {
    const { w, d, id } = await drafted();
    // A scheduled run and another agent's message leave no trace of a person in the turn; a sub-agent's topic is under another.
    d.parents.set('sub', 'notes');
    for (const thread of ['nightly', 'sub']) {
      for (const [answer, why] of [['no', /did not say yes/], ['typed', /did not say yes/], ['gone', /did not say yes/], ['late', /nobody tapped the card in time/], ['broken', /none can be shown.*message is too long/]] as const) {
        d.answer = answer;
        for (const action of [set({ lines: '2' }, id), { kind: 'iterate-start', id }, { kind: 'iterate-new', dir: w.dir, typed: {} }] as const) {
          expect(await d.try(thread, action), `${thread} ${answer} ${action.kind}`).toMatch(why);
        }
      }
    }
    // Only a tap counts, never what is typed.
    expect(d.cards.length).toBe(30);
    expect(d.cards.every((c) => c.acceptsText === false && c.labels.length === 2)).toBe(true);
    d.answer = 'yes';
    d.buttons = false;
    expect(await d.try('nightly', set({ lines: '2' }, id))).toMatch(/none can be shown in this conversation\. Nothing was done/);
    expect(d.cards.length).toBe(30);
    d.buttons = true;
    expect(await d.try('nightly', set({ lines: '2' }, id))).toBe('card');
    expect(await d.try('sub', { kind: 'iterate-start', id })).toBe('card');
    expect([w.it.settings.lines, w.it.status, d.cards.at(-1)!.thread]).toEqual([2, 'running', 'sub']);
    await w.op({ op: 'pause' });
    expect(await d.try('nightly', { kind: 'iterate-resume', id })).toBe('card');
    // One tap is none for the next.
    expect(await d.try('nightly', set({ lines: '3' }, id))).toBe('card');
    expect(await d.try('nightly', { kind: 'iterate-new', dir: w.dir, typed: {} })).toBe('card');
    expect(w.service.deps.store.list()).toHaveLength(2);
  }, LONG);

  it('is the main agent where it talks with the person, for its own iteration and no other', async () => {
    const { w, d, id } = await drafted();
    const main = w.it.topics.main!.thread!;
    expect(await d.try(main, set({ lines: '2' }))).toBe('card');
    d.asked.add(main);
    expect(await d.try(main, set({ lines: '3' }))).toBe('now');
    expect(await d.try(main, set({ lines: '2' }, id))).toBe('now');
    const other = await w.create({ name: 'other' });
    for (const action of [set({ lines: '1' }, other.row.id), { kind: 'iterate-start', id: other.row.id }, { kind: 'iterate-new', dir: w.dir, typed: {} }] as const) {
      expect(await d.try(main, action), action.kind).toMatch(/its own iteration alone/);
    }
    expect(await d.try(main, { kind: 'iterate-start' })).toBe('now');
    expect(w.service.get(id)!.status).toBe('running');
    // Its topic was deleted and another opened: whatever still runs in the old one is the main agent no more.
    await w.op({ op: 'pause' });
    w.remove(main);
    await w.service.topics.open(w.service.get(id)!, 'main');
    expect(w.service.get(id)!.topics.main!.thread).not.toBe(main);
    expect(await d.try(main, set({ lines: '1' }, id))).toMatch(/^only the main agent, where it talks with the person/);
  }, LONG);

  it('is nobody who picks, does or checks a job, nor a sub-agent of theirs, whoever wrote there, and no card is shown', async () => {
    const { w, d, id, at } = await staffed();
    expect(at.pick, 'somebody picks').not.toBe('');
    for (const role of ['pick', 'worker', 'reviewer'] as const) {
      for (const thread of [at[role], `sub-${role}`, `deep-${role}`]) {
        for (const asked of [false, true]) {
          if (asked) d.asked.add(thread);
          for (const action of [set({ lines: '2' }, id), set({ lines: '2' }), { kind: 'iterate-resume', id }, { kind: 'iterate-new', dir: w.dir, typed: {} }] as const) {
            expect(await d.try(thread, action), `${role} ${thread} ${action.kind}`).toMatch(/^only the main agent, where it talks with the person/);
          }
        }
      }
    }
    expect(d.cards).toEqual([]);
    // Under the main agent they are sub-agents like any: with a card, for this iteration alone, whoever wrote in there.
    d.asked.add('sub-main');
    expect(await d.try('sub-main', set({ lines: '2' }))).toBe('card');
    expect(await d.try('deep-main', { kind: 'iterate-new', dir: w.dir, typed: {} })).toMatch(/its own iteration alone/);
  }, LONG);

  it('is no caller from outside, no plugin and no private agent, and no card is shown', async () => {
    const { w, d, id } = await drafted();
    d.asked.add('notes');
    d.plugin.add('fed');
    const all = [set({ lines: '2' }, id), { kind: 'iterate-start', id }, { kind: 'iterate-resume', id }, { kind: 'iterate-new', dir: w.dir, typed: {} }] as const;
    for (const action of all) {
      expect(await d.try('notes', action, true), action.kind).toMatch(/^no caller from outside/);
      expect(await d.try('fed', action), action.kind).toMatch(/^a plugin's message is no reason/);
    }
    w.config.agents.push({ ...w.config.agents[0]!, id: 'secret', private: true });
    d.agents.set('notes', 'secret');
    for (const action of all) expect(await d.try('notes', action), action.kind).toMatch(/^a private agent cannot/);
    expect(d.cards).toEqual([]);
    // What such a caller opened is not the person's own topic: a card, though they wrote in it.
    d.outside.add('caller');
    d.parents.set('theirs', 'caller');
    d.asked.add('theirs');
    expect(await d.try('theirs', set({ lines: '2' }, id))).toBe('card');
  }, LONG);
});

describe('delegation.confirm', () => {
  it('applies without a card when off, records that confirmation was off rather than person-asked, and keeps refusals and outside-caller cards', async () => {
    const { w, d, id, at } = await staffed();
    w.config.delegation.confirm = false;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      // Scheduled run (not askedByPerson): iterate set applies at once, no card.
      expect(await d.try('nightly', set({ lines: '2' }, id))).toBe('now');
      expect(w.it.settings.lines).toBe(2);
      expect(w.posts.at(-1)).toContain('with confirmation off');
      expect(w.posts.at(-1)).not.toContain('when you asked for it');
      expect(log.mock.calls.map(String).some((l) => l.includes('confirmation off') && !l.includes('asked by the person'))).toBe(true);

      // Checks / commands and verify: none apply at once without a card, even in a person turn.
      d.asked.add('notes');
      expect(await d.try('notes', set({ checks: 'npm test', verify: 'none' }, id))).toBe('now');
      expect(w.it.settings).toMatchObject({ checks: ['npm test'], verify: 'none' });
      expect(w.posts.at(-1)).toContain('with confirmation off');
      expect(w.posts.at(-1)).not.toContain('when you asked for it');

      // zh-CN wording also avoids claiming the person asked.
      w.config.locale = 'zh-CN';
      expect(await d.try('nightly', set({ 'quota-floor': '5' }, id))).toBe('now');
      expect(w.posts.at(-1)).toContain('已关闭确认');
      expect(w.posts.at(-1)).not.toContain('你要求的');
      w.config.locale = 'en';

      // iterate new --in-place applies at once without a card.
      const here = { kind: 'iterate-new', dir: path.join(w.root, 'app'), inPlace: true, typed: { name: 'in-place-auto' } } as const;
      expect(await d.try('nightly', here)).toBe('now');
      expect(w.service.deps.store.list().some((i) => i.name === 'in-place-auto')).toBe(true);

      // Sub-agent of the main agent applies at once without a card.
      expect(await d.try('sub-main', set({ lines: '3' }))).toBe('now');
      expect(w.it.settings.lines).toBe(3);
      expect(d.cards).toEqual([]);

      // Must still be refused when off: pick/worker/reviewer (and their sub-agents), external, plugin, private.
      for (const role of ['pick', 'worker', 'reviewer'] as const) {
        for (const thread of [at[role], `sub-${role}`]) {
          expect(await d.try(thread, set({ lines: '1' }, id)), `${role}:${thread}`).toMatch(/^only the main agent/);
        }
      }
      d.plugin.add('fed');
      expect(await d.try('notes', set({ lines: '1' }, id), true)).toMatch(/^no caller from outside/);
      expect(await d.try('fed', set({ lines: '1' }, id))).toMatch(/^a plugin's message is no reason/);
      w.config.agents.push({ ...w.config.agents[0]!, id: 'secret', private: true });
      d.agents.set('priv', 'secret');
      expect(await d.try('priv', set({ lines: '1' }, id))).toMatch(/^a private agent cannot/);

      // A topic under an external caller's coordination topic still waits on a card even when off.
      d.outside.add('caller');
      d.parents.set('theirs', 'caller');
      d.asked.add('theirs');
      expect(await d.try('theirs', set({ lines: '1' }, id))).toBe('card');
    } finally {
      log.mockRestore();
    }
  }, LONG);

  it('keeps 4.1.1 card requirements under first and true', async () => {
    for (const confirm of ['first', true] as const) {
      const { w, d, id } = await drafted();
      w.config.delegation.confirm = confirm;
      d.asked.add('notes');
      expect(await d.try('nightly', set({ lines: '2' }, id)), `${String(confirm)}:nightly`).toBe('card');
      expect(await d.try('notes', set({ checks: 'npm test' }, id)), `${String(confirm)}:checks`).toBe('card');
      expect(await d.try('notes', set({ verify: 'none' }, id)), `${String(confirm)}:verify`).toBe('card');
      expect(await d.try('notes', { kind: 'iterate-new', dir: path.join(w.root, 'app'), inPlace: true, typed: { name: `here-${String(confirm)}` } }), `${String(confirm)}:inPlace`).toBe('card');
    }
  }, LONG);
});

describe('what waits for the tap whoever asks', () => {
  it('is an iteration whose jobs are done in the directory itself, which no change of the settings makes of another', async () => {
    const { w, d, id } = await drafted();
    d.asked.add('notes');
    const here = { kind: 'iterate-new', dir: path.join(w.root, 'app'), inPlace: true, typed: { name: 'book', verify: 'all' } } as const;
    d.answer = 'no';
    const there = w.service.deps.store.list().length;
    expect(await d.try('notes', here)).toMatch(/^card, then: the person did not say yes/);
    expect(w.service.deps.store.list()).toHaveLength(there);
    d.answer = 'yes';
    expect(await d.try('notes', here)).toBe('card');
    expect(d.cards.at(-1)!.text).toContain('**Where jobs are done**: in the directory itself, with no copy');
    const made = w.service.deps.store.list().find((i) => i.name === 'book')!;
    expect(made).toMatchObject({ project: { host: 'local', dir: w.dir }, settings: { merge: 'all' } });
    expect(made.project).not.toHaveProperty('branch');
    // One that merges is never told to let everything in.
    expect(await d.try('notes', set({ merge: 'all' }, id))).toMatch(/only for an iteration whose jobs are done in the directory itself/);
    expect(await d.try('notes', set({ setup: 'npm ci' }, made.id))).toMatch(/has no such setting/);
  }, LONG);

  it('is every command, and that nothing is checked; all that is given with it waits too, and is all or nothing', async () => {
    const { w, d, id } = await drafted({ settings: { after: 'old', checks: ['npm test'] } });
    d.asked.add('notes');
    d.answer = 'no';
    const before = structuredClone(w.it.settings);
    for (const typed of [{ setup: 'npm ci' }, { checks: 'make' }, { checks: '' }, { after: './deploy' }, { after: '' }, { 'after-auto': 'on' }, { verify: 'none' }, { lines: '3', 'quota-floor': '0', verify: 'none' }]) {
      expect(await d.try('notes', set(typed, id)), JSON.stringify(typed)).toMatch(/^card, then: the person did not say yes/);
      expect(await d.try('notes', { kind: 'iterate-new', dir: w.dir, typed: { ...typed, ...('after-auto' in typed ? { after: 'x' } : {}) } }), JSON.stringify(typed)).toMatch('checks' in typed && !typed.checks || typed.after === '' ? /^now$/ : /^card, then/);
    }
    expect(w.service.get(id)!.settings).toEqual(before);
    d.answer = 'yes';
    let half: unknown;
    d.meanwhile = () => (half = structuredClone(w.service.get(id)!.settings));
    expect(await d.try('notes', set({ lines: '3', 'quota-floor': '0', after: './deploy\n--all' }, id))).toBe('card');
    expect([half, w.service.get(id)!.settings]).toEqual([before, { ...before, lines: 3, quotaFloor: 0, after: './deploy\n--all' }]);
  }, LONG);

  it('is shown whole: which iteration, each thing with what it was and what it becomes, and no text can pass for the card\'s own', async () => {
    const { w, d, id } = await drafted({ settings: { after: 'old' } });
    const long = `./deploy ${'x'.repeat(3000)}\n\`\`\`\n**What is checked**: every job\n; rm -rf /tail`;
    await d.run('notes', set({ after: long, lines: '2', worker: 'beta,Big One' }, id));
    const [{ text, labels }] = d.cards as [Card];
    expect(text).toMatch(new RegExp(`^\\*\\*alpha wants to change the settings of the iteration “app”\\*\\* \\(\`${w.dir}\`\\)`));
    expect(text).toContain('**At a time**: 1 → 2');
    // By default it was the one of the config; a model that was typed by its title is kept by its id.
    expect(text).toContain('**Worker**: default · `beta,small` → `beta,big-1`');
    // Every character of it, and none out of sight beside the block, which does not wrap.
    expect(text.replaceAll('\n↪ ', '')).toContain(`**Command once work is in**, was:\n\`\`\`\nold\n\`\`\`\nbecomes:\n\`\`\`\`\n${long}\n\`\`\`\`\n`);
    expect(text).toContain('\n\n↪ goes on with the line above it\n\n');
    expect(Math.max(...text.split('\`\`\`\`')[1]!.split('\n').map((l) => l.length))).toBe(60);
    expect([labels, text.endsWith('Only the buttons count, not what you write.')]).toEqual([['Change it', 'Cancel'], true]);
    expect(w.it.settings.after).toBe(long);
  }, LONG);

  it.each([
    ['en', '**Looking for jobs**: all the time → never', '**What is checked**: every job → **none**', '**Automatic merge**: documents only → nothing, all waits for you', '**Install dependencies**, was:\n```\nuse what is there\n```\nbecomes:\n```\nnpm ci\n```', '**Checks before the merge**, was:\n```\nnpm test\n```\nbecomes:\n```\nnone\n```'],
    ['zh-CN', '**找活**: 一直找 → 不找', '**哪些要验收**: 每件都验 → **都不验**', '**自动合并**: 只有文档 → 都等你收', '**安装依赖**, 原来:\n```\n用现成的\n```\n改成:\n```\nnpm ci\n```', '**合并前检查**, 原来:\n```\nnpm test\n```\n改成:\n```\n无\n```'],
  ] as const)('has the words of the settings page for what is set, and so has the line about it (%s)', async (locale, ...rows) => {
    const { w, d, id } = await drafted({ settings: { checks: ['npm test'] } });
    w.config.locale = locale;
    await d.run('notes', set({ look: 'never', verify: 'none', merge: 'ask', setup: 'npm ci', checks: '' }, id));
    expect(d.cards[0]!.text.split('\n\n').slice(1, -1)).toEqual(rows);
    expect(w.posts.at(-1)!.split('\n\n').slice(1)).toEqual(rows);
  }, LONG);
});

describe('what the person said yes to', () => {
  it('is what the card showed: anything of it that is another by then, and nothing is done, which they are told', async () => {
    const { w, d, id } = await drafted();
    const page = (settings: Record<string, unknown>) => () => w.panel.edit(id, { settings });
    d.meanwhile = page({ lines: 3 });
    expect(await d.try('nightly', set({ lines: '2', 'quota-floor': '5' }, id)).catch((e: Error) => e.message.split('\n')[0])).toMatch(/refused, and nothing is another|card, then: Nothing was done: what the card showed was changed elsewhere/);
    expect(w.it.settings).toMatchObject({ lines: 3, quotaFloor: 30 });
    expect(d.told).toEqual([expect.stringMatching(/^\*\*Nothing was done\*\*, though you tapped yes: .*changed elsewhere/)]);
    // Something else that was changed stays, and is no reason.
    d.meanwhile = page({ merge: 'ask' });
    await d.run('nightly', set({ 'quota-floor': '5' }, id));
    expect(w.it.settings).toMatchObject({ lines: 3, quotaFloor: 5, merge: 'ask' });
    // Half of a setting is as it is by now.
    d.meanwhile = page({ rules: { check: 'by hand' } });
    await d.run('nightly', set({ 'work-rules': 'test it' }, id));
    expect(w.it.settings.rules).toEqual({ work: 'test it', check: 'by hand' });
  }, LONG);

  it('is done only where that can be done still: it is there, not started yet, paused as it was', async () => {
    const { w, d, id } = await drafted();
    d.meanwhile = () => w.op({ op: 'start' });
    await expect(d.run('nightly', { kind: 'iterate-start', id })).rejects.toThrow('that cannot be done now');
    d.meanwhile = undefined;
    await w.op({ op: 'pause' });
    d.meanwhile = async () => {
      await w.op({ op: 'resume' });
      w.now += 60_000;
      await w.op({ op: 'pause' });
    };
    await expect(d.run('nightly', { kind: 'iterate-resume', id })).rejects.toThrow(/changed elsewhere/);
    expect(w.it.status).toBe('paused');
    d.meanwhile = () => w.op({ op: 'delete', waiting: [] });
    await expect(d.run('nightly', set({ lines: '2' }, id))).rejects.toThrow('no longer exists');
    expect(w.service.deps.store.list()).toEqual([]);
    // Another agent for the default is somebody else to say yes to.
    await w.create();
    d.meanwhile = () => void (w.config.iterate = { worker: { agent: 'alpha' } });
    await expect(d.run('nightly', { kind: 'iterate-start', id: w.id })).rejects.toThrow(/changed elsewhere/);
    expect(w.it.status).toBe('draft');
  }, LONG);
});

describe('a change', () => {
  it('is told in the main topic with who made it, wakes nobody there, is no word of the person\'s, and is there after a restart', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const w = await World.started(DOCS, { settings: { look: { when: 'never' } } });
    await w.pass(60_000);
    const d = new Desk(w);
    d.asked.add('notes');
    const [sent, posts, { words, talk, asks }] = [w.sent.length, w.posts.length, w.it];
    const said = await d.run('notes', set({ lines: '2', 'work-rules': 'a\nb', worker: 'alpha' }, w.id));
    expect(said).toBe(`changed in "app" (${w.id}), and said so in its main topic:\n- worker: default → alpha\n- lines: 1 → 2\n- work-rules: "" → a ⏎ b`);
    expect(w.posts.slice(posts)).toEqual([
      '**Settings changed** by alpha in [My  notes ](?t=notes), when you asked for it\n\n**Worker**: default · `beta,small` → `alpha`\n\n**At a time**: 1 → 2\n\n**For every job**, was:\n```\nnone\n```\nbecomes:\n```\na\nb\n```',
    ]);
    expect(log.mock.calls.map(String).filter((l) => l.includes(': set by '))).toEqual([
      `[iterate] ${w.id}: set by alpha in web#main#notes, asked by the person: worker "default" → "alpha", lines "1" → "2", work-rules "" → "a\\nb"`,
    ]);
    log.mockRestore();
    await w.pass(10 * 60_000);
    expect([w.it.words, w.it.talk, w.it.asks, w.sent.length, w.running.size]).toEqual([words, talk, asks, sent, 0]);
    d.answer = 'yes';
    await d.run('nightly', set({ 'quota-floor': '1' }, w.id));
    expect(w.posts.at(-1)).toMatch(/after a tap on its card/);
    w.boot();
    expect(w.it.settings).toMatchObject({ lines: 2, rules: { work: 'a\nb' }, quotaFloor: 1 });
    expect(w.it.roles.worker).toEqual({ follow: false, agent: 'alpha' });
  }, LONG);

  it('is held to what the page is, and says what is wrong with it before anybody is asked', async () => {
    const { w, d, id } = await drafted();
    for (const [typed, why] of [
      [{ worker: 'nobody' }, /worker: no agent "nobody" is configured/],
      [{ worker: 'elsewhere' }, /"elsewhere" is not on the machine/],
      [{ worker: 'alpha,nope' }, /no model "nope"/],
      [{ look: '61 9 * * *' }, /not a time that comes again/],
      [{ hours: '09:00-09:00' }, /The hours begin and end at 09:00/],
      [{ look: '0 6 * * *', hours: '09:00-18:00' }, /never within the days and hours/],
      [{ lines: '9', after: 'x' }, /--lines "9"/],
      [{ lines: '1' }, /it is so already/],
      [{}, /say what is to change/],
    ] as const) expect(await d.try('nightly', set(typed, id)), JSON.stringify(typed)).toMatch(why);
    w.config.agents.push({ ...w.config.agents[0]!, id: 'secret', private: true });
    expect(await d.try('nightly', set({ reviewer: 'secret' }, id))).toMatch(/"secret" is a private agent/);
    expect(await d.try('nightly', set({ lines: '2' }, 'zzzzzz'))).toMatch(/no longer exists/);
    expect(await d.try('nightly', set({ lines: '2' }))).toMatch(/say which iteration/);
    expect(await d.try('nightly', { kind: 'iterate-new', dir: 'app', typed: {} })).toMatch(/absolute path/);
    expect(await d.try('nightly', { kind: 'iterate-new', dir: w.root, typed: {} })).toMatch(/not in a git repository/);
    expect(await d.try('nightly', { kind: 'iterate-new', dir: w.dir, host: 'nowhere', typed: {} })).toMatch(/no machine "nowhere"/);
    expect(await d.try('nightly', { kind: 'iterate-resume', id })).toMatch(/cannot be done now/);
    expect(d.cards).toEqual([]);
    const noDirection = await w.create({ direction: '' });
    expect(await d.try('nightly', { kind: 'iterate-start', id: noDirection.row.id })).toMatch(/write the direction first/);
  }, LONG);
});

describe('one that is set up and started so', () => {
  it('runs like any other, and shows the person all of what they say yes to', async () => {
    const w = new World();
    const d = new Desk(w);
    willing(w, DOCS);
    const said = await d.run('nightly', { kind: 'iterate-new', dir: w.dir, host: 'gateway', direction: 'Say what it does.\n', typed: { name: 'mine', verify: 'some', setup: 'true', reviewer: 'alpha' } });
    expect(said).toMatch(new RegExp(`^"mine" is set up, its id is ${w.id}, for ${w.dir}; its main topic is web:main/t1\\. .*fleetherd iterate start ${w.id}`));
    const [card] = d.cards as [Card];
    for (const part of ['**Name**: `mine`', '**Main agent**: default · `alpha`', '**Worker**: default · `beta,small`', '**Reviewer**: `alpha`', '**What is checked**: not the simple ones', '**Install dependencies**:\n```\ntrue\n```', '**Direction**:\n```\nSay what it does.\n```']) expect(card.text).toContain(part);
    expect(w.posts[0]).toMatch(/^\*\*Set up\*\* by alpha in \[My {2}notes \]\(\?t=nightly\), after a tap on its card/);
    expect(w.it).toMatchObject({ status: 'draft', name: 'mine', direction: { text: 'Say what it does.' }, settings: { verify: 'some', setup: 'true' } });
    await d.run('nightly', { kind: 'iterate-start', id: w.id });
    expect(d.cards[1]!.text).toMatch(/That is your yes for these three agents[^]*\*\*Stop when quota is down to\*\*: 30%[^]*Say what it does\./);
    await w.until(() => w.landed(1), 'a job is in');
  }, LONG);

  it('has its direction drafted where none is given, and is on the machine of whoever asks', async () => {
    const w = new World({ host: true });
    const d = new Desk(w);
    d.asked.add('notes');
    expect(await d.run('notes', { kind: 'iterate-new', dir: w.dir, typed: {} })).toMatch(new RegExp(`for myhost:${w.dir}.*Its main agent drafts the direction`));
    expect(w.it.project.host).toBe('myhost');
  }, LONG);

  it('does not cut off the main agent, whose own turn starts it', async () => {
    const { w, d, id } = await drafted();
    const main = w.it.topics.main!.thread!;
    d.asked.add(main);
    let said = '';
    w.acts.pick = () => void w.handIn('pick', ['next'], JOB).catch(() => undefined);
    w.says('main', 'start it', async () => (said = await d.run(main, { kind: 'iterate-start' })));
    await w.until(() => w.to('pick').length > 0, 'jobs are picked');
    expect([said, w.stopped]).toEqual([`"app" (${id}) is started`, []]);
    expect(w.posts.some((p) => p.startsWith('**Started** by the main agent here, when you asked for it'))).toBe(true);
  }, LONG);
});

describe('`iterate show`', () => {
  it('has every setting and the three agents as `iterate set` takes them, but not for the one doing the job', async () => {
    const { w, d, id, at } = await staffed();
    d.asked.add('notes');
    await d.run('notes', set({ lines: '2', merge: 'src,test', reviewer: 'alpha,,high' }, id));
    const show = (thread: string) => w.service.handle(`web#main#${thread}` as ConversationId, { kind: 'iterate-show', id }, false) as Promise<{ settings?: string[]; withheld?: string }>;
    for (const thread of ['elsewhere', at.main, at.pick, at.reviewer]) {
      expect((await show(thread)).settings, thread).toEqual(expect.arrayContaining(['main: default (alpha)', 'worker: default (beta,small)', 'reviewer: alpha,,high', 'lines: 2', 'merge: src, test', 'after: ""', 'quota-floor: 30']));
    }
    expect(await show(at.worker)).not.toHaveProperty('settings');
    expect((await show(at.worker)).withheld).toMatch(/settings/);
  }, LONG);
});

describe('list operations with --id from another topic', () => {
  const listAct = (words: string[], text: string, id: string, each?: true): IterateAskedAction =>
    ({ kind: 'iterate-hand-in', words, text, id, ...(each ? { each: true as const } : {}) }) as unknown as IterateAskedAction;

  it('adds, reorders, declines, and pauses from an unrelated topic without waking the main agent, and persists origin & order', async () => {
    const { w, d, id } = await drafted();
    await w.panel.op(id, { op: 'start' });
    const mainTurnsBefore = w.to('main').length;
    d.asked.add('notes');
    d.agents.set('notes', 'alpha');

    // Add in a person-initiated turn -> source 'person', with origin, sorts ahead of agent-added entries.
    await d.run('notes', listAct(['add'], 'Fix login timeout', id));
    // Add multiple lines with --each in a non-person turn under confirm: false -> source 'main', with origin.
    w.service.deps.config.delegation.confirm = false;
    d.agents.set('nightly', 'beta');
    await d.run('nightly', listAct(['add'], 'First nightly task\n\nSecond nightly task', id, true));
    expect(d.cards).toHaveLength(0);

    // Reorder: move #3 (Second nightly task) before #1 (Fix login timeout).
    await d.run('notes', listAct(['move', '3', 'before', '1'], '', id));
    // Decline agent-added #2 with reason.
    await d.run('notes', listAct(['decline', '2'], 'duplicate of #3', id));
    // Pause with reason.
    await d.run('notes', listAct(['pause'], 'waiting on deploy', id));

    // Main agent never ran a turn.
    expect(w.to('main').length).toBe(mainTurnsBefore);
    expect(w.it.status).toBe('paused');
    expect(w.it.pause?.note).toBe('waiting on deploy');
    // Main topic recorded who, source topic link, and changes.
    expect(w.posts.some((p) => p.includes('alpha') && p.includes('?t=notes') && p.includes('Fix login timeout'))).toBe(true);
    expect(w.posts.some((p) => p.includes('beta') && p.includes('?t=nightly'))).toBe(true);

    // Persists across restart (refresh).
    w.boot();
    const detail = (await w.panel.detail(id))!;
    expect(detail.entries.map((e) => [e.n, e.source, e.origin])).toEqual([
      [3, 'main', { agent: 'beta', topic: 'web:main/nightly', thread: 'nightly', title: 'My [notes]' }],
      [1, 'person', { agent: 'alpha', topic: 'web:main/notes', thread: 'notes', title: 'My [notes]' }],
    ]);
    const rec = w.panel.record(id, '2')!;
    expect(rec).toMatchObject({ outcome: 'declined', note: 'duplicate of #3', words: 'First nightly task' });
    // Agent's decline reason must not be recorded in it.words ("what the person said").
    expect(w.it.words.some((word) => word.text.includes('duplicate of #3'))).toBe(false);
  }, LONG);

  it('honors all three delegation.confirm tiers for non-person turns and external coordination topics', async () => {
    for (const tier of [true, 'first'] as const) {
      const { w, d, id } = await drafted();
      w.service.deps.config.delegation.confirm = tier;
      // Non-person turn waits for a card under true and 'first'.
      expect(await d.try('nightly', listAct(['add'], 'From cron', id)), `tier=${String(tier)}`).toBe('card');
      expect(w.it.entries[0]).toMatchObject({ source: 'main', words: 'From cron' });
      // Person turn runs at once.
      d.asked.add('notes');
      expect(await d.try('notes', listAct(['add'], 'From person turn', id)), `tier=${String(tier)} person`).toBe('now');
      expect(w.it.entries[1]).toMatchObject({ source: 'person', words: 'From person turn' });
      // Person-turn entry sorts ahead of non-person entry.
      const detail = (await w.panel.detail(id))!;
      expect(detail.entries.map((e) => e.n)).toEqual([2, 1]);
    }

    // Under false, non-person runs at once, but external coordination topic STILL waits for a card.
    const { w, d, id } = await drafted();
    w.service.deps.config.delegation.confirm = false;
    d.outside.add('ext-root');
    d.parents.set('ext-sub', 'ext-root');
    expect(await d.try('nightly', listAct(['add'], 'Auto add', id))).toBe('now');
    expect(await d.try('ext-sub', listAct(['add'], 'External add', id))).toBe('card');
  }, LONG);

  it('allows crossing off person and routine entries under confirm: false (with reason & original words), refuses under true/first and in pick', async () => {
    const { w, d, id } = await drafted();
    await w.panel.op(id, { op: 'add', text: 'Person job original words' });
    w.service.deps.store.save({
      ...w.it,
      items: 2,
      entries: [
        ...w.it.entries,
        { n: 2, title: 'Nightly routine', state: 'queued', source: 'routine', routine: 'r1', at: w.now, what: 'Run nightly audit', evidence: 'e', done: 'd', verify: 'v', checks: 0, sentBack: 0, conflicts: 0, rechecks: 0 },
      ],
    });
    d.asked.add('notes');

    // Under true and 'first', crossing off person or routine is refused without showing a card.
    for (const tier of [true, 'first'] as const) {
      w.service.deps.config.delegation.confirm = tier;
      expect(await d.try('notes', listAct(['decline', '1'], 'not needed', id))).toMatch(/person/i);
      expect(await d.try('notes', listAct(['decline', '2'], 'not needed', id))).toMatch(/routine/i);
      expect(d.cards).toHaveLength(0);
    }

    // Under false, cross-topic --id can cross off both person and routine entries with reason, keeping original words.
    w.service.deps.config.delegation.confirm = false;
    expect(await d.try('notes', listAct(['decline', '1'], 'superseded by #9', id))).toBe('now');
    expect(await d.try('notes', listAct(['decline', '2'], 'skip tonight', id))).toBe('now');
    w.boot();
    expect(w.panel.record(id, '1')).toMatchObject({ outcome: 'declined', note: 'superseded by #9', words: 'Person job original words' });
    expect(w.panel.record(id, '2')).toMatchObject({ outcome: 'declined', note: 'skip tonight', asked: { what: 'Run nightly audit' } });
  }, LONG);

  it('refuses begun entries and forbids worker/reviewer/pick (even with own --id), sub-agents, external, plugin, private', async () => {
    const { w, d, id, at } = await staffed();
    w.service.deps.config.delegation.confirm = false;
    d.asked.add('notes');
    d.asked.add(at.worker);
    d.asked.add(at.reviewer);
    d.asked.add(at.pick);
    d.parents.set('sub-worker', at.worker);
    d.plugin.add('plug');
    d.agents.set('priv', 'vault');
    w.service.deps.config.agents.push({ id: 'vault', harness: 'claude', private: true } as never);

    // Begun entry (#1 is doing/waiting in staffed()) cannot be moved or declined.
    const begun = w.it.entries.find((e) => e.state === 'doing' || e.state === 'waiting')!.n;
    expect(await d.try('notes', listAct(['move', String(begun), 'first'], '', id))).toMatch(/under way|finished|begun/i);
    expect(await d.try('notes', listAct(['decline', String(begun)], 'no', id))).toMatch(/under way|finished|begun/i);

    // Worker, reviewer, pick (even with their own iteration's --id), sub-agent, external, plugin, private are all refused.
    for (const [thread, ext] of [[at.worker, false], [at.reviewer, false], [at.pick, false], ['sub-worker', false], ['notes', true], ['plug', false], ['priv', false]] as const) {
      expect(await d.try(thread, listAct(['add'], 'sneak in', id), ext), `${thread} ext=${ext}`).not.toBe('now');
      expect(d.cards, `${thread} no card`).toHaveLength(0);
    }
  }, LONG);

  it('teaches --id in refuse.notHere when called from an unrelated topic without --id', async () => {
    const { w } = await drafted();
    await expect(
      w.service.handle('web#main#unrelated' as ConversationId, { kind: 'iterate-hand-in', words: ['add'], text: 'hello' }, false)
    ).rejects.toThrow(/--id/);
  }, LONG);
});

describe('panel operations (accept, refuse, back, skip, go, after)', () => {
  const opAct = (op: Record<string, unknown>, id?: string): IterateAskedAction =>
    ({ kind: 'iterate-op', ...(id !== undefined ? { id } : {}), op }) as unknown as IterateAskedAction;

  async function withWaiting(): Promise<{ w: World; d: Desk; id: string; main: string }> {
    const w = new World();
    await w.create();
    await w.staffed();
    w.service.dispatch(w.id, { type: 'start' });
    w.service.hold();
    await w.service.topics.open(w.it, 'main');
    const it = w.it;
    // Put job #1 in waiting state (passed review) and add a second waiting job #2.
    w.service.deps.store.save({
      ...it,
      items: 2,
      entries: [
        ...it.entries.map((e) => (e.n === 1 ? { ...e, state: 'waiting' as const, shelf: 'waiting' as const, branch: 'iterate-1', commit: 'abc1234' } : e)),
        { n: 2, title: 'second job', state: 'waiting' as const, shelf: 'waiting' as const, source: 'main' as const, at: w.now, what: 'second', evidence: 'e', done: 'd', verify: 'v', checks: 1, sentBack: 0, conflicts: 0, rechecks: 0, branch: 'iterate-2', commit: 'def5678' },
      ],
      lines: [],
    });
    const d = new Desk(w);
    const main = w.it.topics.main!.thread!;
    return { w, d, id: w.id, main };
  }

  it('refuses all six operations under delegation.confirm true and first without showing a card, even in a person turn', async () => {
    for (const tier of [true, 'first'] as const) {
      const { w, d, id, main } = await withWaiting();
      w.service.deps.config.delegation.confirm = tier;
      d.asked.add('notes');
      d.asked.add(main);
      const ops = [
        { op: 'accept', items: [1] },
        { op: 'refuse', item: 1, reason: 'no' },
        { op: 'back', item: 1, text: 'redo' },
        { op: 'skip', item: 1 },
        { op: 'go' },
        { op: 'after' },
      ];
      for (const op of ops) {
        expect(await d.try('notes', opAct(op, id)), `tier=${String(tier)} notes ${op.op}`).toMatch(/only the person can/i);
        expect(await d.try(main, opAct(op)), `tier=${String(tier)} main ${op.op}`).toMatch(/only the person can/i);
      }
      expect(d.cards).toHaveLength(0);
    }
  }, LONG);

  it('runs accept (multi-job), refuse, back, skip (including parallel guard), go, and after under confirm: false without adding agent text to it.words', async () => {
    // 1. accept (single and multiple waiting jobs) + main topic record + no main agent wake.
    {
      const { w, d, id, main } = await withWaiting();
      w.service.deps.config.delegation.confirm = false;
      const mainTurnsBefore = w.to('main').length;
      d.agents.set('notes', 'alpha');
      expect(await d.try('notes', opAct({ op: 'accept', items: [1, 2] }, id))).toBe('now');
      expect(d.cards).toHaveLength(0);
      expect(w.to('main').length).toBe(mainTurnsBefore);
      expect(w.it.entries.filter((e) => e.shelf === 'waiting')).toHaveLength(0);
      expect(w.it.entries.filter((e) => e.accepted === true).map((e) => e.n)).toEqual([1, 2]);
      expect(w.posts.some((p) => p.includes('alpha') && p.includes('?t=notes') && p.includes('#1') && p.includes('#2'))).toBe(true);
      // Main agent omits --id; another own agent requires --id.
      expect(await d.try('notes', opAct({ op: 'go' }))).toMatch(/--id/);
      expect(await d.try(main, opAct({ op: 'go' }))).toBe('now');
    }

    // 2. refuse keeps reason on record and does NOT add to it.words.
    {
      const { w, d, id } = await withWaiting();
      w.service.deps.config.delegation.confirm = false;
      expect(await d.try('notes', opAct({ op: 'refuse', item: 1, reason: 'breaks api compat' }, id))).toBe('now');
      expect(w.panel.record(id, '1')).toMatchObject({ outcome: 'refused', note: 'breaks api compat' });
      expect(w.it.words.some((word) => word.text.includes('breaks api compat'))).toBe(false);
    }

    // 3. back keeps rework text on job and does NOT add to it.words.
    {
      const { w, d, id } = await withWaiting();
      w.service.deps.config.delegation.confirm = false;
      expect(await d.try('notes', opAct({ op: 'back', item: 1, text: 'add edge case tests' }, id))).toBe('now');
      const entry = w.it.entries.find((e) => e.n === 1)!;
      expect(entry.shelf).toBe('rework');
      expect(entry.redo).toContain('add edge case tests');
      expect(w.it.words.some((word) => word.text.includes('add edge case tests'))).toBe(false);
    }

    // 4. skip: parallel jobs require explicit item number; reason does NOT enter it.words.
    {
      const { w, d, id } = await withWaiting();
      w.service.deps.config.delegation.confirm = false;
      const line1 = { n: 1, phase: 'work' as const, since: w.now, fails: 0, gen: 0 };
      const line2 = { n: 2, phase: 'work' as const, since: w.now, fails: 0, gen: 0 };
      w.service.deps.store.save({
        ...w.it,
        entries: w.it.entries.map((e) => ({ ...e, state: 'doing' as const })),
        lines: [line1, line2],
      });
      // Omitting n with parallel lines must refuse and skip neither.
      expect(await d.try('notes', opAct({ op: 'skip', reason: 'too slow' }, id))).not.toBe('now');
      expect(w.it.lines).toHaveLength(2);
      // Naming n skips only that job; reason is kept in record, not it.words.
      expect(await d.try('notes', opAct({ op: 'skip', item: 1, reason: 'flaky upstream' }, id))).toBe('now');
      expect(w.it.lines.map((l) => l.n)).toEqual([2]);
      expect(w.it.words.some((word) => word.text.includes('flaky upstream'))).toBe(false);
    }

    // 5. after: refuses when not configured or not failed; runs when failed.
    {
      const { w, d, id } = await withWaiting();
      w.service.deps.config.delegation.confirm = false;
      expect(await d.try('notes', opAct({ op: 'after' }, id))).not.toBe('now');
      w.service.deps.store.save({
        ...w.it,
        settings: { ...w.it.settings, after: 'true' },
        recent: [
          ...w.it.recent,
          { key: '1', title: 'first', outcome: 'landed' as const, at: w.now, landed: 'abc1234', after: { at: w.now, end: w.now, ok: false, note: 'boom' } },
        ],
      });
      expect(await d.try('notes', opAct({ op: 'after' }, id))).toBe('now');
      expect(w.it.after).toMatchObject({ sha: 'abc1234', jobs: [1] });
    }
  }, LONG);

  it('forbids worker, reviewer, picker, their sub-agents, outside, external, plugin, private, and another iteration main agent even under confirm: false', async () => {
    const { w, d, id, at } = await staffed();
    w.service.deps.config.delegation.confirm = false;
    const other = await w.create({ name: 'other' });
    const otherMain = w.service.get(other.row.id)!.topics.main?.thread;
    if (!otherMain) {
      await w.service.topics.open(w.service.get(other.row.id)!, 'main');
    }
    const otherMainThread = w.service.get(other.row.id)!.topics.main!.thread!;
    d.outside.add('ext-root');
    d.parents.set('ext-sub', 'ext-root');
    d.plugin.add('plug');
    d.agents.set('priv', 'vault');
    w.service.deps.config.agents.push({ id: 'vault', harness: 'claude', private: true } as never);

    const callers: Array<[string, boolean]> = [
      [at.worker, false],
      [at.reviewer, false],
      [at.pick, false],
      ['sub-worker', false],
      ['sub-reviewer', false],
      ['sub-pick', false],
      ['ext-sub', false],
      ['notes', true],
      ['plug', false],
      ['priv', false],
      [otherMainThread, false],
    ];
    for (const [thread, ext] of callers) {
      expect(await d.try(thread, opAct({ op: 'go' }, id), ext), `${thread} ext=${ext}`).not.toBe('now');
      expect(d.cards, `${thread} no card`).toHaveLength(0);
    }
  }, LONG);
});

describe('panel operations (when, routine, verify) and set --daily-tokens', () => {
  const opAct = (op: Record<string, unknown>, id?: string): IterateAskedAction =>
    ({ kind: 'iterate-op', ...(id ? { id } : {}), op }) as unknown as IterateAskedAction;

  async function ready(): Promise<{ w: World; d: Desk; id: string }> {
    const w = new World();
    await w.create();
    await w.staffed();
    w.service.dispatch(w.id, { type: 'start' });
    w.service.hold();
    await w.service.topics.open(w.it, 'main');
    return { w, d: new Desk(w), id: w.id };
  }

  it('refuses when, verify, routine, and set --daily-tokens (even mixed with other settings) under confirm true and first without a card', async () => {
    const { w, d, id } = await ready();
    await w.panel.op(id, { op: 'add', text: 'Queued job' });
    for (const tier of [true, 'first'] as const) {
      w.service.deps.config.delegation.confirm = tier;
      d.asked.add('notes');
      const actions: IterateAskedAction[] = [
        opAct({ op: 'when', item: 1, at: '+2h' }, id),
        opAct({ op: 'when', item: 1, at: null }, id),
        opAct({ op: 'verify', item: 1, need: false }, id),
        opAct({ op: 'routineList' }, id),
        opAct({ op: 'routine', cron: '0 9 * * *', what: 'Audit', verify: 'npm test' }, id),
        opAct({ op: 'routineEdit', id: 'rt1', cron: '0 8 * * *' }, id),
        opAct({ op: 'routineDrop', id: 'rt1' }, id),
        set({ 'daily-tokens': '100000' } as IterateTyped, id),
        // Mixed settings must NOT bypass refusal of --daily-tokens.
        set({ lines: '2', 'daily-tokens': '100000' } as IterateTyped, id),
        set({ lines: '2', 'daily-tokens': 'none' } as IterateTyped, id),
      ];
      for (const act of actions) {
        const err = await d.run('notes', act).then(
          () => 'ok',
          (e: Error) => e.message
        );
        expect(err, `tier=${String(tier)} ${JSON.stringify(act)}`).toMatch(/only the person|there is no `iterate/);
      }
      // Verify lines was NOT changed by the refused mixed set.
      expect(w.it.settings.lines).toBeUndefined();
      expect(w.it.settings.dailyTokenBudget).toBeUndefined();
      expect(d.cards).toHaveLength(0);
    }
  }, LONG);

  it('runs when, verify, routine add/list/edit/drop, and set --daily-tokens under confirm: false with panel parity and no it.words pollution', async () => {
    const { w, d, id } = await ready();
    w.service.deps.config.delegation.confirm = false;
    const mainThread = w.it.topics.main!.thread!;
    await w.panel.op(id, { op: 'add', text: 'First queued job' });
    await w.panel.op(id, { op: 'add', text: 'Second queued job' });

    // 1. when <n> <time> and when <n> now (clearing wait); main agent omits --id.
    const wordsBefore = w.it.words.length;
    // Job #1 is already doing (from staffed()), so `when` must refuse it.
    expect(await d.try(mainThread, opAct({ op: 'when', item: 1, at: '+2h' }))).toMatch(/being done already/);
    expect(await d.try(mainThread, opAct({ op: 'when', item: 2, at: '+2h' }))).toBe('now');
    expect(w.it.entries.find((e) => e.n === 2)!.notBefore).toBeGreaterThan(w.now);
    expect(w.posts.at(-1)).toMatch(/Scheduled|定好了/);
    expect(await d.try('notes', opAct({ op: 'when', item: 2, at: null }, id))).toBe('now');
    expect(w.it.entries.find((e) => e.n === 2)!.notBefore).toBeUndefined();
    // Invalid time is rejected.
    expect(await d.try('notes', opAct({ op: 'when', item: 2, at: 'not-a-time' }, id))).not.toBe('now');

    // 2. verify <n> off|on; already-judged job cannot be toggled.
    expect(await d.try('notes', opAct({ op: 'verify', item: 2, need: false }, id))).toBe('now');
    expect(w.it.entries.find((e) => e.n === 2)!.check?.need).toBe(false);
    expect(await d.try(mainThread, opAct({ op: 'verify', item: 2, need: true }))).toBe('now');
    expect(w.it.entries.find((e) => e.n === 2)!.check?.need).toBe(true);
    // Mark #3 as waiting with a passed verdict -> judged, must refuse verify off.
    w.service.deps.store.save({
      ...w.it,
      entries: w.it.entries.map((e) =>
        e.n === 3
          ? { ...e, state: 'waiting' as const, shelf: 'waiting' as const, verdicts: [{ verdict: 'pass' as const, reason: 'ok', at: w.now }] }
          : e
      ),
    });
    expect(await d.try('notes', opAct({ op: 'verify', item: 3, need: false }, id))).not.toBe('now');

    // 3. routine add / list / edit / drop (with invalid cron & invalid touches rejected).
    expect(await d.try('notes', opAct({ op: 'routine', cron: 'bad cron', what: 'Audit', verify: 'npm test' }, id))).not.toBe('now');
    expect(await d.try('notes', opAct({ op: 'routine', cron: '0 9 * * *', what: 'Audit', verify: 'npm test', touches: ['../escape'] }, id))).not.toBe('now');
    expect(
      await d.try('notes', opAct({ op: 'routine', cron: '0 9 * * *', what: 'Nightly audit', verify: 'npm test', done: 'Clean', touches: ['src/'], check: false }, id))
    ).toBe('now');
    expect(w.it.routines).toHaveLength(1);
    const rid = w.it.routines![0]!.id;
    expect(w.it.routines![0]).toMatchObject({ cron: '0 9 * * *', what: 'Nightly audit', verify: 'npm test', done: 'Clean', touches: ['src/'], check: false });

    // routine list returns the routine id and details without posting a mutation note to the main topic.
    const postsBeforeList = w.posts.length;
    const listed = await d.run('notes', opAct({ op: 'routineList' }, id));
    expect(listed).toContain(rid);
    expect(listed).toContain('0 9 * * *');
    expect(listed).toContain('Nightly audit');
    expect(w.posts.length).toBe(postsBeforeList);

    // routine edit updates fields and clears optional ones.
    expect(await d.try(mainThread, opAct({ op: 'routineEdit', id: rid, cron: '0 8 * * *', done: null, check: null, off: true }))).toBe('now');
    expect(w.it.routines![0]).toMatchObject({ id: rid, cron: '0 8 * * *', what: 'Nightly audit', verify: 'npm test', off: true });
    expect(w.it.routines![0]!.done).toBeUndefined();
    expect(w.it.routines![0]!.check).toBeUndefined();
    expect(await d.try('notes', opAct({ op: 'routineEdit', id: 'missing', cron: '0 8 * * *' }, id))).not.toBe('now');

    // routine drop removes it; dropping again fails.
    expect(await d.try('notes', opAct({ op: 'routineDrop', id: rid }, id))).toBe('now');
    expect(w.it.routines).toBeUndefined();
    expect(await d.try('notes', opAct({ op: 'routineDrop', id: rid }, id))).not.toBe('now');

    // 4. set --daily-tokens set and clear; keeps existing set fields & --verify semantics.
    expect(await d.try('notes', set({ 'daily-tokens': '50000', lines: '2' } as IterateTyped, id))).toBe('now');
    expect(w.it.settings.dailyTokenBudget).toBe(50_000);
    expect(w.it.settings.lines).toBe(2);
    expect(await d.try(mainThread, set({ 'daily-tokens': 'none' } as IterateTyped))).toBe('now');
    expect(w.it.settings.dailyTokenBudget).toBeUndefined();
    expect(await d.try('notes', set({ 'daily-tokens': '0' } as IterateTyped, id))).not.toBe('now');
    // None of these operations pollute it.words.
    expect(w.it.words.length).toBe(wordsBefore);
  }, LONG);

  it('forbids worker, reviewer, picker, their sub-agents, outside, external, plugin, private, and another iteration main agent for when/verify/routine/daily-tokens even under confirm: false', async () => {
    const { w, d, id, at } = await staffed();
    w.service.deps.config.delegation.confirm = false;
    const other = await w.create({ name: 'other' });
    if (!w.service.get(other.row.id)!.topics.main?.thread) await w.service.topics.open(w.service.get(other.row.id)!, 'main');
    const otherMainThread = w.service.get(other.row.id)!.topics.main!.thread!;
    d.outside.add('ext-root');
    d.parents.set('ext-sub', 'ext-root');
    d.plugin.add('plug');
    d.agents.set('priv', 'vault');
    w.service.deps.config.agents.push({ id: 'vault', harness: 'claude', private: true } as never);

    const callers: Array<[string, boolean]> = [
      [at.worker, false],
      [at.reviewer, false],
      [at.pick, false],
      ['sub-worker', false],
      ['sub-reviewer', false],
      ['sub-pick', false],
      ['ext-sub', false],
      ['notes', true],
      ['plug', false],
      ['priv', false],
      [otherMainThread, false],
    ];
    const acts: IterateAskedAction[] = [
      opAct({ op: 'when', item: 1, at: '+1h' }, id),
      opAct({ op: 'verify', item: 1, need: false }, id),
      opAct({ op: 'routineList' }, id),
      opAct({ op: 'routine', cron: '0 9 * * *', what: 'Audit', verify: 'npm test' }, id),
      set({ 'daily-tokens': '50000' } as IterateTyped, id),
    ];
    for (const [thread, ext] of callers) {
      for (const act of acts) {
        expect(await d.try(thread, act, ext), `${thread} ext=${ext} ${act.kind}`).not.toBe('now');
      }
      expect(d.cards, `${thread} no card`).toHaveLength(0);
    }
  }, LONG);
});
