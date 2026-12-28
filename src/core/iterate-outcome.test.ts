import { describe, expect, it } from 'vitest';
import { tIterateOn } from './i18n/iterate.js';
import { cardText, recordText } from './iterate-messages.js';
import { interpretRecord, outcomeMessageKey, recordFacts, summarizeRecords } from './iterate-outcome.js';
import type { IterateRecord, Iteration } from './iterate.js';

const baseRec = (over: Partial<IterateRecord>): IterateRecord => ({
  key: '1',
  at: Date.UTC(2026, 0, 5, 2, 0),
  outcome: 'waiting',
  title: 'Draft chapter',
  ...over,
});

describe('iterate-outcome unified interpretation', () => {
  it('classifies undelivered blocked jobs as needing attention without counting as delivered or verified', () => {
    const rec = baseRec({ outcome: 'waiting', delivery: 'none', verification: 'none', note: 'agent failed before hand-in' });
    expect(interpretRecord(rec)).toEqual({
      kind: 'undelivered_blocked',
      countsAsDelivered: false,
      countsAsVerifiedPassed: false,
      isManualBypass: false,
      isPendingAccept: false,
      needsAttention: true,
      isLegacyUnverified: false,
      countsAsDone: false,
    });
    expect(tIterateOn('zh-CN', undefined, outcomeMessageKey(rec))).toContain('未交付');
    expect(tIterateOn('en', undefined, outcomeMessageKey(rec))).toContain('not delivered');
    const detail = recordText(rec, { branch: undefined, locale: 'zh-CN', tz: 'UTC', evidenceDir: '/tmp' });
    expect(detail).toContain('未交付');
    expect(detail).toContain('agent failed before hand-in');
    expect(detail).not.toContain('验收通过');
  });

  it('classifies manual bypass with gaps separately without counting as delivered, verified, or done', () => {
    const undelivered = baseRec({ outcome: 'landed', delivery: 'none', verification: 'none', decision: 'bypassed', note: 'timed out' });
    const unverified = baseRec({ outcome: 'landed', commit: 'hand-in 1', delivery: 'delivered', verification: 'failed', decision: 'bypassed', note: 'check failed' });

    expect(interpretRecord(undelivered)).toMatchObject({
      kind: 'bypassed_undelivered',
      isManualBypass: true,
      countsAsDelivered: false,
      countsAsVerifiedPassed: false,
      countsAsDone: false,
    });
    expect(interpretRecord(unverified)).toMatchObject({
      kind: 'bypassed_unverified',
      isManualBypass: true,
      countsAsDelivered: false,
      countsAsVerifiedPassed: false,
      countsAsDone: false,
    });

    expect(tIterateOn('zh-CN', undefined, outcomeMessageKey(undelivered))).toContain('人工放行');
    expect(tIterateOn('zh-CN', undefined, outcomeMessageKey(undelivered))).toContain('未交付');
    expect(tIterateOn('en', undefined, outcomeMessageKey(undelivered))).toContain('manually bypassed');
    expect(tIterateOn('en', undefined, outcomeMessageKey(unverified))).toContain('manually bypassed');
    expect(recordText(undelivered, { branch: undefined, locale: 'zh-CN', tz: 'UTC', evidenceDir: '/tmp' })).toContain('timed out');
  });

  it('distinguishes waived verification (delivered) from passing verification and separates waiting from landed', () => {
    const deliveredWaiting = baseRec({ outcome: 'waiting', commit: 'hand-in 1', delivery: 'delivered', verification: 'waived', unchecked: true });
    const deliveredLanded = baseRec({ outcome: 'landed', commit: 'hand-in 2', delivery: 'delivered', verification: 'waived', unchecked: true });
    const verifiedWaiting = baseRec({ outcome: 'waiting', commit: 'hand-in 3', delivery: 'delivered', verification: 'passed' });
    const verifiedLanded = baseRec({ outcome: 'landed', commit: 'hand-in 4', delivery: 'delivered', verification: 'passed' });

    expect(interpretRecord(deliveredWaiting)).toMatchObject({
      kind: 'delivered_waiting',
      countsAsDelivered: false,
      countsAsVerifiedPassed: false,
      isPendingAccept: true,
      countsAsDone: false,
    });
    expect(interpretRecord(deliveredLanded)).toMatchObject({
      kind: 'delivered_landed',
      countsAsDelivered: true,
      countsAsVerifiedPassed: false,
      isPendingAccept: false,
      countsAsDone: true,
    });
    expect(interpretRecord(verifiedWaiting)).toMatchObject({
      kind: 'verified_waiting',
      countsAsDelivered: true,
      countsAsVerifiedPassed: true,
      isPendingAccept: true,
      countsAsDone: true,
    });
    expect(interpretRecord(verifiedLanded)).toMatchObject({
      kind: 'verified_landed',
      countsAsDelivered: true,
      countsAsVerifiedPassed: true,
      isPendingAccept: false,
      countsAsDone: true,
    });

    const stats = summarizeRecords([deliveredWaiting, deliveredLanded, verifiedWaiting, verifiedLanded]);
    expect(stats).toEqual({
      done: 3,
      delivered: 3,
      verifiedPassed: 2,
      verifiedWaiting: 1,
      verifiedLanded: 1,
      deliveredUnchecked: 1,
      deliveredWaiting: 1,
      manualBypass: 0,
      undeliveredBlocked: 0,
      legacyUnverified: 0,
    });
  });

  it('marks legacy records lacking evidence as legacy_unverified without counting them, while preserving proved legacy records', () => {
    const missingEvidence = baseRec({ key: '10', outcome: 'waiting' });
    const commitOnlyNoSteps = baseRec({ key: '11', outcome: 'waiting', commit: 'abc1234' });
    const legacyWaived = baseRec({ key: '12', outcome: 'landed', commit: 'hand-in 1', unchecked: true });
    const legacyVerified = baseRec({
      key: '13',
      outcome: 'waiting',
      commit: 'abc1234',
      steps: [{ what: 'work', at: 1, end: 2 }, { what: 'check', at: 3, end: 4 }],
    });
    const legacyMergedCode = baseRec({ key: '14', outcome: 'landed', commit: 'abc1234', landed: 'def5678' });

    expect(interpretRecord(missingEvidence)).toMatchObject({ kind: 'legacy_unverified', isLegacyUnverified: true, countsAsDelivered: false, countsAsVerifiedPassed: false, countsAsDone: false });
    expect(interpretRecord(commitOnlyNoSteps)).toMatchObject({ kind: 'legacy_unverified', isLegacyUnverified: true, countsAsDone: false });
    expect(interpretRecord(legacyWaived)).toMatchObject({ kind: 'delivered_landed', countsAsDelivered: true, countsAsVerifiedPassed: false, countsAsDone: true });
    expect(interpretRecord(legacyVerified)).toMatchObject({ kind: 'verified_waiting', countsAsVerifiedPassed: true, countsAsDone: true });
    expect(interpretRecord(legacyMergedCode)).toMatchObject({ kind: 'verified_landed', countsAsVerifiedPassed: true, countsAsDone: true });

    expect(tIterateOn('zh-CN', undefined, outcomeMessageKey(missingEvidence))).toBe('历史结果待核对');
    expect(tIterateOn('en', undefined, outcomeMessageKey(missingEvidence))).toBe('Historical result needs check');
    expect(recordText(missingEvidence, { branch: undefined, locale: 'zh-CN', tz: 'UTC', evidenceDir: '/tmp' })).toContain('历史结果待核对');
    expect(recordText(missingEvidence, { branch: undefined, locale: 'en', tz: 'UTC', evidenceDir: '/tmp' })).toContain('Historical result needs check');
  });

  it('computes structured recordFacts accurately from item state and decision', () => {
    expect(recordFacts({ steps: [] }, 'waiting')).toEqual({ delivery: 'none', verification: 'none' });
    expect(recordFacts({ steps: [] }, 'landed', 'bypassed')).toEqual({ delivery: 'none', verification: 'none', decision: 'bypassed' });
    expect(recordFacts({ commit: 'hand-in 1', steps: [{ what: 'work', at: 1, end: 2 }] }, 'landed')).toEqual({ delivery: 'delivered', verification: 'waived' });
    expect(recordFacts({ commit: 'hand-in 1', verdict: { commit: 'hand-in 1', verdict: 'pass', reason: 'ok', evidence: [], at: 1 }, steps: [] }, 'waiting')).toEqual({ delivery: 'delivered', verification: 'passed' });
    expect(recordFacts({ commit: 'hand-in 1', verdict: { commit: 'hand-in 1', verdict: 'drop', reason: 'bad', evidence: [], at: 1 }, steps: [] }, 'rejected')).toEqual({ delivery: 'delivered', verification: 'failed' });
    expect(recordFacts({ commit: 'hand-in 1', verdict: { commit: 'hand-in 1', verdict: 'pass', reason: 'ok', evidence: [], at: 1 }, steps: [] }, 'landed', 'accepted')).toEqual({ delivery: 'delivered', verification: 'passed', decision: 'accepted' });
  });

  it('groups daily summary cards cleanly across blocked, waiting, landed, manual bypass, and legacy unverified', () => {
    const now = Date.UTC(2026, 0, 5, 9, 0);
    const records: IterateRecord[] = [
      baseRec({ key: '1', at: now - 1000, outcome: 'waiting', delivery: 'none', verification: 'none' }),
      baseRec({ key: '2', at: now - 1000, outcome: 'waiting', commit: 'hand-in 2', delivery: 'delivered', verification: 'passed' }),
      baseRec({ key: '3', at: now - 1000, outcome: 'landed', commit: 'hand-in 3', delivery: 'delivered', verification: 'waived', unchecked: true }),
      baseRec({ key: '4', at: now - 1000, outcome: 'landed', delivery: 'none', verification: 'none', decision: 'bypassed' }),
      baseRec({ key: '5', at: now - 1000, outcome: 'waiting' }),
    ];
    const itStub = {
      name: 'book',
      project: { dir: '/srv/book' },
      createdAt: now - 60_000,
      entries: [
        { n: 1, title: 'Blocked job', state: 'waiting', shelf: 'blocked', note: 'timed out' },
        { n: 2, title: 'Ready job', state: 'waiting', shelf: 'waiting' },
      ],
      recent: records,
      asks: [],
    } as unknown as Iteration;
    const enCard = cardText(itStub, '2026-01-05', 'en')!;
    expect(enCard).toContain('Needs your attention (1)');
    expect(enCard).toContain('Yours to decide (1)');
    expect(enCard).toContain('Done since the last card (1)');
    expect(enCard).toContain('Manually bypassed since the last card (1)');
    expect(enCard).toContain('Historical results needing check (1)');

    const zhCard = cardText(itStub, '2026-01-05', 'zh-CN')!;
    expect(zhCard).toContain('需要你处理（1 件）');
    expect(zhCard).toContain('等你定怎么办（1 件）');
    expect(zhCard).toContain('上张卡之后做完的（1 件）');
    expect(zhCard).toContain('上张卡之后人工放行（1 件）');
    expect(zhCard).toContain('历史结果待核对（1 件）');
  });
});
