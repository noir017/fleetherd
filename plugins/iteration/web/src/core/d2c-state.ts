import '../i18n/lazy/d2c.js';
import { isZhLocale, translate } from './i18n.js';

export type MemoryCategory =
  | 'experience'
  | 'rejection'
  | 'constraint'
  | 'decision'
  | 'open_issue'
  | 'note';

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
  readonly createdBy: 'human' | 'agent';
  readonly createdById?: string;
  readonly updatedBy: 'human' | 'agent';
  readonly updatedById?: string;
  readonly humanProtected: boolean;
  readonly source: MemorySource;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface MemoryRevision {
  readonly id: number;
  readonly version: number;
  readonly op: string;
  readonly title?: string;
  readonly category?: string;
  readonly content: string;
  readonly author: 'human' | 'agent';
  readonly authorId?: string;
  readonly source: MemorySource;
  readonly createdAt: number;
}

export interface HistoryEventRow {
  readonly seq: number;
  readonly eventId: string;
  readonly iterationId: string;
  readonly taskId?: string;
  readonly taskTitle?: string;
  readonly attemptNo?: number;
  readonly kind: string;
  readonly actor?: string;
  readonly topicId?: string;
  readonly payloadJson: string;
  readonly createdAt: number;
}

export interface ManagerCallRow {
  readonly id: string;
  readonly iterationId: string;
  readonly taskId?: string;
  readonly kind: string;
  readonly reason: string;
  readonly agentId?: string;
  readonly topicId?: string;
  readonly turnId?: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly createdAt: number;
}

export interface RetrospectiveReportRow {
  readonly iterationId: string;
  readonly runNo: number;
  readonly state: string;
  readonly triggerReasons?: readonly string[];
  readonly agentId?: string;
  readonly model?: string;
  readonly topicId?: string;
  readonly reportMarkdown: string;
  readonly planVersionNo?: number;
  readonly planStatus?: string;
  readonly errorMessage?: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly startedAt: number;
  readonly finishedAt: number;
}

export interface ScopeGrantView {
  readonly grantId: string;
  readonly scopeId?: string;
  readonly host: string;
  readonly roots: readonly string[];
  readonly agents: readonly string[];
  readonly purposes: readonly string[];
  readonly commands?: {
    readonly prepare?: readonly string[];
    readonly check?: readonly string[];
    readonly post?: readonly string[];
  };
  readonly commandHashes?: {
    readonly prepare?: readonly string[];
    readonly check?: readonly string[];
    readonly post?: readonly string[];
  };
  readonly git?: {
    readonly targetBranches?: readonly string[];
    readonly allowPush?: boolean;
    readonly allowCheckoutFastForward?: boolean;
  };
  readonly approvedBy: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly revokedAt?: number;
  readonly active: boolean;
}

export type CollabLevel = 'observe' | 'assist' | 'manage' | 'none';

export interface CollabGrantView {
  readonly iterationId: string;
  readonly callerPluginId: string;
  readonly level: CollabLevel;
  readonly version: number;
  readonly updatedBy: string;
  readonly reason?: string;
  readonly updatedAt: number;
}

export type DecisionKind =
  | 'plan_review'
  | 'acceptance'
  | 'permission'
  | 'blocked'
  | 'suggestion'
  | 'landing_hold'
  | 'stray_files'
  | 'held_session'
  | 'grant_reauth';

export interface PendingDecisionItem {
  readonly id: string;
  readonly kind: DecisionKind;
  readonly iterationId: string;
  readonly iterationTitle: string;
  readonly taskId?: string;
  readonly taskTitle?: string;
  readonly versionNo?: number;
  readonly planFingerprint?: string;
  readonly requestId?: string;
  readonly suggestionId?: string;
  readonly callerPluginId?: string;
  readonly topicId?: string;
  readonly agentId?: string;
  readonly fallbackBranch?: string;
  readonly taskIds?: readonly string[];
  readonly targetRef?: string;
  readonly blockingDir?: string;
  readonly blockingReason?: string;
  readonly summary: string;
  readonly waitCode?: string;
  readonly detail?: string;
  readonly reasons?: readonly string[];
  readonly canInline: boolean;
  readonly targetTab?: string;
  readonly createdAt: number;
}

