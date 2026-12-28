import type { IterateMessageKey } from './i18n/iterate.js';
import type { JobStep } from './iterate-record.js';
import type { IterateItem, IterateRecord, Outcome, RecordDecision, RecordDelivery, RecordVerification, ShelfState } from './iterate.js';

/** It got as far as its merge, and nobody but its worker looked at it. One that went back for what it was not to change did not get there. */
export function unchecked({ commit, verdict, steps = [] }: Pick<IterateItem, 'commit' | 'verdict' | 'steps'>): boolean {
  const last = steps.at(-1);
  if (commit === undefined || verdict || last?.what === 'check') return false;
  let i = steps.length - 1;
  while (i >= 0 && (steps[i]!.what === 'wait' || (steps[i]!.what === 'work' && (steps[i]!.end === undefined || steps[i]!.bad === 'cut')))) i -= 1;
  const before = i >= 0 ? steps[i] : undefined;
  return before?.bad !== 'outside' && before?.what !== 'check';
}

/**
 * Single source of truth for interpreting delivery, verification, and manual decision facts
 * across record details, summaries, list grouping, main-topic job cards, daily summary cards,
 * `doneToday`, and verification/delivery statistics.
 */

export type RecordKind =
  | 'undelivered_blocked'
  | 'unverified_blocked'
  | 'bypassed_undelivered'
  | 'bypassed_unverified'
  | 'delivered_waiting'
  | 'delivered_landed'
  | 'verified_waiting'
  | 'verified_landed'
  | 'legacy_unverified'
  | 'refused'
  | 'rejected'
  | 'rejected_unchecked'
  | 'empty'
  | 'skipped'
  | 'conflict'
  | 'trouble'
  | 'unneeded'
  | 'declined'
  | 'picked'
  | 'none';

export interface RecordFacts {
  delivery: RecordDelivery;
  verification: RecordVerification;
  decision?: RecordDecision;
}

export interface OutcomeSubject {
  key?: string;
  outcome: Outcome;
  commit?: string;
  landed?: string;
  unchecked?: true;
  steps?: readonly Pick<JobStep, 'what' | 'end' | 'bad'>[];
  delivery?: RecordDelivery;
  verification?: RecordVerification;
  decision?: RecordDecision;
  shelf?: ShelfState;
}

export interface RecordInterpretation {
  kind: RecordKind;
  /** Completed with a valid delivery (never true for undelivered, manual bypass, or legacy unverified). */
  countsAsDelivered: boolean;
  /** Valid passing verification verdict (never true for waived/unchecked, manual bypass, undelivered, or legacy unverified). */
  countsAsVerifiedPassed: boolean;
  /** Manual bypass with gaps (listed separately; never counted as delivered or verified passed). */
  isManualBypass: boolean;
  /** Valid delivery or passing verification waiting for person acceptance or merge. */
  isPendingAccept: boolean;
  /** Blocked or failed before delivery/verification and waiting for person attention. */
  needsAttention: boolean;
  /** Legacy record without sufficient evidence to prove delivery or verification. */
  isLegacyUnverified: boolean;
  /** Counts toward `doneToday` (passed verification or completed with valid delivery). */
  countsAsDone: boolean;
}

export interface RecordStats {
  done: number;
  delivered: number;
  verifiedPassed: number;
  verifiedWaiting: number;
  verifiedLanded: number;
  deliveredUnchecked: number;
  deliveredWaiting: number;
  manualBypass: number;
  undeliveredBlocked: number;
  legacyUnverified: number;
}

/** Computes the separate delivery, verification, and manual decision facts when generating a job record. */
export function recordFacts(
  item: Pick<IterateItem, 'commit' | 'verdict' | 'steps'>,
  outcome: Outcome,
  decision?: RecordDecision,
): RecordFacts {
  const delivery: RecordDelivery = item.commit !== undefined ? 'delivered' : 'none';
  let verification: RecordVerification = 'none';
  if (item.commit !== undefined && item.verdict?.commit === item.commit) {
    verification = item.verdict.verdict === 'pass' ? 'passed' : 'failed';
  } else if (outcome === 'rejected') {
    verification = 'failed';
  } else if (item.commit !== undefined && unchecked(item)) {
    verification = 'waived';
  }
  return { delivery, verification, ...(decision !== undefined ? { decision } : {}) };
}

