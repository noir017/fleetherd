import type {
  BackgroundTask,
  BackgroundTaskKind,
  BackgroundTaskState,
  BackgroundTasksView,
} from '../types.js';

/**
 * A conversation's background tasks, as claude-agent-acp reports them under the AIR `asyncTasks`
 * capability (daemon/acp-async-tasks.ts reads the wire): what is running, what ended, and which of
 * it the agent is waiting on.
 *
 * Pure: every event comes with the time it was read, and the board keeps no clock of its own.
 */

/** One async task event as read off the wire. */
export type AsyncTaskEvent =
  | {
      kind: 'spawned';
      id: string;
      name: string;
      /** The adapter's friendly type: `shell`, `workflow`, `monitor`, or the SDK's own. */
      taskType: string;
      description: string;
      canStop: boolean;
      outputFilePath?: string;
      toolCallId?: string;
    }
  | {
      kind: 'progress';
      id: string;
      description?: string;
      summary?: string;
      lastToolName?: string;
      totalTokens?: number;
      toolUses?: number;
      outputFilePath?: string;
      toolCallId?: string;
    }
  | {
      kind: 'state';
      id: string;
      state: BackgroundTaskState;
      summary?: string;
      outputFilePath?: string;
      toolCallId?: string;
    };

/**
 * claude-agent-acp's task type for a turn the agent runs with no prompt open ("Claude is working",
 * async-tasks.js autonomousTurnStarted, read in 0.119.2; 0.81 reports none).
 */
const OWN_TURN = 'turn';

/** Ended tasks kept for the page (Orca keeps settled rows apart, bounded; so does this). */
export const MAX_SETTLED_TASKS = 20;
/** Live tasks remembered at once; a harness that never ends any cannot grow this without bound. */
export const MAX_LIVE_TASKS = 64;

/** The adapter's task type (`friendlyTaskType` in claude-agent-acp's async-tasks.js) as a kind. */
export function taskKindOf(taskType: string): BackgroundTaskKind {
  switch (taskType) {
    case 'shell':
    case 'local_bash':
      return 'command';
    case 'workflow':
    case 'local_workflow':
      return 'workflow';
    case 'monitor':
    case 'local_monitor':
    case 'mcp':
      return 'monitor';
    default:
      return /agent|teammate/i.test(taskType) ? 'agent' : 'unknown';
  }
}

/**
 * Whether background work is something the agent is waiting on, as T3 Code decides it
 * (`backgroundWorkHoldsCompletion`, packages/shared/src/orchestrationV2PendingBackgroundWork.ts):
 * a subagent or a workflow is; a command or a monitor is as often a dev server or its watcher as a
 * wait, so it is not — except a command that only sleeps and reports, which is a timer the agent set
 * to check back (isSleepTimer). Anything the harness names that is none of these holds, as T3's
 * `background_task` does.
 */
export function holdsWork(kind: BackgroundTaskKind, command: string | undefined): boolean {
  switch (kind) {
    case 'agent':
    case 'workflow':
    case 'unknown':
      return true;
    case 'command':
      return isSleepTimer(command);
    case 'monitor':
    // The gateway's own run, not the harness's: a restart counts it apart (Scheduler.inFlightBash).
    case 'scheduled':
      return false;
    default: {
      const _exhaustive: never = kind;
      return Boolean(_exhaustive);
    }
  }
}

// T3 Code's isClaudeSleepTimer (apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts), as is.
const SLEEP_LITERAL = String.raw`\.?\d[\w.]*`;
const SLEEP_DURATION = String.raw`(?:${SLEEP_LITERAL}|\$\(\([\d\s+*/%-]+\)\)|\$\{\w+(?::?[-=]\d[\w.]*)?\}|\$\w+)`;
const SLEEP_OPERAND = String.raw`(?:${SLEEP_DURATION}|"${SLEEP_DURATION}"|'${SLEEP_LITERAL}')`;
// GNU sleep sums several durations (`sleep 1m 30s`).
const SLEEP_TIMER_START = new RegExp(String.raw`^[ \t\n]*sleep(?:[ \t]+${SLEEP_OPERAND})+[ \t]*(?:$|;|&&|\n)`);
// Bash separates words only with spaces and tabs, so `\s` would read `true\rnpm` as `true`.
const SLEEP_TIMER_REPORT = /^[ \t]*(?:$|(?:date|echo|printf|true|:)(?:[ \t]|$))/;

