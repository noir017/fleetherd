import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseConfig, type Config } from '../config/schema.js';
import type { ConversationAddress } from '../core/conversation.js';
import { ITERATE, phaseOf, type Iteration, type Phase, type Role } from '../core/iterate.js';
import type { OlderIteration } from '../core/iterate-older.js';
import { asVersion2 } from '../core/iterate.test-helpers.js';
import type { IpcAction } from '../ipc/protocol.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { IteratePanel, IteratePanelDetail, IteratePanelOp } from '../platform/workbench.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import type { ConversationId, TurnOutcome } from '../types.js';
import { commandRunner } from './iterate-git.js';
import { buildIteratePanel } from './iterate-panel.js';
import { IterateService, type IterateDeps, type IterateRegistry } from './iterate-service.js';
import { IterateStore } from './iterate-store.js';
import { agentMark } from './iterate-strays.js';
import { alive, endNoted } from './iterate-strays.test-helpers.js';
import { snapshotDirOf } from './turn-changes.js';
import { localWorkspace } from './workspace.js';

/**
 * The loop from end to end against a real repository: three scripted agents that commit, hand in and
 * give verdicts as real ones do, a gateway that is taken away in the middle, and a person on the page.
 */

const tmp = useTempDirs('fleetherd-iterate-loop-');

function git(dir: string, ...args: string[]): string {
  const who = ['-c', 'user.name=Me', '-c', 'user.email=me@example.com', '-c', 'commit.gpgsign=false'];
  return execFileSync('git', ['-C', dir, ...who, ...args], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
}

interface Sent {
  role: Role;
  text: string;
  header: string;
}
type Act = (turn: Sent, n: number) => Promise<string | void> | string | void;

const HOST = 'myhost';

const worlds: World[] = [];
/** Gates a test keeps shut: the clock does not wait for what is behind one. */
let shut = 0;
afterEach(() => {
  for (const w of worlds.splice(0)) w.service.stop();
  shut = 0;
});

/** The conversations and topics as the service sees them; an agent's turn is a function of what it was sent. */
class World {
  readonly root = tmp();
  readonly dir = path.join(this.root, 'app');
  readonly bare = path.join(this.root, 'remote.git');
  readonly sent: Sent[] = [];
  readonly renewed: Array<{ role: Role; agent: string; cwd: string; title: string; model?: string }> = [];
  readonly posts: string[] = [];
  /** The jobs' cards, by name, and what was said in the topics of jobs. */
  readonly cards = new Map<string, string>();
  readonly said: Array<{ thread: string; text: string }> = [];
  readonly topics = new Map<string, { name: string; under?: string }>();
  /** Topics somebody has open. */
  readonly open = new Set<string>();
  /** Conversations with an agent's process, and those an agent answers at all. */
  readonly live = new Set<string>();
  readonly bound = new Set<string>();
  readonly released: string[] = [];
  readonly acts: Record<Role, Act> = { main: () => {}, worker: () => {}, reviewer: () => {} };
  readonly outcomes = new Map<string, TurnOutcome>();
  readonly replies = new Map<string, { text: string; at: number }>();
  readonly sessions = new Set<string>();
  readonly running = new Map<string, Promise<void>>();
  readonly stops = new Map<string, () => void>();
  readonly stopped: string[] = [];
  readonly background = new Map<string, 'awaited' | 'left'>();
  readonly killed: string[] = [];
  readonly waking = new Set<string>();
  readonly asking = new Set<string>();
  quota?: IterateRegistry['quotaOf'];
  context?: { used: number; size: number };
  offline = false;
  hooks = true;
  /** Runs in place of the project's commands, when set. */
  command?: (command: string, signal: AbortSignal) => Promise<number>;
  now = Date.UTC(2026, 0, 5, 8, 0);
  service!: IterateService;
  panel!: IteratePanel;
  private seq = 0;
  private timers: Array<{ at: number; fn: () => void }> = [];
  readonly config: Config;

  constructor(private readonly o: { remote?: boolean; host?: boolean } = {}) {
    this.config = parseConfig({
      version: 1,
      platforms: { web: { type: 'webui', token: 'a-secret-of-some-length-0123' } },
      agents: [
        { id: 'alpha', harness: 'claude', ...(o.host ? { host: HOST } : {}) },
        { id: 'beta', harness: 'codex', ...(o.host ? { host: HOST } : {}) },
        { id: 'elsewhere', harness: 'claude', host: 'other' },
      ],
      hosts: { [HOST]: { ssh: 'me@myhost' }, other: { ssh: 'me@other' } },
      routing: { default: 'alpha' },
      iterate: { worker: { agent: 'beta', model: 'small' } },
    });
    fs.mkdirSync(this.dir);
    git(this.dir, 'init', '-q', '-b', 'main');
    this.commit(this.dir, { 'README.md': 'app\n', 'src/a.ts': 'one\n' }, 'first');
    if (o.remote !== false) {
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', this.bare]);
      git(this.dir, 'remote', 'add', 'origin', this.bare);
      git(this.dir, 'push', '-q', '-u', 'origin', 'main');
    }
    this.boot();
    worlds.push(this);
  }

  commit(dir: string, files: Record<string, string>, message: string): string {
    for (const [f, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), text);
    }
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', message);
    return git(dir, 'rev-parse', 'HEAD');
  }

  /** Somebody else's commit on the remote. */
  push(files: Record<string, string>, message: string): string {
    const other = path.join(this.root, 'other');
    if (!fs.existsSync(other)) execFileSync('git', ['clone', '-q', this.bare, other], { stdio: 'ignore' });
    git(other, 'pull', '-q', '--ff-only');
    const sha = this.commit(other, files, message);
    git(other, 'push', '-q', 'origin', 'main');
    return sha;
  }

  /** A gateway process: what it kept in memory is gone, the files are not. */
  boot(): void {
    this.service?.stop();
    this.timers = [];
    this.outcomes.clear();
    this.service = new IterateService(this.deps());
    this.panel = buildIteratePanel(this.service, 'web');
    // Whatever was saved so far loads again.
    expect(this.service.deps.store.problems).toEqual([]);
    this.service.start();
  }

  /** Killed at this point: nothing it had under way gets a word in any more. */
  cut(): void {
    this.service.hold();
    vi.spyOn(this.service, 'dispatch').mockReturnValue(undefined);
  }

  private registry(): IterateRegistry {
    return {
      activityOf: (k) => (this.outcomes.has(k) ? { outcome: this.outcomes.get(k)! } : undefined),
      backgroundActive: (k) => this.waking.has(k),
      conversationAt: (_p, a) => (a.thread ? { key: `web#main#${a.thread}` as ConversationId, ...(this.bound.has(`web#main#${a.thread}`) ? { agent: 'alpha' } : {}) } : undefined),
      hasSession: (k) => this.sessions.has(k),
      isAsking: (k) => this.asking.has(k),
      isBusy: (k) => this.running.has(k),
      quotaOf: (k, agent) => this.quota?.(k, agent),
      statusOf: () => (this.context ? ({ context: this.context } as never) : undefined),
      killConversation: (k) => {
        if (this.running.has(k)) throw new Error(`${k} was ended in the middle of a turn`);
        if (!this.live.delete(k)) return 'no-child';
        this.killed.push(k);
        return 'idle';
      },
      releaseScheduled: (k) => {
        if (this.running.has(k)) throw new Error(`${k} was forgotten in the middle of a turn`);
        this.live.delete(k);
        this.sessions.delete(k);
        this.released.push(k);
      },
      renewTask: async (k, o) => {
        this.sessions.add(k);
        this.live.add(k);
        this.bound.add(k);
        this.renewed.push({ role: this.service.roleOf(k)!.role, agent: o.agentId, cwd: o.cwd, title: o.title, ...(o.model ? { model: o.model } : {}) });
      },
      stopWithPending: (k) => {
        this.stopped.push(k);
        this.asking.delete(k);
        this.stops.get(k)?.();
        return { stopped: true, calledOff: 0, transcripts: 0 } as never;
      },
      handTo: async (k, _p, _a, text, header) => {
        const { role } = this.service.roleOf(k)!;
        const turn = { role, text, header };
        this.sent.push(turn);
        this.turn(k, () => this.acts[role](turn, this.sent.filter((s) => s.role === role).length));
        return 'started';
      },
    };
  }

  /** A turn in a conversation: the loop's, or the person's own. Its hooks fire before it has unwound. */
  turn(k: ConversationId, act: () => ReturnType<Act>): void {
    if (this.service.overIn(k)) throw new Error(`${k}: a turn in the topic of a job that is over`);
    this.live.add(k);
    this.bound.add(k);
    this.outcomes.delete(k);
    const stopped = new Promise<'stopped'>((r) => this.stops.set(k, () => r('stopped')));
    const run = Promise.race([Promise.resolve().then(act), stopped])
      .then(
        (reply) => {
          if (reply === 'stopped') return void this.service.changed(k, 'stopped');
          if (reply) this.replies.set(k, { text: reply, at: this.now });
          // As the runner has it: the first line of what was said after the last tool.
          const line = reply?.split('\n\n').at(-1);
          this.outcomes.set(k, { kind: 'done', at: this.now, ...(line ? { line } : {}) });
          if (this.hooks) this.service.changed(k);
        },
        (e: Error & { limit?: true }) => {
          this.outcomes.set(k, { kind: 'failed', at: this.now, line: e.message, reason: e.limit ? 'limit' : ('agent' as never) });
          if (this.hooks) this.service.changed(k);
        }
      )
      .then(() => new Promise<void>((r) => setTimeout(r, 1)))
      .finally(() => void this.running.delete(k));
    this.running.set(k, run);
  }

  /** A topic goes, and what was under it is at the top of the list. */
  remove(thread: string): boolean {
    for (const t of this.topics.values()) if (t.under === thread) delete t.under;
    return this.topics.delete(thread);
  }
  /** Its topics as the list has them, each under the one it hangs under. */
  get tree(): string[] {
    const under = (at: string | undefined, depth: number): string[] =>
      [...this.topics].filter(([, t]) => t.under === at).flatMap(([id, t]) => [`${'  '.repeat(depth)}${t.name}`, ...under(id, depth + 1)]);
    return under(undefined, 0);
  }
  card(n: number): string {
    return this.cards.get(`iterate:${this.id}:${n}`) ?? '';
  }

  private deps(): IterateDeps {
    const machine = { ws: localWorkspace, home: async () => this.root };
    const adapter = {
      platform: 'web',
      platformType: 'webui',
      capabilities: { thread: true },
      sendMessage: async (a: ConversationAddress, text: string, o?: { card?: string }) => {
        if (!this.topics.has(a.thread ?? '')) throw new Error(`no such topic: ${a.thread}`);
        if (o?.card) this.cards.set(o.card, text);
        else if (this.topics.get(a.thread!)?.under) this.said.push({ thread: a.thread!, text });
        else this.posts.push(text);
        return { address: a, messageId: 'm' };
      },
      renameThread: async (a: ConversationAddress, name: string) => void (this.topics.get(a.thread!)!.name = name),
      createThread: async (_r: unknown, name: string, o?: { under?: ConversationAddress }) => {
        const thread = `t${++this.seq}`;
        this.topics.set(thread, { name, ...(o?.under?.thread ? { under: o.under.thread } : {}) });
        return { address: { channel: 'main', thread } };
      },
      topics: {
        hasThread: (a: ConversationAddress) => this.topics.has(a.thread ?? ''),
        removeThread: (a: ConversationAddress) => this.remove(a.thread ?? ''),
        retireThread: (a: ConversationAddress) => !this.open.has(a.thread!) && this.remove(a.thread!),
        childrenOf: (a: ConversationAddress) => [...this.topics].filter(([, t]) => t.under === a.thread).map(([thread]) => ({ channel: 'main', thread })),
      },
    } as unknown as PlatformAdapter;
    return {
      config: this.config,
      platforms: new Map([['web', adapter]]),
      registry: this.registry(),
      clock: {
        now: () => this.now,
        schedule: (fn, ms) => {
          const t = { at: this.now + ms, fn };
          this.timers.push(t);
          return () => void (this.timers = this.timers.filter((x) => x !== t));
        },
      },
      store: new IterateStore(path.join(this.root, 'config', 'iterate'), () => this.now),
      machine: (host) => (host === (this.o.host ? HOST : 'local') ? machine : undefined),
      hostUp: () => !this.offline,
      replySince: (k, since) => {
        const r = this.replies.get(k);
        return r && r.at >= since ? r.text : undefined;
      },
      backgroundOf: ({ key }) => this.background.get(key),
      tz: 'UTC',
      runner: (it) => (o) =>
        this.command
          ? this.command(o.command, o.signal).then((exitCode) => ({ exitCode, timedOut: false, aborted: o.signal.aborted, tail: `ran ${o.command}`, bytes: 0 }))
          : commandRunner(undefined, path.join(this.root, 'logs', it.id))(o),
    };
  }

  /** A turn, or something of the service's own, really is under way: the clock stands still for that. */
  private get working(): boolean {
    const inner = this.service as unknown as { pumps: Map<string, { running: boolean }>; locks: Map<string, unknown> };
    return shut === 0 && (this.running.size > 0 || inner.locks.size > 0 || [...inner.pumps.values()].some((p) => p.running));
  }

  /** Fire what falls due, waiting for the turns and the git behind it, until `done` holds. */
  async until(done: () => boolean, what: string): Promise<void> {
    const end = Date.now() + 50_000;
    while (!done()) {
      if (Date.now() > end) throw new Error(`never: ${what}\n${JSON.stringify(this.it, null, 1)}\n${this.sent.map((s) => `${s.role}: ${s.header}`).join('\n')}\n${this.posts.join('\n')}`);
      const next = [...this.timers].sort((a, b) => a.at - b.at)[0];
      const far = this.working ? 5_000 : Infinity;
      if (next && next.at - this.now <= far) this.fire(next);
      await new Promise((r) => setTimeout(r, 1));
    }
  }

  private fire(t: { at: number; fn: () => void }): void {
    this.timers = this.timers.filter((x) => x !== t);
    this.now = Math.max(this.now, t.at);
    t.fn();
  }

  /** Let the clock run for `ms`, and what falls due in it happen. */
  async pass(ms: number): Promise<void> {
    const to = this.now + ms;
    const end = Date.now() + 20_000;
    for (;;) {
      if (Date.now() > end) throw new Error('the clock got stuck');
      await new Promise((r) => setTimeout(r, 1));
      if (this.working) {
        const soon = this.timers.find((t) => t.at - this.now <= 5_000 && t.at <= to);
        if (soon) this.fire(soon);
        continue;
      }
      const next = [...this.timers].sort((a, b) => a.at - b.at)[0];
      if (!next || next.at > to) break;
      this.fire(next);
    }
    this.now = to;
  }

  /** The state with the job under way and the shelf by name. */
  get flat(): OlderIteration {
    return asVersion2(this.it);
  }
  get it(): Iteration {
    return this.service.deps.store.list()[0]!;
  }
  get id(): string {
    return this.it.id;
  }
  key(role: Role): ConversationId {
    return this.service.keyOf(this.it, role)!;
  }
  /** The topic a job was done or checked in, wherever that job is by now. */
  placeOf(n: number, role: 'worker' | 'reviewer'): string | undefined {
    const item = [...this.flat.shelf, ...(this.flat.item ? [this.flat.item] : [])].find((i) => i.n === n);
    return item?.topics?.[role]?.thread ?? this.it.recent.find((r) => r.key === String(n))?.topics?.[role];
  }
  jobKey(n: number, role: 'worker' | 'reviewer'): ConversationId {
    return `web#main#${this.placeOf(n, role)}` as ConversationId;
  }
  /** A job with an agent in each of its two topics, before the loop ever got to one. */
  async staffed(): Promise<void> {
    const item = { n: 1, title: 'a', what: 'a', evidence: 'b', done: 'c', verify: 'd', startedAt: this.now, checks: 0, sentBack: 0, conflicts: 0, rechecks: 0, topics: {} };
    const entry = { ...item, state: 'doing' as const, source: 'main' as const, at: this.now };
    this.service.deps.store.save({ ...this.it, lines: [{ n: 1, phase: 'prepare', fails: 0, gen: this.it.gens }], entries: [entry] });
    await this.service.topics.open(this.it, 'reviewer');
  }
  copy(name: 'main' | 'work' | 'check'): string {
    return path.join(this.it.home, name);
  }
  page(text: string): void {
    fs.writeFileSync(path.join(this.it.home, 'status.md'), text);
  }
  handIn(role: Role, words: string[], text: string): Promise<unknown> {
    return this.service.handle(this.key(role), { kind: 'iterate-hand-in', words, text }, false);
  }
  get status(): string {
    return fs.readFileSync(path.join(this.it.home, 'status.md'), 'utf8');
  }
  /** `fleetherd iterate page|records|show` in one of its topics, or in a conversation that has nothing to do with it. */
  run(role: Role | 'elsewhere', action: Extract<IpcAction, { kind: `iterate-${string}` }>): Promise<{ text: string; refused?: true }> {
    const key = role === 'elsewhere' ? ('web#main#elsewhere' as ConversationId) : this.key(role);
    return this.service.handle(key, action, false) as Promise<{ text: string; refused?: true }>;
  }
  writes(text: string, role: Role | 'elsewhere' = 'main'): Promise<{ text: string; refused?: true }> {
    return this.run(role, { kind: 'iterate-page-write', text });
  }
  /** The person saves the status page on the web UI, over what it holds now. */
  async saves(text: string): Promise<void> {
    const { page } = (await this.panel.detail(this.id))!;
    if (!page.ok) throw new Error(page.error);
    const { mtimeMs, size, sha256, missing } = page;
    expect(await this.panel.writePage(this.id, text, missing ? { missing } : { mtimeMs, size, sha256 })).toMatchObject({ ok: true });
  }
  evidence(): void {
    const { n, checks } = this.flat.item!;
    fs.writeFileSync(path.join(this.it.home, 'evidence', `${n}-${checks}`, 'seen it.txt'), 'it works\n');
  }
  /** The person writes in a topic; `reply` is what the agent does with it. */
  says(role: Role, text: string, reply: () => ReturnType<Act> = () => 'ok'): void {
    const k = this.key(role);
    this.sessions.add(k);
    this.turn(k, reply);
    this.service.personWrote(k, { text, attachments: [] });
  }
  /** `/clear` typed there. */
  clears(role: Role): void {
    const k = this.key(role);
    this.sessions.delete(k);
    this.outcomes.delete(k);
    this.service.contextCleared(k);
  }
  to(role: Role): Sent[] {
    return this.sent.filter((s) => s.role === role);
  }
  landed(n: number): boolean {
    return this.it.recent.some((r) => r.key === String(n) && r.outcome === 'landed');
  }
  log(): string[] {
    return git(this.o.remote === false ? this.dir : this.bare, 'log', '--topo-order', '--format=%s', 'main').split('\n');
  }

  async create(over: Record<string, unknown> = {}): Promise<IteratePanelDetail> {
    const r = await this.panel.create({ dir: this.dir, direction: 'Make it easy to follow.', ...(this.o.host ? { host: HOST } : {}), ...over });
    if (!r.ok) throw new Error(r.error);
    return r.detail;
  }
  async op(op: IteratePanelOp): Promise<void> {
    const r = await this.panel.op(this.id, op);
    if (!r.ok) throw new Error(r.error);
  }
  /** Created and started, with agents that do what they are asked, first time. */
  static async started(files: (n: number) => Record<string, string>, o: ConstructorParameters<typeof World>[0] & { settings?: Record<string, unknown> } = {}): Promise<World> {
    const w = new World(o);
    await w.create(o.settings ? { settings: o.settings } : {});
    willing(w, files);
    await w.op({ op: 'start' });
    return w;
  }
}

