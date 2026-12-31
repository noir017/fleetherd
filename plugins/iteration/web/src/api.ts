import type { WebviewClient } from 'fleetherd-webview-sdk';
import { isCoded, say, type Said, type T } from './i18n.js';

export interface ActorRef {
  readonly kind: string;
  readonly id: string;
  readonly agent?: string;
}

export interface Counts {
  readonly total: number;
  readonly working: number;
  readonly waiting: number;
  readonly queued: number;
  readonly done: number;
}

export interface Candidate {
  readonly agent: string;
  readonly host?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly followUpPrefix?: string;
}

export interface TimeWindow {
  readonly start: string;
  readonly end: string;
}

export interface LimitsConfig {
  readonly timezone?: string;
  readonly window?: TimeWindow;
  readonly deadline?: number;
  readonly maxTasks?: number;
  readonly dailyTokenLimit?: number;
  readonly quotaReservePct?: number;
}

export interface AgentQuotaInfo {
  readonly agent: string;
  readonly status: 'ok' | 'below_reserve' | 'unknown';
  readonly remainingPct?: number;
  readonly resetsAt?: number;
}

export interface LimitsStatus {
  readonly active: boolean;
  readonly blockedBy?: 'window' | 'daily_tokens' | 'deadline' | 'max_tasks' | 'quota_reserve';
  readonly resumeAt?: number;
  readonly timezone?: string;
  readonly todayTokens: number;
  readonly todayTurns: number;
  readonly unknownTurns?: number;
  readonly tasksDone: number;
  readonly quotaStatus?: 'ok' | 'below_reserve' | 'unknown';
  readonly quotaAgents?: readonly AgentQuotaInfo[];
}

export interface Summary {
  readonly id: string;
  readonly title: string;
  readonly state: string;
  readonly reason?: Said;
  readonly stop?: string;
  readonly goalCriteria?: string;
  readonly constraints?: string;
  readonly host: string;
  readonly root: string;
  readonly workspace?: string;
  readonly targetBranch?: string;
  readonly tag?: string;
  readonly baselineOid?: string;
  readonly concurrency: number;
  readonly verification: string;
  readonly acceptance: string;
  readonly workers?: readonly Candidate[];
  readonly method?: string;
  readonly counts: Counts;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly needs?: number;
  readonly reworkLimit?: number;
  readonly current?: { readonly task: string; readonly title: string; readonly agent?: string };
  readonly landing?: {
    readonly pending: number;
    readonly branch: string;
    readonly reason?: string;
    readonly detail?: Said;
    readonly resolving?: boolean;
    readonly agent?: string;
    readonly topicId?: string;
    readonly waitUntil?: number;
  };
  readonly mainTopicId?: string;
  readonly limits?: LimitsStatus;
  readonly waitUntil?: number;
  readonly actions?: readonly string[];
}

export interface Verdict {
  readonly decision: string;
  readonly basis?: string;
  readonly by: ActorRef;
  readonly self?: boolean;
  readonly askPerson?: boolean;
  readonly at: number;
}

export interface Acceptance {
  readonly decision?: string;
  readonly by: ActorRef;
  readonly auto?: boolean;
  readonly anyway?: boolean;
  readonly reason?: string;
  readonly at: number;
}

export interface Conflict {
  readonly target: string;
  readonly targetAt?: string;
  readonly source?: string;
  readonly sourceAt?: string;
  readonly worktree?: string;
  readonly goal?: string;
  readonly files?: readonly string[];
  readonly error?: string;
  readonly fallback?: boolean;
}

export interface CheckFailure {
  readonly target: string;
  readonly targetAt?: string;
  readonly source?: string;
  readonly sourceAt?: string;
  readonly candidate?: string;
  readonly worktree?: string;
  readonly goal?: string;
  readonly command: string;
  readonly status?: string;
  readonly exitCode?: number;
  readonly output?: string;
  readonly truncated?: boolean;
  readonly execId?: string;
  readonly fallback?: boolean;
}

export interface CheckSummary {
  readonly candidate: string;
  readonly count: number;
}

export interface Delivery {
  readonly kind: string;
  readonly target?: string;
  readonly from?: string;
  readonly to?: string;
  readonly method?: string;
  readonly fallback?: { readonly branch: string; readonly tip?: string; readonly reason?: string; readonly detail?: Said; readonly landedTo?: string };
  readonly conflict?: Conflict;
  readonly checkFailure?: CheckFailure;
  readonly check?: CheckSummary;
  readonly at?: number;
}

