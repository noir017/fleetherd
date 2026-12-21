import type { QuotaPool, SessionOption } from '../types.js';

/**
 * What one conversation shows of its agent's quota: the shared reading (daemon/quota-hub.ts), cut to
 * the account the conversation spends from, marked for the model serving it, with every window past
 * its reset shown refilled. Computed when the status is composed, never stored per conversation —
 * a copy per conversation is what went stale.
 */

/** What a session knows of its own share of a reading. */
export interface QuotaFacts {
  /** The upstream account its requests were last answered from (`quotaAccountHeader`). */
  account?: string;
  /** Its own settings: an `account` setting, or one whose value names a pool's account. */
  options?: readonly SessionOption[];
  /** The model serving it, which decides the pools it spends from. */
  model?: string;
}

export function quotaView(pools: readonly QuotaPool[], facts: QuotaFacts | undefined, requireAccount: boolean, now: number): QuotaPool[] {
  return markActivePools(refilled(scopeQuotaPools(pools, facts?.options, facts?.account, requireAccount), now), facts?.model);
}

/** A window past its reset has refilled; how far it has been spent since waits for the next reading. */
export function refilled(pools: readonly QuotaPool[], now: number): QuotaPool[] {
  return pools.map((p) => (p.resetsAt !== undefined && p.resetsAt <= now && p.remaining < 1 ? { ...p, remaining: 1 } : p));
}

/** The next time after `now` one of these windows refills, or undefined when none will. */
export function nextRefill(pools: readonly QuotaPool[], now: number): number | undefined {
  let next: number | undefined;
  for (const p of pools) {
    if (p.resetsAt !== undefined && p.resetsAt > now && (next === undefined || p.resetsAt < next)) next = p.resetsAt;
  }
  return next;
}

/**
 * Narrow a multi-account reading to the account this conversation is running on.
 *
 * One `quotaCommand` may list pools per account (a multi-account driver, a pooling proxy). A
 * conversation whose account was observed on a response header, or is named by one of its settings,
 * sees only that account's pools — never another's — and nothing (rather than a wrong account's
 * numbers) while its own has not reported. Untagged pools always pass; so does a reading with no
 * accounts at all.
 */
export function scopeQuotaPools(
  pools: readonly QuotaPool[],
  options?: readonly SessionOption[],
  observedAccount?: string,
  requireObservedAccount = false
): QuotaPool[] {
  const accounts = new Set<string>();
  for (const p of pools) {
    if (p.account) accounts.add(p.account);
    if (p.accountKey) accounts.add(p.accountKey);
  }
  if (accounts.size === 0) return [...pools];
  if (observedAccount) {
    return pools.filter((p) => (!p.account && !p.accountKey) || p.accountKey === observedAccount || p.account === observedAccount);
  }
  if (requireObservedAccount) return [];
  const selected = selectedAccountOf(options, accounts);
  if (!selected) return [...pools];
  return pools.filter((p) => (!p.account && !p.accountKey) || p.account === selected || p.accountKey === selected);
}

function selectedAccountOf(options: readonly SessionOption[] | undefined, accounts: ReadonlySet<string>): string | undefined {
  if (!options?.length) return undefined;
  const byId = options.find((o) => o.id === 'account' && typeof o.current === 'string' && o.current.trim());
  if (byId?.current) return byId.current.trim();
  const byMatch = options.find(
    (o) =>
      typeof o.current === 'string' &&
      o.current.trim() &&
      (accounts.has(o.current.trim()) || o.options.some((c) => accounts.has(c.value)))
  );
  return byMatch?.current?.trim();
}

/** The model families agy's third-party pool serves. */
const THIRD_PARTY_MODEL = /claude|gpt|sonnet|haiku|opus|o1|o3|3p/i;

/**
 * Mark the pools the serving model spends from.
 *
 * agy meters Gemini and third-party models (Claude, GPT) separately, and names its pools after
 * which: `gemini-*` and `3p-*`. A Claude subscription's per-model pools (`claude-opus-weekly`,
 * `claude-sonnet-weekly`) are spent only by that model; its `claude-5h` and `claude-weekly` by any
 * Claude model.
 * A pool of none of these families, or a turn with no known model, is left unmarked — the page then
 * shows every pool alike rather than highlighting a guess.
 */
export function markActivePools(pools: QuotaPool[], model: string | undefined): QuotaPool[] {
  if (!model) return pools;
  const thirdParty = THIRD_PARTY_MODEL.test(model);
  return pools.map((p) => {
    const family = p.id.split('-')[0]?.toLowerCase();
    if (family === '3p') return { ...p, active: thirdParty };
    if (family === 'claude') {
      const only = /^claude-(.+)-[^-]+$/i.exec(p.id)?.[1]?.toLowerCase();
      return { ...p, active: only ? model.toLowerCase().includes(only) : thirdParty };
    }
    if (family === 'gemini') return { ...p, active: !thirdParty };
    return p;
  });
}