/** Whether a legacy record's steps prove an independent check passed after the last work step. */
function hasPassingCheckStep(steps: readonly Pick<JobStep, 'what' | 'end' | 'bad'>[] | undefined): boolean {
  if (!steps?.length) return false;
  let lastWork = -1;
  for (let i = 0; i < steps.length; i++) {
    if (steps[i]!.what === 'work') lastWork = i;
  }
  for (let i = steps.length - 1; i > lastWork; i--) {
    const s = steps[i]!;
    if (s.what === 'check') return s.end !== undefined && s.bad === undefined;
  }
  return false;
}

type Flags = Omit<RecordInterpretation, 'kind'>;
const NONE_FLAGS: Flags = {
  countsAsDelivered: false,
  countsAsVerifiedPassed: false,
  isManualBypass: false,
  isPendingAccept: false,
  needsAttention: false,
  isLegacyUnverified: false,
  countsAsDone: false,
};
const BLOCKED_FLAGS: Flags = { ...NONE_FLAGS, needsAttention: true };
const BYPASS_FLAGS: Flags = { ...NONE_FLAGS, isManualBypass: true };

const INTERPRETATIONS: Readonly<Record<RecordKind, Flags>> = {
  undelivered_blocked: BLOCKED_FLAGS,
  unverified_blocked: BLOCKED_FLAGS,
  bypassed_undelivered: BYPASS_FLAGS,
  bypassed_unverified: BYPASS_FLAGS,
  delivered_waiting: { ...NONE_FLAGS, isPendingAccept: true },
  delivered_landed: { ...NONE_FLAGS, countsAsDelivered: true, countsAsDone: true },
  verified_waiting: { ...NONE_FLAGS, countsAsDelivered: true, countsAsVerifiedPassed: true, isPendingAccept: true, countsAsDone: true },
  verified_landed: { ...NONE_FLAGS, countsAsDelivered: true, countsAsVerifiedPassed: true, countsAsDone: true },
  legacy_unverified: { ...NONE_FLAGS, isLegacyUnverified: true },
  refused: NONE_FLAGS,
  rejected: NONE_FLAGS,
  rejected_unchecked: NONE_FLAGS,
  empty: NONE_FLAGS,
  skipped: NONE_FLAGS,
  conflict: NONE_FLAGS,
  trouble: NONE_FLAGS,
  unneeded: NONE_FLAGS,
  declined: NONE_FLAGS,
  picked: NONE_FLAGS,
  none: NONE_FLAGS,
};

const MESSAGE_KEYS: Readonly<Record<RecordKind, IterateMessageKey>> = {
  undelivered_blocked: 'outcome.undeliveredBlocked',
  unverified_blocked: 'outcome.unverifiedBlocked',
  bypassed_undelivered: 'outcome.bypassedUndelivered',
  bypassed_unverified: 'outcome.bypassedUnverified',
  delivered_waiting: 'outcome.waitingAlone',
  delivered_landed: 'outcome.landedAlone',
  verified_waiting: 'outcome.waiting',
  verified_landed: 'outcome.landed',
  legacy_unverified: 'outcome.legacyUnverified',
  rejected_unchecked: 'outcome.rejectedAlone',
  refused: 'outcome.refused',
  rejected: 'outcome.rejected',
  empty: 'outcome.empty',
  skipped: 'outcome.skipped',
  conflict: 'outcome.conflict',
  trouble: 'outcome.trouble',
  unneeded: 'outcome.unneeded',
  declined: 'outcome.declined',
  picked: 'outcome.picked',
  none: 'outcome.none',
};

function classify(kind: RecordKind): RecordInterpretation {
  return { kind, ...INTERPRETATIONS[kind] };
}

