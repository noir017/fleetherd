import type { Config } from '../config/schema.js';
import { addressOf, type ConversationAddress } from '../core/conversation.js';
import { localeOf } from '../core/i18n/index.js';
import { tIterate } from '../core/i18n/iterate.js';
import { jobCards } from '../core/iterate-cards.js';
import { placeOf, ROLES, type IterateRecord, type Iteration, type JobRole, type Role, type ShelfState } from '../core/iterate.js';
import type { IterateEvent } from '../core/iterate-reduce.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { ConversationId, ConversationRef } from '../types.js';
import type { ConversationRegistry } from './conversation.js';
import { CalledOff, scrub } from './iterate-git.js';
import type { IterateStore } from './iterate-store.js';

/** What a topic is to an iteration, or was. */
export interface Seat {
  id: string;
  role: Role;
  /** The job it is for; absent on a main topic, and on the two every job had before each got its own. */
  n?: number;
}

/** A topic of a job that nobody works on, now or any more. */
export interface FormerTopic {
  role: JobRole;
  at: ConversationAddress;
  key: ConversationId;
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
   * Every topic an iteration has or ever had. One stays in here after its job is over and after it is
   * off the list, for as long as there is the iteration: who may put anything into them (AGENTS.md
   * security invariant 6) must not depend on how far a job is.
   */
  private readonly seats = new Map<ConversationId, Seat>();
  /** The cards as they were last put out, by main topic. Each is put out again when the gateway starts: a crash can lose the last ones. */
  private readonly cards = new Map<string, Map<number, string>>();
  private readonly painting = new Set<string>();
  private stopped = false;

  constructor(private readonly deps: IterateTopicsDeps) {
    for (const it of deps.store.list()) this.load(it, deps.store.records(it.id));
  }

  /** What the state and the log say there is and was. */
  private load(it: Iteration, records: readonly IterateRecord[]): void {
    const { main } = it.topics;
    if (!main) return;
    for (const r of records) for (const role of JOB_ROLES) if (r.topics?.[role]) this.add(it, role, { channel: main.channel, thread: r.topics[role] }, Number(r.key));
    for (const i of jobsOf(it)) for (const role of JOB_ROLES) if (i.topics?.[role]) this.add(it, role, i.topics[role], i.n);
    for (const g of it.gone ?? []) this.add(it, g.role, g.at, g.n);
    this.add(it, 'main', main);
  }

