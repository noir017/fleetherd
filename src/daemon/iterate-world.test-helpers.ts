import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, expect, vi } from 'vitest';
import { parseConfig, type Config } from '../config/schema.js';
import type { ConversationAddress } from '../core/conversation.js';
import type { Desk, Iteration } from '../core/iterate.js';
import type { OlderIteration } from '../core/iterate-older.js';
import { asVersion2 } from '../core/iterate.test-helpers.js';
import type { IpcAction, IterateAskedAction } from '../ipc/protocol.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { IteratePanel, IteratePanelDetail, IteratePanelOp } from '../platform/workbench.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import type { ConversationId, TurnOutcome } from '../types.js';
import { commandRunner } from './iterate-git.js';
import { turnFailureReason } from './agent.js';
import { buildIteratePanel } from './iterate-panel.js';
import { IterateService, type IterateDeps, type IterateRegistry } from './iterate-service.js';
import { IterateStore } from './iterate-store.js';
import { localWorkspace, type Workspace } from './workspace.js';

/**
 * What the `iterate-*.test.ts` that run the loop from end to end have in common: a real repository, three
 * scripted agents that commit, hand in and give verdicts as real ones do, a gateway that can be taken away in
 * the middle, and a person on the page.
 */

export function git(dir: string, ...args: string[]): string {
  const who = ['-c', 'user.name=Me', '-c', 'user.email=me@example.com', '-c', 'commit.gpgsign=false'];
  return execFileSync('git', ['-C', dir, ...who, ...args], { stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
}

export interface Sent {
  role: Desk;
  /** The iteration it is of. */
  id?: string;
  text: string;
  header: string;
  /** The job, for one of a job's two. */
  n?: number;
}
type Act = (turn: Sent, n: number) => Promise<string | void> | string | void;

const HOST = 'myhost';

const worlds: World[] = [];
/** Gates a test keeps shut: the clock does not wait for what is behind one. */
let shut = 0;
let makeDir: () => string;

/** In each file that has a `World`, outside its tests: the files of one worker share this module, and hooks belong to a file. */
export function useWorlds(): void {
  makeDir = useTempDirs('fleetherd-iterate-loop-');
  afterEach(() => {
    for (const w of worlds.splice(0)) w.service.stop();
    shut = 0;
  });
}

/** The conversations and topics as the service sees them; an agent's turn is a function of what it was sent. */
export class World {
  readonly root = makeDir();
  readonly dir = path.join(this.root, 'app');
  readonly bare = path.join(this.root, 'remote.git');
  readonly sent: Sent[] = [];
  readonly renewed: Array<{ role: Desk; agent: string; cwd: string; title: string; model?: string }> = [];
  readonly posts: string[] = [];
  /** The person's words as an agent got them. */
  readonly heard: string[] = [];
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
  readonly acts: Record<Desk, Act> = { main: () => {}, pick: () => {}, worker: () => {}, reviewer: () => {} };
  readonly outcomes = new Map<string, TurnOutcome>();
  readonly replies = new Map<string, { text: string; at: number }>();
  readonly sessions = new Set<string>();
  readonly running = new Map<string, Promise<void>>();
  readonly stops = new Map<string, () => void>();
  readonly stopped: string[] = [];
  readonly background = new Map<string, 'awaited' | 'left'>();
  /** Those that handed out work and are told of its end. */
  readonly subAgents = new Set<string>();
  readonly killed: string[] = [];
  readonly waking = new Set<string>();
  readonly asking = new Set<string>();
  quota?: IterateRegistry['quotaOf'];
  offline = false;
  hooks = true;
  /** Runs in place of the project's commands, when set. */
  command?: (command: string, signal: AbortSignal) => Promise<number>;
  /** Comes between a command of the gateway's and the next one of that step; `process` counts the gateways there have been. */
  between?: (argv: readonly string[], process: number) => Promise<void> | void;
  private processes = 0;
  now = Date.UTC(2026, 0, 5, 8, 0);
  service!: IterateService;
  panel!: IteratePanel;
  private seq = 0;
  private timers: Array<{ at: number; fn: () => void }> = [];
  readonly config: Config;

  constructor(private readonly o: { remote?: boolean; host?: boolean; bothHosts?: boolean } = {}) {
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

  /** A gateway process: what it kept in memory is gone, the files are not. `early`: what reaches it once its platforms are up, before the loop is. */
  boot(early?: () => void): void {
    this.service?.stop();
    this.timers = [];
    this.outcomes.clear();
    this.service = new IterateService(this.deps());
    this.panel = buildIteratePanel(this.service, 'web', (task) => (task === 'a1b2c3' ? 'The task' : undefined));
    // Whatever was saved so far loads again.
    expect(this.service.deps.store.problems).toEqual([]);
    this.service.clearAsked();
    early?.();
    this.service.start();
  }

  /** Until nothing goes on any more in the copies for a gateway there was before. */
  async through(service: IterateService): Promise<void> {
    const { locks } = service as unknown as { locks: Map<string, unknown> };
    while (locks.size > 0) await new Promise((r) => setTimeout(r, 1));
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
        const { role, id, n } = this.service.roleOf(k)!;
        const turn = { role, id, text, header, ...(n !== undefined && role !== 'pick' ? { n } : {}) };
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
          const reason = e.limit ? 'limit' : turnFailureReason(e);
          this.outcomes.set(k, { kind: 'failed', at: this.now, line: e.message, reason: reason === 'other' ? ('agent' as never) : reason });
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
  /** The same without the ones jobs were picked in, which come and go beside these. */
  get jobs(): string[] {
    return this.tree.filter((name) => !name.trim().startsWith('Picking'));
  }
  card(n: number): string {
    return this.cards.get(`iterate:${this.id}:${n}`) ?? '';
  }

  private deps(): IterateDeps {
    const process = ++this.processes;
    const ws = (root: string): Workspace => {
      const local = localWorkspace(root);
      return { ...local, run: async (argv, o) => local.run(argv, o).finally(() => this.between?.(argv, process)) };
    };
    const machine = { ws, home: async () => this.root };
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
      machine: (host) => (host === (this.o.host ? HOST : 'local') || (this.o.bothHosts && (host === 'local' || host === HOST)) ? machine : undefined),
      hostUp: () => !this.offline,
      replySince: (k, since) => {
        const r = this.replies.get(k);
        return r && r.at >= since ? r.text : undefined;
      },
      backgroundOf: ({ key }) => this.background.get(key),
      awaitsSubAgents: (key) => this.subAgents.has(key),
      tz: 'UTC',
      runner: (it) => (o) =>
        this.command
          ? this.command(o.command, o.signal).then((exitCode) => ({ exitCode, timedOut: false, aborted: o.signal.aborted, tail: `ran ${o.command}`, bytes: 0 }))
          : commandRunner(undefined, path.join(this.root, 'logs', it.id))(o),
    };
  }

  /** A turn, or something of the service's own, really is under way: the clock stands still for that. */
  private get working(): boolean {
    const inner = this.service as unknown as { pumps: Map<string, { running: boolean; doing: Set<number> }>; locks: Map<string, unknown> };
    return shut === 0 && (this.running.size > 0 || inner.locks.size > 0 || [...inner.pumps.values()].some((p) => p.running || p.doing.size > 0));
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

  /** Advance the fake clock by `ms` firing timers up to `to`, even while a turn is open. */
  async tick(ms: number): Promise<void> {
    const to = this.now + ms;
    for (;;) {
      await new Promise((r) => setTimeout(r, 1));
      const next = [...this.timers].sort((a, b) => a.at - b.at)[0];
      if (!next || next.at > to) break;
      this.fire(next);
    }
    this.now = to;
    await new Promise((r) => setTimeout(r, 5));
  }

  /** Simulate live output arriving from an in-flight turn. */
  emitOutput(k: ConversationId): void {
    (this.service as unknown as { output?(key: ConversationId): void }).output?.(k);
  }

  /** The state with the job under way and the shelf by name, and one phase and turn for whoever is at work (`asVersion2`). */
  get flat(): OlderIteration {
    return asVersion2(this.it);
  }
  get it(): Iteration {
    return this.service.deps.store.list()[0]!;
  }
  get id(): string {
    return this.it.id;
  }
  key(role: Desk): ConversationId {
    return this.service.keyOf(this.it, role)!;
  }
  /** The topic a job was done or checked in, wherever that job is by now. */
  placeOf(n: number, role: 'worker' | 'reviewer'): string | undefined {
    const item = this.it.entries.find((i) => i.n === n);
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
  copy(name: 'main' | 'merge' | 'work' | 'check'): string {
    return path.join(this.it.home, name);
  }
  /** The copy of a job's worker or reviewer, by the line that job is on. */
  copyFor(n: number, name: 'work' | 'check' = 'work'): string {
    const { line = 1 } = this.it.entries.find((e) => e.n === n)!;
    return path.join(this.it.home, line > 1 ? `${name}-${line}` : name);
  }
  /** A reviewer's verdict on one of several jobs, with something to show for it. */
  async judge(n: number, word: 'pass' | 'redo' | 'drop' = 'pass'): Promise<void> {
    const { checks } = this.it.entries.find((e) => e.n === n)!;
    fs.writeFileSync(path.join(this.it.home, 'evidence', `${n}-${checks}`, 'seen it.txt'), 'it works\n');
    await this.service.handle(this.jobKey(n, 'reviewer'), { kind: 'iterate-hand-in', words: ['verdict', word], text: 'looked at it' }, false);
  }
  /** `/stop` on a job's worker. */
  registryStop(n: number): void {
    this.stops.get(this.jobKey(n, 'worker'))?.();
  }
  /** A worker takes the project's latest commit in, with what is in its files by now for the outcome. */
  settles(dir: string, message: string): void {
    const files = git(dir, 'diff', '--name-only').split('\n').filter(Boolean).map((f) => [f, fs.readFileSync(path.join(dir, f))] as const);
    git(dir, 'checkout', '-q', '--', '.');
    git(dir, 'merge', '-q', '-s', 'ours', '--no-commit', 'main');
    for (const [f, text] of files) fs.writeFileSync(path.join(dir, f), text);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', message);
  }
  page(text: string): void {
    fs.writeFileSync(path.join(this.it.home, 'status.md'), text);
  }
  handIn(role: Desk, words: string[], text: string): Promise<{ text: string }> {
    return this.service.handle(this.key(role), { kind: 'iterate-hand-in', words, text }, false) as Promise<{ text: string }>;
  }
  get status(): string {
    return fs.readFileSync(path.join(this.it.home, 'status.md'), 'utf8');
  }
  /** `fleetherd iterate page|records|show` in one of its topics, or in a conversation that has nothing to do with it. */
  run(role: Desk | 'elsewhere', action: Exclude<Extract<IpcAction, { kind: `iterate-${string}` }>, IterateAskedAction>): Promise<{ text: string; refused?: true }> {
    const key = role === 'elsewhere' ? ('web#main#elsewhere' as ConversationId) : this.key(role);
    return this.service.handle(key, action, false) as Promise<{ text: string; refused?: true }>;
  }
  writes(text: string, role: Desk | 'elsewhere' = 'main'): Promise<{ text: string; refused?: true }> {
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
  /** The person writes in a topic; `reply` is what the agent does with it. What goes before their words is made as the turn runner has it made. */
  says(role: Desk, text: string, reply: () => ReturnType<Act> = () => 'ok'): void {
    const k = this.key(role);
    this.sessions.add(k);
    const before = this.service.introduce(k, text, 'person');
    this.heard.push(before?.prompt ?? text);
    before?.went();
    this.turn(k, reply);
    this.service.personWrote(k, { text, attachments: [] });
  }
  /** Another agent's message arrives in the main topic, as `sessions send` hands it over. */
  passes(text: string, reply: () => ReturnType<Act> = () => 'ok'): void {
    const k = this.key('main');
    this.sessions.add(k);
    const before = this.service.introduce(k, text, 'agent');
    this.heard.push(before?.prompt ?? text);
    before?.went();
    this.turn(k, reply);
  }
  /** `/clear` typed there. */
  clears(role: Desk): void {
    const k = this.key(role);
    this.sessions.delete(k);
    this.outcomes.delete(k);
    this.service.contextCleared(k);
  }
  to(role: Desk): Sent[] {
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

export const JOB = 'what: Say what the app is\nevidence: README.md:1 only names it\ndone: README says what it does\nverify: read it as a newcomer';
export const DOCS = (n: number): Record<string, string> => ({ 'README.md': `app, version ${n}\n` });
export const CODE = (n: number): Record<string, string> => ({ [`src/${n}.ts`]: 'x\n' });
export const LONG = 60_000;

/** One job and nothing beside it, so that the next is looked for in half an hour: jobs come one by one. */
export async function picksOne(w: World): Promise<void> {
  await w.handIn('pick', ['next'], JOB);
  await w.handIn('pick', ['none'], 'looked everywhere else');
}

/** Agents that do what they are asked, first time. */
export function willing(w: World, files: (n: number) => Record<string, string>): void {
  w.acts.pick = () => picksOne(w);
  w.acts.worker = () => void w.commit(w.copy('work'), files(w.flat.item!.n), `job ${w.flat.item!.n}`);
  w.acts.reviewer = async () => {
    w.evidence();
    await w.handIn('reviewer', ['verdict', 'pass'], 'it reads well');
  };
}

/** A promise and the way to settle it: something the test holds up. */
export function gate(): { wait: Promise<void>; open: () => void } {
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
