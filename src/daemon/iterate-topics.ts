import type { Config } from '../config/schema.js';
import { addressOf, type ConversationAddress } from '../core/conversation.js';
import { localeOf } from '../core/i18n/index.js';
import { tIterate } from '../core/i18n/iterate.js';
import { jobCards } from '../core/iterate-cards.js';
import { jobOf, lineNo, placeOf, shelfOf, type Desk, type FurtherLine, type IterateRecord, type Iteration, type JobRole, type ShelfState } from '../core/iterate.js';
import type { IterateEvent } from '../core/iterate-reduce.js';
import type { PlatformAdapter, SendOptions } from '../platform/adapter.js';
import type { ConversationId, ConversationRef } from '../types.js';
import type { ConversationRegistry } from './conversation.js';
import { CalledOff, scrub } from './iterate-git.js';
import { inTurn } from './iterate-repo.js';
import type { IterateStore } from './iterate-store.js';

/** What a topic is to an iteration, or was. */
export interface Seat {
  id: string;
  role: Desk;
  /** The job it is for, or which picking; absent on a main topic, and on the two every job had before each got its own. */
  n?: number;
}

/** A topic of a job that nobody works on, now or any more, or of a picking that is over. */
export interface FormerTopic {
  role: Exclude<Desk, 'main'>;
  at: ConversationAddress;
  key: ConversationId;
  /** The line whose copies its agent has. */
  line: 1 | FurtherLine;
}

export interface IterateTopicsDeps {
  config: Config;
  platforms: ReadonlyMap<string, PlatformAdapter>;
  registry: Pick<ConversationRegistry, 'conversationAt'>;
  store: IterateStore;
  dispatch(id: string, ev: IterateEvent): Iteration | undefined;
}

/**
 * The topics of the iterations: which conversation is whose, opening them as agents are needed, and
 * the jobs' cards in the main ones. When one goes is the service's to say, which knows who is at work.
 */
export class IterateTopics {
  /**
   * Every topic an iteration has or ever had. One stays in here after its job or its picking is over and after it is
   * off the list, for as long as there is the iteration: who may put anything into them (AGENTS.md
   * security invariant 6) must not depend on how far a job is.
   */
  private readonly seats = new Map<ConversationId, Seat>();
  /** The cards as they were last put out, by main topic. Each is put out again when the gateway starts: a crash can lose the last ones. */
  private readonly cards = new Map<string, Map<number, string>>();
  private readonly painting = new Set<string>();
  /** One opened by another line in the same moment would be taken for one that was left over (`leftOpen`). */
  private readonly opening = new Map<string, ReturnType<typeof inTurn>>();
  private stopped = false;

  constructor(private readonly deps: IterateTopicsDeps) {
    for (const it of deps.store.list()) this.load(it, deps.store.records(it.id));
  }

  /** What the state and the log say there is and was. */
  private load(it: Iteration, records: readonly IterateRecord[]): void {
    const { main } = it.topics;
    if (!main) return;
    this.loadRecords(it, main.channel, records);
    this.loadEntries(it, main.channel);
    for (const g of it.gone ?? []) this.add(it, g.role, g.at, g.n);
    this.addPrior(it, main.channel, it.pick?.priorTopics, it.round.n);
    if (it.pick?.topic) this.add(it, 'pick', it.pick.topic, it.round.n);
    this.add(it, 'main', main);
  }

  private addPrior(it: Iteration, channel: string, prior: Iteration['entries'][number]['priorTopics'], n: number): void {
    for (const p of prior ?? []) this.add(it, p.role, { channel, thread: p.id }, n);
  }

  private loadRecords(it: Iteration, channel: string, records: readonly IterateRecord[]): void {
    for (const r of records) {
      const n = Number(r.key);
      const num = Number.isInteger(n) ? n : Number(r.key.slice(1));
      for (const role of JOB_ROLES) if (r.topics?.[role]) this.add(it, role, { channel, thread: r.topics[role] }, n);
      if (r.topics?.pick) this.add(it, 'pick', { channel, thread: r.topics.pick }, Number.isInteger(n) ? undefined : num);
      this.addPrior(it, channel, r.priorTopics, num);
    }
  }