function interpretStructured(r: OutcomeSubject): RecordKind {
  const { outcome, delivery, verification, decision } = r;
  if (decision === 'bypassed') {
    return delivery === 'delivered' ? 'bypassed_unverified' : 'bypassed_undelivered';
  }
  if (outcome === 'waiting' || outcome === 'landed') {
    if (delivery !== 'delivered') return 'undelivered_blocked';
    if (verification === 'passed') return outcome === 'waiting' ? 'verified_waiting' : 'verified_landed';
    if (verification === 'waived') return outcome === 'waiting' ? 'delivered_waiting' : 'delivered_landed';
    return 'unverified_blocked';
  }
  return interpretTerminal(r);
}

function interpretLegacy(r: OutcomeSubject): RecordKind {
  const { outcome, commit, landed, unchecked: alone, steps } = r;
  if (outcome === 'waiting' || outcome === 'landed') {
    const hasDelivery = commit !== undefined || landed !== undefined;
    if (!hasDelivery) return 'legacy_unverified';
    if (alone) return outcome === 'waiting' ? 'delivered_waiting' : 'delivered_landed';
    if (hasPassingCheckStep(steps)) return outcome === 'waiting' ? 'verified_waiting' : 'verified_landed';
    if (outcome === 'landed' && commit !== undefined && landed !== undefined && !steps?.some((s) => s.what === 'check' && s.bad !== undefined)) return 'verified_landed';
    return 'legacy_unverified';
  }
  return interpretTerminal(r);
}

function interpretTerminal(r: OutcomeSubject): RecordKind {
  switch (r.outcome) {
    case 'rejected':
      return r.unchecked ? 'rejected_unchecked' : 'rejected';
    case 'refused':
    case 'empty':
    case 'skipped':
    case 'conflict':
    case 'trouble':
    case 'unneeded':
    case 'declined':
    case 'picked':
    case 'none':
      return r.outcome;
    case 'waiting':
    case 'landed':
      return 'legacy_unverified';
    default: {
      const _exhaustive: never = r.outcome;
      throw new Error(`unknown outcome: ${String(_exhaustive)}`);
    }
  }
}

/** Single unified interpretation for any record, OverJob, or shelved item. */
export function interpretRecord(r: OutcomeSubject): RecordInterpretation {
  const hasStructured = r.delivery !== undefined || r.verification !== undefined || r.decision !== undefined;
  return classify(hasStructured ? interpretStructured(r) : interpretLegacy(r));
}

/** Maps a record's unified interpretation to its core i18n message key. */
export function outcomeMessageKey(r: OutcomeSubject): IterateMessageKey {
  return MESSAGE_KEYS[interpretRecord(r).kind];
}

/** Computes unified delivery, verification, bypass, and completion statistics over records (optionally since `since`). */
export function summarizeRecords(records: readonly IterateRecord[], since?: number): RecordStats {
  const stats: RecordStats = {
    done: 0,
    delivered: 0,
    verifiedPassed: 0,
    verifiedWaiting: 0,
    verifiedLanded: 0,
    deliveredUnchecked: 0,
    deliveredWaiting: 0,
    manualBypass: 0,
    undeliveredBlocked: 0,
    legacyUnverified: 0,
  };
  for (const r of records) {
    if (since !== undefined && r.at < since) continue;
    const interp = interpretRecord(r);
    if (interp.countsAsDone) stats.done += 1;
    if (interp.countsAsDelivered) stats.delivered += 1;
    if (interp.countsAsVerifiedPassed) stats.verifiedPassed += 1;
    if (interp.kind === 'verified_waiting') stats.verifiedWaiting += 1;
    else if (interp.kind === 'verified_landed') stats.verifiedLanded += 1;
    else if (interp.kind === 'delivered_landed') stats.deliveredUnchecked += 1;
    else if (interp.kind === 'delivered_waiting') stats.deliveredWaiting += 1;
    else if (interp.isManualBypass) stats.manualBypass += 1;
    else if (interp.needsAttention) stats.undeliveredBlocked += 1;
    else if (interp.isLegacyUnverified) stats.legacyUnverified += 1;
  }
  return stats;
}
