import type { BoardTaskCard, RunBrief } from './board-state.js';
import { waitReasonText } from './wait-reason.js';

type T = (key: string, vars?: Record<string, string | number>) => string;

export type Section = 'needs' | 'doing' | 'queue' | 'done';
export type Tone = 'ok' | 'warn' | 'err' | 'dim';

export interface Fact {
  readonly key: string;
  readonly text: string;
  readonly tone?: Tone;
}

const DONE = new Set(['accepted', 'skipped', 'cancelled']);
const RUN_OVER = new Set(['succeeded', 'failed', 'stopped']);
/** Outcome codes whose meaning is known; any other code is not turned into a guess. */
const KNOWN_REASONS = new Set([
  'missing_receipt_exhausted',
  'worker_reported_failure',
  'turn_failed',
  'turn_error',
  'turn_stopped',
  'session_lost',
  'session_broken',
  'session_stopped',
  'session_length_threshold',
  'human_terminated',
]);

/** Every task is in one place: what waits for the person goes first whatever else it is. */
export function sectionOf(card: BoardTaskCard, withTodo: ReadonlySet<string>): Section {
  if (withTodo.has(card.id)) return 'needs';
  // A task waiting on the plan is settled by the plan's own to-do, which is listed once.
  if (card.column === 'waiting_human' && card.status === 'pending_approval') return 'queue';
  if (card.column === 'waiting_human') return 'needs';
  if (card.column === 'running' || card.column === 'verifying') return 'doing';
  if (card.column === 'done' || DONE.has(card.status)) return 'done';
  return 'queue';
}

export function shortSha(sha: string | undefined): string {
  return (sha ?? '').slice(0, 8);
}

function runOver(run: RunBrief | undefined): boolean {
  return !!run && RUN_OVER.has(run.state);
}

/** What came of the latest run, said only from what the plugin recorded. */
export function runFacts(run: RunBrief | undefined, t: T): Fact[] {
  if (!run) return [];
  if (run.delivered) return [{ key: 'run', text: t('it.fact.delivered', { n: run.attemptNo }), tone: 'ok' }];
  if (!runOver(run)) {
    if (run.state === 'paused') return [{ key: 'run', text: t('it.fact.runPaused', { n: run.attemptNo }), tone: 'warn' }];
    if (run.state === 'taken_over') return [{ key: 'run', text: t('it.fact.runTakenOver', { n: run.attemptNo }), tone: 'warn' }];
    return [{ key: 'run', text: t('it.fact.running', { n: run.attemptNo }) }];
  }
  const out: Fact[] = [{ key: 'run', text: t('it.fact.notDelivered', { n: run.attemptNo }), tone: 'warn' }];
  const code = run.outcomeReason ?? '';
  if (KNOWN_REASONS.has(code)) out.push({ key: 'reason', text: t(`it.reason.${code}`), tone: 'warn' });
  return out;
}

/** The commit the worktree ended on is what git shows, not a delivery: it is said apart from it. */
export function workFacts(card: BoardTaskCard, t: T): Fact[] {
  const parts: string[] = [];
  if (card.headCommit) parts.push(t('it.fact.commit', { sha: shortSha(card.headCommit) }));
  if ((card.changedFileCount ?? 0) > 0) parts.push(t('it.fact.files', { n: card.changedFileCount ?? 0 }));
  return parts.length ? [{ key: 'git', text: parts.join(' · '), tone: 'dim' }] : [];
}

export function verifyFact(card: BoardTaskCard, t: T): Fact | null {
  const v = card.verificationOutcome;
  if (!v || v === 'none') return null;
  const tone: Tone | undefined =
    v === 'passed' ? 'ok' : v === 'rejected' || v === 'failed' ? 'err' : v === 'invalidated' || v === 'paused' || v === 'taken_over' ? 'warn' : undefined;
  return { key: 'verify', text: t(`it.verify.${v}`), ...(tone ? { tone } : {}) };
}

export function mergeFact(card: BoardTaskCard, t: T): Fact | null {
  if (card.acceptStatus === 'landing_failed' || card.landingStatus === 'failed') return { key: 'merge', text: t('it.merge.failed'), tone: 'err' };
  if (card.landingStatus === 'waiting_human') return { key: 'merge', text: t('it.merge.waiting'), tone: 'warn' };
  if (card.acceptStatus !== 'accepted') return null;
  return card.landingStatus === 'succeeded'
    ? { key: 'merge', text: t('it.merge.landed'), tone: 'ok' }
    : { key: 'merge', text: t('it.merge.accepted'), tone: 'ok' };
}

/** Run, what reached the plugin, the check and the merge, in that order, each only when recorded. */
export function stageFacts(card: BoardTaskCard, t: T): Fact[] {
  const out = [...runFacts(card.lastRun, t), ...workFacts(card, t)];
  const v = verifyFact(card, t);
  if (v) out.push(v);
  const m = mergeFact(card, t);
  if (m) out.push(m);
  return out;
}