  private loadEntries(it: Iteration, channel: string): void {
    for (const i of it.entries) {
      for (const role of JOB_ROLES) if (i.topics?.[role]) this.add(it, role, i.topics[role], i.n);
      if (i.pickedIn) this.add(it, 'pick', { channel, thread: i.pickedIn });
      this.addPrior(it, channel, i.priorTopics, i.n);
    }
  }

  private add(it: Iteration, role: Desk, address: ConversationAddress, n?: number): void {
    const key = this.keyAt(it, address);
    if (key) this.seats.set(key, { id: it.id, role, ...(n !== undefined ? { n } : {}) });
  }

  stop(): void {
    this.stopped = true;
  }

  // ── whose is it ──

  of(key: ConversationId): Seat | undefined {
    return this.seats.get(key);
  }

  at(ref: ConversationRef): Seat | undefined {
    const key = this.deps.registry.conversationAt(ref.platform, addressOf(ref))?.key;
    return key === undefined ? undefined : this.seats.get(key);
  }

  keyAt(it: Iteration, address: ConversationAddress | undefined): ConversationId | undefined {
    return address && this.deps.registry.conversationAt(it.platform, address)?.key;
  }

  /** The conversation at that desk now, for one of a job's two with the job `n`; none once that is off its line, nor for picking while nobody does, and before theirs is open. */
  keyOf(it: Iteration, role: Desk, n?: number): ConversationId | undefined {
    return this.keyAt(it, placeOf(it, role, n));
  }

  /** The role's agent works in this conversation now, and nowhere else. */
  sits(seat: Seat | undefined, key: ConversationId): boolean {
    const it = seat && this.deps.store.get(seat.id);
    return it !== undefined && this.keyOf(it, seat!.role, jobAt(it, seat!)) === key;
  }

  /** Those nobody works in: of jobs that wait for the person, and of jobs and pickings that are over and still on the list. */
  former(it: Iteration, role?: Desk): FormerTopic[] {
    const out = new Map<ConversationId, FormerTopic>();
    const add = (r: FormerTopic['role'], at: ConversationAddress | undefined, line: FormerTopic['line']): void => {
      const key = this.keyAt(it, at);
      if (at && key && (role === undefined || r === role)) out.set(key, { role: r, at, key, line });
    };
    for (const g of it.gone ?? []) add(g.role, g.at, lineNo(g));
    for (const i of shelfOf(it)) for (const r of JOB_ROLES) add(r, i.topics?.[r], lineNo(i));
    return [...out.values()];
  }

  /** Every topic it has, the ones that hang under another first. */
  every(it: Iteration): ConversationAddress[] {
    const former = this.former(it);
    const now = (role: FormerTopic['role']): Array<ConversationAddress | undefined> => (role === 'pick' ? [it.pick?.topic] : it.lines.map((l) => placeOf(it, role, l.n)));
    const of = (role: FormerTopic['role']): Array<ConversationAddress | undefined> => [...now(role), ...former.filter((f) => f.role === role).map((f) => f.at)];
    return [...of('reviewer'), ...of('worker'), ...of('pick'), it.topics.main].filter((a): a is ConversationAddress => a !== undefined);
  }

  /** Where a job that waits is checked, when the person deleted the topic that hung under: it is left at the top of the list. */
  stray(it: Iteration): ConversationAddress[] {
    return shelfOf(it).flatMap(({ topics: t }) => (t?.worker && t.reviewer && !this.there(it, t.worker) && this.there(it, t.reviewer) ? [t.reviewer] : []));
  }

