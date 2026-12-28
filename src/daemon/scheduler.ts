import { decide, nextRunOf, withRun, type ScheduleRunRecord, type ScheduleRunStatus, type ScheduleTask } from '../core/schedule.js';
import { closedWhilePaused, dueForArchive } from '../core/schedule-archive.js';
import type { ScheduleArchive } from './schedule-archive.js';
import type { ScheduleStore } from './schedule-store.js';

/**
 * The running half of scheduled tasks: when to look, what to do when something is due, and the
 * bookkeeping that keeps a restart from repeating or losing a run. The decisions are core/schedule.ts
 * (`decide`); how a run is actually carried out — a bash process, a turn in a conversation — is the
 * executor the daemon injects, so this file never touches a platform or an agent.
 *
 * ── One timer, re-armed ───────────────────────────────────────────────────────────────────────
 * After every look the timer is set for the earliest thing due, capped at LOOK_AGAIN_MS. The cap is
 * not an optimisation: it is what makes a host clock that jumps (NTP after a suspend, a container
 * restored from a snapshot) cost at most a minute rather than a whole setTimeout's worth of drift,
 * and it keeps every timeout far below Node's 2^31 ms ceiling.
 *
 * ── The order of the bookkeeping is the point ─────────────────────────────────────────────────
 * `lastPlannedAt` is written BEFORE a run starts. If the daemon dies mid-run, the run is not made
 * again on restart — an at-most-once promise, which for "post the morning brief" and "run this
 * backup" is the right one. The outcome is written when the run ends. For a command on this machine
 * the same write leaves `going`, which the last one takes away: what is still there at a start was
 * cut off (`recordCut`).
 */

/** How a run ended, as the executor reports it. The scheduler adds timing. */
export interface ScheduleRunResult {
  status: Extract<ScheduleRunStatus, 'ok' | 'failed' | 'refused' | 'interrupted'>;
  exitCode?: number;
  error?: string;
  /** The conversation the output went to, when it ran in one — a `new` or `daily` run opens one. */
  conversation?: string;
  /** True when a waking bash run matched its rule and woke the conversation's agent. */
  woke?: boolean;
  /** Bash runs only: stamp of the written log file. */
  log?: string;
  /** Bash runs only: bounded end of combined output. */
  tail?: string;
  /** What the record of the run says besides, and is no reason it failed: `lastRun`, which a repeated failure is told by, goes without it. */
  note?: string;
}

/**
 * Something that happened to a task without a turn being made, which the chat has to be told:
 * a run that could not start, or one that never happened because the gateway was down.
 *
 * A run that DID happen reports its own failure (the executor posts it); these are the silent ones
 * — the run that never was. `error` is what the task's record says, so both read the same.
 */
export interface ScheduleNotice {
  event: 'expired' | 'wake-cap' | 'failed' | 'skipped' | 'missed';
  /** When it was recorded. */
  at: number;
  /** The time it was due, when the notice is about a run — what the chat says instead of `at`. */
  planned?: number;
  error?: string;
}

export interface ScheduleExecutor {
  /** Carry out one run. Must not throw — a failure is a result. `signal` fires on daemon shutdown. */
  run(task: ScheduleTask, planned: number, signal: AbortSignal): Promise<ScheduleRunResult>;
  /** A task changed state on its own, or a run did not happen. Best-effort; say so in chat. */
  notify?(task: ScheduleTask, notice: ScheduleNotice): void;
}

/** Longest the scheduler goes without looking. */
const LOOK_AGAIN_MS = 60_000;

/** How often ended tasks are archived and the archive is trimmed; the first time is at start. */
const TIDY_EVERY_MS = 3_600_000;

/** What a run skipped for the one before it is recorded with. */
export const STILL_GOING = 'the previous run was still going';

/** An error string written into a task's record is capped: it is shown in a one-line list. */
const ERROR_LIMIT = 200;

export class Scheduler {
  private cancelTimer: (() => void) | null = null;
  /** Task id → its run in flight: the abort, when it started, and whether it was `run now`. One run per task at a time. */
  private running = new Map<string, { abort: AbortController; startedAt: number; manual: boolean }>();
  private stopped = false;
  private nextTidy = -Infinity;

  constructor(
    private readonly store: ScheduleStore,
    private readonly clock: { now(): number; schedule(fn: () => void, ms: number): () => void },
    private readonly executor: ScheduleExecutor,
    private readonly archive?: ScheduleArchive
  ) {}