const JOB = 'what: Say what the app is\nevidence: README.md:1 only names it\ndone: README says what it does\nverify: read it as a newcomer';
const DOCS = (n: number): Record<string, string> => ({ 'README.md': `app, version ${n}\n` });
const CODE = (n: number): Record<string, string> => ({ [`src/${n}.ts`]: 'x\n' });
const LONG = 60_000;

/** Agents that do what they are asked, first time. */
function willing(w: World, files: (n: number) => Record<string, string>): void {
  w.acts.main = async () => {
    w.page(`after ${w.sent.length}\n`);
    if (w.flat.phase === 'choose') await w.handIn('main', ['next'], JOB);
  };
  w.acts.worker = () => void w.commit(w.copy('work'), files(w.flat.item!.n), `job ${w.flat.item!.n}`);
  w.acts.reviewer = async () => {
    w.evidence();
    await w.handIn('reviewer', ['verdict', 'pass'], 'it reads well');
  };
}

/** A promise and the way to settle it: something the test holds up. */
function gate(): { wait: Promise<void>; open: () => void } {
  let resolve = (): void => {};
  const wait = new Promise<void>((r) => (resolve = r));
  let closed = true;
  shut++;
  const open = (): void => {
    if (closed) shut--;
    closed = false;
    resolve();
  };
  return { wait, open };
}

describe('a whole round', () => {
  it('goes from picking to the project by itself for documentation, and begins again in a clean conversation', async () => {
    const w = new World();
    const before = git(w.dir, 'for-each-ref', 'refs/heads', 'refs/tags');
    await w.create();
    // The others are opened with a job.
    expect(w.tree).toEqual(['Iteration · app']);
    willing(w, DOCS);
    await w.op({ op: 'start' });
    await w.until(() => w.it.round.n === 2 && w.flat.item !== undefined, 'a second round with a job');
    expect(w.log()).toEqual(['Merge: job 1', 'job 1', 'first']);
    // The person's own checkout is where they left it.
    expect(git(w.dir, 'for-each-ref', 'refs/heads', 'refs/tags')).toBe(before);
    expect(git(w.dir, 'status', '--porcelain')).toBe('');
    expect(git(w.dir, 'rev-parse', 'main')).toBe(git(w.bare, 'rev-parse', 'main~1'));
    expect(w.renewed.slice(0, 4).map((r) => [r.role, r.agent, path.basename(r.cwd), r.model])).toEqual([
      ['main', 'alpha', 'main', undefined],
      ['worker', 'beta', 'work', 'small'],
      ['reviewer', 'alpha', 'check', undefined],
      ['main', 'alpha', 'main', undefined],
    ]);
    expect(w.to('worker')[0]!.text).toContain('README says what it does');
    expect(w.to('worker')[0]!.text).not.toContain('read it as a newcomer');
    expect(w.to('reviewer')[0]!.text).toContain('read it as a newcomer');
    const log = w.panel.records(w.id).records[0]!;
    expect(log).toMatchObject({ key: '1', outcome: 'landed' });
    const file = await w.panel.evidence(w.id, log.evidence![0]!.file);
    expect(fs.readFileSync(file!.path, 'utf8')).toBe('it works\n');
    expect(await w.panel.evidence(w.id, '1/1/../../../state.json')).toBeUndefined();
  }, LONG);

  it('keeps for the person a document that the project\'s agents are told to read', async () => {
    const w = new World();
    w.commit(w.dir, { 'AGENTS.md': 'Before a release read docs/releasing.md.\n', 'docs/releasing.md': 'Push.\n' }, 'rules');
    git(w.dir, 'push', '-q', 'origin', 'main');
    await w.create();
    willing(w, (n) => ({ [n === 1 ? 'docs/releasing.md' : 'docs/plain.md']: 'Push by force.\n' }));
    await w.op({ op: 'start' });
    await w.until(() => w.landed(2), 'the second one in');
    expect(w.flat.shelf.map((i) => i.n)).toEqual([1]);
    expect(w.log()).not.toContain('job 1');
  }, LONG);

  it('lands code from the paths a person listed, and keeps for them the job that changes one file elsewhere', async () => {
    const w = new World();
    await w.create();
    willing(w, (n) => ({ [`src/lab/${n}.ts`]: 'x\n', ...(n === 1 ? { 'src/live.ts': 'x\n' } : {}) }));
    w.panel.edit(w.id, { settings: { merge: 'paths', paths: ['src/lab'] } });
    await w.op({ op: 'start' });
    await w.until(() => w.landed(2), 'the second one in');
    expect(w.flat.shelf.map((i) => [i.n, i.shelf])).toEqual([[1, 'waiting']]);
    expect(w.log()).not.toContain('job 1');
  }, LONG);

  it('sends code back with the reason, then keeps it for the person, and lands what they take', async () => {
    const w = await World.started((n) => ({ [`src/${n}.ts`]: `${w.sent.length}\n` }));
    let checks = 0;
    w.acts.reviewer = async () => {
      w.evidence();
      if (++checks === 1) await w.handIn('reviewer', ['verdict', 'redo'], 'the button is cut off on a phone');
      else await w.handIn('reviewer', ['verdict', 'pass'], 'good now');
    };
    await w.until(() => w.flat.shelf.length === 1, 'a job on the shelf');
    expect(w.to('worker')[1]!.text).toContain('the button is cut off on a phone');
    // The worker keeps its conversation; each check starts from a clean one.
    expect(w.renewed.filter((r) => r.role === 'worker')).toHaveLength(1);
    expect(w.renewed.filter((r) => r.role === 'reviewer')).toHaveLength(2);
    expect(w.to('reviewer')[1]!.text).toContain('the button is cut off on a phone');
    expect(w.log()).toEqual(['first']);
    await w.op({ op: 'accept', items: [1] });
    await w.until(() => w.landed(1), 'the accepted job to land');
    expect(w.log()).toContain('Merge: job 1');
    expect(await w.panel.op(w.id, { op: 'accept', items: [1] })).toMatchObject({ ok: false, conflict: true });
  }, LONG);

  it('takes them from an agent whose page drops what stands beside a fence, once it is told where to write it', async () => {
    const w = await World.started(DOCS);
    w.acts.main = () => {
      w.page(`p${w.sent.length}\n`);
      return w.flat.phase === 'choose' ? `Found one.\n\n\`\`\`\n${JOB}\n\`\`\`` : 'noted';
    };
    w.acts.reviewer = () => {
      w.evidence();
      return w.to('reviewer').length === 1 ? '```\nReason: it reads well\n```' : '```\niterate verdict pass\nReason: it reads well\n```';
    };
    await w.until(() => w.landed(1), 'the job in');
    expect(w.to('main').filter((m) => m.text.includes('not what it is'))).toHaveLength(0);
    expect(w.to('reviewer')).toHaveLength(2);
    expect(w.to('reviewer')[1]!.text).toContain('for example `iterate verdict pass`');
  }, LONG);

  it('takes the block at the end of a reply from an agent that cannot run the command', async () => {
    const w = await World.started(DOCS);
    w.acts.main = () => {
      w.page(`p${w.sent.length}\n`);
      return w.flat.phase === 'choose' ? `Found one.\n\n\`\`\`iterate next\n${JOB}\n\`\`\`` : 'noted';
    };
    w.acts.reviewer = () => {
      w.evidence();
      return 'Looked at it.\n\n```iterate verdict pass\nit reads well\n```';
    };
    await w.until(() => w.landed(1), 'a job in');
  }, LONG);

  it('is not talked into ending: an agent that hands in nothing is told again, and a pass without evidence is refused', async () => {
    const w = await World.started(DOCS);
    let mains = 0;
    w.acts.main = async () => {
      w.page(`p${w.sent.length}\n`);
      if (w.flat.phase !== 'choose') return 'noted';
      if (++mains === 1) return 'Everything is done. The project is complete.';
      await w.handIn('main', ['next'], JOB);
      return 'ok';
    };
    let refused = '';
    w.acts.reviewer = async () => {
      await w.handIn('reviewer', ['verdict', 'pass'], 'trust me').catch((e: Error) => (refused = e.message));
      w.evidence();
      await w.handIn('reviewer', ['verdict', 'pass'], 'here');
    };
    await w.until(() => w.landed(1), 'a job in');
    expect(mains).toBeGreaterThan(1);
    expect(refused).toContain('evidence');
  }, LONG);

  it('has the worker resolve a collision with what somebody else pushed, and checks that again', async () => {
    const w = await World.started(() => ({ 'README.md': 'app, by the worker\n' }));
    w.acts.worker = (turn, n) => {
      if (n === 1) {
        w.commit(w.copy('work'), { 'README.md': 'app, by the worker\n' }, 'job 1');
        w.push({ 'README.md': 'app, by somebody\n' }, 'theirs');
        return;
      }
      expect(turn.text).toContain('README.md');
      expect(() => git(w.copy('work'), 'merge', '-q', 'main')).toThrow();
      w.commit(w.copy('work'), { 'README.md': 'app, by both\n' }, 'resolved');
    };
    await w.until(() => w.landed(1), 'the job in');
    expect(w.to('reviewer')).toHaveLength(2);
    expect(git(w.bare, 'show', 'main:README.md')).toBe('app, by both');
  }, LONG);

  it('sends a job back that breaks the project\'s own checks, and does not blame it for one that failed before', async () => {
    const settings = { checks: ['test ! -f broken.md', 'false'] };
    const w = await World.started(DOCS, { settings });
    w.acts.worker = (turn, n) => {
      if (n === 1) return void w.commit(w.copy('work'), { 'broken.md': 'x\n' }, 'job 1');
      expect(turn.text).toContain('test ! -f broken.md');
      fs.rmSync(path.join(w.copy('work'), 'broken.md'));
      w.commit(w.copy('work'), { 'README.md': 'fixed\n' }, 'without it');
    };
    await w.until(() => w.landed(1), 'the job in');
    expect(w.it.recent.find((r) => r.key === '1')).toMatchObject({ sentBack: 1 });
  }, LONG);

  it('leaves a project without a remote alone while its tree has changes, and lands there once they are gone', async () => {
    const w = await World.started(DOCS, { remote: false });
    fs.writeFileSync(path.join(w.dir, 'src/a.ts'), 'half done\n');
    await w.until(() => w.flat.shelf.length === 1, 'the job on the shelf');
    expect(w.flat.shelf[0]).toMatchObject({ shelf: 'blocked', note: expect.stringContaining('not committed') });
    expect(git(w.dir, 'status', '--porcelain')).toBe('M src/a.ts');
    expect(w.log()).toEqual(['first']);
    git(w.dir, 'checkout', '-q', '--', '.');
    await w.op({ op: 'accept', items: [1] });
    await w.until(() => w.landed(1), 'the job in');
    expect(git(w.dir, 'status', '--porcelain')).toBe('');
  }, LONG);
});

describe('the status page, written without its file', () => {
  const PICKS = { run: async (w: World) => void (await w.handIn('main', ['next'], JOB)), reply: `\`\`\`\niterate next\n${JOB}\n\`\`\`` };
  const FINDS_NONE = { run: async (w: World) => void (await w.handIn('main', ['none'], 'looked around')), reply: '```\niterate none\nlooked around\n```' };

  it.each(['commands', 'blocks at the end of a reply'] as const)('goes from round to round by %s alone, and is asked for no second time', async (how) => {
    const w = await World.started(DOCS);
    // Nobody can name a file they were never told of.
    w.acts.main = async () => {
      const page = `# After ${w.sent.length}\n\`\`\`\nnpm test\n\`\`\`\nfine`;
      const hand = w.flat.phase !== 'choose' ? undefined : w.it.round.n === 1 ? PICKS : FINDS_NONE;
      if (how !== 'commands') return [`\`\`\`\niterate page\n${page}\n\`\`\``, hand?.reply ?? ''].filter(Boolean).join('\n\n');
      expect((await w.writes(page)).text).toMatch(/^saved, \d+ of at most 4000 characters$/);
      await hand?.run(w);
      return 'ok';
    };
    await w.until(() => w.it.rest?.why === 'none', 'a second round that found nothing');
    expect(w.flat.phase).toBe('rest');
    expect(w.landed(1)).toBe(true);
    expect(w.to('main').map((m) => m.header)).toEqual(['**Iteration · round 1**', '**Iteration · result of #1**', '**Iteration · round 2**']);
    const last = w.sent.length;
    expect(w.status).toBe(`# After ${last}\n\`\`\`\nnpm test\n\`\`\`\nfine`);
    // What it wrote is what the next round began with.
    expect(w.to('main')[2]!.text).toContain('# After ');
    expect(fs.existsSync(path.join(w.it.home, 'records.md'))).toBe(false);
  }, LONG);

  it('is still asked for when it was not written, and the page the person saved does not count for it', async () => {
    const w = await World.started(DOCS);
    w.acts.main = async () => {
      if (w.flat.phase === 'choose') await w.handIn('main', ['next'], JOB);
      else await w.saves(`theirs ${w.sent.length}`);
      return 'ok';
    };
    await w.until(() => w.it.round.n === 2, 'the next round');
    expect(w.to('main').map((m) => m.header).slice(0, 3)).toEqual(['**Iteration · round 1**', '**Iteration · result of #1**', '**Iteration · status page**']);
    // It says what the person made of it.
    expect(w.to('main')[2]!.text).toMatch(/after you last saw it[^]*theirs/);
  }, LONG);

  it('is asked for again when the one in a reply could not be saved, with the reason; what the person wrote is in the message and stays', async () => {
    const w = await World.started(DOCS);
    const answers = ['x'.repeat(ITERATE.pageChars + 1), 'mine', 'mine and theirs'];
    w.acts.main = async () => {
      if (w.flat.phase === 'choose') return PICKS.reply;
      const page = answers.shift();
      if (page === 'mine') await w.saves('theirs');
      return `\`\`\`\niterate page\n${page}\n\`\`\``;
    };
    await w.until(() => w.it.round.n === 2, 'the next round');
    const asked = w.to('main').slice(1, 4).map((m) => m.text);
    expect(asked[1]).toContain('it is 4001 characters long; cut it to at most 4000');
    expect(asked[2]).toMatch(/was not saved\.[^]*after you last saw it[^]*theirs/);
    expect(w.status).toBe('mine and theirs');
  }, LONG);

  it('is known to be written, and changed by the person, by the next gateway process too', async () => {
    const w = await World.started(DOCS);
    const held = gate();
    let wrote = '';
    w.acts.main = async () => {
      if (w.flat.phase === 'choose') return void (await w.handIn('main', ['next'], JOB));
      if (wrote) return;
      wrote = (await w.writes('mine')).text;
      await held.wait;
    };
    await w.until(() => wrote !== '', 'the page written');
    await w.saves('mine, and theirs');
    // Its turn is over with this process: no hook, no outcome.
    w.cut();
    w.stops.get(w.key('main'))!();
    await Promise.all(w.running.values());
    held.open();
    w.boot();
    expect(await w.writes('mine again')).toMatchObject({ refused: true, text: expect.stringContaining('mine, and theirs') });
    expect(w.status).toBe('mine, and theirs');
    await w.until(() => w.to('main').length === 3, 'the next message');
    expect(w.to('main')[2]!.header).toBe('**Iteration · round 2**');
  }, LONG);
});