  /** Whether something will still be posted there: in the main one, that of the job under way, that of one that waits for the person, and where jobs are being picked. */
  owns(ref: ConversationRef): boolean {
    return this.deps.store.list().some((it) => {
      if (it.platform !== ref.platform) return false;
      const main = it.status !== 'ended' || shelfOf(it).length > 0 ? [it.topics.main] : [];
      const jobs = it.entries.flatMap((i) => JOB_ROLES.map((r) => i.topics?.[r]));
      return [...main, ...jobs, it.pick?.topic].some((a) => a && isAt(a, ref) && !it.gone?.some((g) => isAt(g.at, ref)));
    });
  }

  /** Where the job of one of them stands, or the picking; undefined while it is under way there. */
  stateOf(it: Iteration, seat: Seat, ref: ConversationAddress): ShelfState | 'over' | undefined {
    const place = placeOf(it, seat.role, jobAt(it, seat));
    if (place && isAt(place, ref)) return undefined;
    if (seat.role === 'pick' || seat.role === 'main') return 'over';
    if (it.gone?.some((g) => isAt(g.at, ref))) return 'over';
    const shelved = shelfOf(it).find((i) => i.n === seat.n);
    const current = shelved?.topics?.[seat.role];
    return current && isAt(current, ref) ? shelved.shelf : 'over';
  }

  // ── opening ──

  nameOf(it: Iteration, role: Desk, n?: number): string {
    const locale = localeOf(this.deps.config);
    if (role === 'main') return tIterate(locale, 'topic.main', { name: it.name });
    if (role === 'pick') return tIterate(locale, 'topic.pick', { n: it.round.n });
    const job = jobOf(it, n);
    return tIterate(locale, `topic.${role}`, { n: job?.n ?? '', title: job?.title ?? '' });
  }

  there(it: Iteration, address: ConversationAddress): boolean {
    return this.deps.platforms.get(it.platform)?.topics?.hasThread(address) !== false;
  }

  /** The role's topic is there, for the job `n`, and so is what it hangs under. */
  stands(it: Iteration, role: Desk, n?: number): boolean {
    return upTo(role).every((r) => {
      const a = placeOf(it, r, n);
      return a !== undefined && this.keyAt(it, a) !== undefined && this.there(it, a);
    });
  }

  /**
   * The role's topic, opened if it is not there: the main one in the list, the picking's and the job's under that, a
   * check's under its job's. Past the confirmation card (security invariant 6, the exception decided on
   * 2026-12-23), for the agents a person said yes to and only once there is an iteration, which takes them as well.
   */
  async open(was: Iteration, role: Desk, n?: number): Promise<Iteration> {
    // Somebody deleted the main one: that is a pause, and nothing for the loop to put right behind their back.
    if (was.status === 'running' && !this.stands(was, 'main')) throw new CalledOff();
    const alone = this.opening.get(was.id) ?? inTurn();
    this.opening.set(was.id, alone);
    return alone(async () => {
      // As it is by now: another line's may have been opened meanwhile.
      let it = this.deps.store.get(was.id) ?? was;
      if (role !== 'main' && numberOf(it, role, n) === undefined) throw new CalledOff();
      for (const r of upTo(role)) if (!this.stands(it, r, n)) it = await this.openOne(it, r, n);
      return it;
    });
  }

  private async openOne(it: Iteration, role: Desk, job: number | undefined): Promise<Iteration> {
    const adapter = this.deps.platforms.get(it.platform);
    if (!adapter) throw new Error(`platform instance "${it.platform}" is not running`);
    const n = numberOf(it, role, job);
    const address = await this.placeFor(it, role, adapter, job);
    if (!address.thread || !this.keyAt(it, address)) throw new Error(tIterate(localeOf(this.deps.config), 'err.scope'));
    const opened = this.deps.dispatch(it.id, { type: 'opened', topics: { [role]: address }, ...(n !== undefined ? { n } : {}) });
    if (!opened) {
      // Deleted meanwhile: this one would be nobody's.
      adapter.topics?.removeThread?.(address);
      throw new CalledOff();
    }
    this.add(opened, role, address, n);
    if (numberOf(opened, role, job) !== n) throw new CalledOff();
    return opened;
  }