  private add(it: Iteration, role: Role, address: ConversationAddress, n?: number): void {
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

  /** The conversation the role's agent works in now; none for the other two between jobs, and before theirs is open. */
  keyOf(it: Iteration, role: Role): ConversationId | undefined {
    return this.keyAt(it, placeOf(it, role));
  }

  /** The role's agent works in this conversation now, and nowhere else. */
  sits(seat: Seat | undefined, key: ConversationId): boolean {
    const it = seat && this.deps.store.get(seat.id);
    return it !== undefined && this.keyOf(it, seat!.role) === key;
  }

  /** Those of jobs nobody works on: the ones that wait for the person, and the ones that are over and still on the list. */
  former(it: Iteration, role?: Role): FormerTopic[] {
    const out = new Map<ConversationId, FormerTopic>();
    const add = (r: JobRole, at: ConversationAddress | undefined): void => {
      const key = this.keyAt(it, at);
      if (at && key && (role === undefined || r === role)) out.set(key, { role: r, at, key });
    };
    for (const g of it.gone ?? []) add(g.role, g.at);
    for (const i of it.shelf) for (const r of JOB_ROLES) add(r, i.topics?.[r]);
    return [...out.values()];
  }

  /** Every topic it has, the ones that hang under another first. */
  every(it: Iteration): ConversationAddress[] {
    const former = this.former(it);
    const of = (role: JobRole): Array<ConversationAddress | undefined> => [placeOf(it, role), ...former.filter((f) => f.role === role).map((f) => f.at)];
    return [...of('reviewer'), ...of('worker'), it.topics.main].filter((a): a is ConversationAddress => a !== undefined);
  }

  /** Where a job that waits is checked, when the person deleted the topic that hung under: it is left at the top of the list. */
  stray(it: Iteration): ConversationAddress[] {
    return it.shelf.flatMap(({ topics: t }) => (t?.worker && t.reviewer && !this.there(it, t.worker) && this.there(it, t.reviewer) ? [t.reviewer] : []));
  }

  /** Whether something will still be posted there: in the main one, that of the job under way, and that of one that waits for the person. */
  owns(ref: ConversationRef): boolean {
    return this.deps.store.list().some((it) => {
      if (it.platform !== ref.platform) return false;
      const main = it.status !== 'ended' || it.shelf.length > 0 ? [it.topics.main] : [];
      const jobs = jobsOf(it).flatMap((i) => JOB_ROLES.map((r) => i.topics?.[r]));
      return [...main, ...jobs].some((a) => a && isAt(a, ref) && !it.gone?.some((g) => isAt(g.at, ref)));
    });
  }

  /** Where the job of one of them stands; undefined while it is under way there. */
  stateOf(it: Iteration, seat: Seat, ref: ConversationAddress): ShelfState | 'over' | undefined {
    const place = placeOf(it, seat.role);
    if (place && isAt(place, ref)) return undefined;
    if (it.gone?.some((g) => isAt(g.at, ref))) return 'over';
    return it.shelf.find((i) => i.n === seat.n)?.shelf ?? 'over';
  }

  // ── opening ──

  nameOf(it: Iteration, role: Role): string {
    const locale = localeOf(this.deps.config);
    if (role === 'main') return tIterate(locale, 'topic.main', { name: it.name });
    return tIterate(locale, `topic.${role}`, { n: it.item?.n ?? '', title: it.item?.title ?? '' });
  }

  there(it: Iteration, address: ConversationAddress): boolean {
    return this.deps.platforms.get(it.platform)?.topics?.hasThread(address) !== false;
  }

  /** The role's topic is there, and so is what it hangs under. */
  stands(it: Iteration, role: Role): boolean {
    return upTo(role).every((r) => {
      const a = placeOf(it, r);
      return a !== undefined && this.keyAt(it, a) !== undefined && this.there(it, a);
    });
  }

  /**
   * The role's topic, opened if it is not there: the main one in the list, the job's under that, its
   * check's under the job's. Past the confirmation card (security invariant 6, the exception decided on
   * 2026-12-23), for the agents a person chose on the page and only once a person created it there.
   */
  async open(was: Iteration, role: Role): Promise<Iteration> {
    // Somebody deleted the main one: that is a pause, and nothing for the loop to put right behind their back.
    if (was.status === 'running' && !this.stands(was, 'main')) throw new CalledOff();
    let it = was;
    for (const r of upTo(role)) if (!this.stands(it, r)) it = await this.openOne(it, r);
    return it;
  }

  private async openOne(it: Iteration, role: Role): Promise<Iteration> {
    const adapter = this.deps.platforms.get(it.platform);
    if (!adapter) throw new Error(`platform instance "${it.platform}" is not running`);
    const n = role === 'main' ? undefined : it.item?.n;
    const address = await this.placeFor(it, role, adapter);
    if (!address.thread || !this.keyAt(it, address)) throw new Error(tIterate(localeOf(this.deps.config), 'err.scope'));
    const opened = this.deps.dispatch(it.id, { type: 'opened', topics: { [role]: address }, ...(n !== undefined ? { n } : {}) });
    if (!opened) {
      // Deleted meanwhile: this one would be nobody's.
      adapter.topics?.removeThread?.(address);
      throw new CalledOff();
    }
    this.add(opened, role, address, n);
    if (opened.item?.n !== it.item?.n) throw new CalledOff();
    return opened;
  }

  private async placeFor(it: Iteration, role: Role, adapter: PlatformAdapter): Promise<ConversationAddress> {
    const name = this.nameOf(it, role);
    const under = role === 'main' ? undefined : placeOf(it, role === 'worker' ? 'main' : 'worker');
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

  post(it: Iteration, text: string, address = it.topics.main): void {
    const adapter = this.deps.platforms.get(it.platform);
    if (!address || !adapter) return;
    void adapter.sendMessage(address, text).catch((e: Error) => console.warn(`[iterate] ${it.id}: could not post: ${e.message}`));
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
    for (const [key, seat] of this.seats) if (seat.id === id) this.seats.delete(key);
    for (const place of this.cards.keys()) if (place.startsWith(`${id}/`)) this.cards.delete(place);
  }
}

const JOB_ROLES: readonly JobRole[] = ['worker', 'reviewer'];

const jobsOf = (it: Iteration): Iteration['shelf'] => [...it.shelf, ...(it.item ? [it.item] : [])];

/** The roles whose topics have to be there for this one's. */
const upTo = (role: Role): readonly Role[] => ROLES.slice(0, ROLES.indexOf(role) + 1);

const isAt = (a: ConversationAddress, b: ConversationAddress): boolean => a.channel === b.channel && a.thread === b.thread;
