import type { Stream } from '@agentclientprotocol/sdk';
import type { QuotaPool } from '../types.js';

type Message = Stream['readable'] extends ReadableStream<infer M> ? M : never;

export const ACP_QUOTA_STATUS_METHOD = 'quota/status';
export const ACP_QUOTA_UPDATE_METHOD = 'quota/status_update';

/**
 * Convert an ISO-8601 duration from ACP's `QuotaMeter.window` (`PT5H`, `P7D`, `P1M`, …) into the
 * short window suffix `poolLabel` expects (`5h`, `weekly`, `monthly`, …).
 */
function windowSuffix(window: unknown): string | undefined {
  if (typeof window !== 'string') return undefined;
  const d = /^P(\d+)D$/i.exec(window);
  if (d) {
    const days = Number(d[1]);
    if (days === 7) return 'weekly';
    if (days === 1) return 'daily';
    return days > 0 ? `${days}d` : undefined;
  }
  const m = /^P(\d+)M$/i.exec(window);
  if (m) {
    const months = Number(m[1]);
    if (months === 1) return 'monthly';
    return months > 0 ? `${months}mo` : undefined;
  }
  const t = /^PT(\d+)([HM])$/i.exec(window);
  if (t) {
    const n = Number(t[1]);
    return n > 0 ? `${n}${t[2]!.toLowerCase()}` : undefined;
  }
  return undefined;
}

function formatMoney(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

function meterRemaining(meter: Record<string, unknown>): { remaining: number; detail?: string } | undefined {
  const usedPercent = meter['usedPercent'];
  if (typeof usedPercent === 'number' && Number.isFinite(usedPercent)) {
    return { remaining: Math.min(1, Math.max(0, (100 - usedPercent) / 100)) };
  }
  const used = meter['used'];
  const limit = meter['limit'];
  if (typeof used === 'number' && Number.isFinite(used) && typeof limit === 'number' && Number.isFinite(limit) && limit > 0) {
    const remaining = Math.min(1, Math.max(0, 1 - used / limit));
    const unit = typeof meter['unit'] === 'string' ? meter['unit'].trim() : '';
    const detail =
      unit.toUpperCase() === 'USD'
        ? `$${formatMoney(used)} / $${formatMoney(limit)}`
        : unit
          ? `${formatMoney(used)} / ${formatMoney(limit)} ${unit}`
          : undefined;
    return { remaining, ...(detail ? { detail } : {}) };
  }
  if (meter['status'] === 'exceeded') return { remaining: 0 };
  return undefined;
}

function meterPoolId(poolId: string, meter: Record<string, unknown>, win: string | undefined): string {
  const unit = typeof meter['unit'] === 'string' ? meter['unit'].trim().toLowerCase() : '';
  const base =
    poolId === 'credits' && unit === 'usd'
      ? 'usd'
      : poolId.startsWith('limit:')
        ? poolId.slice('limit:'.length)
        : poolId;
  const slug = base.toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/^-+|-+$/g, '') || 'quota';
  if (win) return `${slug}-${win}`;
  const meterId = typeof meter['meterId'] === 'string' ? meter['meterId'].trim().toLowerCase() : '';
  return meterId ? `${slug}-${meterId}` : slug;
}

/**
 * Parse an ACP `quota/status` response or `quota/status_update` notification payload
 * (`{ pools: [...] }`, measured on codex-acp 2.18.0) into `QuotaPool[]`.
 */
export function acpQuotaPools(payload: unknown): QuotaPool[] {
  if (!isRecord(payload) || !Array.isArray(payload['pools'])) return [];
  const byId = new Map<string, QuotaPool>();
  for (const rawPool of payload['pools']) {
    if (!isRecord(rawPool) || typeof rawPool['poolId'] !== 'string' || !Array.isArray(rawPool['meters'])) continue;
    const poolId = rawPool['poolId'].trim();
    if (!poolId) continue;
    for (const rawMeter of rawPool['meters']) {
      if (!isRecord(rawMeter)) continue;
      const reading = meterRemaining(rawMeter);
      if (!reading) continue;
      const id = meterPoolId(poolId, rawMeter, windowSuffix(rawMeter['window']));
      const resetsAt = typeof rawMeter['resetsAt'] === 'string' ? Date.parse(rawMeter['resetsAt']) : NaN;
      const pool: QuotaPool = {
        id,
        remaining: reading.remaining,
        ...(Number.isFinite(resetsAt) ? { resetsAt } : {}),
        ...(reading.detail ? { detail: reading.detail } : {}),
      };
      byId.set(id, pool);
    }
  }
  return [...byId.values()];
}

export interface QuotaRelayHandlers {
  onQuota(pools: QuotaPool[]): void;
  onCapability?(): void;
}

/**
 * Intercept ACP `quota/status_update` notifications and `initialize` quota capability before
 * `@agentclientprotocol/sdk` 0.29.0 (whose schemas do not yet carry `quota` or `quota/status_update`).
 */
export function relayQuotaUpdates(stream: Stream, handlers: QuotaRelayHandlers): Stream {
  const readable = stream.readable.pipeThrough(
    new TransformStream<Message, Message>({
      transform(msg, out) {
        if ('method' in msg && msg.method === ACP_QUOTA_UPDATE_METHOD) {
          const pools = acpQuotaPools('params' in msg ? msg.params : undefined);
          if (pools.length > 0) handlers.onQuota(pools);
          return;
        }
        if ('result' in msg && isRecord(msg.result) && isRecord(msg.result['agentCapabilities']) && msg.result['agentCapabilities']['quota'] != null) {
          handlers.onCapability?.();
        }
        out.enqueue(msg);
      },
    })
  );
  return { readable, writable: stream.writable };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