export interface TaskRow {
  readonly id: string;
  readonly title: string;
  readonly phase: string;
  readonly waitReason?: string;
  readonly waitDetail?: Said;
  readonly approved: boolean;
  readonly needs?: readonly string[];
  readonly revision: number;
  readonly specRev?: number;
  readonly outputRev?: number;
  readonly agent?: string;
  readonly effectiveAgent?: string;
  readonly effectiveModel?: string;
  readonly effectiveMethod?: string;
  readonly overrides?: readonly string[];
  readonly workTopicId?: string;
  readonly reviewTopicId?: string;
  readonly runState?: string;
  readonly takenOver?: { readonly by: ActorRef; readonly at: number; readonly reason?: string };
  readonly gaps?: readonly string[];
  readonly review?: Verdict;
  readonly accepted?: boolean;
  readonly acceptance?: Acceptance;
  readonly delivery?: Delivery;
  readonly landing?: { readonly state: string; readonly branch?: string; readonly reason?: string; readonly detail?: Said; readonly waitUntil?: number };
  readonly staleInputs?: readonly { readonly task: string; readonly usedRev: number; readonly nowRev: number }[];
  readonly git?: { readonly head?: string; readonly commits?: number; readonly filesTotal?: number };
  readonly reply?: { readonly status: string; readonly chars?: number };
  readonly source?: ActorRef;
  readonly actions?: readonly string[];
  readonly waitUntil?: number;
  readonly reworks?: number;
  readonly priority?: number;
  readonly position?: number;
  readonly verify?: string;
}

export interface Board {
  readonly iteration: Summary;
  readonly tasks: readonly TaskRow[];
  readonly taskOrder?: readonly string[];
  readonly seq: number;
  readonly incremental?: boolean;
  readonly unchanged?: boolean;
}

/** Merge an incremental or unchanged board response into the previous full board. */
export function mergeBoard(prev: Board | undefined, incoming: Board): Board {
  if (incoming.unchanged && prev) {
    return incoming.seq > prev.seq ? { ...prev, seq: incoming.seq } : prev;
  }
  if (incoming.incremental && prev) {
    const byId = new Map(prev.tasks.map((r) => [r.id, r]));
    for (const r of incoming.tasks) byId.set(r.id, r);
    let tasks: TaskRow[];
    if (incoming.taskOrder?.length) {
      tasks = [];
      for (const id of incoming.taskOrder) {
        const row = byId.get(id);
        if (row) tasks.push(row);
      }
    } else {
      const seen = new Set<string>();
      tasks = prev.tasks.map((r) => {
        seen.add(r.id);
        return byId.get(r.id) ?? r;
      });
      for (const r of incoming.tasks) if (!seen.has(r.id)) tasks.push(r);
    }
    return { iteration: incoming.iteration, tasks, seq: incoming.seq };
  }
  return incoming;
}
export interface GitFacts {
  readonly branch: string;
  readonly base: string;
  readonly head: string;
  readonly commits: number;
  readonly files?: readonly string[];
  readonly filesTotal: number;
  readonly dirty?: readonly string[];
  readonly dirtyTotal: number;
}

export interface Output {
  readonly task: string;
  readonly rev: number;
  readonly runId: string;
  readonly manifest: {
    readonly inspected?: boolean;
    readonly reply: { readonly status: string; readonly topicId?: string; readonly chars: number };
    readonly git?: GitFacts;
    readonly gaps?: readonly string[];
  };
  readonly review?: Verdict;
  readonly acceptance?: Acceptance;
  readonly delivery?: Delivery;
  readonly body?: string;
  readonly createdAt: number;
}

export interface Run {
  readonly id: string;
  readonly role: string;
  readonly agent: string;
  readonly model?: string;
  readonly method?: string;
  readonly topicId?: string;
  readonly state: string;
  readonly cwd?: string;
  readonly branch?: string;
  readonly baseOid?: string;
  readonly error?: Said;
  readonly reason?: string;
  readonly brief?: string;
  readonly takenOver?: { readonly by: ActorRef; readonly at: number; readonly reason?: string };
  readonly outputRev?: number;
  readonly startedAt: number;
  readonly endedAt?: number;
}

export interface TaskDetail extends TaskRow {
  readonly spec: {
    readonly title: string;
    readonly body?: string;
    readonly criteria?: string;
    readonly agent?: string;
    readonly model?: string;
    readonly method?: string;
    readonly source?: ActorRef;
    readonly verify?: string;
    readonly selfAccept?: boolean;
  };
  readonly outputs: readonly Output[];
  readonly runs: readonly Run[];
}

export interface Decision {
  readonly id: string;
  readonly iteration: string;
  readonly iterationTitle?: string;
  readonly kind: string;
  readonly since?: number;
  readonly detail?: Said;
  readonly row?: TaskRow;
  readonly actions?: readonly string[];
}

export interface TaskInput {
  readonly title: string;
  readonly body?: string;
  readonly criteria?: string;
  readonly agent?: string;
  readonly model?: string;
  readonly method?: string;
  readonly needs?: readonly string[];
  readonly ref?: string;
  readonly verify?: string;
}

export interface Changed {
  readonly tasks?: readonly TaskRow[];
  readonly needs?: number;
  readonly iteration?: Summary;
}