export const MEMORY_CATEGORIES: readonly ('all' | MemoryCategory)[] = [
  'all',
  'constraint',
  'decision',
  'experience',
  'rejection',
  'open_issue',
  'note',
];

export const DECISION_KINDS: readonly ('all' | DecisionKind)[] = [
  'all',
  'plan_review',
  'acceptance',
  'permission',
  'blocked',
  'suggestion',
  'landing_hold',
  'stray_files',
  'held_session',
  'grant_reauth',
];

export const COLLAB_LEVELS: readonly CollabLevel[] = ['observe', 'assist', 'manage', 'none'];

export function extractVersionConflictLatest(err: unknown): MemoryNote | null {
  const rec = err as { data?: { code?: unknown; latest?: unknown } } | null | undefined;
  if (!rec || !rec.data || rec.data.code !== 'version_conflict') {
    return null;
  }
  const latest = rec.data.latest;
  if (latest && typeof latest === 'object' && 'key' in latest && 'version' in latest) {
    return latest as MemoryNote;
  }
  return null;
}

export function formatShortTime(tsMs: number, locale: string): string {
  if (!tsMs || tsMs <= 0) return '—';
  try {
    return new Intl.DateTimeFormat(isZhLocale(locale) ? 'zh-CN' : 'en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(tsMs));
  } catch {
    return new Date(tsMs).toISOString().slice(0, 16).replace('T', ' ');
  }
}

export function formatActorLabel(actor: string | undefined, locale: string): string {
  const raw = (actor ?? '').trim();
  if (!raw || raw === 'system' || raw.startsWith('system:')) {
    return translate(locale, 'hist.actorSystem');
  }
  if (raw === 'scheduler' || raw.startsWith('scheduler:')) {
    return translate(locale, 'hist.actorScheduler');
  }
  if (raw.startsWith('human:')) {
    const name = raw.slice('human:'.length);
    return translate(locale, 'hist.actorHuman', { name });
  }
  if (raw.startsWith('worker:')) {
    return raw.slice('worker:'.length);
  }
  if (raw.startsWith('reviewer:')) {
    return raw.slice('reviewer:'.length);
  }
  if (raw.startsWith('manager:')) {
    return raw.slice('manager:'.length);
  }
  if (raw.startsWith('agent:')) {
    return raw.slice('agent:'.length);
  }
  if (raw.startsWith('plugin:')) {
    return raw.slice('plugin:'.length);
  }
  return raw;
}

const INTERNAL_TOKEN_KEYS: Record<string, string> = {
  receipt_submitted: 'hist.token.receipt_submitted',
  'approved via startup preview': 'hist.token.approved_startup',
  rework_or_task: 'hist.token.rework_or_task',
  plan_or_review: 'hist.token.plan_or_review',
  goal_achieved: 'hist.token.goal_achieved',
  queue_drained: 'hist.token.queue_drained',
  limits_reached: 'hist.token.limits_reached',
  passed: 'hist.token.passed',
  rejected: 'hist.token.rejected',
  accepted: 'hist.token.accepted',
  failed: 'hist.token.failed',
  running: 'hist.token.running',
  queued: 'hist.token.queued',
  done: 'hist.token.done',
  waiting_human: 'hist.token.waiting_human',
  verifying: 'hist.token.verifying',
  reworking: 'hist.token.reworking',
  blocked: 'hist.token.blocked',
  paused_scheduling: 'hist.token.paused_scheduling',
  paused_immediate: 'hist.token.paused_immediate',
  terminated: 'hist.token.terminated',
  superseded: 'hist.token.superseded',
};

const UUID_OR_RAW_ID_RE = /^[a-z0-9_.-]+:[0-9a-f-]{8,}$/i;

export function localizeHistoryToken(raw: string, locale: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const exactKey = INTERNAL_TOKEN_KEYS[trimmed.toLowerCase()];
  if (exactKey) return translate(locale, exactKey);
  // If it looks like a dotted event kind (e.g. "plan.version_approved"), translate via hist.kind.*
  if (/^[a-z0-9_]+(\.[a-z0-9_]+)+$/i.test(trimmed)) {
    const kKey = `hist.kind.${trimmed}`;
    const tr = translate(locale, kKey);
    if (tr !== kKey) return tr;
  }
  if (UUID_OR_RAW_ID_RE.test(trimmed)) return '';
  return trimmed;
}

export function formatHistoryResult(ev: HistoryEventRow, locale: string): string {
  const raw = ev.payloadJson;
  if (!raw || raw === '{}') return '';
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return '';
  }
  // Status transition (from -> to)
  if (typeof obj.from === 'string' && typeof obj.to === 'string' && obj.from && obj.to) {
    const fromLabel = localizeHistoryToken(obj.from, locale) || obj.from;
    const toLabel = localizeHistoryToken(obj.to, locale) || obj.to;
    const note = typeof obj.reason === 'string' ? localizeHistoryToken(obj.reason, locale) : '';
    const base = `${fromLabel} → ${toLabel}`;
    return note && note !== toLabel ? `${base} (${note})` : base;
  }
  for (const k of ['summary', 'reason', 'errorMessage', 'error', 'decision', 'outcome', 'status', 'title']) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) {
      const localized = localizeHistoryToken(v, locale);
      if (localized) return localized;
    }
  }
  return '';
}

