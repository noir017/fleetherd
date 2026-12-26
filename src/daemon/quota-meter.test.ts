import { describe, expect, it, vi } from 'vitest';
import type { AgentDef } from '../config/schema.js';
import { claudeProbeInterval } from './harness/claude.js';
import { hasQuotaSource, runQuotaCommand, runQuotaCommandFor, type QuotaCommandRunner } from './quota-meter.js';
import { extractAccountFromHeaders, parseQuotaOutput } from './quota-meter.js';

const def = (over: Partial<AgentDef> = {}) => ({ id: 'agy', harness: 'agy', env: { HOME: '/h' }, ...over }) as unknown as AgentDef;
const OUT = `Gemini Models\tWeekly Limit Remaining\t74%\t2099-11-07T04:24:11Z`;

describe('claudeProbeInterval', () => {
  it('is 8–12 minutes at random, and backs off from 15 minutes to 2 hours after failures', () => {
    expect(claudeProbeInterval(0, () => 0)).toBe(8 * 60_000);
    expect(claudeProbeInterval(0, () => 0.999999)).toBeCloseTo(12 * 60_000, -2);
    expect([1, 2, 3, 4, 5].map((f) => claudeProbeInterval(f) / 60_000)).toEqual([15, 30, 60, 120, 120]);
  });
});

describe('hasQuotaSource', () => {
  it('is a harness with a source of its own (agy, claude, codex), or any harness with a quotaCommand', () => {
    expect(hasQuotaSource({ harness: 'agy' })).toBe(true);
    expect(hasQuotaSource({ harness: 'claude' })).toBe(true);
    expect(hasQuotaSource({ harness: 'codex' })).toBe(true);
    expect(hasQuotaSource({ harness: 'opencode' })).toBe(false);
    expect(hasQuotaSource({ harness: 'opencode', quotaCommand: 'cpa-quota' })).toBe(true);
  });
});

describe('runQuotaCommand', () => {
  it('runs the command in a shell and answers with its stdout', async () => {
    const r = await runQuotaCommand(`printf 'Gemini Models\\tWeekly Limit Remaining\\t%s\\tx\\n' "$Q"; echo noise >&2`, '/', { ...process.env, Q: '74%' });
    expect(r).toEqual({ ok: true, output: 'Gemini Models\tWeekly Limit Remaining\t74%\tx' });
  });

  it('reports a failing command instead of throwing', async () => {
    const r = await runQuotaCommand('exit 3', '/', process.env);
    expect(r.ok).toBe(false);
  });
});

describe('runQuotaCommandFor', () => {
  it('runs the agent’s command here with the agent’s environment', async () => {
    const local = vi.fn<QuotaCommandRunner>(async () => ({ ok: true, output: OUT }));
    const r = await runQuotaCommandFor(def({ quotaCommand: 'cpa-quota', env: { HOME: '/h', CPA_URL: 'u' } }), '/w', local);
    expect(r).toEqual({ ok: true, output: OUT });
    expect(local.mock.calls[0]?.[0]).toBe('cpa-quota');
    expect(local.mock.calls[0]?.[2]['CPA_URL']).toBe('u');
  });

  it('refuses an agent that has none', async () => {
    expect((await runQuotaCommandFor(def(), '/w')).ok).toBe(false);
  });
});

describe('parseQuotaOutput', () => {
  it('parses generic JSON pool arrays with ISO or epoch reset times', () => {
    const json = JSON.stringify([
      { id: 'gemini-weekly', remaining: 0.98, resetsAt: '2026-11-24T10:55:01Z' },
      { id: 'custom-1h', remaining: 0.5, resetsAt: 1795172100000 },
    ]);
    expect(parseQuotaOutput(json)).toEqual([
      { id: 'custom-1h', remaining: 0.5, resetsAt: 1795172100000 },
      { id: 'gemini-weekly', remaining: 0.98, resetsAt: Date.parse('2026-11-24T10:55:01Z') },
    ]);
  });

  it('falls back to TSV parsing for agy-shaped tables including 1h windows', () => {
    expect(parseQuotaOutput('Gemini Models\tOne Hour Limit Remaining\t80%\t2026-11-20T11:00:00Z')).toEqual([
      { id: 'gemini-1h', remaining: 0.8, resetsAt: Date.parse('2026-11-20T11:00:00Z') },
    ]);
  });

  it('preserves account/profile in JSON output and deduplicates per account', () => {
    const json = JSON.stringify([
      { id: 'gemini-5h', remaining: 0.88, profile: 'alice@example.com' },
      { id: 'gemini-5h', remaining: 0.99, account: 'bob@example.com' },
      { id: 'gemini-5h', remaining: 0.8, profile: 'alice@example.com' },
    ]);
    expect(parseQuotaOutput(json)).toEqual([
      { id: 'gemini-5h', remaining: 0.8, account: 'alice@example.com' },
      { id: 'gemini-5h', remaining: 0.99, account: 'bob@example.com' },
    ]);
  });
});

describe('extractAccountFromHeaders', () => {
  it('takes the account from the named header, through the pattern’s first group when it has one', () => {
    expect(
      extractAccountFromHeaders(
        { 'x-cpa-trace-id': '20261128220431-idx-a-01a22278' },
        { header: 'X-CPA-TRACE-ID', pattern: '^[^-]+-([^-]+-[^-]+)-' }
      )
    ).toBe('idx-a');
    expect(
      extractAccountFromHeaders(
        { 'x-cpa-trace-id': '20261128220431-79275454af114a4a-01a22278' },
        { header: 'X-CPA-TRACE-ID', pattern: '^[^-]+-([^-]+)-' }
      )
    ).toBe('79275454af114a4a');
    expect(extractAccountFromHeaders({ 'x-acct': ' a1 ' }, { header: 'X-Acct' })).toBe('a1');
    expect(extractAccountFromHeaders({}, { header: 'X-Acct' })).toBeUndefined();
  });
});
