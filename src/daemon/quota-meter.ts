import { promisify } from 'node:util';
import { execFile as execFileCb } from 'node:child_process';
import type { AgentDef } from '../config/schema.js';
import type { QuotaPool } from '../types.js';
import { buildHarnessEnv, remoteAgentEnv } from './agent-common.js';
import type { AgyCliResult } from './agy-cli.js';
import { parseAgyUsagePools } from './agy-meters.js';
import { remoteHosts } from './remote-hosts.js';
import { HARNESS_PROFILES } from './harness/index.js';
import { shellLaunch } from './shell-run.js';

const execFile = promisify(execFileCb);

/**
 * How an agent's usage quota is read. One of:
 *
 *   - **`agents[].quotaCommand`**, the operator's own command. For an agent whose harness cannot say:
 *     agy signed in through a model gateway (`AGY_LLM_GATEWAY_URL`) prints nothing for `/usage`,
 *     because its quota lives with whatever is behind the gateway (measured on 1.5.8, 2026-11-14) —
 *     and the same holds for any harness on a pooled proxy. It prints the table agy prints, so the
 *     parse is the same and a pool is the same pool whichever source reported it.
 *   - **the harness's own source** (HarnessProfile.quota), when it has one: agy's `agy -p=/usage`,
 *     claude's probe of its relay.
 *   - **what the harness reports by itself**, which stands its own source down: claude's rate-limit
 *     events on a claude.ai login (claude-rate-limit.ts).
 *
 * When to read, and what each conversation shows, is quota-hub.ts's.
 */

/**
 * How long a quota command may run. Generous for the same reason agy's one-shots are (agy-cli.ts):
 * nothing waits on it, and a proxy that asks several accounts in turn is not instant.
 */
const QUOTA_COMMAND_TIMEOUT_MS = 60_000;

/** runQuotaCommand's shape — injectable so the tests never start a shell. */
export type QuotaCommandRunner = (command: string, cwd: string, env: NodeJS.ProcessEnv) => Promise<AgyCliResult>;

/**
 * `bash -lc <command>` on this machine; stdout is the answer. A login shell, like the hooks
 * (agent-hooks.ts), so a command installed under the user's own PATH is found. Failure is returned,
 * never thrown: a quota that cannot be read is a missing segment, not a broken turn.
 */