/** Reasons that say only that the person is needed, not why: kept out of the first line. */
const GENERIC_WAITS = new Set(['waiting_human_failed', 'waiting_human']);

/**
 * What a row that needs the person says: the most specific known reason first, the other facts after it
 * without repeating it, and the plugin's generic reason only as a note for the open row.
 */
export function needsLines(card: BoardTaskCard, t: T): { readonly headline: string; readonly facts: Fact[]; readonly note: string } {
  const run = card.lastRun;
  const work = workFacts(card, t);
  const verify = verifyFact(card, t);
  const merge = mergeFact(card, t);
  const waitText = card.waitingSummary ? waitReasonText(card.waitingSummary, t) : '';
  const generic = !card.waitingSummary || GENERIC_WAITS.has(card.waitingSummary.trim().split(/[:\s]/)[0] ?? '');
  const rest = (...xs: (Fact | null)[]) => xs.filter((x): x is Fact => x !== null);
  if (run && runOver(run) && !run.delivered) {
    const code = run.outcomeReason ?? '';
    return {
      headline: [t('it.fact.noResult'), ...(KNOWN_REASONS.has(code) ? [t(`it.reason.${code}`)] : [])].join(' · '),
      facts: [{ key: 'run', text: t('it.fact.attempt', { n: run.attemptNo }) }, ...work, ...rest(verify, merge)],
      note: waitText,
    };
  }
  if (merge && merge.tone !== 'ok') return { headline: merge.text, facts: [...runFacts(run, t), ...work, ...rest(verify)], note: waitText };
  if (verify?.tone === 'err') return { headline: verify.text, facts: [...runFacts(run, t), ...work], note: waitText };
  return { headline: generic ? '' : waitText, facts: stageFacts(card, t), note: generic ? waitText : '' };
}

/** The few words at the end of a row. */
export function rowState(card: BoardTaskCard, t: T): { readonly text: string; readonly tone?: Tone } {
  const run = card.lastRun;
  switch (card.status) {
    case 'running':
      if (run?.state === 'paused') return { text: t('it.state.paused'), tone: 'warn' };
      if (run?.state === 'taken_over') return { text: t('it.state.takenOver'), tone: 'warn' };
      return { text: t('it.state.running') };
    case 'verifying':
      return { text: t('it.state.verifying') };
    case 'pending_accept':
      return { text: t('it.state.pendingAccept'), tone: 'warn' };
    case 'pending_approval':
      return { text: t('it.state.pendingApproval'), tone: 'warn' };
    case 'reopened':
      return { text: t('it.state.reopened') };
    case 'queued':
      return card.dependsOn?.length ? { text: t('it.state.after', { ids: card.dependsOn.join(', ') }), tone: 'dim' } : { text: t('it.state.queued'), tone: 'dim' };
    case 'accepted':
      return card.landingStatus === 'succeeded' ? { text: t('it.merge.landed'), tone: 'ok' } : { text: t('it.state.done'), tone: 'ok' };
    case 'skipped':
      return { text: t('it.state.skipped'), tone: 'dim' };
    case 'cancelled':
      return { text: t('it.state.cancelled'), tone: 'dim' };
    case 'blocked':
    case 'failed':
      return { text: blockedState(card, t), tone: 'err' };
    default:
      return { text: card.status };
  }
}

function blockedState(card: BoardTaskCard, t: T): string {
  const run = card.lastRun;
  if (card.landingStatus === 'failed' || card.acceptStatus === 'landing_failed') return t('it.state.mergeStuck');
  if (card.verificationOutcome === 'rejected' || card.verificationOutcome === 'failed') return t('it.state.checkStuck');
  if (run && runOver(run) && !run.delivered && run.outcomeReason === 'missing_receipt_exhausted') return t('it.state.deliveryStuck');
  if (run && (run.outcomeReason === 'turn_failed' || run.outcomeReason === 'turn_error')) return t('it.state.runStuck');
  return t(card.status === 'failed' ? 'it.state.failed' : 'it.state.blocked');
}

/** Where a press on the title goes: the latest run's conversation, or why there is none. */
export function titleTarget(card: BoardTaskCard): { readonly topicId: string } | { readonly none: 'never_run' | 'no_topic' } {
  const run = card.lastRun;
  if (run?.topicId) return { topicId: run.topicId };
  if (card.activeTopicId) return { topicId: card.activeTopicId };
  return { none: run || card.currentAttempt > 0 ? 'no_topic' : 'never_run' };
}

export function agentOf(card: BoardTaskCard): string {
  if (card.status === 'verifying' && card.verifyAgentId) return card.verifyAgentId;
  return card.lastRun?.agentId ?? card.activeAgentId ?? '';
}
