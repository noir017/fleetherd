import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseConfig, type Config } from '../config/schema.js';
import { CANDIDATES } from '../core/iterate-entries.js';
import type { IterateEntry, Iteration, Role } from '../core/iterate.js';
import { jobOf, phaseOf } from '../core/iterate.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { IteratePanel, IteratePanelDetail, IteratePanelEntry, IteratePanelOp } from '../platform/workbench.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import type { ConversationAddress, ConversationId, TurnOutcome } from '../types.js';
import { buildIteratePanel } from './iterate-panel.js';
import { IterateService, type IterateDeps, type IterateRegistry } from './iterate-service.js';
import { IterateStore } from './iterate-store.js';
import { localWorkspace } from './workspace.js';

/** The list of jobs from the page to the state and back, what the person wants of every job and every check, and what a check comes across. */

const tmp = useTempDirs('fleetherd-iterate-list-');
const JOB = 'what: Say what the app is\nevidence: README.md:1 only names it\ndone: README says what it does\nverify: read it as a newcomer';
const LONG = 60_000;

type Act = (text: string, n: number) => Promise<string | void> | string | void;

const rigs: Rig[] = [];
afterEach(() => {
  for (const r of rigs.splice(0)) r.service.stop();
  vi.restoreAllMocks();
});

/** One project, and a gateway whose agents are functions of what they are sent. */
class Rig {
  readonly root = tmp();
  readonly dir = path.join(this.root, 'app');
  readonly sent: Array<{ role: Role; text: string }> = [];
  readonly topics = new Map<string, string | undefined>();
  readonly acts: Record<Role, Act> = { main: () => {}, worker: () => {}, reviewer: () => {} };
  readonly sessions = new Set<string>();
  service!: IterateService;
  panel!: IteratePanel;
  now = Date.UTC(2026, 0, 5, 8, 0);
  private readonly outcomes = new Map<string, TurnOutcome>();
  private readonly replies = new Map<string, { text: string; at: number }>();
  private readonly running = new Set<string>();
  private timers: Array<{ at: number; fn: () => void }> = [];
  private readonly config: Config = parseConfig({
    version: 1,
    platforms: { web: { type: 'webui', token: 'a-secret-of-some-length-0123' } },
    agents: [{ id: 'alpha', harness: 'claude' }],
    routing: { default: 'alpha' },
  });

  constructor() {
    fs.mkdirSync(path.join(this.dir, 'src'), { recursive: true });
    this.git(this.dir, 'init', '-q', '-b', 'main');
    this.commit(this.dir, { 'README.md': 'app\n', 'src/a.ts': 'one\n' }, 'first');
    this.boot();
    rigs.push(this);
  }

