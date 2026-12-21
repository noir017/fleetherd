import { describe, expect, it } from 'vitest';
import type { QuotaPool } from '../types.js';
import { markActivePools, nextRefill, quotaView, refilled, scopeQuotaPools } from './quota-view.js';

describe('scopeQuotaPools', () => {
  const POOLS = [
    { id: 'gemini-5h', remaining: 0.88, account: 'alice@example.com' },
    { id: 'gemini-weekly', remaining: 0.94, account: 'alice@example.com' },
    { id: 'gemini-5h', remaining: 0.99, account: 'bob@example.com' },
    { id: 'gemini-weekly', remaining: 0.96, account: 'bob@example.com' },
  ];

  it('filters multi-account pools to the session’s active account', () => {
    const opts = [{ id: 'account', name: 'Account', current: 'bob@example.com', options: [{ value: 'bob@example.com', name: 'bob@example.com' }] }];
    expect(scopeQuotaPools(POOLS, opts)).toEqual([
      { id: 'gemini-5h', remaining: 0.99, account: 'bob@example.com' },
      { id: 'gemini-weekly', remaining: 0.96, account: 'bob@example.com' },
    ]);
  });

  it('returns empty when the session’s active account has not reported yet, instead of another account’s quota', () => {
    const opts = [{ id: 'account', name: 'Account', current: 'carol@example.com', options: [{ value: 'carol@example.com', name: 'carol@example.com' }] }];
    expect(scopeQuotaPools(POOLS, opts)).toEqual([]);
  });

  it('passes through pools with no account tags or when no account option exists', () => {
    const plain = [{ id: 'gemini-5h', remaining: 0.5 }];
    expect(scopeQuotaPools(plain, [])).toEqual(plain);
    expect(scopeQuotaPools(POOLS, [])).toEqual(POOLS);
  });

  it('matches an observed upstream accountKey or account, and hides multi-account pools before the first observation when required', () => {
    const keyed = [
      { id: 'gemini-5h', remaining: 0.65, account: 'alice@example.com', accountKey: 'idx-a' },
      { id: 'gemini-5h', remaining: 0.88, account: 'bob@example.com', accountKey: 'idx-b' },
    ];
    expect(scopeQuotaPools(keyed, [], undefined, true)).toEqual([]);
    expect(scopeQuotaPools(keyed, [], 'idx-a', true)).toEqual([keyed[0]]);
    expect(scopeQuotaPools(keyed, [], 'bob@example.com', true)).toEqual([keyed[1]]);
  });
});

describe('markActivePools', () => {
  const pools = [
    { id: 'gemini-5h', remaining: 1 },
    { id: '3p-5h', remaining: 1 },
    { id: 'tokens', remaining: 1 },
  ];

  it('marks the third-party pools for a Claude or GPT model, the Gemini ones otherwise', () => {
    expect(markActivePools(pools, 'Claude Opus 5.5 (Medium)').map((p) => p.active)).toEqual([false, true, undefined]);
    expect(markActivePools(pools, 'claude-opus-5-5-medium').map((p) => p.active)).toEqual([false, true, undefined]);
    expect(markActivePools(pools, 'Gemini 3.8 Flash (High)').map((p) => p.active)).toEqual([true, false, undefined]);
  });

  it('marks a Claude subscription’s per-model pool only for that model, its others for any Claude', () => {
    const claude = [
      { id: 'claude-5h', remaining: 1 },
      { id: 'claude-opus-weekly', remaining: 1 },
      { id: 'claude-sonnet-weekly', remaining: 1 },
      { id: 'claude-fable-weekly', remaining: 1 },
    ];
    expect(markActivePools(claude, 'claude-opus-4-8').map((p) => p.active)).toEqual([true, true, false, false]);
    expect(markActivePools(claude, 'sonnet').map((p) => p.active)).toEqual([true, false, true, false]);
    expect(markActivePools(claude, 'claude-fable-5-2').map((p) => p.active)).toEqual([true, false, false, true]);
    expect(markActivePools(claude, 'default').map((p) => p.active)).toEqual([false, false, false, false]);
  });

  it('marks nothing when the model is not known — a guess would be highlighted as fact', () => {
    expect(markActivePools(pools, undefined)).toEqual(pools);
  });
});
describe('refilled', () => {
  it('shows a window past its reset full, keeping when it reset; leaves the rest as read', () => {
    const pools: QuotaPool[] = [
      { id: 'claude-5h', remaining: 0.1, resetsAt: 1_000 },
      { id: 'claude-weekly', remaining: 0.4, resetsAt: 9_000 },
      { id: 'tokens', remaining: 0.3 },
    ];
    expect(refilled(pools, 1_000)).toEqual([
      { id: 'claude-5h', remaining: 1, resetsAt: 1_000 },
      { id: 'claude-weekly', remaining: 0.4, resetsAt: 9_000 },
      { id: 'tokens', remaining: 0.3 },
    ]);
    expect(refilled(pools, 999)).toEqual(pools);
  });
});

describe('nextRefill', () => {
  it('is the earliest reset still ahead, or nothing', () => {
    const pools: QuotaPool[] = [
      { id: 'a', remaining: 0, resetsAt: 5_000 },
      { id: 'b', remaining: 0, resetsAt: 3_000 },
      { id: 'c', remaining: 0, resetsAt: 1_000 },
      { id: 'd', remaining: 0 },
    ];
    expect(nextRefill(pools, 2_000)).toBe(3_000);
    expect(nextRefill(pools, 3_000)).toBe(5_000);
    expect(nextRefill(pools, 5_000)).toBeUndefined();
  });
});

describe('quotaView', () => {
  it('scopes to the conversation’s account, shows a past window refilled, and marks the pools its model spends', () => {
    const pools: QuotaPool[] = [
      { id: '3p-5h', remaining: 0.2, resetsAt: 1_000, account: 'a', accountKey: 'ka' },
      { id: 'gemini-5h', remaining: 0.7, resetsAt: 9_000, account: 'a', accountKey: 'ka' },
      { id: '3p-5h', remaining: 0.9, resetsAt: 9_000, account: 'b', accountKey: 'kb' },
    ];
    expect(quotaView(pools, { account: 'ka', model: 'claude-opus-5-5' }, true, 2_000)).toEqual([
      { id: '3p-5h', remaining: 1, resetsAt: 1_000, account: 'a', accountKey: 'ka', active: true },
      { id: 'gemini-5h', remaining: 0.7, resetsAt: 9_000, account: 'a', accountKey: 'ka', active: false },
    ]);
    expect(quotaView(pools, undefined, true, 2_000)).toEqual([]);
    expect(quotaView(pools, undefined, false, 0)).toEqual(pools);
  });
});
