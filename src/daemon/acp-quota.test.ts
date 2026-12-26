import type { Stream } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import { ACP_QUOTA_UPDATE_METHOD, acpQuotaPools, relayQuotaUpdates } from './acp-quota.js';

describe('acpQuotaPools: contract with codex-acp quota/status', () => {
  it('maps codex primary (5h) and secondary (weekly) windows with resetsAt', () => {
    const reset5h = '2026-12-26T20:11:20.000Z';
    const resetWk = '2027-01-02T15:11:20.000Z';
    const pools = acpQuotaPools({
      pools: [
        {
          poolId: 'codex',
          state: 'available',
          meters: [
            { meterId: 'primary', usedPercent: 41, window: 'PT5H', label: '5h limit', resetsAt: reset5h },
            { meterId: 'secondary', usedPercent: 6, window: 'P7D', label: 'Weekly limit', resetsAt: resetWk },
          ],
        },
      ],
    });
    expect(pools).toEqual([
      { id: 'codex-5h', remaining: 0.59, resetsAt: Date.parse(reset5h) },
      { id: 'codex-weekly', remaining: 0.94, resetsAt: Date.parse(resetWk) },
    ]);
  });

  it('parses USD monthly spend_cap with remaining fraction and formatted detail, while skipping unbounded credit balances', () => {
    const resetMo = '2027-01-01T00:00:00.000Z';
    const pools = acpQuotaPools({
      pools: [
        {
          poolId: 'credits',
          label: 'Credits',
          state: 'available',
          meters: [
            { meterId: 'balance', unit: 'credits', remaining: 42.5 },
            {
              meterId: 'spend_cap',
              label: 'Monthly spend limit',
              window: 'P1M',
              unit: 'USD',
              used: 12.5,
              limit: 100,
              resetsAt: resetMo,
            },
          ],
        },
      ],
    });
    expect(pools).toEqual([
      { id: 'usd-monthly', remaining: 0.875, resetsAt: Date.parse(resetMo), detail: '$12.50 / $100' },
    ]);
  });

  it('clamps over-100% usage and falls back to 0 when status is exceeded without usedPercent', () => {
    expect(
      acpQuotaPools({
        pools: [
          {
            poolId: 'codex',
            meters: [
              { meterId: 'primary', usedPercent: 108, window: 'PT5H' },
              { meterId: 'secondary', status: 'exceeded', window: 'P7D' },
            ],
          },
        ],
      })
    ).toEqual([
      { id: 'codex-5h', remaining: 0 },
      { id: 'codex-weekly', remaining: 0 },
    ]);
  });

  it('returns empty for missing, empty, or malformed payloads', () => {
    expect(acpQuotaPools(undefined)).toEqual([]);
    expect(acpQuotaPools({})).toEqual([]);
    expect(acpQuotaPools({ pools: [] })).toEqual([]);
    expect(acpQuotaPools({ pools: [{ poolId: 'codex', meters: [{ meterId: 'primary' }] }] })).toEqual([]);
  });
});

describe('relayQuotaUpdates', () => {
  it('consumes quota/status_update, detects initialize quota capability, and passes other messages through', async () => {
    const input = [
      { jsonrpc: '2.0', id: 1, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, quota: {} } } },
      {
        jsonrpc: '2.0',
        method: ACP_QUOTA_UPDATE_METHOD,
        params: {
          pools: [{ poolId: 'codex', meters: [{ meterId: 'primary', usedPercent: 25, window: 'PT5H' }] }],
        },
      },
      { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk' } } },
    ];
    const readable = new ReadableStream({
      start(c) {
        for (const msg of input) c.enqueue(msg);
        c.close();
      },
    });
    const writable = new WritableStream();
    const onQuota = vi.fn();
    const onCapability = vi.fn();
    const relayed = relayQuotaUpdates({ readable, writable } as unknown as Stream, { onQuota, onCapability });

    const out: unknown[] = [];
    const reader = relayed.readable.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      out.push(value);
    }

    expect(onCapability).toHaveBeenCalledTimes(1);
    expect(onQuota).toHaveBeenCalledWith([{ id: 'codex-5h', remaining: 0.75 }]);
    expect(out).toHaveLength(2);
    expect(out[0]).toEqual(input[0]);
    expect(out[1]).toEqual(input[2]);
  });
});
