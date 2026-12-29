import '../i18n/d2c.js';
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
  | 'grant_required'
  | 'suggestion'
  | 'landing_hold';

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
  readonly blockingDir?: string;
  readonly blockingReason?: string;
  readonly summary: string;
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
  'grant_required',
  'suggestion',
  'landing_hold',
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
  if (!raw) return translate(locale, 'hist.actorSystem');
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
  if (raw.startsWith('plugin:')) {
    return raw.slice('plugin:'.length);
  }
  return raw;
}

export function summarizeScopeCommands(grant: ScopeGrantView): string[] {
  const out: string[] = [];
  if (grant.commands?.prepare) out.push(...grant.commands.prepare);
  if (grant.commands?.check) out.push(...grant.commands.check);
  if (grant.commands?.post) out.push(...grant.commands.post);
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