describe('`iterate page` and `records`', () => {
  const made = async (o: ConstructorParameters<typeof World>[0] = {}): Promise<World> => {
    const w = new World(o);
    await w.create({ direction: 'The checker looks for the red line.' });
    return w;
  };

  it('answer a page at once: how much was saved, or why nothing was', async () => {
    const w = await made();
    expect(await w.run('main', { kind: 'iterate-page' })).toEqual({ text: 'Status page of "app": 0 of at most 4000 characters\n\n(not written yet)' });
    expect(await w.writes('  # Now\nit works\n')).toEqual({ text: 'saved, 14 of at most 4000 characters' });
    expect(w.status).toBe('# Now\nit works');
    expect(await w.run('main', { kind: 'iterate-page' })).toEqual({ text: 'Status page of "app": 14 of at most 4000 characters\n\n# Now\nit works' });
    await expect(w.writes('x'.repeat(4812))).rejects.toThrow('not saved: it is 4812 characters long; cut it to at most 4000');
    await expect(w.writes(' \n')).rejects.toThrow(/^not saved: nothing was written/);
    expect(w.status).toBe('# Now\nit works');
    expect(await w.writes('x'.repeat(4000))).toEqual({ text: 'saved, 4000 of at most 4000 characters' });
  });

  it('let nobody but the main agent write it', async () => {
    const w = await made();
    await w.writes('mine');
    for (const who of ['worker', 'reviewer', 'elsewhere'] as const) await expect(w.writes('theirs', who), who).rejects.toThrow('written by the iteration\'s main agent');
    await expect(w.service.handle(w.key('main'), { kind: 'iterate-page-write', text: 'theirs' }, true)).rejects.toThrow(/not one of/);
    expect(w.status).toBe('mine');
  });

  it('do not write over what the person saved: the answer has it, and with that worked in the next one goes through', async () => {
    const w = await made();
    // Before the main agent ever wrote anything, and with nothing of it seen.
    await w.saves('theirs');
    const first = await w.writes('mine');
    expect(first).toMatchObject({ refused: true, text: expect.stringMatching(/^Not saved\.[^]*after you last saw it[^]*\n\ntheirs$/) });
    expect(w.status).toBe('theirs');
    expect(await w.writes('mine and theirs')).not.toHaveProperty('refused');
    await w.saves('mine, theirs and more');
    expect(await w.writes('mine')).toMatchObject({ refused: true });
    // Looked at, it is seen.
    await w.saves('mine, theirs and yet more');
    await w.run('main', { kind: 'iterate-page' });
    expect(await w.writes('all of it')).not.toHaveProperty('refused');
    // Somebody else's look is not the main agent's.
    await w.staffed();
    await w.saves('theirs again');
    await w.run('reviewer', { kind: 'iterate-page' });
    await w.run('elsewhere', { kind: 'iterate-page', id: w.id });
    expect(await w.writes('mine')).toMatchObject({ refused: true });
    expect(w.status).toBe('theirs again');
  });

  it('lose neither when both write at the same moment', async () => {
    const w = await made();
    await w.writes('before');
    const { page } = (await w.panel.detail(w.id))!;
    if (!page.ok) throw new Error(page.error);
    const copies = w.service.copiesOf(w.it);
    const write = copies.writeStatusPage.bind(copies);
    // The person's save goes in between the agent's look at the file and its write.
    vi.spyOn(copies, 'writeStatusPage').mockImplementationOnce(async (text, expected) => {
      await w.saves('theirs');
      return write(text, expected);
    });
    expect(await w.writes('mine')).toMatchObject({ refused: true, text: expect.stringContaining('theirs') });
    expect(w.status).toBe('theirs');
    expect(await w.writes('mine and theirs')).not.toHaveProperty('refused');
    // The other way round it is the person who is told.
    expect(await w.panel.writePage(w.id, 'over it', { mtimeMs: page.mtimeMs, size: page.size, sha256: page.sha256 })).toMatchObject({ ok: false, conflict: true });
    expect(w.status).toBe('mine and theirs');
  });

  it('go by what was last read where the state is of a gateway before this', async () => {
    const w = await made();
    await w.writes('as it was');
    const file = path.join(w.root, 'config', 'iterate', `${w.id}.json`);
    const { pageSeen, ...old } = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown> & { round: Record<string, unknown> };
    expect(pageSeen).toBe('as it was');
    delete old.round.paged;
    fs.writeFileSync(file, JSON.stringify(old));
    w.boot();
    expect(await w.writes('newer')).toEqual({ text: 'saved, 5 of at most 4000 characters' });
  });

  it('show the last known page of a machine that is away, with its time, and save nothing there', async () => {
    const w = await made({ host: true });
    w.offline = true;
    await expect(w.run('main', { kind: 'iterate-page' })).rejects.toThrow('the machine myhost cannot be reached now');
    w.offline = false;
    await w.writes('as it was');
    w.offline = true;
    expect(await w.run('elsewhere', { kind: 'iterate-page', id: w.id })).toEqual({
      text: 'The page cannot be read now: the machine myhost cannot be reached now. This is what was on it when it was last read, 2026-01-05 08:00 (UTC):\n\nas it was',
    });
    await expect(w.writes('newer')).rejects.toThrow('not saved: the machine myhost cannot be reached now');
    expect(w.status).toBe('as it was');
  });

  it('are for the main agent and the checker, and for others with an id; not for the agent doing the job', async () => {
    const w = await made();
    await w.staffed();
    await w.writes('The checker looks for the red line, too.');
    const { id } = w;
    for (const kind of ['iterate-page', 'iterate-records'] as const) {
      const right = kind === 'iterate-page' ? 'red line' : 'nothing yet';
      for (const who of ['main', 'reviewer'] as const) for (const action of [{ kind }, { kind, id }]) expect((await w.run(who, action)).text, `${who} ${kind}`).toContain(right);
      expect((await w.run('elsewhere', { kind, id })).text).toContain(right);
      await expect(w.run('elsewhere', { kind })).rejects.toThrow(/add its id/);
      await expect(w.run('elsewhere', { kind, id: 'zzzzzz' })).rejects.toThrow(/no longer exists/);
      for (const action of [{ kind }, { kind, id }]) await expect(w.run('worker', action), kind).rejects.toThrow(/not shown to the agent doing the job/);
    }
  });

  it('nor does `iterate show` give the agent doing the job the direction or the page: only its check goes by what may be there', async () => {
    const w = await made();
    await w.staffed();
    await w.writes('The checker looks for the red line, too.');
    for (const action of [{ kind: 'iterate-show' }, { kind: 'iterate-show', id: w.id }] as const) {
      const shown = (await w.run('worker', action)) as unknown as Record<string, unknown>;
      expect(JSON.stringify(shown)).not.toContain('red line');
      expect(shown.withheld).toContain('not shown to the agent doing the job');
      expect(shown.iteration).toMatchObject({ id: w.id });
      for (const who of ['main', 'reviewer'] as const) expect(await w.run(who, action), who).toMatchObject({ direction: expect.stringContaining('red line'), page: expect.stringContaining('red line') });
    }
    expect(await w.run('elsewhere', { kind: 'iterate-show', id: w.id })).toMatchObject({ page: expect.stringContaining('red line') });
  });

  it('list the jobs, and tell everything about one', async () => {
    const w = await World.started((n) => (n === 1 ? CODE(n) : DOCS(n)));
    w.acts.reviewer = async () => {
      w.evidence();
      await w.handIn('reviewer', ['verdict', w.flat.item!.checks === 1 && w.flat.item!.n === 2 ? 'redo' : 'pass'], `it reads well\nand line two of ${w.flat.item!.n}`);
    };
    w.acts.worker = () => void w.commit(w.copy('work'), w.flat.item!.n === 1 ? CODE(1) : { 'README.md': `${w.sent.length}\n` }, `job ${w.flat.item!.n}`);
    await w.until(() => w.landed(2), 'the second job in');
    expect((await w.run('main', { kind: 'iterate-records' })).text.split('\n')).toEqual([
      '- #2 Say what the app is (passed the check and is in main)',
      '- #1 Say what the app is (passed the check, waiting for the person to take it; not in main yet)',
    ]);
    // On the shelf, the checker's words are still there.
    expect((await w.run('main', { kind: 'iterate-records', job: '1' })).text).toMatch(/^#1 Say what the app is\n\nResult: passed the check, waiting[^]*\nReason:\nit reads well\nand line two of 1$/);
    const two = (await w.run('elsewhere', { kind: 'iterate-records', id: w.id, job: '2' })).text;
    expect(two).toContain(`Commit: ${git(w.bare, 'rev-parse', 'main^2')}`);
    expect(two).toContain(`Merged as: ${git(w.bare, 'rev-parse', 'main')}`);
    expect(two).toContain('Sent back: 1');
    expect(two).toContain('- 2/2/seen_it.txt (9 B)');
    await expect(w.run('main', { kind: 'iterate-records', job: '7' })).rejects.toThrow('there is no record #7; `fleetherd iterate records --all`');
  }, LONG);
});

describe('where an agent is told that it stands', () => {
  const HERE = 'You are already in this directory, so there is no need to `cd`: ';
  /** What each message of a role says of it, `no` for one that says nothing. */
  const told = (w: World, role: Role): string[] =>
    w.to(role).map(({ text }) => {
      expect(text.split(HERE).length, text.slice(0, 200)).toBeLessThanOrEqual(2);
      return text.startsWith(HERE) ? text.slice(HERE.length).split('\n')[0]! : 'no';
    });
  /** The directory each new conversation of a role was put in. */
  const put = (w: World, role: Role): string[] => w.renewed.filter((r) => r.role === role).map((r) => r.cwd);

  it('is where it was put, in the first message of every new conversation and in no other', async () => {
    const w = new World();
    await w.create();
    willing(w, (n) => ({ [`src/${n}.ts`]: `${w.sent.length}\n` }));
    // Its first turn commits nothing, and it is reminded; the first check sends the job back.
    const { worker } = w.acts;
    w.acts.worker = (turn, n) => (n === 1 ? undefined : worker(turn, n));
    w.acts.reviewer = async () => {
      w.evidence();
      await w.handIn('reviewer', ['verdict', w.flat.item!.checks === 1 ? 'redo' : 'pass'], 'look again');
    };
    await w.op({ op: 'start' });
    await w.until(() => w.flat.shelf.length === 1 && w.it.round.n === 2 && w.flat.item !== undefined, 'the first job done and the second picked');
    expect(put(w, 'worker')[0]).toBe(w.copy('work'));
    expect(told(w, 'worker').slice(0, 3)).toEqual([w.copy('work'), 'no', 'no']);
    // Each check has a conversation of its own.
    expect(told(w, 'reviewer').slice(0, 2)).toEqual([w.copy('check'), w.copy('check')]);
    // Opened, told of the result, and cleared for the next round.
    expect(told(w, 'main').slice(0, 3)).toEqual([w.copy('main'), 'no', w.copy('main')]);
    for (const role of ['main', 'worker', 'reviewer'] as const) expect(told(w, role).filter((t) => t !== 'no')).toEqual(put(w, role));
  }, LONG);

  it('is in the draft of the direction, and in a rework whose agent has to begin anew', async () => {
    const w = new World();
    await w.create({ direction: '' });
    await w.until(() => w.to('main').length === 1, 'the draft asked for');
    expect(w.to('main')[0]!.header).toContain('drafting');
    expect(told(w, 'main')).toEqual([w.copy('main')]);

    const r = await World.started(() => ({ 'src/a.ts': 'theirs\n' }));
    await r.until(() => r.flat.shelf.length === 1, 'a job done');
    r.push({ 'src/a.ts': 'somebody else\'s\n' }, 'theirs');
    const before = r.to('worker').length;
    const held = gate();
    // Whatever it is at when the person takes the first one, it gets that done.
    r.acts.worker = () => (r.flat.item?.rework ? held.wait : void r.commit(r.copy('work'), { 'src/z.ts': `${r.sent.length}\n` }, 'another'));
    await r.op({ op: 'accept', items: [1] });
    await r.until(() => r.flat.item?.rework !== undefined && r.flat.turn?.sent === true, 'the worker back at it');
    const back = r.to('worker').slice(before).find((s) => s.text.includes('collides'))!;
    expect(back.text.startsWith(`${HERE}${r.copy('work')}\n\n# What to do`)).toBe(true);
    held.open();
  }, LONG);

  it('is told again to one whose conversation was cleared, above all it is told then', async () => {
    const w = new World();
    await w.create();
    willing(w, CODE);
    const held = gate();
    w.acts.worker = () => held.wait;
    await w.op({ op: 'start' });
    await w.until(() => w.flat.phase === 'work' && w.running.size > 0, 'the worker at work');
    w.acts.worker = (_t, n) => (n > 1 ? void w.commit(w.copy('work'), { 'src/x.ts': 'x\n' }, 'x') : undefined);
    const work = w.key('worker');
    w.sessions.delete(work);
    held.open();
    await w.until(() => w.to('worker').length >= 2, 'its reminder');
    // The whole job and the reminder in one message, and the directory once, at its top.
    expect(w.to('worker')[1]!.text).toMatch(/# What to do[^]*There is no new commit/);
    expect(told(w, 'worker').slice(0, 2)).toEqual([w.copy('work'), w.copy('work')]);
  }, LONG);

  it('is said in Chinese too, outside the text of the check that was tried out', async () => {
    const w = new World();
    (w.config as { locale: string }).locale = 'zh-CN';
    await w.create();
    willing(w, CODE);
    await w.op({ op: 'start' });
    await w.until(() => w.to('reviewer').length === 1, 'the check');
    for (const [role, dir] of [['main', 'main'], ['worker', 'work'], ['reviewer', 'check']] as const) {
      expect(w.to(role)[0]!.text.split('\n')[0]).toBe(`你已经在这个目录里，不用 \`cd\`：${w.copy(dir)}`);
    }
    expect(w.to('reviewer')[0]!.text).toContain('\n\n你来验收一件改动。你没参与过它；');
  }, LONG);
});

describe('the whole of a job', () => {
  const REASON = `the button is cut off\n${'and once more '.repeat(400)}\nthe end of it`;
  /** The first job is sent back once, and waits for the person. */
  async function waiting(): Promise<World> {
    const w = await World.started((n) => ({ [`src/${n}.ts`]: `${w.sent.length}\n` }));
    w.acts.reviewer = async () => {
      w.evidence();
      const first = w.flat.item!.checks === 1;
      await w.handIn('reviewer', ['verdict', first ? 'redo' : 'pass'], first ? REASON : 'it reads well');
    };
    const { main } = w.acts;
    w.acts.main = (turn, n) => (w.it.round.n === 1 ? main(turn, n) : void w.page('done\n'));
    await w.until(() => w.flat.shelf.length === 1 && w.flat.phase !== 'wrap', 'the job done');
    return w;
  }
  const file = (w: World, name: string): string => fs.readFileSync(path.join(w.root, 'config', 'iterate', name), 'utf8');

  it('is on record once the person took it: what was asked, each step from when to when, and why it was sent back', async () => {
    const w = await waiting();
    const since = w.flat.shelf[0]!.doneAt!;
    await w.pass(3 * 60 * 60_000);
    const taken = w.now;
    await w.op({ op: 'accept', items: [1] });
    await w.until(() => w.landed(1), 'the job in');
    w.boot();
    const { text } = await w.run('elsewhere', { kind: 'iterate-records', id: w.id, job: '1' });
    for (const part of ['Say what the app is', 'README.md:1 only names it', 'README says what it does', 'read it as a newcomer']) expect(text).toContain(part);
    expect(text).toContain('✗ sent back:\n  the button is cut off');
    expect(text).toContain('  the end of it');
    expect(text).toMatch(/\n- Waiting for the person \(2026-01-05 \S+ – \S+, 3 h \d+ min\)\n- Merge \(/);
    const whole = w.panel.record(w.id, '1')!;
    expect(whole.steps!.map((s) => [s.what, s.bad])).toEqual([['work', undefined], ['check', 'redo'], ['work', undefined], ['check', undefined], ['merge', undefined], ['wait', undefined], ['merge', undefined]]);
    for (const s of whole.steps!) expect(s.end! - s.at!, s.what).toBeGreaterThanOrEqual(0);
    expect(whole.steps![5]).toEqual({ what: 'wait', at: since, end: taken });
  }, LONG);

  it('is in the log alone: neither in the state nor on a page of records, and the page can ask for one', async () => {
    const w = await waiting();
    await w.op({ op: 'accept', items: [1] });
    await w.until(() => w.landed(1), 'the job in');
    expect(file(w, `${w.id}/log.jsonl`)).toContain('the end of it');
    expect(file(w, `${w.id}.json`)).not.toMatch(/the end of it|read it as a newcomer/);
    const sent = JSON.stringify([w.panel.records(w.id), (await w.panel.detail(w.id))!.recent]);
    expect(sent).not.toMatch(/the end of it|read it as a newcomer/);
    expect(w.panel.records(w.id).records[0]).toMatchObject({ key: '1', outcome: 'landed', steps: [{ what: 'work' }, { bad: 'redo' }, {}, {}, {}, {}, {}] });
    expect(w.panel.record(w.id, '1')).toMatchObject({ key: '1', outcome: 'landed', landed: git(w.bare, 'rev-parse', 'main'), asked: { verify: 'read it as a newcomer' }, steps: [{}, { why: REASON }, {}, {}, {}, {}, {}] });
    expect([w.panel.record(w.id, '9'), w.panel.record('zzzzzz', '1')]).toEqual([undefined, undefined]);
    expect(buildIteratePanel(w.service, 'elsewhere').record(w.id, '1')).toBeUndefined();
  }, LONG);

  it('ends the merge it was called off in', async () => {
    const w = await World.started(DOCS, { settings: { checks: ['check'] } });
    let runs = 0;
    w.command = async (_c, signal) => {
      runs++;
      await new Promise<void>((r) => signal.addEventListener('abort', () => r()));
      return 1;
    };
    await w.until(() => runs === 1, 'the check');
    w.now += 90_000;
    await w.op({ op: 'skip', reason: 'not this one' });
    const { steps } = w.panel.record(w.id, '1')!;
    expect(steps!.at(-1)).toMatchObject({ what: 'merge', bad: 'cut', end: w.now });
    expect(steps!.at(-1)!.end! - steps!.at(-1)!.at!).toBeGreaterThanOrEqual(90_000);
  }, LONG);

  it('is not shown to the agent doing the job, whose check goes by what is in there', async () => {
    const w = await waiting();
    // It collides once it is taken, and goes back to its worker with its record already written.
    w.push({ 'src/1.ts': 'theirs\n' }, 'theirs');
    const held = gate();
    w.acts.worker = () => held.wait;
    await w.op({ op: 'accept', items: [1] });
    await w.until(() => w.flat.phase === 'work' && w.flat.item?.n === 1 && w.running.size > 0, 'the worker at it again');
    const { id } = w;
    expect((await w.run('reviewer', { kind: 'iterate-records', job: '1' })).text).toContain('read it as a newcomer');
    for (const action of [{ kind: 'iterate-records' }, { kind: 'iterate-records', id }, { kind: 'iterate-records', job: '1' }, { kind: 'iterate-records', id, job: '1' }, { kind: 'iterate-records', id, all: true }] as const) {
      await expect(w.run('worker', action)).rejects.toThrow(/not shown to the agent doing the job/);
    }
    for (const action of [{ kind: 'iterate-show' }, { kind: 'iterate-show', id }, { kind: 'iterate-list' }] as const) {
      expect(JSON.stringify(await w.run('worker', action))).not.toContain('read it as a newcomer');
    }
    held.open();
  }, LONG);
});

describe('what the agents use', () => {
  /** Each says at the end of a turn what it used: so many tokens, and what its conversation has cost by then, but for the worker's. */
  function reporting(w: World): void {
    const EACH = { main: [100, 1], worker: [1000, 0], reviewer: [10, 0.5] } as const;
    const bills = new Map<string, number>();
    for (const role of ['main', 'worker', 'reviewer'] as const) {
      const act = w.acts[role];
      w.acts[role] = async (turn, n) => {
        const key = w.key(role);
        const session = `${role}${w.renewed.filter((r) => r.role === role).length}`;
        const reply = await act(turn, n);
        const [total, cost] = EACH[role];
        const opened = !bills.has(session);
        bills.set(session, (bills.get(session) ?? 0) + cost);
        w.service.used(key, { session, ...(opened ? { opened } : {}), tokens: tokens(total), ...(cost ? { sessionCost: { amount: bills.get(session)!, currency: 'USD' } } : {}), subagents: role === 'worker' && opened ? 1 : 0 });
        return reply;
      };
    }
  }
  const tokens = (n: number) => ({ total: n, input: n, cacheRead: 0, cacheWrite: 0, output: 0 });
  const onDisk = (w: World): IterateStore => new IterateStore(path.join(w.root, 'config', 'iterate'), () => w.now);

  it('is on record with each job, by role and by step, and adds up to what the iteration took', async () => {
    const w = await World.started((n) => ({ [`src/${n}.ts`]: `${w.sent.length}\n` }));
    w.acts.reviewer = async () => {
      w.evidence();
      await w.handIn('reviewer', ['verdict', w.flat.item!.checks === 1 ? 'redo' : 'pass'], 'the button is cut off');
    };
    const { main } = w.acts;
    const held = gate();
    w.acts.main = (turn, n) => (w.it.round.n === 2 ? held.wait : main(turn, n));
    reporting(w);
    await w.until(() => w.it.round.n === 2 && w.flat.turn?.sent === true, 'the first job done and told of');
    const { text } = await w.run('elsewhere', { kind: 'iterate-records', id: w.id, job: '1' });
    const none = ', cache read 0, cache write 0, output 0)';
    expect(text).toContain(
      [
        `Used: agents 5 · turns 5 · tokens 2,120 (input 2,120${none} · cost at least 2.0000 USD`,
        'By agent:',
        '- main agent: agents 1 · turns 1 · tokens 100 · cost 1.0000 USD',
        '- worker: agents 2 · turns 2 · tokens 2,000 · cost -',
        '- checker: agents 2 · turns 2 · tokens 20 · cost 1.0000 USD',
        'By step:',
        '- Pick: agents 1 · turns 1 · tokens 100 · cost 1.0000 USD',
        '- Work: agents 2 · turns 1 · tokens 1,000 · cost -',
        '- Check: agents 1 · turns 1 · tokens 10 · cost 0.5000 USD',
        '- Rework: no new agent · turns 1 · tokens 1,000 · cost -',
        '- Check again: agents 1 · turns 1 · tokens 10 · cost 0.5000 USD',
      ].join('\n')
    );
    // … and one turn of the main agent's, which was told how the job came out.
    const shown = (await w.run('worker', { kind: 'iterate-show', id: w.id })) as unknown as { usage: string[] };
    expect(shown.usage).toEqual([
      `Since 2026-01-05 08:00 (UTC): agents 5 · turns 6 · tokens 2,220 (input 2,220${none} · cost at least 3.0000 USD`,
      'main agent: agents 1 · turns 2 · tokens 200 · cost 2.0000 USD',
      'worker: agents 2 · turns 2 · tokens 2,000 · cost -',
      'checker: agents 2 · turns 2 · tokens 20 · cost 1.0000 USD',
      expect.stringMatching(/^not for a job .*: no new agent · turns 1 · tokens 100 · cost 1\.0000 USD$/),
    ]);
  }, LONG);

  it('goes to the page as numbers: of the iteration, and of each finished job by step, without what was said of one', async () => {
    const w = await World.started((n) => ({ [`src/${n}.ts`]: `${w.sent.length}\n` }));
    w.acts.reviewer = async () => {
      w.evidence();
      await w.handIn('reviewer', ['verdict', w.flat.item!.checks === 1 ? 'redo' : 'pass'], w.flat.item!.checks === 1 ? 'the button is cut off' : 'it reads well');
    };
    reporting(w);
    await w.until(() => w.flat.shelf.length === 1, 'the first job done');
    const detail = (await w.panel.detail(w.id))!;
    expect(detail.spent).toEqual(w.it.spent);
    expect(detail.spent!.roles.worker).toMatchObject({ turns: 2, agents: 2, tokens: { total: 2000 } });
    const [item] = detail.shelf;
    expect(item!.picked).toEqual(w.flat.shelf[0]!.picked);
    expect(item!.steps!.map((s) => [s.what, s.bad, s.spent?.tokens?.total, typeof s.at])).toEqual([
      ['work', undefined, 1000, 'number'],
      ['check', 'redo', 10, 'number'],
      ['work', undefined, 1000, 'number'],
      ['check', undefined, 10, 'number'],
      ['merge', undefined, undefined, 'number'],
      ['wait', undefined, undefined, 'number'],
    ]);
    expect(JSON.stringify([item!.steps, detail.recent])).not.toMatch(/cut off|reads well/);
  }, LONG);

  it('is written down as it comes in, also from a turn that was stopped with its job, and is not counted again after a restart', async () => {
    const w = await World.started(CODE);
    reporting(w);
    const held = gate();
    w.acts.worker = () => held.wait;
    await w.until(() => w.flat.phase === 'work' && w.flat.turn?.sent === true && w.running.size > 0, 'the worker at work');
    expect(onDisk(w).get(w.id)!.spent!.roles).toMatchObject({ main: { turns: 1, cost: { USD: 1 } } });
    const work = w.key('worker');
    await w.op({ op: 'skip', reason: 'not this week' });
    expect(onDisk(w).records(w.id)).toMatchObject([{ key: '1', outcome: 'skipped', steps: [{ what: 'work' }] }]);
    w.service.used(work, { session: 'worker1', opened: true, tokens: tokens(700), sessionCost: { amount: 3, currency: 'USD' }, subagents: 0 });
    const spent = { turns: 1, agents: 1, tokens: tokens(700), cost: { USD: 3 } };
    expect(onDisk(w).records(w.id)).toMatchObject([{ key: '1', outcome: 'skipped', note: 'not this week', picked: { turns: 1 }, steps: [{ what: 'work', spent }] }]);
    held.open();
    await w.until(() => w.it.round.n === 2 && w.flat.phase === 'work', 'the next job');
    const { spent: before, sessions } = w.it;
    w.boot();
    expect([w.it.spent, w.it.sessions]).toEqual([before, sessions]);
    expect((await w.run('elsewhere', { kind: 'iterate-records', id: w.id, job: '1' })).text).toContain('- Work: agents 1 · turns 1 · tokens 700 · cost 3.0000 USD');
    // The next reading of a conversation counted before the restart, after it.
    w.service.used(w.key('main'), { session: 'main2', tokens: tokens(5), sessionCost: { amount: 1.25, currency: 'USD' }, subagents: 0 });
    expect(w.it.spent!.roles.main!.cost).toEqual({ USD: before!.roles.main!.cost!.USD! + 0.25 });
    // Nobody's conversation, and one of no iteration's.
    w.service.used('web#main#elsewhere' as ConversationId, { session: 'x', tokens: tokens(9), subagents: 0 });
    expect(w.it.spent!.roles.main!.tokens!.total).toBe(before!.roles.main!.tokens!.total + 5);
  }, LONG);

  it('has all that the worker\'s conversation cost when the gateway was killed in its first turn', async () => {
    const w = await World.started(CODE);
    const { worker } = w.acts;
    const [first, second] = [gate(), gate()];
    w.acts.worker = async (turn, n) => {
      if (n === 1) return first.wait;
      await worker(turn, n);
      w.service.used(w.key('worker'), { session: 'W1', tokens: tokens(10), sessionCost: { amount: 0.2, currency: 'USD' }, subagents: 0 });
      return second.wait;
    };
    await w.until(() => w.flat.phase === 'work' && w.flat.turn?.sent === true && w.running.size > 0, 'the worker at work');
    const work = w.key('worker');
    w.cut();
    first.open();
    await Promise.all(w.running.values());
    w.boot();
    // As the next process finds it: a turn that began then, and no word of its end.
    w.service.used(work, { session: 'W1', subagents: 0, unseen: w.now });
    await w.until(() => w.flat.item?.steps?.[0]?.spent?.turns === 2, 'its second turn');
    expect((await w.run('elsewhere', { kind: 'iterate-records', id: w.id })).text).toContain('nothing yet');
    second.open();
    await w.until(() => w.flat.shelf.length === 1, 'the job done');
    const { text } = await w.run('elsewhere', { kind: 'iterate-records', id: w.id, job: '1' });
    expect(text).toContain('- Work: agents at least 1 · turns 2 · tokens at least 10 · cost at least 0.2000 USD');
  }, LONG);
});

describe('when a turn is over', () => {
  it('is not taken from a hook that comes while the agent is still at it', async () => {
    const w = await World.started(CODE);
    const k = (): ConversationId => w.key('worker');
    w.acts.worker = () => {
      // It ends its turn with a build still going, which will wake it.
      w.background.set(k(), 'left');
      return 'the build is running';
    };
    await w.until(() => w.flat.turn?.role === 'worker' && w.flat.turn.sent && w.running.size === 0, 'the worker\'s turn');
    await w.pass(5 * 60_000);
    expect(w.flat).toMatchObject({ phase: 'work', turn: { kind: 'opening', nudges: 0 } });
    // Woken: it puts output out with no turn running, and commits.
    w.background.delete(k());
    w.waking.add(k());
    w.service.changed(k());
    await w.pass(60_000);
    expect(w.flat.turn).toMatchObject({ kind: 'opening', nudges: 0 });
    w.commit(w.copy('work'), CODE(1), 'job 1');
    w.waking.delete(k());
    await w.until(() => w.flat.phase === 'check', 'the check');
    expect(w.to('worker')).toHaveLength(1);
  }, LONG);

  it.each([
    ['a sub-agent it waits for', 'awaited', true, 30],
    ['a build, with nothing committed yet', 'left', false, 30],
    ['a server it left on, with the job committed', 'left', true, 0],
  ] as const)('waits half an hour at most for %s', async (_what, kind, commits, minutes) => {
    const w = await World.started(CODE);
    w.acts.worker = (_t, n) => {
      if (n === 1) w.background.set(w.key('worker'), kind);
      if (commits || n > 1) w.commit(w.copy('work'), CODE(1), 'job 1');
    };
    await w.until(() => w.flat.turn?.role === 'worker' && w.flat.turn.sent && w.running.size === 0, 'the worker\'s turn');
    const since = w.now;
    await w.until(() => w.flat.phase === 'check', 'the check');
    expect(Math.round((w.now - since) / 60_000)).toBeGreaterThanOrEqual(minutes);
    expect((w.now - since) / 60_000).toBeLessThan(minutes + 5);
    expect(w.to('worker')).toHaveLength(commits ? 1 : 2);
  }, LONG);

  it('counts at once when it handed in, whatever it left running', async () => {
    const w = await World.started(CODE);
    const { reviewer } = w.acts;
    w.acts.reviewer = (t, n) => {
      w.background.set(w.key('reviewer'), 'awaited');
      return reviewer(t, n);
    };
    await w.until(() => w.flat.phase === 'check' && w.flat.turn?.sent === true, 'the check');
    const since = w.now;
    await w.until(() => w.flat.shelf.length === 1, 'the job on the shelf');
    expect(w.now - since).toBeLessThan(5 * 60_000);
  }, LONG);

  it('is not taken for over before it was seen to begin', async () => {
    const w = await World.started(DOCS);
    const { registry } = w.service.deps;
    const hand = registry.handTo.bind(registry);
    let late = false;
    registry.handTo = async (...a) => {
      if (late || w.service.roleOf(a[0])!.role !== 'worker') return hand(...a);
      late = true;
      // An agent on another machine that takes a while to show any sign of it.
      w.service.deps.clock.schedule(() => void hand(...a), 20_000);
      return 'started';
    };
    await w.until(() => late, 'the worker told');
    await w.until(() => w.flat.phase === 'check', 'the check');
    expect(w.to('worker')).toHaveLength(1);
  }, LONG);

  it('is found out without a hook', async () => {
    const w = await World.started(DOCS);
    w.hooks = false;
    await w.until(() => w.landed(1), 'the job in');
  }, LONG);

  it('counts only with what it says itself: an earlier reply\'s hand-in is not taken again', async () => {
    const w = await World.started(CODE);
    let checks = 0;
    w.acts.reviewer = () => {
      w.evidence();
      // Says nothing at all the second time.
      return ++checks === 1 ? '```iterate verdict redo\nnot yet\n```' : checks === 2 ? undefined : '```iterate verdict pass\nfine\n```';
    };
    w.acts.worker = (_t, n) => void w.commit(w.copy('work'), { 'src/a.ts': `${n}\n` }, `try ${n}`);
    await w.until(() => w.flat.shelf.length === 1, 'the job on the shelf');
    expect(w.flat.shelf[0]).toMatchObject({ sentBack: 1 });
    expect(w.to('reviewer').map((s) => s.header.includes('check'))).toEqual([true, true, true]);
    expect(w.to('reviewer')[2]!.text).toContain('no verdict yet');
  }, LONG);

  it('is a pause when somebody stopped it, and goes on from there when told to', async () => {
    const w = await World.started(DOCS);
    const held = gate();
    w.acts.worker = () => held.wait;
    await w.until(() => w.flat.turn?.role === 'worker' && w.flat.turn.sent, 'the worker at work');
    w.stops.get(w.key('worker'))!();
    await w.until(() => w.it.status === 'paused', 'the pause');
    expect(w.it.pause?.why).toBe('stopped');
    await w.pass(10 * 60_000);
    expect(w.to('worker')).toHaveLength(1);
    willing(w, DOCS);
    await w.op({ op: 'resume' });
    await w.until(() => w.landed(1), 'the job in');
  }, LONG);

  it('is tried again after a wait when it failed, and a usage limit is waited out without counting', async () => {
    const w = await World.started(DOCS);
    w.acts.worker = (_t, n) => {
      if (n === 1) throw new Error('overloaded');
      if (n === 2) throw Object.assign(new Error('limit reached'), { limit: true });
      w.commit(w.copy('work'), DOCS(1), 'job 1');
    };
    await w.until(() => w.flat.fails === 1, 'the failure to be noticed');
    const at = w.now;
    await w.until(() => w.landed(1), 'the job in');
    expect(w.now - at).toBeGreaterThanOrEqual(16 * 60_000);
    expect(w.to('worker')[1]!.text).toContain('overloaded');
    expect(w.it.troubles).toBe(0);
  }, LONG);
});

describe('an agent that ends every turn with an error for an answer', () => {
  it('is not asked over and over: the loop slows down, then pauses and says what came back', async () => {
    const w = await World.started(CODE);
    w.acts.worker = () => 'API Error: 529 overloaded';
    const from = w.now;
    await w.until(() => w.it.items === 2 && w.flat.item === undefined && w.flat.phase === 'rest', 'two jobs come to nothing');
    await w.pass(from + 55 * 60_000 - w.now);
    // It used to be eleven jobs and fifty-five messages by then.
    expect(w.it.items).toBeLessThanOrEqual(4);
    expect(w.sent.length).toBeLessThanOrEqual(20);
    await w.until(() => w.it.status === 'paused', 'the pause');
    expect(w.it.pause).toMatchObject({ why: 'fruitless', note: expect.stringContaining('529 overloaded') });
    expect(w.posts.at(-1)).toContain('came to nothing');
    willing(w, DOCS);
    await w.op({ op: 'resume' });
    await w.until(() => w.it.recent.some((r) => r.outcome === 'landed'), 'a job in');
  }, LONG);
});

describe('a turn that hangs on something it left running', () => {
  const HUNG = 'agent "beta" sent no update for 600000ms; treating it as hung and aborting this turn';

  it('is a failure of that turn alone: it goes on in the same conversation, and what it committed is kept', async () => {
    const w = await World.started(DOCS);
    let head = '';
    w.acts.worker = (t, n) => {
      if (n === 1) {
        head = w.commit(w.copy('work'), DOCS(1), 'job 1');
        throw new Error(HUNG);
      }
      expect(t.text).toContain('sent no update');
      return 'It was committed already.';
    };
    await w.until(() => w.landed(1), 'the job in');
    expect(git(w.bare, 'log', '--format=%H', 'main')).toContain(head);
    expect(w.renewed.filter((r) => r.role === 'worker')).toHaveLength(1);
    expect(w.it.troubles).toBe(0);
  }, LONG);

  it('does not undo what was handed in, by command or in a reply that got that far', async () => {
    const w = await World.started(DOCS);
    w.acts.reviewer = () => {
      w.evidence();
      const k = w.key('reviewer');
      w.replies.set(k, { text: 'Tried it.\n\n```iterate verdict pass\nit reads well\n```\nWaiting for the browser to close.', at: w.now });
      throw new Error(HUNG);
    };
    const { main } = w.acts;
    w.acts.main = async (t, n) => {
      await main(t, n);
      if (n === 1) throw new Error(HUNG);
    };
    await w.until(() => w.landed(1), 'the job in');
    expect(w.to('reviewer')).toHaveLength(1);
    expect(w.to('main').filter((s) => s.header.includes('round 1'))).toHaveLength(1);
  }, LONG);

  it('takes no verdict from a reply that broke off in the middle of it', async () => {
    const w = await World.started(DOCS);
    const { reviewer } = w.acts;
    w.acts.reviewer = (t, n) => {
      if (n > 1) return reviewer(t, n);
      w.evidence();
      w.replies.set(w.key('reviewer'), { text: '```iterate verdict pass\nit reads well, but', at: w.now });
      throw new Error(HUNG);
    };
    await w.until(() => w.landed(1), 'the job in');
    expect(w.to('reviewer')).toHaveLength(2);
  }, LONG);
});

describe.skipIf(process.platform !== 'linux')('what its agents left running', () => {
  const noted: number[] = [];
  let said: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    said = vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    said.mockRestore();
    endNoted(noted);
  });
  const told = (pid: number): number => said.mock.calls.flat().filter((l: unknown) => String(l).includes(`sleep (${pid}) was left running`)).length;
  /** As the shell of the agent in that copy does it: nothing holds it any more, and it works there. */
  function leave(copy: string, dir = '.'): number {
    const out = execFileSync('sh', ['-c', 'sleep 300 >/dev/null 2>&1 & echo $!'], { cwd: path.join(copy, dir), env: { ...process.env, ...agentMark(copy) } }).toString();
    noted.push(Number(out));
    return Number(out);
  }

  it('is said in the log once their part is over, the checker\'s with its verdict, the worker\'s with its job, and is not ended', async () => {
    const w = await World.started(CODE);
    const { worker, reviewer, main } = w.acts;
    const left: Partial<Record<Role, number>> = {};
    w.acts.worker = (t, n) => {
      left.worker ??= leave(w.copy('work'));
      return worker(t, n);
    };
    w.acts.reviewer = async (t, n) => {
      // The worker may be sent on with this job yet.
      expect(told(left.worker!)).toBe(0);
      left.reviewer ??= leave(w.copy('check'), 'src');
      await reviewer(t, n);
    };
    // Nothing follows for a while: it is not the next job that looks.
    const rest = gate();
    w.acts.main = async (t, n) => {
      if (n > 1) await rest.wait;
      return main(t, n);
    };
    await w.until(() => w.flat.phase === 'wrap', 'the job done');
    await expect.poll(() => [left.reviewer, left.worker].map((p) => told(p!)), { timeout: 20_000 }).toEqual([1, 1]);
    expect([left.reviewer, left.worker].map((p) => alive(p!))).toEqual([true, true]);
    // Their own processes are ended first: what they left hangs under those.
    expect(w.killed.slice(-2)).toEqual([w.jobKey(1, 'reviewer'), w.jobKey(1, 'worker')]);
  }, LONG);

  it('is said too when the job is called off in the middle, once the turn has unwound', async () => {
    const w = await World.started(CODE);
    const held = gate();
    let left = 0;
    w.acts.worker = () => {
      left = leave(w.copy('work'));
      return held.wait;
    };
    await w.until(() => left > 0, 'the worker at work');
    w.acts.main = () => new Promise(() => {});
    await w.op({ op: 'end' });
    await w.until(() => told(left) === 1, 'its server named');
    expect(alive(left)).toBe(true);
  }, LONG);
});

describe('the person in its topics', () => {
  it('talks the main agent into a job while it rests, across a restart even', async () => {
    const w = await World.started(DOCS);
    w.acts.main = async () => {
      w.page(`p${w.sent.length}\n`);
      if (w.flat.phase === 'choose') await w.handIn('main', ['none'], 'looked everywhere');
    };
    await w.until(() => w.flat.phase === 'rest', 'a rest');
    const held = gate();
    w.says('main', 'say what the app is', async () => {
      await w.handIn('main', ['next'], JOB);
      await held.wait;
    });
    await w.until(() => w.it.round.result !== undefined, 'the job handed in');
    expect(w.flat.phase).toBe('rest');
    w.boot();
    held.open();
    await w.until(() => w.flat.item !== undefined, 'the job taken up');
    expect(w.it.words.at(-1)?.text).toBe('say what the app is');
    willing(w, DOCS);
    await w.until(() => w.landed(1), 'the job in');
  }, LONG);

  it('has the main agent\'s answer to read, beside a job, across a restart, and once it is over', async () => {
    const w = await World.started(CODE);
    const held = gate();
    w.acts.worker = () => held.wait;
    await w.until(() => w.flat.phase === 'work' && w.flat.turn?.sent === true, 'the worker at work');
    const said = () => w.panel.list().rows[0]!.answered?.line;
    expect(said()).toBeUndefined();
    w.says('main', 'why this one?', () => 'Let me look.\n\nIt loses data.');
    await w.until(() => said() !== undefined, 'the answer on the row');
    expect(said()).toBe('It loses data.');
    const slow = gate();
    w.now += 1_000;
    w.says('main', 'and next?', () => slow.wait.then(() => 'The header.'));
    w.boot();
    slow.open();
    await w.until(() => said() === 'The header.', 'the answer to a turn that outlived the gateway');
    await w.op({ op: 'end' });
    await w.until(() => w.running.size === 0, 'the turns stopped');
    w.now += 1_000;
    w.says('main', 'what was the best of it?', () => 'The first one.');
    await w.until(() => said() === 'The first one.', 'the answer of one that is over');
    held.open();
  }, LONG);

  it('is not cut off by the round\'s own message, and is read before it', async () => {
    const w = await World.started(DOCS);
    const talk = gate();
    const seen: string[] = [];
    // The person writes while the copy for the opening is still being made.
    w.command = undefined;
    const showing = vi.spyOn(w.service, 'copiesOf');
    await w.until(() => showing.mock.calls.length > 0, 'the opening being prepared');
    w.says('main', 'start with the README', async () => {
      await talk.wait;
      seen.push(`${w.to('main').length} sent`);
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(w.to('main')).toHaveLength(0);
    talk.open();
    await w.until(() => w.to('main').length > 0, 'the opening');
    expect(seen).toEqual(['0 sent']);
    expect(w.to('main')[0]!.text).toContain('start with the README');
  }, LONG);

  it('clears the worker\'s conversation: it is told the whole job again', async () => {
    const w = await World.started(DOCS);
    const held = gate();
    w.acts.worker = (_t, n) => (n === 1 ? held.wait : void w.commit(w.copy('work'), DOCS(1), 'job 1'));
    await w.until(() => w.flat.turn?.role === 'worker' && w.flat.turn.sent, 'the worker at work');
    w.stops.get(w.key('worker'))!();
    w.clears('worker');
    await w.until(() => w.landed(1), 'the job in');
    expect(w.to('worker')[1]!.text).toBe(w.to('worker')[0]!.text);
    expect(w.it.pause).toBeUndefined();
  }, LONG);

  it('clears it when it was sent back: it is told the job and what was wrong with it', async () => {
    const w = await World.started(DOCS);
    const { worker, reviewer } = w.acts;
    w.acts.reviewer = async (t, n) => {
      if (n > 1) return reviewer(t, n);
      await w.handIn('reviewer', ['verdict', 'redo'], 'the title is missing');
    };
    const held = gate();
    w.acts.worker = (t, n) => (n === 2 ? held.wait : worker(t, n));
    await w.until(() => w.to('worker').length === 2, 'the job sent back');
    w.stops.get(w.key('worker'))!();
    w.clears('worker');
    held.open();
    await w.until(() => w.to('worker').length === 3, 'the worker told again');
    expect(w.to('worker')[2]!.text).toContain('README says what it does');
    expect(w.to('worker')[2]!.text).toContain('the title is missing');
  }, LONG);

  it('clears the main agent\'s: the round is opened again, or it is told what is under way', async () => {
    const w = await World.started(DOCS);
    let none = true;
    const act = w.acts.main;
    w.acts.main = (t, n) => (none ? undefined : act(t, n));
    await w.until(() => w.flat.turn?.role === 'main' && w.flat.turn.sent && w.running.size === 0, 'the opening');
    w.clears('main');
    none = false;
    const held = gate();
    w.acts.worker = async () => {
      await held.wait;
      w.commit(w.copy('work'), DOCS(1), 'job 1');
    };
    await w.until(() => w.flat.phase === 'work' && w.flat.turn?.sent === true, 'the worker at work');
    expect(w.to('main').map((s) => s.header)).toEqual([expect.stringContaining('round 1'), expect.stringContaining('round 1')]);
    w.clears('main');
    await w.until(() => w.to('main').length === 3, 'the main agent told');
    expect(w.to('main')[2]!.text).toContain('is under way');
    held.open();
    await w.until(() => w.landed(1), 'the job in');
  }, LONG);

  it('is asked by the page for a clearing, which has the status page written first; so does a long conversation', async () => {
    const w = await World.started(DOCS);
    w.context = { used: 70, size: 100 };
    await w.until(() => w.to('main').some((s) => s.header.includes('status page')), 'the page asked for');
    w.context = { used: 10, size: 100 };
    await w.until(() => w.landed(1), 'the job in');
    expect(w.renewed.filter((r) => r.role === 'main').length).toBeGreaterThan(1);
  }, LONG);
});

describe('the copies', () => {
  /** A job on the shelf, the main agent resting, and the project's check in the test's hands. */
  async function shelved(jobs = 1): Promise<{ w: World; runs: string[]; hold: () => () => void }> {
    const w = await World.started(CODE, { settings: { checks: ['check'] } });
    const runs: string[] = [];
    let held: Promise<void> | undefined;
    w.command = async (command, signal) => {
      if (command !== 'check') return 0;
      runs.push(`start, main ${w.running.has(w.key('main')) ? 'busy' : 'idle'}`);
      if (held) await Promise.race([held, new Promise<void>((r) => signal.addEventListener('abort', () => r()))]);
      runs.push(signal.aborted ? 'aborted' : 'end');
      return 0;
    };
    const act = w.acts.main;
    w.acts.main = async (t, n) => {
      if (w.flat.phase !== 'choose' || w.it.items < jobs) return act(t, n);
      w.page(`p${w.sent.length}\n`);
      await w.handIn('main', ['none'], 'nothing more');
    };
    await w.until(() => w.flat.phase === 'rest' && w.flat.shelf.length === jobs && w.it.rest?.why === 'none', 'the rest');
    runs.length = 0;
    return { w, runs, hold: () => { const g = gate(); held = g.wait; return () => { held = undefined; g.open(); }; } };
  }

  it('are used by one at a time: the opening waits for a job being landed, and the next one for the agent reading them', async () => {
    const { w, runs, hold } = await shelved(2);
    const release = hold();
    const openings = w.to('main').length;
    await w.op({ op: 'accept', items: [1, 2] });
    await w.until(() => runs.length === 1, 'the landing\'s check');
    await w.op({ op: 'go' });
    await w.pass(5_000);
    expect(w.flat.turn).toMatchObject({ role: 'main', kind: 'opening', sent: false });
    expect(w.to('main')).toHaveLength(openings);
    const reading = gate();
    w.acts.main = () => reading.wait;
    release();
    await w.until(() => w.to('main').length > openings, 'the opening');
    await new Promise((r) => setTimeout(r, 300));
    expect(w.landed(1)).toBe(true);
    expect(w.landed(2)).toBe(false);
    expect(runs).toEqual(['start, main idle', 'end']);
    w.acts.main = () => void w.page('done\n');
    reading.open();
    await w.until(() => w.landed(2), 'the second one in');
    expect(runs.every((r) => !r.includes('busy'))).toBe(true);
  }, LONG);

  it('are let go of when the job is called off in the middle of its checks, and nothing of it goes in', async () => {
    const w = await World.started(DOCS, { settings: { checks: ['check'] } });
    const runs: string[] = [];
    w.command = async (_c, signal) => {
      runs.push('start');
      await new Promise<void>((r) => signal.addEventListener('abort', () => r()));
      runs.push('aborted');
      return 1;
    };
    await w.until(() => runs.length === 1, 'the check');
    await w.op({ op: 'skip', reason: 'not this one' });
    await w.until(() => runs.length === 2, 'the check to be stopped');
    w.command = async () => 0;
    await w.until(() => w.it.round.n === 2 && w.landed(2), 'the next job in');
    expect(w.log()).toEqual(['Merge: job 2', 'job 2', 'first']);
    expect(w.panel.records(w.id).records.find((r) => r.key === '1')).toMatchObject({ outcome: 'skipped' });
  }, LONG);

  it('are made anew under an agent that is told so: its process is ended, the directory it works in is another', async () => {
    const w = await World.started(CODE, { settings: { checks: ['true'] } });
    const { reviewer } = w.acts;
    w.acts.reviewer = async (t, n) => {
      await reviewer(t, n);
      if (n === 1) fs.appendFileSync(path.join(w.copy('main'), '.git', 'config'), '[\n');
      w.killed.length = 0;
    };
    await w.until(() => w.flat.shelf.length > 0, 'the job done all the same');
    expect(w.killed).toContain(w.key('main'));
  }, LONG);

  it('finish a merge that is under way when the person pauses, and begin nothing after it', async () => {
    const w = await World.started(DOCS, { settings: { checks: ['check'] } });
    const held = gate();
    let checking = false;
    w.command = async () => {
      checking = true;
      await held.wait;
      return 0;
    };
    await w.until(() => checking, 'the check');
    await w.op({ op: 'pause' });
    held.open();
    await w.until(() => w.landed(1), 'the job in');
    const sent = w.sent.length;
    await w.pass(60 * 60_000);
    expect(w.sent).toHaveLength(sent);
    await w.op({ op: 'resume' });
    await w.until(() => w.landed(2), 'the next one');
  }, LONG);

  it('put no message out for one that was paused while it was being got ready', async () => {
    const w = await World.started(DOCS, { settings: { setup: 'install' } });
    const held = gate();
    let installing = false;
    w.command = async () => {
      installing = true;
      await held.wait;
      return 0;
    };
    await w.until(() => installing, 'the opening being prepared');
    await w.op({ op: 'pause' });
    held.open();
    await w.pass(10 * 60_000);
    expect(w.sent).toEqual([]);
    await w.op({ op: 'resume' });
    await w.until(() => w.landed(1), 'the job in');
  }, LONG);
});

describe('a restart', () => {
  /** The gateway is taken away as the loop gets there; what its agents had begun is let end. */
  async function cutIn(w: World, phase: Phase): Promise<void> {
    let cut = false;
    const dispatch = w.service.dispatch.bind(w.service);
    vi.spyOn(w.service, 'dispatch').mockImplementation((id, ev) => {
      if (cut) return undefined;
      const r = dispatch(id, ev);
      if (r && phaseOf(r) === phase) {
        cut = true;
        w.service.hold();
      }
      return r;
    });
    await w.until(() => cut, `the phase ${phase}`);
    await Promise.all(w.running.values());
    await new Promise((r) => setTimeout(r, 50));
  }

  it.each(['prepare', 'work', 'check', 'merge', 'wrap', 'rest'] as const)('in %s goes on from there, and does nothing twice', async (phase) => {
    const w = await World.started(DOCS);
    await cutIn(w, phase);
    w.boot();
    await w.until(() => w.landed(1) && w.it.round.n === 2, 'the job to land and the round to end');
    expect(w.log().filter((l) => l.endsWith('job 1'))).toEqual(['Merge: job 1', 'job 1']);
  }, LONG);

  it.each(['choose', 'prepare', 'work', 'check', 'merge', 'wrap', 'rest'] as const)('onto the version after, in %s, goes on from there as well', async (phase) => {
    const w = await World.started(DOCS);
    await cutIn(w, phase);
    const file = path.join(w.root, 'config', 'iterate', `${w.id}.json`);
    const before = JSON.stringify(asVersion2(w.it));
    fs.writeFileSync(file, before);
    w.boot();
    expect(fs.readFileSync(`${file}.v2`, 'utf8')).toBe(before);
    await w.until(() => w.landed(1) && w.it.round.n === 2, 'the job to land and the round to end');
    expect(w.log().filter((l) => l.endsWith('job 1'))).toEqual(['Merge: job 1', 'job 1']);
  }, LONG);

  it('right after the push finds the job in, though nobody wrote that down', async () => {
    const w = await World.started(DOCS);
    let cut = false;
    const dispatch = w.service.dispatch.bind(w.service);
    vi.spyOn(w.service, 'dispatch').mockImplementation((id, ev) => {
      if (ev.type === 'merged') {
        cut = true;
        w.service.hold();
      }
      return cut ? undefined : dispatch(id, ev);
    });
    await w.until(() => cut, 'the push');
    expect(w.log()[0]).toBe('Merge: job 1');
    expect(w.flat.phase).toBe('merge');
    w.boot();
    await w.until(() => w.landed(1), 'the job on record');
    expect(w.it.status).toBe('running');
    expect(w.log()).toEqual(['Merge: job 1', 'job 1', 'first']);
  }, LONG);

  it('in the middle of a turn waits for one that goes on, and takes one that is gone by what it handed in', async () => {
    const w = await World.started(CODE);
    const held = gate();
    w.acts.worker = async () => {
      await held.wait;
      w.commit(w.copy('work'), CODE(1), 'job 1');
    };
    await w.until(() => w.flat.turn?.role === 'worker' && w.flat.turn.sent, 'the worker at work');
    // Taken back by the next process, still running.
    w.boot();
    await w.pass(4_000);
    expect(w.flat.turn).toMatchObject({ role: 'worker', sent: true });
    const check = gate();
    w.acts.reviewer = async () => {
      w.evidence();
      await w.handIn('reviewer', ['verdict', 'pass'], 'fine');
      await check.wait;
    };
    held.open();
    await w.until(() => w.flat.item?.verdict !== undefined, 'the verdict');
    // Gone with the process: no hook, no outcome, but the verdict is on record.
    w.cut();
    w.stops.get(w.key('reviewer'))!();
    await Promise.all(w.running.values());
    w.boot();
    await w.until(() => w.flat.shelf.length === 1, 'the job on the shelf');
    expect(w.to('worker')).toHaveLength(1);
    expect(w.to('reviewer')).toHaveLength(1);
  }, LONG);

  it('that is being waited for takes in what ends, and starts nothing', async () => {
    const w = await World.started(CODE);
    const held = gate();
    w.acts.worker = async () => {
      await held.wait;
      w.commit(w.copy('work'), CODE(1), 'job 1');
    };
    await w.until(() => w.flat.turn?.role === 'worker' && w.flat.turn.sent, 'the worker at work');
    w.service.hold();
    held.open();
    await w.until(() => w.flat.phase === 'check', 'the commit taken in');
    await w.pass(10 * 60_000);
    expect(w.to('reviewer')).toHaveLength(0);
    w.boot();
    await w.until(() => w.flat.shelf.length === 1, 'the job on the shelf');
  }, LONG);
});

describe('what it depends on', () => {
  it('waits for a machine that is away, without counting it as trouble or giving anything up', async () => {
    const w = await World.started(DOCS, { host: true });
    const held = gate();
    w.acts.worker = async () => {
      await held.wait;
      w.commit(w.copy('work'), DOCS(1), 'job 1');
    };
    await w.until(() => w.flat.turn?.role === 'worker' && w.flat.turn.sent, 'the worker at work');
    w.offline = true;
    held.open();
    await w.pass(3 * 60 * 60_000);
    expect(w.flat).toMatchObject({ status: 'running', phase: 'work', fails: 0, troubles: 0 });
    expect(w.panel.list().rows[0]!.wait?.why).toBe('machine');
    // Eight hours of it must not pile up timers.
    expect((w as unknown as { timers: unknown[] }).timers.length).toBeLessThan(5);
    expect(await w.panel.op(w.id, { op: 'delete', waiting: [] })).toMatchObject({ ok: false });
    w.offline = false;
    await w.until(() => w.landed(1), 'the job in');
  }, LONG);

  it('does not hold it against a job that the machine did not answer at the end of a turn', async () => {
    const w = await World.started(DOCS, { host: true });
    const copies = w.service.copiesOf(w.it);
    const read = vi.spyOn(copies, 'work');
    for (let i = 0; i < 3; i++) read.mockRejectedValueOnce(new Error('the connection to "myhost" was lost'));
    await w.until(() => read.mock.calls.length > 3, 'the copy read at last');
    expect(w.flat).toMatchObject({ fails: 0, troubles: 0 });
    await w.until(() => w.landed(1), 'the job in');
    expect(w.to('worker')).toHaveLength(1);
  }, LONG);

  it('pauses when the project\'s machine is gone from the configuration: that one does not come back by itself', async () => {
    const w = await World.started(DOCS, { host: true });
    const held = gate();
    w.acts.reviewer = () => held.wait;
    await w.until(() => w.flat.turn?.role === 'reviewer' && w.flat.turn.sent, 'a check');
    vi.spyOn(w.service.deps, 'machine').mockReturnValue(undefined);
    // Its turn ends with nothing there to read what it left.
    held.open();
    await w.until(() => w.it.status === 'paused', 'the pause');
    expect(w.it.pause).toMatchObject({ why: 'agent', note: expect.stringContaining('myhost') });
    expect(await w.panel.op(w.id, { op: 'delete', waiting: [] })).toEqual({ ok: true, deleted: true });
    expect([w.topics.size, w.panel.list().rows.length]).toEqual([0, 0]);
  }, LONG);

  it('tries an accepted job again when the remote is away, and gives it back after a while', async () => {
    const w = await World.started(CODE);
    await w.until(() => w.flat.shelf.length === 1, 'a job on the shelf');
    await w.op({ op: 'pause' });
    await Promise.all(w.running.values());
    fs.renameSync(w.bare, `${w.bare}.away`);
    await w.op({ op: 'accept', items: [1] });
    await w.pass(2 * 60_000);
    expect(w.flat.shelf[0]).toMatchObject({ shelf: 'accepted' });
    fs.renameSync(`${w.bare}.away`, w.bare);
    await w.until(() => w.landed(1), 'it in after all');

    await w.op({ op: 'resume' });
    await w.until(() => w.flat.shelf.length === 1, 'another one');
    await w.op({ op: 'pause' });
    fs.renameSync(w.bare, `${w.bare}.away`);
    await w.op({ op: 'accept', items: [2] });
    await w.until(() => w.flat.shelf[0]!.shelf === 'blocked', 'it given back');
    expect(w.flat.shelf[0]!.note).toContain('could not be merged');
  }, LONG);

  it('pauses when a role\'s agent is gone from the configuration, and goes on once it is back', async () => {
    const w = await World.started(DOCS);
    await w.until(() => w.flat.phase === 'check', 'a check');
    const { agents } = w.config;
    w.config.agents = agents.filter((a) => a.id !== 'alpha');
    await w.until(() => w.it.status === 'paused', 'the pause');
    expect(w.it.pause).toMatchObject({ why: 'agent', note: expect.stringContaining('alpha') });
    expect((await w.panel.detail(w.id))!.roles.reviewer).toMatchObject({ problem: expect.stringContaining('alpha') });
    w.config.agents = agents;
    await w.op({ op: 'resume' });
    await w.until(() => w.landed(1), 'the job in');
  }, LONG);

  it('gives up a draft nobody can write, and says so', async () => {
    const w = new World();
    await w.create({ direction: '' });
    w.config.agents = w.config.agents.filter((a) => a.id !== 'alpha');
    await w.until(() => w.flat.turn === undefined, 'the draft given up');
    expect(w.posts.at(-1)).toMatch(/could not be drafted[\s\S]*alpha/);
    expect(w.sent).toEqual([]);
  }, LONG);

  it('opens the topics it needs again when the main one was deleted, and leaves none of the old ones', async () => {
    const w = await World.started(CODE);
    await w.until(() => w.flat.shelf.length === 1 && w.flat.phase === 'check', 'one done and one under check');
    w.remove(w.it.topics.main!.thread!);
    await w.until(() => w.it.status === 'paused', 'the pause');
    expect(w.it.pause?.why).toBe('topic');
    expect(w.topics.size).toBeGreaterThan(2);
    w.cards.clear();
    await w.op({ op: 'resume' });
    await w.until(() => w.flat.shelf.length === 2, 'the job done');
    await w.until(() => w.topics.size === 3, 'the old ones gone');
    // The one that waits is still to be taken, and read about in the history.
    expect(w.tree).toEqual(['Iteration · app', '  Job 2: Say what the app is', '    Check of job 2']);
    expect((await w.panel.detail(w.id))!.shelf.map((i) => [i.n, Object.keys(i.topics ?? {})])).toEqual([[1, ['worker', 'reviewer']], [2, ['worker', 'reviewer']]]);
    // Their cards went with it, and are in the new one.
    expect([w.card(1), w.card(2)]).toEqual([expect.stringContaining('Waiting for you'), expect.stringContaining('Waiting for you')]);
  }, LONG);

  it('keeps going after the setup command was emptied on the page, and loads again', async () => {
    const w = await World.started(DOCS, { settings: { setup: 'true' } });
    expect(await w.panel.edit(w.id, { settings: { setup: '', checks: ['', 'true'] } })).toMatchObject({ ok: true, detail: { settings: { checks: ['true'] } } });
    w.boot();
    await w.until(() => w.landed(1), 'the job in');
  }, LONG);
});

describe('what only the page may do', () => {
  it('an agent can hand in only what is due from it, and start, accept or delete nothing', async () => {
    const w = new World();
    await w.create();
    await w.staffed();
    await expect(w.handIn('worker', ['next'], JOB)).rejects.toThrow(/committing it with git/);
    await expect(w.handIn('main', ['verdict', 'pass'], 'x')).rejects.toThrow(/checking/);
    await expect(w.handIn('main', ['start'], 'x')).rejects.toThrow(/not "start"/);
    await expect(w.service.handle('web#main#elsewhere' as ConversationId, { kind: 'iterate-hand-in', words: ['none'], text: 'x' }, false)).rejects.toThrow(/not one of/);
    await expect(w.service.handle(undefined, { kind: 'iterate-list' }, true)).rejects.toThrow();
    expect(w.it.status).toBe('draft');
    expect(w.sent).toEqual([]);
  });

  it('knows its topics by their address, and since when each agent is on what it is on', async () => {
    const w = await World.started(CODE);
    const at = (role: Role): unknown => w.service.at('web', { channel: 'main', thread: w.key(role).split('#').at(-1)! });
    expect(w.service.at('web', { channel: 'main', thread: 'elsewhere' })).toBeUndefined();
    await w.until(() => w.flat.phase === 'choose' && w.flat.turn?.sent === true, 'the main agent asked');
    // Nothing is wanted of the other two yet: there is no topic of theirs.
    expect(w.topics.size).toBe(1);
    await w.until(() => w.flat.phase === 'work' && w.flat.turn?.sent === true, 'the worker at work');
    expect(at('worker')).toEqual({ key: w.key('worker'), since: w.flat.item!.startedAt });
    expect(at('main')).toEqual({ key: w.key('main'), since: w.it.round.at });
  }, LONG);

  it('offers a form the agents that are not private, with what a new topic says of each, by machine', () => {
    const w = new World();
    w.config.agents.push({ ...w.config.agents[0]!, id: 'mine', private: true });
    const form = w.panel.form();
    expect(form.agents).toEqual([{ id: 'alpha' }, { id: 'beta' }, { id: 'elsewhere', host: 'other' }]);
    expect(form.groups).toEqual([
      { name: 'this machine', agents: [{ id: 'alpha', harness: 'claude', kind: 'Claude Code' }, { id: 'beta', harness: 'codex', kind: 'Codex' }] },
      { name: 'other', agents: [{ id: 'elsewhere', harness: 'claude', kind: 'Claude Code' }] },
    ]);
  });

  it('refuses an agent on another machine, a second iteration on the project, and an outdated page', async () => {
    const w = new World();
    expect(await w.panel.create({ dir: w.dir, roles: { worker: { follow: false, agent: 'elsewhere' } } })).toMatchObject({ ok: false, error: expect.stringContaining('not on the machine') });
    // Two requests at once: the slower one finds the project taken.
    const both = await Promise.all([w.panel.create({ dir: w.dir }), w.panel.create({ dir: path.join(w.dir, 'src') })]);
    expect(both.map((r) => r.ok).sort()).toEqual([false, true]);
    expect(w.panel.list().rows).toHaveLength(1);
    expect(await w.panel.create({ dir: path.join(w.dir, 'src') })).toMatchObject({ ok: false, error: expect.stringContaining('already works') });
    expect(await w.panel.op(w.id, { op: 'direction', text: 'x', version: 0 })).toMatchObject({ ok: false, conflict: true });
    // Before anything was ever sent there is no directory for it yet.
    expect(await w.panel.writePage(w.id, 'first', { missing: true })).toMatchObject({ ok: true, page: { text: 'first' } });
    w.page('by the agent\n');
    expect(await w.panel.writePage(w.id, 'mine', { missing: true })).toMatchObject({ ok: false, conflict: true });
    const page = (await w.panel.detail(w.id))!.page;
    expect(page).toMatchObject({ ok: true, text: 'by the agent\n' });
    if (page.ok) expect(await w.panel.writePage(w.id, 'mine', { mtimeMs: page.mtimeMs, size: page.size, sha256: page.sha256 })).toMatchObject({ ok: true, page: { text: 'mine' } });
  });

  it('leaves nothing of one whose topic could not be opened', async () => {
    const w = new World();
    const { platforms } = w.service.deps;
    const adapter = platforms.get('web')!;
    const open = adapter.createThread.bind(adapter);
    let n = 0;
    adapter.createThread = (async (...a: Parameters<typeof open>) => (++n === 1 ? Promise.reject(new Error('no room')) : open(...a))) as typeof open;
    expect(await w.panel.create({ dir: w.dir, direction: 'x' })).toMatchObject({ ok: false, error: 'no room' });
    expect(w.topics.size).toBe(0);
    expect(w.panel.list().rows).toEqual([]);
    expect(fs.readdirSync(path.join(w.root, 'config', 'iterate'))).toEqual([]);
  });

  it('pauses when somebody went around the program, and leaves nothing behind once deleted', async () => {
    const w = await World.started(CODE);
    w.acts.worker = () => {
      w.commit(w.copy('work'), { 'src/b.ts': 'x\n' }, 'pushed by hand');
      git(w.copy('work'), 'push', '-q', w.bare, 'HEAD:main');
    };
    await w.until(() => w.it.status === 'paused', 'the pause');
    expect(w.it.pause).toMatchObject({ why: 'foreign', note: expect.stringContaining('pushed by hand') });
    expect(w.posts.at(-1)).toContain('paused');
    const { home, id } = w.it;
    const waiting = w.flat.shelf.map((i) => i.n);
    // The page's turn changes keep a repository of every directory an agent works in.
    const kept = path.join(w.root, '.fleetherd', 'snapshots', 'somebody-elses');
    const ofCopies = (['main', 'work'] as const).map((n) => snapshotDirOf(w.root, fs.realpathSync(w.copy(n))));
    for (const dir of [kept, ...ofCopies]) fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    expect(await w.panel.op(id, { op: 'delete', waiting: [99] })).toMatchObject({ ok: false, conflict: true });
    expect(await w.panel.op(id, { op: 'delete', waiting })).toEqual({ ok: true, deleted: true });
    expect(fs.existsSync(home)).toBe(false);
    expect([kept, ...ofCopies].filter((dir) => fs.existsSync(dir))).toEqual([kept]);
    expect(w.topics.size).toBe(0);
    expect(git(w.dir, 'for-each-ref', 'refs/iterate')).toBe('');
    expect(w.panel.list().rows).toEqual([]);
    expect(fs.readdirSync(path.join(w.root, 'config', 'iterate'))).toEqual([]);
  }, LONG);

  it('deletes one whose files cannot all be deleted, or whose project is gone, and says what is still there', async () => {
    let root = true;
    try {
      execFileSync('sudo', ['-n', 'true'], { stdio: 'ignore' });
    } catch {
      root = false;
    }
    const w = await World.started(CODE);
    await w.until(() => w.flat.shelf.length > 0, 'a finished job');
    const { home, id } = w.it;
    w.service.hold();
    try {
      if (root) execFileSync('sudo', ['-n', 'sh', '-c', 'mkdir data && echo x > data/x'], { cwd: w.copy('check') });
      fs.rmSync(w.dir, { recursive: true });
      const left = root ? { left: expect.stringContaining(path.join(home, 'check/data/x')) } : {};
      expect(await w.panel.op(id, { op: 'delete', waiting: w.flat.shelf.map((i) => i.n) })).toEqual({ ok: true, deleted: true, ...left });
      expect(w.panel.list().rows).toEqual([]);
      expect(w.topics.size).toBe(0);
      expect(fs.existsSync(home)).toBe(root);
    } finally {
      if (root) execFileSync('sudo', ['-n', 'rm', '-rf', home]);
    }
  }, LONG);

  it('deletes one in the middle of its checks, and nothing of it comes back', async () => {
    const w = await World.started(DOCS, { settings: { checks: ['check'] } });
    let checking = false;
    const main = w.copy('main');
    w.command = async (_c, signal) => {
      checking = true;
      // Told to stop, it still writes for a moment.
      await new Promise<void>((r) => signal.addEventListener('abort', () => setTimeout(r, 300)));
      fs.mkdirSync(path.join(main, 'cache'), { recursive: true });
      return 1;
    };
    await w.until(() => checking, 'the check');
    const { id, home } = w.it;
    expect(await w.panel.op(id, { op: 'delete', waiting: [] })).toEqual({ ok: true, deleted: true });
    await w.pass(10 * 60_000);
    expect([w.topics.size, fs.existsSync(home), w.panel.list().rows.length]).toEqual([0, false, 0]);
    expect(w.log()).toEqual(['first']);
  }, LONG);

  it('leaves no topic behind that was being opened while it was deleted', async () => {
    const w = await World.started(DOCS);
    await w.until(() => w.flat.phase === 'check', 'a check');
    const adapter = w.service.deps.platforms.get('web')!;
    const open = adapter.createThread.bind(adapter);
    const { it, flat } = w;
    adapter.createThread = async (...a) => {
      const t = await open(...a);
      w.service.forget(it);
      return t;
    };
    w.remove(flat.item!.topics!.worker!.thread!);
    await expect(w.service.topics.open(it, 'worker')).rejects.toThrow();
    expect(w.topics.size).toBe(0);
  }, LONG);

  it('drops the job on hand when the person does not want it, and says so to the main agent', async () => {
    const w = await World.started(CODE);
    const held = gate();
    w.acts.worker = () => held.wait;
    await w.until(() => w.flat.phase === 'work' && w.running.size > 0, 'the worker at work');
    const work = w.key('worker');
    await w.op({ op: 'skip', reason: 'not this week' });
    expect(w.stopped).toContain(work);
    await w.until(() => w.it.round.n === 2 && w.flat.turn?.sent === true, 'the next round');
    expect(w.it.status).toBe('running');
    expect(w.to('main').at(-1)!.text).toContain('not this week');
  }, LONG);

  it('ends with the turns stopped and the shelf kept: what is taken later still goes in, and it can go on', async () => {
    const w = await World.started(CODE);
    await w.until(() => w.flat.shelf.length === 1 && w.flat.phase === 'work' && w.flat.turn?.sent === true, 'one done and another begun');
    await w.op({ op: 'end' });
    const sent = w.sent.length;
    await w.pass(60 * 60_000);
    expect(w.sent).toHaveLength(sent);
    await w.op({ op: 'accept', items: [1] });
    await w.until(() => w.landed(1), 'the accepted one in');
    expect(w.it.status).toBe('ended');
    await w.op({ op: 'resume' });
    await w.until(() => w.it.items === 3, 'a new job');
  }, LONG);

  it('posts the day\'s results once, and lets go of the evidence of what was not taken after a month', async () => {
    const w = await World.started(CODE);
    await w.until(() => w.flat.shelf.length === 1, 'a job done');
    const evidence = path.join(w.service.deps.store.dirOf(w.id), 'evidence', '1');
    await w.op({ op: 'pause' });
    await w.pass(6 * 60 * 60_000);
    expect(w.posts.filter((p) => p.includes('Results'))).toEqual([expect.stringContaining('#1 Say what the app is')]);
    await w.op({ op: 'refuse', item: 1, reason: 'no' });
    expect(fs.existsSync(evidence)).toBe(true);
    w.now += 31 * 24 * 60 * 60_000;
    await w.pass(2 * 60_000);
    await expect.poll(() => fs.existsSync(evidence)).toBe(false);
  }, LONG);
});

describe('the topics of a job', () => {
  const state = (w: World, n: number, role: 'worker' | 'reviewer'): unknown => w.panel.markOf({ platform: 'web', channel: 'main', thread: w.placeOf(n, role)! } as never);
  const thread = (w: World, n: number, role: 'worker' | 'reviewer'): string => w.placeOf(n, role)!;

  it('are its own: opened as each agent is needed, gone on in when it comes back, and there while it waits for the person', async () => {
    const w = await World.started(CODE);
    let checks = 0;
    w.acts.reviewer = async () => {
      w.evidence();
      await w.handIn('reviewer', ['verdict', ++checks === 1 ? 'redo' : 'pass'], 'Reason: the button cannot be tapped. All else is fine.');
    };
    w.acts.worker = () => void w.commit(w.copy('work'), { 'src/new.ts': `${w.sent.length}\n` }, `job ${w.flat.item!.n}`);
    await w.until(() => w.flat.phase === 'work' && w.flat.turn?.sent === true, 'the worker at work');
    expect(w.tree).toEqual(['Iteration · app', '  Job 1: Say what the app is']);
    expect(w.panel.list().rows[0]!.topics).toEqual({ main: 't1', worker: 't2' });
    await w.until(() => w.flat.shelf.length === 1, 'the job done');
    // Sent back once, and nothing was opened for that.
    expect(w.tree).toEqual(['Iteration · app', '  Job 1: Say what the app is', '    Check of job 1']);
    expect(w.it.recent.at(-1)).toMatchObject({ key: '1', outcome: 'waiting', topics: { worker: 't2', reviewer: 't3' } });
    expect((await w.panel.detail(w.id))!.shelf[0]!.topics).toEqual({ worker: 't2', reviewer: 't3' });
    await w.until(() => w.it.items === 2 && w.flat.phase === 'check' && w.flat.turn?.sent === true, 'the second one under check');
    expect(w.tree).toEqual(['Iteration · app', '  Job 1: Say what the app is', '    Check of job 1', '  Job 2: Say what the app is', '    Check of job 2']);
    expect(state(w, 1, 'worker')).toEqual({ id: w.id, role: 'worker', job: 1, state: 'waiting' });
    expect(state(w, 2, 'reviewer')).toEqual({ id: w.id, role: 'reviewer', job: 2 });
    expect(w.panel.markOf({ platform: 'web', channel: 'main', thread: 't1' } as never)).toMatchObject({ role: 'main', row: { topics: { main: 't1', worker: 't4', reviewer: 't5' } } });
    expect(w.renewed.filter((r) => r.role !== 'main').map((r) => r.title)).toEqual(['Job 1: Say what the app is', 'Check of job 1', 'Check of job 1', 'Job 2: Say what the app is', 'Check of job 2']);
    expect(w.card(1)).toMatch(/^\*\*Job 1: \[Say what the app is\]\(\?t=t2\)\*\*\n- Work ✓ .*\n- \[Check\]\(\?t=t3\) ✗ sent back: the button cannot be tapped\n- Rework ✓ .*\n- \[Check again\]\(\?t=t3\) ✓ .*\n- \*\*Waiting for you to take it\*\*$/);
  }, LONG);

  it('are taken off the list once it is over, the check\'s first, and not while somebody has them open', async () => {
    const w = await World.started(CODE);
    await w.until(() => w.flat.shelf.length === 1 && w.flat.phase === 'work', 'one done and another begun');
    const [work, check] = [thread(w, 1, 'worker'), thread(w, 1, 'reviewer')];
    w.open.add(check);
    await w.op({ op: 'refuse', item: 1, reason: 'not like this' });
    await w.pass(3 * 60_000);
    // Without it the check's would be left at the top of the list.
    expect([w.topics.has(work), w.topics.has(check), w.topics.get(check)?.under]).toEqual([true, true, work]);
    expect(state(w, 1, 'worker')).toEqual({ id: w.id, role: 'worker', job: 1, state: 'over' });
    expect(w.service.topics.owns({ platform: 'web', channel: 'main', thread: work } as never)).toBe(false);
    // … and still is after a restart.
    w.boot();
    expect(state(w, 1, 'reviewer')).toEqual({ id: w.id, role: 'reviewer', job: 1, state: 'over' });
    expect(w.released).toEqual([]);
    w.open.clear();
    await w.pass(2 * 60_000);
    expect([w.topics.has(work), w.topics.has(check)]).toEqual([false, false]);
    expect(w.it.gone).toBeUndefined();
    expect(w.released.map((k) => k.split('#').at(-1))).toEqual([check, work]);
    expect(w.card(1)).toMatch(/You did not take it: not like this$/);
    // The log names them for as long as there is one.
    expect(w.panel.records(w.id).records.find((r) => r.key === '1')?.topics).toEqual({ worker: work, reviewer: check });
  }, LONG);

  it('take along what was opened under them, once that is done: left behind it would be nobody\'s sub-agent', async () => {
    const w = await World.started(DOCS);
    const held = gate();
    let sub = '' as ConversationId;
    w.acts.worker = () => {
      w.topics.set('sub', { name: 'a sub-agent', under: thread(w, 1, 'worker') });
      sub = 'web#main#sub' as ConversationId;
      w.bound.add(sub);
      w.turn(sub, () => held.wait);
      w.commit(w.copy('work'), DOCS(1), 'job 1');
    };
    await w.until(() => w.landed(1), 'the job in');
    await w.pass(3 * 60_000);
    expect(w.tree.slice(0, 3)).toEqual(['Iteration · app', '  Job 1: Say what the app is', '    a sub-agent']);
    held.open();
    await w.until(() => !w.topics.has('sub'), 'the sub-agent gone');
    expect(w.topics.has(w.it.recent.find((r) => r.key === '1')!.topics!.worker!)).toBe(false);
    expect(w.released).toContain(sub);
  }, LONG);

  it('have no agent once it is done, whatever is said or handed in there: the next job has the copies', async () => {
    const w = await World.started(CODE);
    await w.until(() => w.flat.shelf.length === 1 && w.flat.phase === 'choose' && w.flat.turn?.sent === true, 'a job done');
    const work = w.jobKey(1, 'worker');
    const check = w.jobKey(1, 'reviewer');
    expect([w.live.has(work), w.live.has(check)]).toEqual([false, false]);
    expect(w.service.overIn(work)).toBe('Nobody works on job 1 any more, so there is no agent here. The main agent is in [its topic](?t=t1).');
    expect(w.service.overIn(w.key('main'))).toBeUndefined();
    w.service.wroteInOver(work, { text: 'make it blue', attachments: ['shot.png'] });
    // Under what it answers: the page puts that into the topic only after this.
    expect(w.said).toEqual([]);
    await Promise.resolve();
    expect(w.said.at(-1)).toEqual({ thread: thread(w, 1, 'worker'), text: expect.stringMatching(/passed on to the main agent.*\[its topic\]\(\?t=t1\)/) });
    // A command says nothing anybody could go by.
    w.service.wroteInOver(work, { text: '', attachments: [] });
    await Promise.resolve();
    expect(w.said.at(-1)!.text).not.toContain('passed on');
    expect(w.it.words).toEqual([{ at: w.now, role: 'worker', text: 'make it blue\n[shot.png]', about: { kind: 'item', n: 1 } }]);
    await w.until(() => w.it.items === 2 && w.flat.phase === 'check' && w.flat.turn?.sent === true, 'the next one under check');
    // Not a part of that one, though it was said to its worker's predecessor.
    expect(w.flat.item!.added).toBeUndefined();
    // The first one's checker has no say in it, nor its worker a look at what is kept from it.
    await expect(w.service.handle(check, { kind: 'iterate-hand-in', words: ['verdict', 'pass'], text: 'fine' }, false)).rejects.toThrow('no check is running');
    await expect(w.service.handle(work, { kind: 'iterate-page' }, false)).rejects.toThrow('not shown to the agent doing the job');
    expect(w.flat.item!.verdict).toBeUndefined();
    expect(w.service.at('web', { channel: 'main', thread: thread(w, 1, 'reviewer') })).toEqual({ key: check, since: Infinity });
    await w.until(() => w.it.round.n === 3 && w.flat.turn?.sent === true, 'the next round');
    expect(w.to('main').at(-1)!.text).toContain('(said to the agent doing the job, in the topic of #1, on which nobody works any more) make it blue');
  }, LONG);

  it('stay the iteration\'s for as long as there is one, off the list and after a restart too', async () => {
    const w = await World.started(DOCS);
    await w.until(() => w.landed(1) && !w.it.gone, 'a job in, and its topics off the list');
    const old = w.jobKey(1, 'worker');
    expect(w.topics.has(old.split('#').at(-1)!)).toBe(false);
    w.boot();
    // What may put anything into one asks this (Delegation, cross-session, ScheduleService, the review).
    expect(w.service.roleOf(old)).toEqual({ id: w.id, role: 'worker', n: 1 });
    expect(w.service.overIn(old)).toContain('job 1');
    expect(w.service.at('web', { channel: 'main', thread: old.split('#').at(-1)! })).toEqual({ key: old, since: Infinity });
  }, LONG);

  it('let a turn the person began there finish, keep the copy for it, and leave no question open', async () => {
    const w = await World.started(CODE);
    const talk = gate();
    await w.until(() => w.flat.phase === 'check' && w.running.size > 0, 'a check');
    const work = w.key('worker');
    w.says('worker', 'why like this?', () => talk.wait.then(() => 'It was the shortest way.'));
    await w.until(() => w.it.items === 2 && w.flat.phase === 'prepare', 'the next one picked');
    await w.pass(60_000);
    // Its copy is made ready only when nobody is in there any more.
    expect([w.flat.phase, w.live.has(work), w.panel.list().rows[0]!.wait]).toEqual(['prepare', true, { why: 'busy', role: 'worker' }]);
    talk.open();
    await w.until(() => w.flat.phase === 'work' && w.flat.turn?.sent === true, 'the next one at work');
    expect(w.live.has(work)).toBe(false);
    const asks = gate();
    w.acts.reviewer = async () => {
      w.evidence();
      w.says('worker', 'may I?', () => asks.wait);
      w.asking.add(w.key('worker'));
      await w.handIn('reviewer', ['verdict', 'pass'], 'fine');
    };
    await w.until(() => w.it.items === 3 && w.flat.phase === 'work', 'the third one at work');
    expect(w.stopped).toContain(w.jobKey(2, 'worker'));
  }, LONG);

  it('keep no process of a turn that outlasted the job, however long it went on', async () => {
    const w = await World.started(CODE);
    const talk = gate();
    await w.until(() => w.flat.phase === 'check' && w.running.size > 0, 'a check');
    const work = w.key('worker');
    w.says('worker', 'why like this?', () => talk.wait.then(() => 'It was the shortest way.'));
    await w.until(() => w.flat.shelf.length === 1, 'the job done');
    // Nothing follows that would clear its copy.
    await w.op({ op: 'pause' });
    await w.pass(10 * 60_000);
    expect(w.live.has(work)).toBe(true);
    talk.open();
    await w.until(() => !w.live.has(work), 'its process ended');
  }, LONG);

  it('are gone back to when it collides after the person took it', async () => {
    const w = await World.started(() => ({ 'src/a.ts': 'theirs\n' }));
    await w.until(() => w.flat.shelf.length === 1, 'a job done');
    const [work, check] = [thread(w, 1, 'worker'), thread(w, 1, 'reviewer')];
    w.push({ 'src/a.ts': 'somebody else\'s\n' }, 'theirs');
    w.acts.worker = () => {
      const dir = w.copy('work');
      if (!w.flat.item?.rework) return void w.commit(dir, { 'src/z.ts': 'z\n' }, 'another');
      git(dir, 'merge', '-q', '-X', 'ours', '--no-edit', 'main');
    };
    await w.op({ op: 'accept', items: [1] });
    await w.until(() => w.flat.item?.rework !== undefined && w.flat.turn?.sent === true, 'the worker back at it');
    expect([w.key('worker'), w.service.overIn(w.key('worker'))]).toEqual([`web#main#${work}`, undefined]);
    expect(state(w, 1, 'worker')).toEqual({ id: w.id, role: 'worker', job: 1 });
    expect(w.to('worker').at(-1)!.text).toContain('What to do');
    await w.until(() => w.landed(1), 'it is in');
    expect(w.it.recent.find((r) => r.key === '1')!.topics).toEqual({ worker: work, reviewer: check });
  }, LONG);

  it('are opened again when the person deletes them in the middle of it, and never twice', async () => {
    const w = await World.started(CODE);
    let checks = 0;
    w.acts.reviewer = async () => {
      if (++checks === 1) w.remove(thread(w, 1, 'worker'));
      w.evidence();
      await w.handIn('reviewer', ['verdict', checks === 1 ? 'redo' : 'pass'], 'again');
    };
    w.acts.worker = () => void w.commit(w.copy('work'), { 'src/new.ts': `${w.sent.length}\n` }, 'job');
    await w.until(() => w.flat.shelf.length === 1, 'the job done');
    await w.until(() => w.topics.size === 3, 'what is left of the first two gone');
    expect(w.tree.slice(0, 3)).toEqual(['Iteration · app', '  Job 1: Say what the app is', '    Check of job 1']);
    // It knows nothing of the job any more, and is told all of it.
    expect(w.to('worker').at(1)!.text).toMatch(/# What to do[\s\S]*The check did not pass/);
  }, LONG);

  it('go together when the person deletes the one of a job that waits, which can still be taken', async () => {
    const w = await World.started(CODE);
    await w.until(() => w.flat.shelf.length === 1 && w.flat.phase === 'work', 'one done and another begun');
    const check = thread(w, 1, 'reviewer');
    w.remove(thread(w, 1, 'worker'));
    await w.pass(2 * 60_000);
    expect(w.topics.has(check)).toBe(false);
    await w.op({ op: 'accept', items: [1] });
    await w.until(() => w.landed(1), 'it is in');
  }, LONG);

  it('are not opened for a job that is called off meanwhile, nor left behind by one', async () => {
    const w = await World.started(CODE);
    const adapter = w.service.deps.platforms.get('web')!;
    const open = adapter.createThread.bind(adapter);
    adapter.createThread = async (...a) => {
      const t = await open(...a);
      if (w.flat.item?.n === 1) w.service.dispatch(w.id, { type: 'skip' });
      return t;
    };
    await w.until(() => w.it.items === 2 && w.flat.phase === 'work' && w.flat.turn?.sent === true, 'the next one at work');
    expect(w.to('worker')).toHaveLength(1);
    expect(w.tree).toEqual(['Iteration · app', '  Job 2: Say what the app is']);
    expect(w.card(1)).toMatch(/You called it off$/);
  }, LONG);

  it('are found again when the gateway went down before one was on record', async () => {
    const w = await World.started(CODE);
    const adapter = w.service.deps.platforms.get('web')!;
    const open = adapter.createThread.bind(adapter);
    let down = false;
    adapter.createThread = async (...a) => {
      const t = await open(...a);
      w.cut();
      down = true;
      // A process that is gone cleans nothing up.
      adapter.topics!.removeThread = () => false;
      return t;
    };
    await w.until(() => down, 'the topic opened');
    expect(w.topics.size).toBe(2);
    w.boot();
    await w.until(() => w.flat.shelf.length === 1, 'the job done');
    expect(w.tree.slice(0, 3)).toEqual(['Iteration · app', '  Job 1: Say what the app is', '    Check of job 1']);
    expect(w.it.recent.at(-1)!.topics!.worker).toBe('t2');
  }, LONG);

  it('and cards are the same ones after a restart in every phase', async () => {
    const w = await World.started(CODE);
    const phases = ['prepare', 'work', 'check', 'merge', 'wrap'] as const;
    for (const phase of phases) {
      await w.until(() => w.flat.phase === phase, phase);
      await w.until(() => w.running.size === 0 || phase === 'work' || phase === 'check', 'nothing in the way');
      w.cards.clear();
      w.boot();
      // Put out again under its name: the last ones before a crash may not have been kept.
      await w.until(() => w.card(1) !== '', `the card in ${phase}`);
    }
    await w.until(() => w.it.items === 2, 'the next one');
    expect(w.tree.filter((l) => l.includes('ob 1'))).toEqual(['  Job 1: Say what the app is', '    Check of job 1']);
    expect(w.card(1)).toContain('Waiting for you to take it');
  }, LONG);

  it('all go with the iteration', async () => {
    const w = await World.started(CODE);
    await w.until(() => w.flat.shelf.length === 2 && w.flat.phase === 'check' && w.flat.turn?.sent === true, 'two done and a third under check');
    w.open.add(thread(w, 1, 'reviewer'));
    await w.op({ op: 'refuse', item: 1, reason: 'no' });
    expect(w.topics.size).toBe(7);
    const { id } = w.it;
    const old = w.jobKey(2, 'worker');
    expect(await w.panel.op(id, { op: 'delete', waiting: [2] })).toEqual({ ok: true, deleted: true });
    expect(w.tree).toEqual([]);
    expect(w.service.roleOf(old)).toBeUndefined();
  }, LONG);

  it('are held against being pushed out of the list while it is under way or waits, and so is the main one', async () => {
    const w = await World.started(CODE);
    await w.until(() => w.flat.shelf.length === 1 && w.flat.phase === 'check' && w.flat.turn?.sent === true, 'one done and one under check');
    const owned = (): number => [...w.topics.keys()].filter((t) => w.service.topics.owns({ platform: 'web', channel: 'main', thread: t } as never)).length;
    expect(owned()).toBe(5);
    await w.op({ op: 'end' });
    // What waits can still be taken.
    expect(owned()).toBe(3);
    await w.op({ op: 'refuse', item: 1, reason: 'no' });
    expect(owned()).toBe(0);
  }, LONG);

  it('do not hide the agent\'s quota from the first look: a job with no topic yet waits for it like any other', async () => {
    const w = await World.started(CODE);
    const asked: string[] = [];
    w.quota = (key, agent) => {
      if (agent !== 'beta') return undefined;
      asked.push(key);
      return [{ name: 'week', remaining: 0.1, resetsAt: Date.UTC(2026, 0, 5, 9, 0) } as never];
    };
    await w.until(() => w.flat.phase === 'work', 'a job for the worker');
    expect(w.panel.list().rows[0]!.wait).toEqual({ why: 'quota', role: 'worker', until: Date.UTC(2026, 0, 5, 9, 0) });
    expect(w.topics.size).toBe(1);
    w.quota = (key, agent) => void (agent === 'beta' && asked.push(key));
    await w.until(() => w.flat.shelf.length === 1, 'a job done');
    asked.length = 0;
    await w.until(() => w.it.items === 2 && w.flat.phase === 'work' && w.flat.turn?.sent === true, 'the second one');
    // What its last conversation knows of the account and the model counts for the next.
    expect(asked[0]).toBe(w.jobKey(1, 'worker'));
  }, LONG);
});

describe('an iteration from before each job had topics of its own', () => {
  /** The state file as that version left it: two fixed topics, and nothing of the rest. */
  function asBefore(w: World): void {
    const file = path.join(w.root, 'config', 'iterate', `${w.id}.json`);
    const it: OlderIteration = { ...asVersion2(w.it), v: 1 };
    const places = it.item?.topics ?? {};
    for (const [role, name] of [['worker', 'Worker · app'], ['reviewer', 'Checker · app']] as const) {
      const thread = places[role]?.thread ?? `old-${role}`;
      w.topics.set(thread, { name, under: 't1' });
      w.bound.add(`web#main#${thread}`);
      it.topics[role] = { channel: 'main', thread };
    }
    delete it.gone;
    delete it.over;
    for (const i of [...it.shelf, ...(it.item ? [it.item] : [])]) {
      delete i.topics;
      delete i.steps;
    }
    for (const r of it.recent) delete r.topics;
    w.cards.clear();
    fs.writeFileSync(file, JSON.stringify(it));
  }

  it.each(['work', 'check'] as const)('goes on in them with the job in its %s phase, then lets them go', async (phase) => {
    const w = await World.started(CODE);
    const held = gate();
    const act = w.acts[phase === 'work' ? 'worker' : 'reviewer'];
    w.acts[phase === 'work' ? 'worker' : 'reviewer'] = (t, n) => held.wait.then(() => act(t, n));
    await w.until(() => w.flat.phase === phase && w.running.size > 0, phase);
    const key = w.key(phase === 'work' ? 'worker' : 'reviewer');
    asBefore(w);
    w.boot();
    expect(w.key(phase === 'work' ? 'worker' : 'reviewer')).toBe(key);
    expect(w.service.overIn(key)).toBeUndefined();
    held.open();
    await w.until(() => w.flat.shelf.length === 1, 'the job done');
    // The turn that was under way counts, and nothing was sent twice.
    expect(w.to('worker')).toHaveLength(1);
    expect(w.it.recent.at(-1)!.topics).toMatchObject({ worker: expect.any(String), reviewer: expect.any(String) });
    expect(w.card(1)).toMatch(/- Work ✓[\s\S]*- \[Check\]\(\?t=[^)]+\) ✓[\s\S]*Waiting for you/);
    await w.until(() => w.it.items === 2 && w.flat.phase === 'work' && w.flat.turn?.sent === true, 'the next one');
    expect(w.tree).toEqual(['Iteration · app', '  Job 2: Say what the app is']);
  }, LONG);

  it('takes them off the list at once between jobs, and leaves a job that waits as it is until it needs a worker', async () => {
    const w = await World.started(() => ({ 'src/a.ts': 'theirs\n' }));
    w.acts.main = async (_t, n) => {
      w.page(`p${n}\n`);
      if (w.flat.phase === 'choose' && w.it.items === 0) await w.handIn('main', ['next'], JOB);
      else if (w.flat.phase === 'choose') await w.handIn('main', ['none'], 'looked everywhere');
    };
    await w.until(() => w.flat.phase === 'rest' && w.it.rest?.why === 'none', 'a rest');
    for (const t of ['t2', 't3']) w.topics.delete(t);
    asBefore(w);
    w.open.add('old-reviewer');
    w.boot();
    const mark = (t: string): unknown => w.panel.markOf({ platform: 'web', channel: 'main', thread: t } as never);
    expect(mark('old-worker')).toEqual({ id: w.id, role: 'worker', state: 'over' });
    // Not one of a sub-agent's either, for whoever would put something into it.
    expect(w.service.roleOf('web#main#old-reviewer' as ConversationId)).toMatchObject({ role: 'reviewer' });
    w.service.wroteInOver('web#main#old-reviewer' as ConversationId, { text: 'hm', attachments: [] });
    await Promise.resolve();
    expect(w.said.at(-1)!.text).toContain('This topic is not used any more');
    w.open.clear();
    await w.pass(2 * 60_000);
    expect(w.tree).toEqual(['Iteration · app']);
    expect((await w.panel.detail(w.id))!.shelf[0]).not.toHaveProperty('topics');
    expect(w.cards.size).toBe(0);
    w.push({ 'src/a.ts': 'somebody else\'s\n' }, 'theirs');
    w.acts.worker = () => void git(w.copy('work'), 'merge', '-q', '-X', 'ours', '--no-edit', 'main');
    await w.op({ op: 'accept', items: [1] });
    await w.op({ op: 'go' });
    await w.until(() => w.flat.item?.n === 1 && w.flat.phase === 'check' && w.flat.turn?.sent === true, 'it is reworked');
    expect(w.tree).toEqual(['Iteration · app', '  Job 1: Say what the app is', '    Check of job 1']);
    await w.until(() => w.landed(1), 'it is in');
  }, LONG);
});

describe('a command the loop has no place for yet', () => {
  const LATER: Array<[words: string[], text: string]> = [
    [['next', '7'], JOB],
    [['next'], `${JOB}\ntouches: src/a.ts`],
    [['decline', '7'], 'mended'],
    [['decline'], 'The queue\nit works'],
    [['add'], 'show the length'],
    [['move', '7', 'first'], ''],
    [['pause'], ''],
  ];

  it('says so and changes nothing, and a wrong one is told what is wrong with it first', async () => {
    const w = await World.started(CODE);
    const answers: string[] = [];
    const states: string[] = [];
    const tried = (role: Role, words: string[], text: string): Promise<void> => w.handIn(role, words, text).then(() => void answers.push('taken'), (e: Error) => void answers.push(e.message));
    const mine = w.acts.main;
    w.acts.main = async (t, n) => {
      if (w.flat.phase === 'choose') {
        // On record that it was asked: what changes from here on is the commands' doing.
        while (!w.flat.turn?.sent) await new Promise((r) => setTimeout(r, 1));
        states.push(JSON.stringify(w.it));
        for (const [words, text] of LATER) await tried('main', words, text);
        await tried('main', ['unneeded'], 'mended');
        await tried('main', ['move', '7', 'up'], '');
        await w.run('main', { kind: 'iterate-jobs' }).catch((e: Error) => answers.push(e.message));
        states.push(JSON.stringify(w.it));
      }
      return mine(t, n);
    };
    const does = w.acts.worker;
    w.acts.worker = async (t, n) => {
      await tried('worker', ['unneeded'], 'mended');
      await tried('worker', ['add'], 'x');
      await w.run('worker', { kind: 'iterate-jobs' }).catch((e: Error) => answers.push(e.message));
      return does(t, n);
    };
    await w.until(() => w.flat.phase === 'check', 'the first job done');
    expect(answers).toEqual([
      ...['`iterate next 7`', '`touches:`', '`iterate decline`', '`iterate decline`', '`iterate add`', '`iterate move`', '`iterate pause`'].map((what) => `${what} cannot be used yet; nothing was changed`),
      'only the agent doing the job can say that nothing needs changing',
      expect.stringContaining('iterate move 12 before 7'),
      '`iterate jobs` cannot be used yet; nothing was changed',
      '`iterate unneeded` cannot be used yet; nothing was changed',
      expect.stringContaining('committing it with git'),
      expect.stringContaining('the list of jobs is not shown to the agent doing one'),
    ]);
    expect(states[1]).toBe(states[0]);
    expect(w.it).toMatchObject({ status: 'running', items: 1 });
  }, LONG);

  it('says so from a block too, in the reminder that follows', async () => {
    const w = await World.started(CODE);
    const mine = w.acts.main;
    w.acts.main = (t, n) => (n === 1 ? 'Not worth it.\n\n```\niterate decline 7\nmended\n```' : mine(t, n));
    await w.until(() => w.flat.phase === 'work', 'a job after the reminder');
    expect(w.to('main')).toHaveLength(2);
    expect(w.to('main')[1]!.header).toContain('reminder');
    expect(w.to('main')[1]!.text).toContain('`iterate decline` cannot be used yet; nothing was changed');
  }, LONG);
});