export interface HistoryItem {
  readonly seq: number;
  readonly at: number;
  readonly kind: string;
  readonly task?: string;
  readonly actor?: ActorRef;
  readonly text?: string;
  readonly data?: unknown;
}

export interface MemorySource {
  readonly kind: string;
  readonly ref?: string;
  readonly note?: string;
}

export interface MemoryNote {
  readonly space: string;
  readonly key: string;
  readonly title?: string;
  readonly category?: string;
  readonly tags?: readonly string[];
  readonly content: string;
  readonly pinned: boolean;
  readonly priority: number;
  readonly archived: boolean;
  readonly version: number;
  readonly createdBy: string;
  readonly createdById?: string;
  readonly updatedBy: string;
  readonly updatedById?: string;
  readonly humanProtected: boolean;
  readonly source: MemorySource;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly archivedAt?: number;
}

export interface MemoryRevision {
  readonly id: number;
  readonly space: string;
  readonly key: string;
  readonly version: number;
  readonly op: string;
  readonly title?: string;
  readonly category?: string;
  readonly tags?: readonly string[];
  readonly content: string;
  readonly pinned: boolean;
  readonly priority: number;
  readonly archived: boolean;
  readonly author: string;
  readonly authorId?: string;
  readonly source: MemorySource;
  readonly createdAt: number;
}

export interface MemoryListResult {
  readonly iteration: string;
  readonly space: string;
  readonly notes: readonly MemoryNote[];
  readonly total: number;
  readonly hasMore: boolean;
}

export interface MemoryNoteResult {
  readonly iteration: string;
  readonly space: string;
  readonly note: MemoryNote;
  readonly revisions?: readonly MemoryRevision[];
}

export interface MemoryPutResult {
  readonly iteration: string;
  readonly space: string;
  readonly note: MemoryNote;
  readonly created?: boolean;
  readonly deduplicated?: boolean;
}

export interface MemoryDeleteResult {
  readonly iteration: string;
  readonly space: string;
  readonly key: string;
  readonly mode: string;
  readonly version: number;
  readonly note?: MemoryNote;
  readonly deduplicated?: boolean;
}

export interface Failure {
  readonly message: string;
  readonly rpcCode?: number;
  readonly reason?: string;
}

const METHOD_NOT_FOUND = -32601;
const rpcCodeOf = (err: unknown): unknown => (err && typeof err === 'object' ? (err as { rpcCode?: unknown }).rpcCode : undefined);

/** A failed call as the page shows it: the plugin's sentence in the page's language, and whether the version moved under the person. */
export function failure(err: unknown, t: T): Failure {
  if (err && typeof err === 'object') {
    const e = err as { message?: unknown; data?: unknown };
    const data = e.data && typeof e.data === 'object' ? (e.data as { reason?: unknown }) : undefined;
    return {
      message: isCoded(data) ? say(t, data) : typeof e.message === 'string' ? e.message : String(err),
      ...(typeof rpcCodeOf(err) === 'number' ? { rpcCode: rpcCodeOf(err) as number } : {}),
      ...(typeof data?.reason === 'string' ? { reason: data.reason } : {}),
    };
  }
  return { message: String(err) };
}

/**
 * The plugin's page methods. A method the plugin does not have yet answers -32601 once; the page remembers that
 * and hides what needs it, so a page newer than its plugin degrades instead of failing on every click.
 */
export class Api {
  readonly missing = new Set<string>();

  constructor(private readonly client: WebviewClient) {}

  has(method: string): boolean {
    return !this.missing.has(method);
  }

  async call<R>(method: string, params?: unknown): Promise<R> {
    try {
      return (await this.client.call(method, params)) as R;
    } catch (err) {
      if (rpcCodeOf(err) === METHOD_NOT_FOUND) this.missing.add(method);
      throw err;
    }
  }

  /** Like `call`, but a method the plugin lacks gives `undefined`. */
  async optional<R>(method: string, params?: unknown): Promise<R | undefined> {
    if (this.missing.has(method)) return undefined;
    try {
      return await this.call<R>(method, params);
    } catch (err) {
      if (this.missing.has(method)) return undefined;
      throw err;
    }
  }

  list(): Promise<{ iterations: Summary[] }> {
    return this.call('ui.iterations.list');
  }

  board(iteration: string, sinceSeq?: number): Promise<Board> {
    return this.call('ui.iteration.board', sinceSeq && sinceSeq > 0 ? { iteration, sinceSeq } : { iteration });
  }

  task(iteration: string, task: string, body = false): Promise<TaskDetail> {
    return this.call('ui.iteration.task', { iteration, task, body });
  }

  decisions(iteration?: string): Promise<{ items: Decision[]; seq?: number } | undefined> {
    return this.optional('ui.decisions.list', iteration ? { iteration } : {});
  }
}

export const requestId = (): string => crypto.randomUUID();