/**
 * A background command that only sleeps for a finite time, then at most prints the time or a note:
 * a timer the agent set to check back, which Claude wakes it for when it ends. Any other step
 * (`sleep 5 && npm run dev`) may never end, so that command is not a timer.
 */
export function isSleepTimer(command: string | undefined): boolean {
  const start = command === undefined ? null : SLEEP_TIMER_START.exec(command);
  if (command === undefined || start === null) return false;
  const steps = splitSleepTimerSteps(command.slice(start[0].length));
  return steps !== undefined && steps.every((step) => SLEEP_TIMER_REPORT.test(step));
}

/**
 * Splits at unquoted `;`, `&&` and newlines. Gives up on anything a report never needs that could
 * run or hide another command: pipes, `||`, a lone `&`, subshells, heredocs, substitutions, `${…}`,
 * `$'…'`, comments, and unbalanced quotes or escapes. T3's loop, cut into steps for the lint budget.
 */
function splitSleepTimerSteps(tail: string): string[] | undefined {
  const st: SplitState = { steps: [], step: '', quote: undefined };
  for (let index = 0; index < tail.length; index++) {
    const at = splitChar(st, tail, index);
    if (at === undefined) return undefined;
    index = at;
  }
  if (st.quote !== undefined) return undefined;
  st.steps.push(st.step);
  return st.steps;
}

interface SplitState {
  steps: string[];
  step: string;
  quote: string | undefined;
}

/** One character of splitSleepTimerSteps: the index it ended on, or undefined to give up. */
function splitChar(st: SplitState, tail: string, index: number): number | undefined {
  const char = tail[index] ?? '';
  const next = tail[index + 1] ?? '';
  if (st.quote === "'") {
    if (char === "'") st.quote = undefined;
    st.step += char;
    return index;
  }
  if (char === '\\') {
    if (next === '') return undefined;
    st.step += char + next;
    return index + 1;
  }
  if (char === '`' || (char === '$' && next !== '' && '({\'"'.includes(next))) return undefined;
  if (st.quote === '"') {
    if (char === '"') st.quote = undefined;
    st.step += char;
    return index;
  }
  return splitUnquoted(st, tail, index, char, next);
}

function splitUnquoted(st: SplitState, tail: string, index: number, char: string, next: string): number | undefined {
  if (char === "'" || char === '"') {
    st.quote = char;
    st.step += char;
    return index;
  }
  if (char === ';' || char === '\n' || (char === '&' && next === '&')) {
    st.steps.push(st.step);
    st.step = '';
    return char === '&' ? index + 1 : index;
  }
  if (char === '&' ? next !== '>' && tail[index - 1] !== '>' : '|()<#'.includes(char)) return undefined;
  st.step += char;
  return index;
}

function isTerminal(state: BackgroundTaskState): boolean {
  return state === 'completed' || state === 'failed' || state === 'stopped';
}

/** A board in plain data (BackgroundTaskBoard.snapshot); oldest first in both lists. */
export interface BackgroundTaskBoardSnapshot {
  live: BackgroundTaskEntry[];
  ended: BackgroundTaskEntry[];
  /** Absent when there was none, and from 3.105.0 or before, which had it in `live` as a task. */
  ownTurn?: string;
}

export type BackgroundTaskEntry = Entry;

function copyEntry(e: Entry): Entry {
  return { ...e, task: { ...e.task } };
}

interface Entry {
  task: Omit<BackgroundTask, 'hasOutput' | 'holds' | 'stoppable'>;
  canStop: boolean;
  /** Where the harness says the output is, on the agent's machine. Never leaves the gateway. */
  outputFilePath?: string;
  /** The command a `command` task runs, when the caller knew it (for isSleepTimer). */
  command?: string;
}

/**
 * The tasks of one agent session. Live tasks stay until their harness says they ended — never with
 * the turn — and the last MAX_SETTLED_TASKS that ended are kept beside them, apart, like Orca's
 * `settledTasks`.
 */
export class BackgroundTaskBoard {
  private readonly live = new Map<string, Entry>();
  /** Insertion order is end order: the oldest is the first to go. */
  private readonly ended = new Map<string, Entry>();
  /** The turn the agent is running by itself (OWN_TURN): it at work, not work it left running, so never in a view. */
  private ownTurn: string | undefined;
  /** Its harness says when it runs such a turn: from the first one on, nothing else need be guessed from. */
  private saysOwnTurns = false;