  start(): void {
    this.stopped = false;
    const active = this.store.list().filter((t) => t.state === 'active').length;
    console.log(`[schedule] started with ${this.store.list().length} task(s), ${active} active`);
    this.look();
  }

  /**
   * Stop looking and abort runs in flight (their outcome is recorded as interrupted) — all but those
   * `keep` names, which a restart hands to the next process (ScheduleService.letGoOfRuns): they are
   * left to go on, and nothing here records them.
   */
  stop(keep?: (id: string) => boolean): void {
    this.stopped = true;
    this.cancelTimer?.();
    this.cancelTimer = null;
    for (const [id, run] of this.running) if (!keep?.(id)) run.abort.abort();
  }

  /**
   * Stop starting runs, and let the ones in flight finish — for a gateway waiting to restart
   * (restart-drain.ts). What falls due meanwhile is not recorded as missed or run late: it is still
   * due when the next gateway starts, which catches up a run missed by less than an hour.
   */
  hold(): void {
    this.stopped = true;
    this.cancelTimer?.();
    this.cancelTimer = null;
  }

  /** Runs in flight right now. */
  get inFlight(): number {
    return this.running.size;
  }

  /**
   * Bash runs in flight that `holds` says a restart waits for (restart-drain.ts): an agent run is a
   * turn, which a restart may hand over, and so is a bash run on a host (ScheduleService).
   */
  inFlightBash(holds: (id: string) => boolean = () => true): number {
    let n = 0;
    for (const id of this.running.keys()) if (this.store.get(id)?.run.kind !== 'agent' && holds(id)) n++;
    return n;
  }

  list(): ScheduleTask[] {
    return this.store.list();
  }

  get(id: string): ScheduleTask | undefined {
    return this.store.get(id);
  }

  /** Why nothing was done to `id`, which is not in the store. */
  missing(id: string): string {
    return this.archive?.has(id)
      ? `#${id} has ended and is archived: it can be read (show, log) or deleted, not run or changed; add a new task instead`
      : `no scheduled task #${id}`;
  }

  isRunning(id: string): boolean {
    return this.running.has(id);
  }

  /** When the run of `id` in flight started; undefined when none is. */
  runningSince(id: string): number | undefined {
    return this.running.get(id)?.startedAt;
  }

  /** The run of `id` in flight: when it started, and whether it was `run now`. */
  runOf(id: string): { startedAt: number; manual: boolean } | undefined {
    const run = this.running.get(id);
    return run ? { startedAt: run.startedAt, manual: run.manual } : undefined;
  }

  /**
   * Take on a run the previous gateway process started and handed over: it is in flight here from
   * now, as if started here at `startedAt`, and its outcome is recorded as any run's. Call before
   * start(), so a time falling due meanwhile is skipped as "still going" rather than run beside it.
   */
  adopt(task: ScheduleTask, run: { startedAt: number; manual: boolean; planned?: number }, work: (signal: AbortSignal) => Promise<ScheduleRunResult>): void {
    if (this.running.has(task.id)) return;
    console.log(`[schedule] #${task.id} "${task.name}" running (carried over from the previous gateway process)`);
    const oneShotAt = !run.manual && 'at' in task.when && (run.planned === undefined || run.planned === task.when.at) ? task.when.at : undefined;
    void this.track(task.id, run.startedAt, run.manual, oneShotAt, work);
  }

  /**
   * Abort the run of `id` in flight, as shutdown does for all of them; false when none is. Its
   * outcome is the executor's to say, as for any run (ScheduleService.stopRun says it was stopped).
   */
  abortRun(id: string): boolean {
    const run = this.running.get(id);
    if (!run) return false;
    run.abort.abort();
    return true;
  }

  add(task: ScheduleTask): void {
    this.store.put(task);
    console.log(`[schedule] #${task.id} "${task.name}" added (${task.run.kind}${task.run.kind === 'agent' ? `/${task.run.session}` : ''})`);
    this.look();
  }

  /**
   * Replace a task after an edit. Same id and history; the timer is re-armed so the new time rule
   * takes effect at once rather than at the old task's next planned run.
   *
   * Returns false, writing nothing, when the id is gone: `put` inserts, and an edit that was being
   * checked while the task was deleted must not bring it back.
   */
  update(task: ScheduleTask): boolean {
    if (!this.store.has(task.id)) return false;
    this.store.put(task);
    console.log(`[schedule] #${task.id} "${task.name}" updated`);
    this.look();
    return true;
  }