export async function runQuotaCommand(command: string, cwd: string, env: NodeJS.ProcessEnv): Promise<AgyCliResult> {
  try {
    const launch = shellLaunch(command, process.platform, env);
    const { stdout } = await execFile(launch.command, launch.args, {
      cwd,
      env,
      timeout: QUOTA_COMMAND_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      ...(launch.windowsHide ? { windowsHide: true } : {}),
    });
    return { ok: true, output: stdout.trim() };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * `def.quotaCommand` where the agent runs, with the agent's environment: on its host through
 * fleetherd-remote, as agy's own `/usage` is (agy-cli.ts runAgyOnHost). There and not here, because
 * a pod declares this command in its own pod.yaml, and a host must never be able to make the gateway
 * run something (AGENTS.md, security invariant 5).
 */
export async function runQuotaCommandFor(def: AgentDef, cwd: string, local: QuotaCommandRunner = runQuotaCommand): Promise<AgyCliResult> {
  const command = def.quotaCommand;
  if (!command) return { ok: false, error: `agent "${def.id}" has no quotaCommand` };
  const host = remoteHosts.hostFor(def);
  if (!host) return local(command, cwd, buildHarnessEnv(def));
  try {
    const r = await host.run({ bash: command, cwd, env: remoteAgentEnv(def), timeoutMs: QUOTA_COMMAND_TIMEOUT_MS, max: 1 << 20 });
    if (r.spawnError) return { ok: false, error: `quotaCommand on ${host.id}: ${r.spawnError}` };
    if (r.timedOut) return { ok: false, error: `quotaCommand on ${host.id} timed out` };
    if (r.code !== 0) return { ok: false, error: `quotaCommand on ${host.id} exited ${r.code ?? r.signal}${r.stderr ? `: ${r.stderr}` : ''}` };
    return { ok: true, output: r.output.toString('utf8').trim() };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

/** Whether an agent has a quota to read: its own command, or its harness's source. */
export function hasQuotaSource(def: Pick<AgentDef, 'harness' | 'quotaCommand'>): boolean {
  return Boolean(def.quotaCommand) || Boolean(HARNESS_PROFILES[def.harness].quota);
}

/**
 * Parse stdout of `quotaCommand` (or `agy -p=/usage`) into QuotaPool[].
 *
 * Accepts either:
 *   1. Standard JSON — `QuotaPool[]` or `{ pools: QuotaPool[] }` (remaining in [0, 1], resetsAt as
 *      epoch ms or ISO-8601 string), so future agents are not tied to agy's table column names.
 *   2. The 4-column TSV table printed by `agy -p=/usage` (via `parseAgyUsagePools`).
 */
export function parseQuotaOutput(output: string): QuotaPool[] | undefined {
  const trimmed = output.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    const json = parseJsonQuotaPools(trimmed);
    if (json) return json;
  }
  return parseAgyUsagePools(trimmed);
}

function parseJsonQuotaPools(raw: string): QuotaPool[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const list = extractJsonPoolList(parsed);
  if (!list) return undefined;
  const byKey = new Map<string, QuotaPool>();
  for (const item of list) {
    const pool = parseJsonQuotaItem(item);
    if (pool) byKey.set(`${pool.accountKey ?? pool.account ?? ''}\0${pool.id}`, pool);
  }
  const pools = [...byKey.values()];
  pools.sort(
    (a, b) =>
      (a.account ?? a.accountKey ?? '').localeCompare(b.account ?? b.accountKey ?? '') || a.id.localeCompare(b.id)
  );
  return pools.length ? pools : undefined;
}

function extractJsonPoolList(parsed: unknown): unknown[] | undefined {
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { pools?: unknown }).pools)) {
    return (parsed as { pools: unknown[] }).pools;
  }
  return undefined;
}

function parseJsonQuotaItem(item: unknown): QuotaPool | undefined {
  if (!item || typeof item !== 'object') return undefined;
  const { id, remaining, resetsAt, account, profile, accountKey } = item as Record<string, unknown>;
  if (typeof id !== 'string' || !id.trim() || typeof remaining !== 'number' || !Number.isFinite(remaining)) return undefined;
  const rawAcct = typeof account === 'string' ? account : typeof profile === 'string' ? profile : undefined;
  const acct = rawAcct?.trim() || undefined;
  const key = typeof accountKey === 'string' ? accountKey.trim() || undefined : undefined;
  const resetMs = parseResetTimestamp(resetsAt);
  return {
    id: id.trim(),
    remaining: Math.min(1, Math.max(0, remaining)),
    ...(resetMs !== undefined ? { resetsAt: resetMs } : {}),
    ...(acct ? { account: acct } : {}),
    ...(key ? { accountKey: key } : {}),
  };
}

function parseResetTimestamp(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const at = Date.parse(value);
    if (Number.isFinite(at)) return at;
  }
  return undefined;
}

/** Extract an account identifier from observed upstream response headers using `quotaAccountHeader`. */
export function extractAccountFromHeaders(
  headers: Record<string, string>,
  cfg: NonNullable<AgentDef['quotaAccountHeader']>
): string | undefined {
  const raw = headers[cfg.header.trim().toLowerCase()];
  if (!raw) return undefined;
  if (!cfg.pattern) return raw.trim() || undefined;
  try {
    const match = new RegExp(cfg.pattern).exec(raw);
    const extracted = match?.[1] ?? match?.[0];
    return extracted?.trim() || undefined;
  } catch {
    return undefined;
  }
}