  /**
   * Apply one event; true when the board changed. `command` is what a `command` task runs, when the
   * caller knows it from the tool call that started it (the adapter's description is often the
   * Bash call's `description`, not its command). It may come with any event: a task the adapter
   * first announced from its level of running tasks learns its tool call only on a later one.
   */
  apply(ev: AsyncTaskEvent, now: number, command?: string): boolean {
    if (this.noteOwnTurn(ev)) return false;
    if (ev.kind !== 'spawned' && command !== undefined) {
      const entry = this.live.get(ev.id) ?? this.ended.get(ev.id);
      if (entry?.task.kind === 'command') entry.command = command;
    }
    switch (ev.kind) {
      case 'spawned':
        return this.spawned(ev, now, command);
      case 'progress':
        return this.progress(ev, now);
      case 'state':
        return this.state(ev, now);
      default: {
        const _exhaustive: never = ev;
        return Boolean(_exhaustive);
      }
    }
  }

  private noteOwnTurn(ev: AsyncTaskEvent): boolean {
    if (ev.kind === 'spawned' && ev.taskType === OWN_TURN) [this.ownTurn, this.saysOwnTurns] = [ev.id, true];
    else if (ev.id !== this.ownTurn) return false;
    else if (ev.kind === 'state' && isTerminal(ev.state)) this.ownTurn = undefined;
    return true;
  }

  /** The agent is running a turn nobody prompted, as far as its harness has said. */
  inOwnTurn(): boolean {
    return this.ownTurn !== undefined;
  }

  /** Whether this agent has ever said so (inOwnTurn): one that has not may be in such a turn all the same. */
  reportsOwnTurns(): boolean {
    return this.saysOwnTurns;
  }

  private spawned(ev: Extract<AsyncTaskEvent, { kind: 'spawned' }>, now: number, command: string | undefined): boolean {
    const kind = taskKindOf(ev.taskType);
    // A subagent that ended can be set going again under its id (Claude Code's SendMessage); nothing else can.
    if (this.live.has(ev.id) || (this.ended.has(ev.id) && kind !== 'agent')) return false;
    this.ended.delete(ev.id);
    if (this.live.size >= MAX_LIVE_TASKS) {
      const oldest = this.live.keys().next().value;
      if (oldest !== undefined) this.live.delete(oldest);
    }
    this.live.set(ev.id, {
      task: {
        id: ev.id,
        kind,
        name: ev.name || ev.description || ev.id,
        ...(ev.description && ev.description !== ev.name ? { description: ev.description } : {}),
        state: 'running',
        startedAt: now,
        lastAt: now,
        ...(ev.toolCallId ? { toolCallId: ev.toolCallId } : {}),
      },
      canStop: ev.canStop,
      ...(ev.outputFilePath ? { outputFilePath: ev.outputFilePath } : {}),
      ...(kind === 'command' ? { command: command ?? ev.description } : {}),
    });
    return true;
  }

  private progress(ev: Extract<AsyncTaskEvent, { kind: 'progress' }>, now: number): boolean {
    const live = this.live.get(ev.id);
    const entry = live ?? this.ended.get(ev.id);
    if (!entry) return false;
    if (ev.outputFilePath) entry.outputFilePath = ev.outputFilePath;
    if (ev.toolCallId) entry.task.toolCallId = ev.toolCallId;
    // An ended task's progress is the adapter re-publishing where its output went, nothing more.
    if (!live) return true;
    const t = entry.task;
    if (ev.description) {
      t.description = ev.description;
      if (entry.command === undefined && t.kind === 'command') entry.command = ev.description;
    }
    if (ev.summary) t.summary = ev.summary;
    if (ev.lastToolName) t.lastToolName = ev.lastToolName;
    if (ev.totalTokens !== undefined) t.totalTokens = ev.totalTokens;
    if (ev.toolUses !== undefined) t.toolUses = ev.toolUses;
    t.lastAt = now;
    return true;
  }