  remove(id: string): ScheduleTask | undefined {
    const task = this.store.get(id);
    if (!task) return undefined;
    this.store.remove(id);
    // A run in flight is left to finish: killing a half-done backup because its schedule was
    // deleted is not what "delete the schedule" means. Its outcome simply has nowhere to be written.
    console.log(`[schedule] #${id} removed`);
    this.look();
    return task;
  }

  /**
   * Pause or resume. Resuming does not replay what was skipped while paused — the next run is the
   * first planned time from now — and a fixed-session task whose window closed meanwhile comes back
   * expired rather than active. Returns the task, or a sentence saying why nothing changed.
   */
  setPaused(id: string, paused: boolean): ScheduleTask | string {
    const task = this.store.get(id);
    if (!task) return this.missing(id);
    if (task.state === 'expired') return `#${id} has expired (fixed-session tasks live 24h); register a new one instead`;
    if (task.state === 'done') {
      if (task.run.kind === 'bash' && task.run.wake?.max !== undefined && (task.wakes ?? 0) >= task.run.wake.max) {
        return `#${id} reached its wake limit (${task.run.wake.max}) and has ended`;
      }
      return `#${id} was a one-time task and has already had its run`;
    }
    if (paused === (task.state === 'paused')) return `#${id} is already ${task.state}`;
    const now = this.clock.now();
    const next: ScheduleTask = paused
      ? { ...task, state: 'paused' }
      : {
          ...task,
          state: task.expiresAt !== undefined && now >= task.expiresAt ? 'expired' : 'active',
          lastPlannedAt: Math.max(task.lastPlannedAt ?? -Infinity, now),
        };
    this.store.put(next);
    console.log(`[schedule] #${id} ${next.state}`);
    this.look();
    return next;
  }

  /**
   * Run a task now, out of schedule — to try one out. Its planned times are untouched, so the next
   * scheduled run still happens. Refused while a run of it is already going.
   *
   * `done` resolves with the run's record when it ends — what `schedule run --wait` answers with,
   * so an agent does not have to poll. It resolves undefined when the task was removed mid-run.
   */
  runNow(id: string): { task: ScheduleTask; done: Promise<ScheduleRunRecord | undefined> } | string {
    const task = this.store.get(id);
    if (!task) return this.missing(id);
    if (this.running.has(id)) return `#${id} is running right now`;
    if (this.stopped) return `the gateway is restarting; run #${id} again once it is back`;
    return { task, done: this.execute(task, this.clock.now(), { manual: true }) };
  }

  /** Evaluate every task, act on what is due, and arm the timer for the next look. */
  private look(): void {
    if (this.stopped) return;
    this.cancelTimer?.();
    const now = this.clock.now();
    if (now >= this.nextTidy) this.tidy(now);
    let wake = now + LOOK_AGAIN_MS;
    for (const task of this.store.list()) {
      if (task.state !== 'active') continue;
      const at = this.handle(task, now);
      if (at !== undefined) wake = Math.min(wake, at);
    }
    this.cancelTimer = this.clock.schedule(() => this.look(), Math.max(0, wake - now));
  }

  /** Move out what ended a day ago, then drop what the archive no longer keeps. Never fails a look. */
  private tidy(now: number): void {
    if (!this.archive) return;
    this.nextTidy = now + TIDY_EVERY_MS;
    try {
      let moved = 0;
      for (const task of this.store.list()) {
        if (this.running.has(task.id)) continue;
        if (closedWhilePaused(task, now)) {
          this.store.put({ ...task, state: 'expired' });
          console.log(`[schedule] #${task.id} expired while paused`);
        } else if (dueForArchive(task, now)) {
          // Archived first: a crash between the two leaves it in both, and the next tidy finishes the move.
          this.archive.put(task);
          this.store.remove(task.id);
          moved++;
        }
      }
      const dropped = this.archive.prune(now);
      // A store that lost a task, now or at an earlier start, must not cost that task its logs as well.
      const logs = this.store.intact ? this.archive.sweepLogs((id) => this.store.has(id) || this.running.has(id)) : 0;
      if (moved || dropped || logs) {
        console.log(`[schedule] archived ${moved} ended task(s), deleted ${dropped} from the archive and the logs of ${logs} deleted task(s)`);
      }
    } catch (e) {
      console.warn('[schedule] could not archive ended tasks:', e instanceof Error ? e.message : e);
    }
  }