  private async placeFor(it: Iteration, role: Desk, adapter: PlatformAdapter, n: number | undefined): Promise<ConversationAddress> {
    const name = this.nameOf(it, role, n);
    const under = role === 'main' ? undefined : placeOf(it, role === 'reviewer' ? 'worker' : 'main', n);
    if (!under) return (await adapter.createThread({ address: { channel: '' }, messageId: '' }, name)).address;
    const left = this.leftOpen(it, under, adapter);
    if (!left) return (await adapter.createThread({ address: { channel: under.channel }, messageId: '' }, name, { under })).address;
    // The job may be another one by now.
    await adapter.renameThread(left, name);
    return left;
  }

  /** One that was opened for this in the moment the gateway went down, before it was on record: every other topic under these has an agent. */
  private leftOpen(it: Iteration, under: ConversationAddress, adapter: PlatformAdapter): ConversationAddress | undefined {
    return adapter.topics?.childrenOf(under).find((a) => {
      const conv = this.deps.registry.conversationAt(it.platform, a);
      return conv !== undefined && conv.agent === undefined && !this.seats.has(conv.key);
    });
  }

  // ── what is said in them ──

  post(it: Iteration, text: string, address = it.topics.main, o?: SendOptions): void {
    const adapter = this.deps.platforms.get(it.platform);
    if (!address || !adapter) return;
    void adapter.sendMessage(address, text, o).catch((e: Error) => console.warn(`[iterate] ${it.id}: could not post: ${e.message}`));
  }

  /** Bring the jobs' cards in the main topic up to date, one at a time. */
  async paint(id: string): Promise<void> {
    if (this.painting.has(id)) return;
    this.painting.add(id);
    try {
      while (await this.paintOne(id));
    } catch (e) {
      console.warn(`[iterate] ${id}: a job's card could not be put out: ${scrub(e instanceof Error ? e.message : String(e))}`);
    } finally {
      this.painting.delete(id);
    }
  }

  private async paintOne(id: string): Promise<boolean> {
    const it = this.deps.store.get(id);
    const main = it?.topics.main;
    const adapter = it && this.deps.platforms.get(it.platform);
    if (!main || !adapter || this.stopped || !this.there(it, main)) return false;
    const place = `${id}/${main.thread ?? ''}`;
    const shown = this.cards.get(place) ?? new Map<number, string>();
    this.cards.set(place, shown);
    const card = jobCards(it, localeOf(this.deps.config)).find((c) => shown.get(c.n) !== c.text);
    if (!card) return false;
    await adapter.sendMessage(main, card.text, { kind: 'dispatch', card: `iterate:${id}:${card.n}` });
    shown.set(card.n, card.text);
    return true;
  }

  /** The iteration is gone. */
  drop(id: string): void {
    this.opening.delete(id);
    for (const [key, seat] of this.seats) if (seat.id === id) this.seats.delete(key);
    for (const place of this.cards.keys()) if (place.startsWith(`${id}/`)) this.cards.delete(place);
  }
}

const JOB_ROLES: readonly JobRole[] = ['worker', 'reviewer'];

/** The ones whose topics have to be there for this one's, and it. */
const upTo = (role: Desk): readonly Desk[] => (role === 'main' ? ['main'] : role === 'reviewer' ? ['main', 'worker', 'reviewer'] : ['main', role]);

/** What a topic there is for now: the job `n`, while that is under way, or the picking. */
const numberOf = (it: Iteration, role: Desk, n?: number): number | undefined => (role === 'main' ? undefined : role === 'pick' ? it.pick && it.round.n : jobOf(it, n)?.n);

/** The job a seat is of; for one of the two topics every job had, the job that goes on in them. 0 for none. */
export const jobAt = (it: Iteration, { n }: Pick<Seat, 'n'>): number => n ?? it.entries.find((e) => e.fixed && it.lines.some((l) => l.n === e.n))?.n ?? 0;

const isAt = (a: ConversationAddress, b: ConversationAddress): boolean => a.channel === b.channel && a.thread === b.thread;