  git(dir: string, ...args: string[]): string {
    return execFileSync('git', ['-C', dir, '-c', 'user.name=Me', '-c', 'user.email=me@example.com', ...args], { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  }
  commit(dir: string, files: Record<string, string>, message: string): void {
    for (const [f, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), text);
    this.git(dir, 'add', '-A');
    this.git(dir, 'commit', '-q', '-m', message);
  }

  /** A gateway process: what the last one kept in memory is gone. */
  boot(): void {
    this.service?.stop();
    this.timers = [];
    this.outcomes.clear();
    this.service = new IterateService(this.deps());
    this.panel = buildIteratePanel(this.service, 'web');
    expect(this.service.deps.store.problems).toEqual([]);
    this.service.start();
  }

  private deps(): IterateDeps {
    let seq = this.topics.size;
    const adapter = {
      platform: 'web',
      platformType: 'webui',
      capabilities: { thread: true },
      sendMessage: async (address: ConversationAddress) => ({ address, messageId: 'm' }),
      renameThread: async () => undefined,
      createThread: async (_r: unknown, _name: string, o?: { under?: ConversationAddress }) => {
        const thread = `t${++seq}`;
        this.topics.set(thread, o?.under?.thread);
        return { address: { channel: 'main', thread } };
      },
      topics: {
        hasThread: (a: ConversationAddress) => this.topics.has(a.thread ?? ''),
        removeThread: (a: ConversationAddress) => this.topics.delete(a.thread ?? ''),
        retireThread: (a: ConversationAddress) => this.topics.delete(a.thread ?? ''),
        childrenOf: () => [],
      },
    } as unknown as PlatformAdapter;
    const registry = {
      activityOf: (k: string) => (this.outcomes.has(k) ? { outcome: this.outcomes.get(k)! } : undefined),
      backgroundActive: () => false,
      conversationAt: (_p: string, a: ConversationAddress) => (a.thread ? { key: `web#main#${a.thread}` as ConversationId, agent: 'alpha' } : undefined),
      hasSession: (k: string) => this.sessions.has(k),
      isAsking: () => false,
      isBusy: (k: string) => this.running.has(k),
      quotaOf: () => undefined,
      statusOf: () => undefined,
      killConversation: () => 'no-child',
      releaseScheduled: () => undefined,
      renewTask: async (k: string) => void this.sessions.add(k),
      stopWithPending: () => ({ stopped: true, calledOff: 0, transcripts: 0 }),
      handTo: async (k: ConversationId, _p: string, _a: unknown, text: string) => {
        const { role } = this.service.roleOf(k)!;
        this.sent.push({ role, text });
        this.running.add(k);
        this.outcomes.delete(k);
        const ended = (reply: string | void): void => {
          if (reply) this.replies.set(k, { text: reply, at: this.now });
          this.outcomes.set(k, { kind: 'done', at: this.now });
          this.running.delete(k);
          this.service.changed(k);
        };
        // One that is still at it when its test is over finds its files gone.
        void Promise.resolve().then(() => this.acts[role](text, this.to(role).length)).then(ended, (e: Error) => ended(`it broke off: ${e.message}`));
        return 'started';
      },
    } as unknown as IterateRegistry;
    return {
      config: this.config,
      platforms: new Map([['web', adapter]]),
      registry,
      clock: {
        now: () => this.now,
        schedule: (fn, ms) => {
          const t = { at: this.now + ms, fn };
          this.timers.push(t);
          return () => void (this.timers = this.timers.filter((x) => x !== t));
        },
      },
      store: new IterateStore(path.join(this.root, 'config', 'iterate'), () => this.now),
      machine: (host) => (host === 'local' ? { ws: localWorkspace, home: async () => this.root } : undefined),
      hostUp: () => true,
      replySince: (k, since) => {
        const r = this.replies.get(k);
        return r && r.at >= since ? r.text : undefined;
      },
      backgroundOf: () => undefined,
      tz: 'UTC',
    };
  }

  private get working(): boolean {
    const inner = this.service as unknown as { pumps: Map<string, { running: boolean }>; locks: Map<string, unknown> };
    return this.running.size > 0 || inner.locks.size > 0 || [...inner.pumps.values()].some((p) => p.running);
  }

  /** Lets time go by, but for a turn or git that is under way, until `done` holds. */
  async until(done: () => boolean, what: string): Promise<void> {
    const end = Date.now() + 50_000;
    while (!done()) {
      if (Date.now() > end) throw new Error(`never: ${what}\n${JSON.stringify(this.it, null, 1)}\n${this.sent.map((s) => `${s.role}: ${s.text.slice(0, 200)}`).join('\n')}`);
      const next = [...this.timers].sort((a, b) => a.at - b.at)[0];
      if (next && next.at - this.now <= (this.working ? 5_000 : Infinity)) {
        this.timers = this.timers.filter((t) => t !== next);
        this.now = Math.max(this.now, next.at);
        next.fn();
      }
      await new Promise((r) => setTimeout(r, 1));
    }
  }

  get it(): Iteration {
    return this.service.deps.store.list()[0]!;
  }
  copy(name: 'work' | 'check'): string {
    return path.join(this.it.home, name);
  }
  to(role: Role): string[] {
    return this.sent.filter((s) => s.role === role).map((s) => s.text);
  }
  handIn(role: Role, words: string[], text: string): Promise<unknown> {
    return this.service.handle(this.service.keyOf(this.it, role)!, { kind: 'iterate-hand-in', words, text }, false);
  }
  /** The checker leaves proof and says this. */
  async verdict(word: string, text: string): Promise<void> {
    const { n, checks } = jobOf(this.it)!;
    fs.writeFileSync(path.join(this.it.home, 'evidence', `${n}-${checks}`, 'seen.txt'), 'it works\n');
    await this.handIn('reviewer', ['verdict', word], text);
  }

  async detail(): Promise<IteratePanelDetail> {
    return (await this.panel.detail(this.it.id))!;
  }
  /** What is lined up as the page has it, each with what it waits for. */
  async next(): Promise<Array<[number, IteratePanelEntry['wait']]>> {
    return (await this.detail()).entries.filter((e) => e.state === 'queued' || e.state === 'rough').map((e) => [e.n, e.wait]);
  }
  op(op: IteratePanelOp): Promise<unknown> {
    return this.panel.op(this.it.id, op);
  }
  /** Entries as they will come about once jobs are picked for the list. */
  lay(...entries: Array<Partial<IterateEntry> & { n: number }>): void {
    const blank = { state: 'queued' as const, source: 'main' as const, at: this.now, checks: 0, sentBack: 0, conflicts: 0, rechecks: 0 };
    this.service.deps.store.save({ ...this.it, items: Math.max(...entries.map((e) => e.n)), entries: entries.map((e) => ({ title: `job ${e.n}`, ...blank, ...e })) });
  }

  static async created(settings: Record<string, unknown> = {}): Promise<Rig> {
    const r = new Rig();
    const made = await r.panel.create({ dir: r.dir, direction: 'Make it easy to follow.', settings });
    if (!made.ok) throw new Error(made.error);
    return r;
  }
  /** One that picks a job, does it in `src/` and passes it, for as long as it is let. */
  static async started(settings: Record<string, unknown> = {}): Promise<Rig> {
    const r = await Rig.created(settings);
    r.acts.main = async () => {
      if (phaseOf(r.it) === 'choose') await r.handIn('main', ['next'], JOB);
    };
    r.acts.worker = () => r.commit(r.copy('work'), { 'src/a.ts': `${r.sent.length}\n` }, 'a job');
    r.acts.reviewer = () => r.verdict('pass', 'Reason: it reads well');
    await r.op({ op: 'start' });
    return r;
  }
}

describe('what a person adds on the page', () => {
  it('is on the list in their words, to be written out, and still is after a restart', async () => {
    const r = await Rig.created();
    const words = `Say why a run was skipped\n${'and when. '.repeat(100)}`;
    expect(await r.op({ op: 'add', text: words })).toMatchObject({ ok: true, detail: { row: { counts: { rough: 1 } }, entries: [{ n: 1, state: 'rough' }] } });
    r.boot();
    const { row, entries } = await r.detail();
    expect(row.counts).toEqual({ candidate: 0, rough: 1, queued: 0, doing: 0, waiting: 0, doneToday: 0 });
    expect(entries).toEqual([{ n: 1, title: 'Say why a run was skipped', state: 'rough', source: 'person', at: r.it.entries[0]!.at, words: `${words.slice(0, 199)}…`, crossable: true, sentBack: 0 }]);
    expect(r.panel.entry(r.it.id, 1)).toMatchObject({ words: words.trim() });
    expect(r.panel.entry(r.it.id, 1)!.what).toBeUndefined();
  }, LONG);

  it('stays where it is while the loop goes on with a job of its own', async () => {
    const r = await Rig.started();
    await r.op({ op: 'add', text: 'the footer' });
    await r.until(() => r.it.entries.some((e) => e.shelf === 'waiting'), 'a job for the person');
    expect((await r.detail()).entries.filter((e) => e.state === 'rough')).toMatchObject([{ title: 'the footer', words: 'the footer', source: 'person' }]);
  }, LONG);
});

describe('two pages that sort the same list', () => {
  it('do not go over each other, and what is not there any more, or is begun, is a conflict that changes nothing', async () => {
    const r = await Rig.created();
    for (const text of ['a', 'b', 'c', 'd']) await r.op({ op: 'add', text });
    // Both saw 1 2 3 4.
    expect(await r.op({ op: 'move', item: 4, before: 1 })).toMatchObject({ ok: true });
    expect(await r.op({ op: 'move', item: 1, before: null })).toMatchObject({ ok: true });
    expect((await r.next()).map(([n]) => n)).toEqual([4, 2, 3, 1]);
    expect(await r.op({ op: 'cross', item: 2, reason: 'the system does it' })).toMatchObject({ ok: true });
    const was = r.it;
    const gone = { ok: false, conflict: true, error: 'job #2 is not on the list any more' };
    expect(await r.op({ op: 'move', item: 3, before: 2 })).toEqual(gone);
    expect(await r.op({ op: 'move', item: 2, before: 3 })).toEqual(gone);
    expect(await r.op({ op: 'cross', item: 2 })).toEqual(gone);
    expect(r.it).toBe(was);
    r.lay({ n: 1 }, { n: 5, state: 'doing' }, { n: 6, state: 'waiting', shelf: 'waiting' });
    expect(await r.op({ op: 'cross', item: 5 })).toEqual({ ok: false, conflict: true, error: 'job #5 is being done already' });
    expect(await r.op({ op: 'move', item: 1, before: 6 })).toEqual({ ok: false, conflict: true, error: 'job #6 is done already' });
    r.boot();
    expect((await r.next()).map(([n]) => n)).toEqual([1]);
  }, LONG);

  it('leave on record what was crossed off, with the words it was asked for in, and tell whoever picks why', async () => {
    const r = await Rig.created();
    await r.op({ op: 'add', text: 'Dark mode\nfor the night' });
    await r.op({ op: 'cross', item: 1, reason: 'the system does it' });
    expect(r.panel.records(r.it.id, undefined, 'the night').records).toMatchObject([{ key: '1', outcome: 'declined', title: 'Dark mode', note: 'the system does it' }]);
    expect(r.panel.record(r.it.id, '1')!.asked!.what).toBe('Dark mode\nfor the night');
    const { text } = (await r.service.handle('web#main#elsewhere' as ConversationId, { kind: 'iterate-records', id: r.it.id, job: '1' }, false)) as { text: string };
    expect(text).toContain('## What to do\nDark mode\nfor the night');
    expect(text).not.toMatch(/## (?:Evidence|Right when|How to check)/);
    await r.op({ op: 'start' });
    await r.until(() => r.to('main').length > 0, 'the opening');
    expect(r.to('main')[0]).toContain('the system does it');
  }, LONG);
});

describe('what one waits for', () => {
  const TOUCHES = { what: 'w', evidence: 'e', done: 'd', verify: 'v' };

  it('is said anew at once when the person takes, declines or crosses off what stands in its way', async () => {
    const r = await Rig.started();
    await r.until(() => r.it.entries.some((e) => e.shelf === 'waiting'), 'a job for the person');
    await r.op({ op: 'pause' });
    const [done] = r.it.entries.filter((e) => e.shelf === 'waiting');
    r.lay(done!, { n: 12, touches: ['src/'], ...TOUCHES }, { n: 13, touches: ['README.md', 'lib/b.ts'], ...TOUCHES }, { n: 14, source: 'person', state: 'rough' });
    // Its files say what the finished one changed.
    expect(await r.next()).toEqual([[14, undefined], [12, { why: 'entry', n: 1 }], [13, { why: 'paused' }]]);
    // Taken it is still not in: what is said of it is that it goes in.
    const taken = (await r.op({ op: 'accept', items: [1] })) as { detail: IteratePanelDetail };
    expect(taken.detail.entries.find((e) => e.n === 1)!.item!.state).toBe('accepted');
    expect(taken.detail.entries.find((e) => e.n === 12)!.wait).toEqual({ why: 'entry', n: 1 });
    await r.until(() => !r.it.entries.some((e) => e.n === 1), 'it to go in');
    expect((await r.next())[1]).toEqual([12, { why: 'paused' }]);

    r.lay({ ...done!, n: 20 }, { n: 12, touches: ['src/a.ts'], ...TOUCHES });
    expect(await r.next()).toEqual([[12, { why: 'entry', n: 20 }]]);
    const { detail } = (await r.op({ op: 'refuse', item: 20, reason: 'no' })) as { detail: IteratePanelDetail };
    expect(detail.entries.map((e) => [e.n, e.wait])).toEqual([[12, { why: 'paused' }]]);
  }, LONG);

  it('is its turn behind the one that is next, and nothing for that one, also once it is another', async () => {
    const r = await Rig.created();
    r.lay({ n: 1, ...TOUCHES }, { n: 2, ...TOUCHES });
    r.service.deps.store.save({ ...r.it, status: 'running', phase: 'rest' });
    expect(await r.next()).toEqual([[1, undefined], [2, { why: 'line' }]]);
    await r.op({ op: 'move', item: 2, before: 1 });
    expect(await r.next()).toEqual([[2, undefined], [1, { why: 'line' }]]);
    await r.op({ op: 'cross', item: 2 });
    expect(await r.next()).toEqual([[1, undefined]]);
  }, LONG);
});

describe('what the person wants of every job and of every check', () => {
  const RULES = { work: 'Write the test first.', check: 'Look at it on a phone.' };

  it('stands word for word in each opening, and nowhere where they want nothing', async () => {
    const r = await Rig.started({ rules: { check: RULES.check } });
    await r.until(() => r.to('reviewer').length === 1, 'the check');
    expect(r.to('worker')[0]).not.toContain('For every job');
    expect(r.to('worker')[0]).toMatch(/- First see for yourself that the problem is still there[^]*\nfleetherd iterate unneeded - <</);
    expect(r.to('reviewer')[0]).toMatch(/# Verdict[^]*# Two more things\n- Start no sub-agents[^]*\n\n# In every check \(set by the person\)\nLook at it on a phone\.$/);
    expect(r.to('main').join()).not.toContain(RULES.check);
  }, LONG);

  it('is in that of a rework too: of a worker that begins anew after its conversation was lost, and of the next check', async () => {
    const r = await Rig.created({ rules: RULES });
    r.acts.main = async () => {
      if (phaseOf(r.it) === 'choose') await r.handIn('main', ['next'], JOB);
    };
    // First nothing, then a commit; and nobody finds its conversation any more once the check has sent the job back.
    r.acts.worker = (_t, n) => (n === 1 ? undefined : r.commit(r.copy('work'), { 'src/a.ts': `${n}\n` }, 'a job'));
    r.acts.reviewer = async (_t, n) => {
      if (n === 1) r.sessions.delete(r.service.keyOf(r.it, 'worker')!);
      await r.verdict(n === 1 ? 'redo' : 'pass', 'Reason: the button is cut off');
    };
    await r.op({ op: 'start' });
    await r.until(() => r.to('reviewer').length === 2, 'the second check');
    const [first, nudge, redo] = r.to('worker');
    expect(first).toContain(`# For every job (set by the person)\n${RULES.work}\n\n`);
    // In the conversation that has it, a reminder is only that.
    expect(nudge).toMatch(/^There is no new commit\.[^\n]*fleetherd iterate unneeded/);
    expect(redo).toMatch(/# For every job \(set by the person\)\nWrite the test first\.[^]*the button is cut off/);
    for (const text of r.to('reviewer')) expect(text.endsWith(`# In every check (set by the person)\n${RULES.check}`)).toBe(true);
  }, LONG);
});

describe('the small things a check came across', () => {
  const NOTES = 'Reason: it reads well\nDone: read it → fine → seen.txt\nNotes:\n- the label is grey\n- the title is cut off at 390px\n- a typo in the footer';

  it('are candidates on the list, each with the job it was found with, and once however often it is said', async () => {
    const r = await Rig.started();
    r.acts.reviewer = async (_t, n) => {
      await r.verdict('redo', NOTES);
      if (n > 1) await r.verdict('pass', 'Reason: fine\nNotes: The label is grey.\nthe menu flickers');
    };
    await r.until(() => r.it.entries.some((e) => e.shelf === 'waiting'), 'a job for the person');
    r.boot();
    const found = (await r.detail()).entries.filter((e) => e.state === 'candidate');
    const from = 'found while job #1 was checked: Say what the app is';
    expect(found.map((e) => [e.source, e.crossable, e.title, e.words])).toEqual([
      ['check', true, 'the label is grey', `the label is grey\n${from}`],
      ['check', true, 'the title is cut off at 390px', `the title is cut off at 390px\n${from}`],
      ['check', true, 'a typo in the footer', `a typo in the footer\n${from}`],
      ['check', true, 'the menu flickers', `the menu flickers\n${from}`],
    ]);
    expect(await r.op({ op: 'cross', item: found[0]!.n })).toMatchObject({ ok: true, detail: { row: { counts: { candidate: 3 } } } });
  }, LONG);

  it('are not among what a job is sent back for: neither its worker nor its next check hears of them, and its record has them', async () => {
    const r = await Rig.started();
    r.acts.reviewer = (_t, n) => r.verdict(n === 1 ? 'redo' : 'pass', n === 1 ? NOTES.replace('it reads well', 'the button is cut off') : 'Reason: fine\nNotes: none');
    await r.until(() => r.it.entries.some((e) => e.shelf === 'waiting'), 'a job for the person');
    const [, back] = r.to('worker');
    expect(back).toContain('Reason: the button is cut off\nDone: read it → fine → seen.txt\n\nFix it');
    expect(r.to('reviewer')[1]).toContain('the button is cut off');
    for (const text of [back!, r.to('reviewer')[1]!]) expect(text).not.toMatch(/the label is grey|a typo in the footer/);
    expect((await r.detail()).row.counts.candidate).toBe(3);
    expect(r.panel.record(r.it.id, '1')!.steps!.find((s) => s.bad === 'redo')!.why).toContain('- a typo in the footer');
  }, LONG);

  it('are taken from a block at the end of a reply too, and are none where the check says so', async () => {
    const r = await Rig.started();
    r.acts.reviewer = (_t, n) => {
      const { checks } = jobOf(r.it)!;
      fs.writeFileSync(path.join(r.it.home, 'evidence', `1-${checks}`, 'seen.txt'), 'it works\n');
      return `Done.\n\n\`\`\`\niterate verdict ${n === 1 ? 'redo' : 'pass'}\nReason: ok\nNotes: ${n === 1 ? 'the menu flickers' : 'none'}\n\`\`\``;
    };
    await r.until(() => r.it.entries.some((e) => e.shelf === 'waiting'), 'a job for the person');
    expect((await r.detail()).entries.filter((e) => e.state === 'candidate').map((e) => e.title)).toEqual(['the menu flickers']);
  }, LONG);

  it('that are too many go, the oldest first, and the log says which', async () => {
    const said = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const r = await Rig.started();
    r.acts.reviewer = () => r.verdict('pass', `Reason: ok\nNotes:\n${Array.from({ length: CANDIDATES + 2 }, (_, i) => `- thing ${i}`).join('\n')}`);
    await r.until(() => r.it.entries.some((e) => e.shelf === 'waiting'), 'a job for the person');
    expect((await r.detail()).row.counts.candidate).toBe(CANDIDATES);
    expect(said.mock.calls.map((c) => String(c[0])).filter((line) => line.includes('off the list'))).toEqual([expect.stringContaining('"thing 0"'), expect.stringContaining('"thing 1"')]);
  }, LONG);
});

describe('a long list', () => {
  it('does not go out with every change: a topic\'s row has only how many there are', async () => {
    const r = await Rig.created();
    await r.op({ op: 'add', text: 'one' });
    const size = (): number => JSON.stringify(r.panel.markOf({ platform: 'web', channel: 'main', thread: r.it.topics.main!.thread! } as never)).length;
    const small = size();
    for (let i = 0; i < 60; i++) await r.op({ op: 'add', text: `${i} ${'and more of it '.repeat(200)}` });
    expect(size() - small).toBeLessThan(10);
    // Each has the beginning of its words there, and all of them where it is opened.
    expect(JSON.stringify(await r.detail()).length).toBeLessThan(40_000);
  }, LONG);
});