  private state(ev: Extract<AsyncTaskEvent, { kind: 'state' }>, now: number): boolean {
    const live = this.live.get(ev.id);
    const entry = live ?? this.ended.get(ev.id);
    if (!entry) return false;
    if (ev.outputFilePath) entry.outputFilePath = ev.outputFilePath;
    if (ev.toolCallId) entry.task.toolCallId = ev.toolCallId;
    if (ev.summary) entry.task.summary = ev.summary;
    if (!live) {
      // The adapter corrects a best-effort `stopped` once the real end arrives; running again is not a thing.
      if (isTerminal(ev.state)) entry.task.state = ev.state;
      return true;
    }
    entry.task.state = ev.state;
    entry.task.lastAt = now;
    if (!isTerminal(ev.state)) return true;
    entry.task.endedAt = now;
    this.live.delete(ev.id);
    this.settle(entry);
    return true;
  }

  private settle(entry: Entry): void {
    this.ended.delete(entry.task.id);
    this.ended.set(entry.task.id, entry);
    while (this.ended.size > MAX_SETTLED_TASKS) {
      const oldest = this.ended.keys().next().value;
      if (oldest === undefined) break;
      this.ended.delete(oldest);
    }
  }

  /** The board as data, for a gateway restart that leaves the child — and its tasks — running. */
  snapshot(): BackgroundTaskBoardSnapshot {
    return {
      live: [...this.live.values()].map(copyEntry),
      ended: [...this.ended.values()].map(copyEntry),
      ...(this.ownTurn !== undefined ? { ownTurn: this.ownTurn } : {}),
    };
  }

  /** Take over a board a previous gateway process kept (snapshot), replacing this one's. */
  restore(snap: BackgroundTaskBoardSnapshot): void {
    this.live.clear();
    this.ended.clear();
    this.ownTurn = snap.ownTurn;
    this.saysOwnTurns = snap.ownTurn !== undefined;
    for (const e of snap.live.slice(-MAX_LIVE_TASKS)) this.live.set(e.task.id, copyEntry(e));
    for (const e of snap.ended.slice(-MAX_SETTLED_TASKS)) this.ended.set(e.task.id, copyEntry(e));
  }

  /**
   * The child went away (`/kill`, a crash, idle reclaim) and its tasks with it: every live task ends
   * as `stopped`. True when there was one.
   */
  endAll(now: number): boolean {
    this.ownTurn = undefined;
    this.saysOwnTurns = false;
    if (this.live.size === 0) return false;
    for (const entry of [...this.live.values()]) {
      entry.task.state = 'stopped';
      entry.task.endedAt = now;
      entry.task.lastAt = now;
      this.settle(entry);
    }
    this.live.clear();
    return true;
  }

  view(): BackgroundTasksView {
    return {
      tasks: [...this.live.values()].map((e) => this.viewOf(e)),
      settled: [...this.ended.values()].reverse().map((e) => this.viewOf(e)),
    };
  }

  /** Whether the harness ever told of one, so that it is known to tell. */
  heardOfAny(): boolean {
    return this.live.size > 0 || this.ended.size > 0 || this.saysOwnTurns;
  }

  /** Live tasks, paused ones included. */
  running(): number {
    return this.live.size;
  }

  /** Live subagents of the harness's own. */
  agents(): number {
    let n = 0;
    for (const e of this.live.values()) if (e.task.kind === 'agent') n++;
    return n;
  }

  /** Live tasks the agent is waiting on (holdsWork). */
  holding(): number {
    let n = 0;
    for (const e of this.live.values()) if (holdsWork(e.task.kind, e.command)) n++;
    return n;
  }

  isLive(id: string): boolean {
    return this.live.has(id);
  }

  /** How an ended task ended, as far as the board knows; undefined while it runs or when unknown. */
  endedAs(id: string): BackgroundTaskState | undefined {
    return this.ended.get(id)?.task.state;
  }

  /** Whether a stop may be asked for: live, and the harness said it can stop it. */
  isStoppable(id: string): boolean {
    return this.live.get(id)?.canStop === true;
  }

  /** The output file the harness named for a task, live or ended. Never handed to a page. */
  outputPathOf(id: string): string | undefined {
    return (this.live.get(id) ?? this.ended.get(id))?.outputFilePath;
  }

  /** Live tasks nobody has heard from for longer than `ms`. */
  quietFor(now: number, ms: number): BackgroundTask[] {
    return [...this.live.values()].filter((e) => now - e.task.lastAt > ms).map((e) => this.viewOf(e));
  }

  private viewOf(e: Entry): BackgroundTask {
    const live = !isTerminal(e.task.state);
    return {
      ...e.task,
      stoppable: live && e.canStop,
      hasOutput: e.outputFilePath !== undefined,
      holds: live && holdsWork(e.task.kind, e.command),
    };
  }
}
