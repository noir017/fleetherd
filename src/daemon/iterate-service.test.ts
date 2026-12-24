import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseConfig, type Config } from '../config/schema.js';
import type { ConversationAddress } from '../core/conversation.js';
import { ITERATE, type Iteration, type Role } from '../core/iterate.js';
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
  readonly renewed: Array<{ role: Role; agent: string; cwd: string; model?: string }> = [];
  readonly posts: string[] = [];
  readonly topics = new Map<string, { name: string; under?: string }>();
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
      conversationAt: (_p, a) => (a.thread ? { key: `web#main#${a.thread}` as ConversationId } : undefined),
      hasSession: (k) => this.sessions.has(k),
      isAsking: () => false,
      isBusy: (k) => this.running.has(k),
      quotaOf: () => undefined,
      statusOf: () => (this.context ? ({ context: this.context } as never) : undefined),
      killConversation: (k) => {
        if (this.running.has(k)) throw new Error(`${k} was ended in the middle of a turn`);
        this.killed.push(k);
        return 'killed' as never;
      },
      renewTask: async (k, o) => {
        this.sessions.add(k);
        this.renewed.push({ role: this.service.roleOf(k)!.role, agent: o.agentId, cwd: o.cwd, ...(o.model ? { model: o.model } : {}) });
      },
      stopWithPending: (k) => {
        this.stopped.push(k);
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

  private deps(): IterateDeps {
    const machine = { ws: localWorkspace, home: async () => this.root };
    const adapter = {
      platform: 'web',
      platformType: 'webui',
      capabilities: { thread: true },
      sendMessage: async (_a: ConversationAddress, text: string) => void this.posts.push(text),
      createThread: async (_r: unknown, name: string, o?: { under?: ConversationAddress }) => {
        const thread = `t${++this.seq}`;
        this.topics.set(thread, { name, ...(o?.under?.thread ? { under: o.under.thread } : {}) });
        return { address: { channel: 'main', thread } };
      },
      topics: {
        hasThread: (a: ConversationAddress) => this.topics.has(a.thread ?? ''),
        removeThread: (a: ConversationAddress) => this.topics.delete(a.thread ?? ''),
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

  get it(): Iteration {
    return this.service.deps.store.list()[0]!;
  }
  get id(): string {
    return this.it.id;
  }
  key(role: Role): ConversationId {
    return this.service.keyOf(this.it, role)!;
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
    const { n, checks } = this.it.item!;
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
    if (w.it.phase === 'choose') await w.handIn('main', ['next'], JOB);
  };
  w.acts.worker = () => void w.commit(w.copy('work'), files(w.it.item!.n), `job ${w.it.item!.n}`);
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
    expect([...w.topics.values()].map((t) => t.under !== undefined)).toEqual([false, true, true]);
    willing(w, DOCS);
    await w.op({ op: 'start' });
    await w.until(() => w.it.round.n === 2 && w.it.item !== undefined, 'a second round with a job');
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
    expect(w.it.shelf.map((i) => i.n)).toEqual([1]);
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
    await w.until(() => w.it.shelf.length === 1, 'a job on the shelf');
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
      return w.it.phase === 'choose' ? `Found one.\n\n\`\`\`\n${JOB}\n\`\`\`` : 'noted';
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
      return w.it.phase === 'choose' ? `Found one.\n\n\`\`\`iterate next\n${JOB}\n\`\`\`` : 'noted';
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
      if (w.it.phase !== 'choose') return 'noted';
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
    await w.until(() => w.it.shelf.length === 1, 'the job on the shelf');
    expect(w.it.shelf[0]).toMatchObject({ shelf: 'blocked', note: expect.stringContaining('not committed') });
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
      const hand = w.it.phase !== 'choose' ? undefined : w.it.round.n === 1 ? PICKS : FINDS_NONE;
      if (how !== 'commands') return [`\`\`\`\niterate page\n${page}\n\`\`\``, hand?.reply ?? ''].filter(Boolean).join('\n\n');
      expect((await w.writes(page)).text).toMatch(/^saved, \d+ of at most 4000 characters$/);
      await hand?.run(w);
      return 'ok';
    };
    await w.until(() => w.it.rest?.why === 'none', 'a second round that found nothing');
    expect(w.it.phase).toBe('rest');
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
      if (w.it.phase === 'choose') await w.handIn('main', ['next'], JOB);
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
      if (w.it.phase === 'choose') return PICKS.reply;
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
      if (w.it.phase === 'choose') return void (await w.handIn('main', ['next'], JOB));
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
      await w.handIn('reviewer', ['verdict', w.it.item!.checks === 1 && w.it.item!.n === 2 ? 'redo' : 'pass'], `it reads well\nand line two of ${w.it.item!.n}`);
    };
    w.acts.worker = () => void w.commit(w.copy('work'), w.it.item!.n === 1 ? CODE(1) : { 'README.md': `${w.sent.length}\n` }, `job ${w.it.item!.n}`);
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

describe('when a turn is over', () => {
  it('is not taken from a hook that comes while the agent is still at it', async () => {
    const w = await World.started(CODE);
    const k = (): ConversationId => w.key('worker');
    w.acts.worker = () => {
      // It ends its turn with a build still going, which will wake it.
      w.background.set(k(), 'left');
      return 'the build is running';
    };
    await w.until(() => w.it.turn?.role === 'worker' && w.it.turn.sent && w.running.size === 0, 'the worker\'s turn');
    await w.pass(5 * 60_000);
    expect(w.it).toMatchObject({ phase: 'work', turn: { kind: 'opening', nudges: 0 } });
    // Woken: it puts output out with no turn running, and commits.
    w.background.delete(k());
    w.waking.add(k());
    w.service.changed(k());
    await w.pass(60_000);
    expect(w.it.turn).toMatchObject({ kind: 'opening', nudges: 0 });
    w.commit(w.copy('work'), CODE(1), 'job 1');
    w.waking.delete(k());
    await w.until(() => w.it.phase === 'check', 'the check');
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
    await w.until(() => w.it.turn?.role === 'worker' && w.it.turn.sent && w.running.size === 0, 'the worker\'s turn');
    const since = w.now;
    await w.until(() => w.it.phase === 'check', 'the check');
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
    await w.until(() => w.it.phase === 'check' && w.it.turn?.sent === true, 'the check');
    const since = w.now;
    await w.until(() => w.it.shelf.length === 1, 'the job on the shelf');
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
    await w.until(() => w.it.phase === 'check', 'the check');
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
    await w.until(() => w.it.shelf.length === 1, 'the job on the shelf');
    expect(w.it.shelf[0]).toMatchObject({ sentBack: 1 });
    expect(w.to('reviewer').map((s) => s.header.includes('check'))).toEqual([true, true, true]);
    expect(w.to('reviewer')[2]!.text).toContain('no verdict yet');
  }, LONG);

  it('is a pause when somebody stopped it, and goes on from there when told to', async () => {
    const w = await World.started(DOCS);
    const held = gate();
    w.acts.worker = () => held.wait;
    await w.until(() => w.it.turn?.role === 'worker' && w.it.turn.sent, 'the worker at work');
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
    await w.until(() => w.it.fails === 1, 'the failure to be noticed');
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
    await w.until(() => w.it.items === 2 && w.it.item === undefined && w.it.phase === 'rest', 'two jobs come to nothing');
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
    await w.until(() => w.it.phase === 'wrap', 'the job done');
    await expect.poll(() => [left.reviewer, left.worker].map((p) => told(p!)), { timeout: 20_000 }).toEqual([1, 1]);
    expect([left.reviewer, left.worker].map((p) => alive(p!))).toEqual([true, true]);
    // Their own processes are ended first: what they left hangs under those.
    expect(w.killed.slice(-2)).toEqual([w.key('reviewer'), w.key('worker')]);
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
      if (w.it.phase === 'choose') await w.handIn('main', ['none'], 'looked everywhere');
    };
    await w.until(() => w.it.phase === 'rest', 'a rest');
    const held = gate();
    w.says('main', 'say what the app is', async () => {
      await w.handIn('main', ['next'], JOB);
      await held.wait;
    });
    await w.until(() => w.it.round.result !== undefined, 'the job handed in');
    expect(w.it.phase).toBe('rest');
    w.boot();
    held.open();
    await w.until(() => w.it.item !== undefined, 'the job taken up');
    expect(w.it.words.at(-1)?.text).toBe('say what the app is');
    willing(w, DOCS);
    await w.until(() => w.landed(1), 'the job in');
  }, LONG);

  it('has the main agent\'s answer to read, beside a job, across a restart, and once it is over', async () => {
    const w = await World.started(CODE);
    const held = gate();
    w.acts.worker = () => held.wait;
    await w.until(() => w.it.phase === 'work' && w.it.turn?.sent === true, 'the worker at work');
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
    await w.until(() => w.it.turn?.role === 'worker' && w.it.turn.sent, 'the worker at work');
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
    await w.until(() => w.it.turn?.role === 'main' && w.it.turn.sent && w.running.size === 0, 'the opening');
    w.clears('main');
    none = false;
    const held = gate();
    w.acts.worker = async () => {
      await held.wait;
      w.commit(w.copy('work'), DOCS(1), 'job 1');
    };
    await w.until(() => w.it.phase === 'work' && w.it.turn?.sent === true, 'the worker at work');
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
      if (w.it.phase !== 'choose' || w.it.items < jobs) return act(t, n);
      w.page(`p${w.sent.length}\n`);
      await w.handIn('main', ['none'], 'nothing more');
    };
    await w.until(() => w.it.phase === 'rest' && w.it.shelf.length === jobs && w.it.rest?.why === 'none', 'the rest');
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
    expect(w.it.turn).toMatchObject({ role: 'main', kind: 'opening', sent: false });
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
    await w.until(() => w.it.shelf.length > 0, 'the job done all the same');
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
  it.each(['prepare', 'work', 'check', 'merge', 'wrap', 'rest'] as const)('in %s goes on from there, and does nothing twice', async (phase) => {
    const w = await World.started(DOCS);
    let cut = false;
    const dispatch = w.service.dispatch.bind(w.service);
    vi.spyOn(w.service, 'dispatch').mockImplementation((id, ev) => {
      if (cut) return undefined;
      const r = dispatch(id, ev);
      if (r?.phase === phase) {
        cut = true;
        w.service.hold();
      }
      return r;
    });
    await w.until(() => cut, `the phase ${phase}`);
    await Promise.all(w.running.values());
    await new Promise((r) => setTimeout(r, 50));
    w.boot();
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
    expect(w.it.phase).toBe('merge');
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
    await w.until(() => w.it.turn?.role === 'worker' && w.it.turn.sent, 'the worker at work');
    // Taken back by the next process, still running.
    w.boot();
    await w.pass(4_000);
    expect(w.it.turn).toMatchObject({ role: 'worker', sent: true });
    const check = gate();
    w.acts.reviewer = async () => {
      w.evidence();
      await w.handIn('reviewer', ['verdict', 'pass'], 'fine');
      await check.wait;
    };
    held.open();
    await w.until(() => w.it.item?.verdict !== undefined, 'the verdict');
    // Gone with the process: no hook, no outcome, but the verdict is on record.
    w.cut();
    w.stops.get(w.key('reviewer'))!();
    await Promise.all(w.running.values());
    w.boot();
    await w.until(() => w.it.shelf.length === 1, 'the job on the shelf');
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
    await w.until(() => w.it.turn?.role === 'worker' && w.it.turn.sent, 'the worker at work');
    w.service.hold();
    held.open();
    await w.until(() => w.it.phase === 'check', 'the commit taken in');
    await w.pass(10 * 60_000);
    expect(w.to('reviewer')).toHaveLength(0);
    w.boot();
    await w.until(() => w.it.shelf.length === 1, 'the job on the shelf');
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
    await w.until(() => w.it.turn?.role === 'worker' && w.it.turn.sent, 'the worker at work');
    w.offline = true;
    held.open();
    await w.pass(3 * 60 * 60_000);
    expect(w.it).toMatchObject({ status: 'running', phase: 'work', fails: 0, troubles: 0 });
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
    expect(w.it).toMatchObject({ fails: 0, troubles: 0 });
    await w.until(() => w.landed(1), 'the job in');
    expect(w.to('worker')).toHaveLength(1);
  }, LONG);

  it('pauses when the project\'s machine is gone from the configuration: that one does not come back by itself', async () => {
    const w = await World.started(DOCS, { host: true });
    const held = gate();
    w.acts.reviewer = () => held.wait;
    await w.until(() => w.it.turn?.role === 'reviewer' && w.it.turn.sent, 'a check');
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
    await w.until(() => w.it.shelf.length === 1, 'a job on the shelf');
    await w.op({ op: 'pause' });
    await Promise.all(w.running.values());
    fs.renameSync(w.bare, `${w.bare}.away`);
    await w.op({ op: 'accept', items: [1] });
    await w.pass(2 * 60_000);
    expect(w.it.shelf[0]).toMatchObject({ shelf: 'accepted' });
    fs.renameSync(`${w.bare}.away`, w.bare);
    await w.until(() => w.landed(1), 'it in after all');

    await w.op({ op: 'resume' });
    await w.until(() => w.it.shelf.length === 1, 'another one');
    await w.op({ op: 'pause' });
    fs.renameSync(w.bare, `${w.bare}.away`);
    await w.op({ op: 'accept', items: [2] });
    await w.until(() => w.it.shelf[0]!.shelf === 'blocked', 'it given back');
    expect(w.it.shelf[0]!.note).toContain('could not be merged');
  }, LONG);

  it('pauses when a role\'s agent is gone from the configuration, and goes on once it is back', async () => {
    const w = await World.started(DOCS);
    await w.until(() => w.it.phase === 'check', 'a check');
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
    await w.until(() => w.it.turn === undefined, 'the draft given up');
    expect(w.posts.at(-1)).toMatch(/could not be drafted[\s\S]*alpha/);
    expect(w.sent).toEqual([]);
  }, LONG);

  it('opens its three topics again when the main one was deleted, and leaves none of the old ones', async () => {
    const w = await World.started(DOCS);
    await w.until(() => w.it.phase === 'check', 'a check');
    w.topics.delete(w.it.topics.main!.thread!);
    await w.until(() => w.it.status === 'paused', 'the pause');
    expect(w.it.pause?.why).toBe('topic');
    await w.op({ op: 'resume' });
    expect(w.topics.size).toBe(3);
    expect([...w.topics.values()].filter((t) => t.under === w.it.topics.main!.thread)).toHaveLength(2);
    await w.until(() => w.landed(1), 'the job in');
    // One of the other two is simply opened again when it is needed.
    w.topics.delete(w.it.topics.worker!.thread!);
    await w.until(() => w.landed(2), 'the next job');
    expect(w.topics.size).toBe(3);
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
    const at = (role: Role): unknown => w.service.at('web', w.it.topics[role]!);
    expect(w.service.at('web', { channel: 'main', thread: 'elsewhere' })).toBeUndefined();
    await w.until(() => w.it.phase === 'choose' && w.it.turn?.sent === true, 'the main agent asked');
    // Nothing is wanted of these two yet, so nothing they once arranged is either.
    expect(at('worker')).toEqual({ key: w.key('worker'), since: Infinity });
    await w.until(() => w.it.phase === 'work' && w.it.turn?.sent === true, 'the worker at work');
    expect(at('worker')).toEqual({ key: w.key('worker'), since: w.it.item!.startedAt });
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

  it('leaves nothing of one whose topics could not be opened', async () => {
    const w = new World();
    const { platforms } = w.service.deps;
    const adapter = platforms.get('web')!;
    const open = adapter.createThread.bind(adapter);
    let n = 0;
    adapter.createThread = (async (...a: Parameters<typeof open>) => (++n === 2 ? Promise.reject(new Error('no room')) : open(...a))) as typeof open;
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
    const waiting = w.it.shelf.map((i) => i.n);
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
    await w.until(() => w.it.shelf.length > 0, 'a finished job');
    const { home, id } = w.it;
    w.service.hold();
    try {
      if (root) execFileSync('sudo', ['-n', 'sh', '-c', 'mkdir data && echo x > data/x'], { cwd: w.copy('check') });
      fs.rmSync(w.dir, { recursive: true });
      const left = root ? { left: expect.stringContaining(path.join(home, 'check/data/x')) } : {};
      expect(await w.panel.op(id, { op: 'delete', waiting: w.it.shelf.map((i) => i.n) })).toEqual({ ok: true, deleted: true, ...left });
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
    await w.until(() => w.it.phase === 'check', 'a check');
    const adapter = w.service.deps.platforms.get('web')!;
    const open = adapter.createThread.bind(adapter);
    const { it } = w;
    adapter.createThread = async (...a) => {
      const t = await open(...a);
      w.service.forget(it);
      return t;
    };
    w.topics.delete(it.topics.worker!.thread!);
    await expect(w.service.openTopics(it)).rejects.toThrow();
    expect(w.topics.size).toBe(0);
  }, LONG);

  it('drops the job on hand when the person does not want it, and says so to the main agent', async () => {
    const w = await World.started(CODE);
    const held = gate();
    w.acts.worker = () => held.wait;
    await w.until(() => w.it.phase === 'work' && w.running.size > 0, 'the worker at work');
    await w.op({ op: 'skip', reason: 'not this week' });
    expect(w.stopped).toContain(w.key('worker'));
    await w.until(() => w.it.round.n === 2 && w.it.turn?.sent === true, 'the next round');
    expect(w.it.status).toBe('running');
    expect(w.to('main').at(-1)!.text).toContain('not this week');
  }, LONG);

  it('ends with the turns stopped and the shelf kept: what is taken later still goes in, and it can go on', async () => {
    const w = await World.started(CODE);
    await w.until(() => w.it.shelf.length === 1 && w.it.phase === 'work' && w.it.turn?.sent === true, 'one done and another begun');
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
    await w.until(() => w.it.shelf.length === 1, 'a job done');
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