  /** Act on one active task; returns when it next wants looking at, if it does. */
  private handle(task: ScheduleTask, now: number): number | undefined {
    const decision = decide(task, now);
    switch (decision.kind) {
      case 'wait':
        return decision.at;
      case 'run':
        if (this.running.has(task.id)) {
          // Still running from last time: this run is skipped, not stacked behind it. Recorded AND
          // said: a run that quietly does not happen is exactly what nobody notices for days.
          const error = STILL_GOING;
          this.record(task, decision.planned, { at: now, status: 'skipped', error });
          this.executor.notify?.(task, { event: 'skipped', at: now, planned: decision.planned, error });
        } else {
          void this.execute(task, decision.planned, { manual: false });
        }
        return undefined;
      case 'missed': {
        const error = 'the gateway was not running at the time';
        console.warn(`[schedule] #${task.id} missed its ${new Date(decision.planned).toISOString()} run (the daemon was not running)`);
        this.record(task, decision.planned, { at: now, status: 'missed', error });
        this.executor.notify?.(task, { event: 'missed', at: now, planned: decision.planned, error });
        return undefined;
      }
      case 'expire': {
        const expired: ScheduleTask = { ...task, state: 'expired' };
        this.store.put(expired);
        console.log(`[schedule] #${task.id} expired`);
        this.executor.notify?.(expired, { event: 'expired', at: now });
        return undefined;
      }
      case 'done':
        this.store.put({ ...task, state: 'done' });
        return undefined;
      default: {
        const _exhaustive: never = decision;
        throw new Error(`unknown schedule decision ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  /** Record a planned time as handled without running it, then look again for what follows. */
  private record(task: ScheduleTask, planned: number, lastRun: NonNullable<ScheduleTask['lastRun']>): void {
    const next: ScheduleTask = {
      ...task,
      lastPlannedAt: planned,
      lastRun,
      // A run that did not happen is still a run the audit has to account for: a day with one
      // missing from the history is a day someone asks about.
      history: withRun(task.history, { ...lastRun }),
      ...('at' in task.when ? { state: 'done' as const } : {}),
    };
    this.store.put(next);
    // Another look straight away: the task's following run may itself be due (it will not be, for
    // the catch-up walk already skipped to the latest planned time, but the timer must be re-armed).
    queueMicrotask(() => this.look());
  }

  private execute(task: ScheduleTask, planned: number, opts: { manual: boolean }): Promise<ScheduleRunRecord | undefined> {
    const started = this.clock.now();
    const here = task.run.kind === 'bash' && task.run.host === undefined;
    // Written before the run so a crash mid-run does not make it again (see the file header).
    if (!opts.manual || task.iterate !== undefined || here) {
      this.store.put({
        ...task,
        ...(opts.manual ? {} : { lastPlannedAt: planned }),
        ...(task.iterate !== undefined ? { bringing: started } : {}),
        ...(here ? { going: { at: started, planned, ...(opts.manual ? { manual: true as const } : {}) } } : {}),
      });
    }
    console.log(`[schedule] #${task.id} "${task.name}" running${opts.manual ? ' (run now)' : ''}`);
    const oneShotAt = !opts.manual && 'at' in task.when ? task.when.at : undefined;
    return this.track(task.id, started, opts.manual, oneShotAt, (signal) => this.executor.run(task, planned, signal));
  }

  private async track(
    id: string,
    started: number,
    manual: boolean,
    oneShotAt: number | undefined,
    work: (signal: AbortSignal) => Promise<ScheduleRunResult>
  ): Promise<ScheduleRunRecord | undefined> {
    const abort = new AbortController();
    this.running.set(id, { abort, startedAt: started, manual });
    let result: ScheduleRunResult;
    try {
      result = await work(abort.signal);
    } catch (e) {
      // The executor promises not to throw; if it does anyway the outcome is still written down.
      result = { status: 'failed', error: e instanceof Error ? e.message : String(e) };
    } finally {
      this.running.delete(id);
    }
    const current = this.store.get(id);
    if (!current) return undefined; // removed while it ran
    return this.finishRun(current, started, result, manual, oneShotAt);
  }

  /** The command of the run of `id` going here is over: what goes on record should the gateway go down before the run is. */
  commandOver(id: string, end: Omit<ScheduleRunRecord, 'at'>, woke: boolean): void {
    const task = this.store.get(id);
    if (!task?.going) return;
    const { at } = task.going;
    this.store.put({ ...task, going: { ...task.going, ended: { ...end, at }, ...(woke ? { woke: true as const } : {}) } });
  }

  /**
   * Write down a run that a gateway before this one did not see the end of; `record` undefined where all there was to do
   * for it was done. Answers whether that was the last wake of a task that is over with it.
   */
  recordCut(task: ScheduleTask, record: ScheduleRunRecord | undefined, end: RunEnding = { manual: true, woke: false }): boolean {
    if (this.running.has(task.id)) return false;
    const { bringing: _sent, going, ...rest } = task;
    if (!record) {
      this.store.put(rest);
      return false;
    }
    const kept = record.error === undefined ? record : { ...record, error: capped(record.error) };
    const { conversation: _in, log: _log, tail: _tail, ...lastRun } = kept;
    const oneShotAt =
      end.oneShotAt ??
      (!end.manual && 'at' in rest.when && (going === undefined || going.planned === rest.when.at) ? rest.when.at : undefined);
    const { saved, wokeLast } = withEnded(rest, lastRun, kept, { ...end, oneShotAt });
    this.store.put(saved);
    console.log(`[schedule] #${task.id} "${task.name}": the gateway went down before this run was over; recorded as ${kept.status}`);
    return wokeLast;
  }

  private finishRun(
    { bringing: _sent, going: _over, ...current }: ScheduleTask,
    started: number,
    result: ScheduleRunResult,
    manual: boolean,
    oneShotAt: number | undefined
  ): ScheduleRunRecord {
    const durationMs = this.clock.now() - started;
    const error = result.error && capped(result.error);
    const lastRun: NonNullable<ScheduleTask['lastRun']> = {
      at: started,
      status: result.status,
      durationMs,
      ...(result.exitCode !== undefined ? { exitCode: result.exitCode } : {}),
      ...(error ? { error } : {}),
    };
    const record: ScheduleRunRecord = {
      ...lastRun,
      ...notedError(error, result.note),
      ...(result.conversation !== undefined ? { conversation: result.conversation } : {}),
      ...(result.log !== undefined ? { log: result.log } : {}),
      ...(result.tail !== undefined ? { tail: result.tail } : {}),
    };
    const { saved, wokeLast } = withEnded(current, lastRun, record, { manual, woke: result.woke === true, oneShotAt });
    this.store.put(saved);
    if (wokeLast) this.executor.notify?.(saved, { event: 'wake-cap', at: this.clock.now() });
    console.log(`[schedule] #${current.id} finished: ${result.status}${error ? ` (${error})` : ''} in ${durationMs}ms`);
    this.look();
    return record;
  }
  /** When an active task runs next — for the list and the cards. */
  nextRun(task: ScheduleTask): number | undefined {
    return nextRunOf(task, this.clock.now());
  }
}

/** What of a run's end decides how its task goes on. */
interface RunEnding {
  manual: boolean;
  woke: boolean;
  /** The one-shot `at` timestamp this run was started for, if any. */
  oneShotAt?: number;
}

/** `task` with a run of it on record: over, when that was its one run or (`wokeLast`) its last wake. */
function withEnded(
  task: ScheduleTask,
  lastRun: NonNullable<ScheduleTask['lastRun']>,
  record: ScheduleRunRecord,
  { manual, woke, oneShotAt }: RunEnding
): { saved: ScheduleTask; wokeLast: boolean } {
  const wakes = woke ? (task.wakes ?? 0) + 1 : task.wakes;
  const oneShotDone = !manual && oneShotAt !== undefined && 'at' in task.when && task.when.at === oneShotAt;
  const hitWakeCap = isWakeCapReached(task, woke, wakes);
  const saved: ScheduleTask = {
    ...task,
    runs: task.runs + 1,
    ...(wakes !== undefined ? { wakes } : {}),
    lastRun,
    history: withRun(task.history, record),
    ...(oneShotDone || hitWakeCap ? { state: 'done' as const } : {}),
  };
  return { saved, wokeLast: hitWakeCap && !oneShotDone };
}

/** What a run failed with, and what else there is to say of it. */
function notedError(error: string | undefined, note: string | undefined): { error?: string } {
  const said = [error, note && capped(note)].filter(Boolean).join('; ');
  return said ? { error: said } : {};
}

/** An error as a run's record has it. */
export const capped = (text: string): string => (text.length > ERROR_LIMIT ? `${text.slice(0, ERROR_LIMIT - 1)}…` : text);

function isWakeCapReached(task: ScheduleTask, woke: boolean | undefined, wakes: number | undefined): boolean {
  return (
    woke === true &&
    task.run.kind === 'bash' &&
    task.run.wake?.max !== undefined &&
    (wakes ?? 0) >= task.run.wake.max
  );
}