export interface HistoryEventGroup {
  readonly key: string;
  readonly taskId?: string;
  readonly taskTitle?: string;
  readonly events: readonly HistoryEventRow[];
}

export function groupHistoryEventsByTask(events: readonly HistoryEventRow[]): HistoryEventGroup[] {
  const groups: { key: string; taskId?: string; taskTitle?: string; events: HistoryEventRow[] }[] = [];
  const byTask = new Map<string, { key: string; taskId?: string; taskTitle?: string; events: HistoryEventRow[] }>();
  for (const ev of events) {
    const tid = (ev.taskId ?? '').trim();
    if (!tid) {
      groups.push({ key: `ev:${ev.seq}`, events: [ev] });
      continue;
    }
    let g = byTask.get(tid);
    if (!g) {
      g = { key: `task:${tid}`, taskId: tid, taskTitle: ev.taskTitle, events: [] };
      byTask.set(tid, g);
      groups.push(g);
    }
    if (!g.taskTitle && ev.taskTitle) {
      g.taskTitle = ev.taskTitle;
    }
    g.events.push(ev);
  }
  return groups;
}

export function summarizeScopeCommands(grant: ScopeGrantView): string[] {
  const out: string[] = [];
  if (grant.commands?.prepare) out.push(...grant.commands.prepare);
  if (grant.commands?.check) out.push(...grant.commands.check);
  if (grant.commands?.post) out.push(...grant.commands.post);
  if (out.length === 0 && grant.commandHashes) {
    const hashes = [
      ...(grant.commandHashes.prepare ?? []),
      ...(grant.commandHashes.check ?? []),
      ...(grant.commandHashes.post ?? []),
    ];
    for (const h of hashes) {
      const trimmed = h.trim();
      if (!trimmed) continue;
      out.push(`hash:${trimmed.slice(0, 8)}`);
    }
  }
  return out;
}

export function filterDecisions(
  items: readonly PendingDecisionItem[],
  kind: 'all' | DecisionKind,
  iterationId: string,
): PendingDecisionItem[] {
  return items.filter((item) => {
    if (kind !== 'all' && item.kind !== kind) return false;
    if (iterationId && item.iterationId !== iterationId) return false;
    return true;
  });
}
