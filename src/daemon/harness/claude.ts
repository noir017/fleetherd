import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { instructionsHome } from '../../config/instructions.js';
import { tCli } from '../../core/i18n/cli.js';
import { airMeta } from '../air-meta.js';
import { readClaudeQuota } from '../claude-quota-probe.js';
import { claudeProjectsDir, remoteClaudeProjectsDir } from '../claude-transcript.js';
import { claudeReferences, resolveClaudeReference } from '../instruction-imports.js';
import { SESSION_FAILURE_CAPABILITY } from '../session-failure.js';
import { NATIVE_SUBAGENT_SESSIONS } from '../acp-native-subagents.js';
import { ASYNC_TASKS_CAPABILITY } from '../acp-async-tasks.js';
import type { HarnessProfile, SkillHome } from './profile.js';
import type { CompactionTokens } from '../../types.js';

/** The entry script of the `@agentclientprotocol/claude-agent-acp` installed beside `from`. Throws if node_modules is incomplete. */
export function resolveClaudeAdapterEntry(from: string = import.meta.url): string {
  // Through `bin`, not a path inside `dist/`: 0.103.0 on, the package exports only its root and package.json.
  const require = createRequire(from);
  const manifest = require.resolve('@agentclientprotocol/claude-agent-acp/package.json');
  const { bin } = require(manifest) as { bin?: Record<string, string> };
  const entry = bin?.['claude-agent-acp'];
  if (!entry) throw new Error(`${manifest} names no claude-agent-acp command`);
  return path.join(path.dirname(manifest), entry);
}

/**
 * claude-agent-acp's per-session SDK options for review isolation (AGENTS.md invariant 8):
 * `tools: []` disables built-in tools, `settingSources: []` loads no operator settings/hooks/skills,
 * `strictMcpConfig: true` takes MCP servers from this request alone (none). `disableBuiltInTools` is kept for older adapters.
 */
export const CLAUDE_NO_TOOLS_META: Record<string, unknown> = {
  claudeCode: { options: { tools: [], settingSources: [], strictMcpConfig: true } },
  disableBuiltInTools: true,
};

/**
 * The quota probe costs a request, so it is sent at most every 8–12 minutes, at random so that
 * agents started together do not probe together; a failure backs off from 15 minutes to 2 hours.
 */
export function claudeProbeInterval(failures: number, random: () => number = Math.random): number {
  const MIN = 60_000;
  if (failures > 0) return Math.min(15 * MIN * 2 ** (failures - 1), 120 * MIN);
  return (8 + random() * 4) * MIN;
}

/**
 * Claude Code compacts this far short of a `CLAUDE_CODE_AUTO_COMPACT_WINDOW` below the model's
 * window: 2.1.305's getContextUsage reports a 150,000 window as a 117,000 threshold (T3 Code's
 * ClaudeAdapterV2, measured there). claude-agent-acp reports neither, only the compaction after.
 */
export const CLAUDE_AUTO_COMPACT_RESERVE = 33_000;

/** Claude Code's isEnvTruthy. */
function claudeEnvTruthy(v: string | undefined): boolean {
  return v !== undefined && ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase());
}

/**
 * Where claude compacts, from the agent's own `env:` alone: a window set below the model's, less
 * the reserve; nothing with auto-compaction off, and nothing otherwise — the default threshold
 * moves with Claude Code releases and its settings files, and is not guessed here.
 */
export function claudeCompactAt(env: Record<string, string> | undefined, size: number): number | undefined {
  if (!env) return undefined;
  if (claudeEnvTruthy(env.DISABLE_COMPACT) || claudeEnvTruthy(env.DISABLE_AUTO_COMPACT)) return undefined;
  const raw = env.CLAUDE_CODE_AUTO_COMPACT_WINDOW;
  const window = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  // T3's validWindow: Claude Code takes 100k–1M and ignores the variable otherwise.
  if (!Number.isFinite(window) || window < 100_000 || window > 1_000_000 || window >= size) return undefined;
  return window - CLAUDE_AUTO_COMPACT_RESERVE;
}

/**
 * The sizes on claude-agent-acp's compaction update: its own extension, not ACP. `_meta.contextCompaction`
 * in 0.81, `_meta.jetbrains.air.contextCompaction` from 0.82.0 (context-compaction-meta.js, read in
 * 0.81.2 and 0.119.2; the contract test runs the installed adapter's encoder).
 */
export function claudeCompactionTokens(meta: unknown): CompactionTokens | undefined {
  const c = ((meta as { contextCompaction?: unknown } | null | undefined)?.contextCompaction ??
    airMeta(meta)?.contextCompaction) as Record<string, unknown> | null | undefined;
  if (typeof c !== 'object' || c === null || !isTokens(c.preTokens)) return undefined;
  return {
    before: c.preTokens,
    ...(isTokens(c.postTokens) ? { after: c.postTokens } : {}),
    trigger: c.trigger === 'automatic' || c.trigger === 'idle' ? c.trigger : 'manual',
  };
}

function isTokens(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function adapterResolves(resolve: () => string): boolean {
  try {
    resolve();
    return true;
  } catch {
    return false;
  }
}

function claudeSkillHomes(home: string): SkillHome[] {
  return [{ dir: path.join(home, '.claude', 'skills'), requires: path.join(home, '.claude') }];
}

export const claudeProfile: HarnessProfile = {
  id: 'claude',
  gatewayEnvVar: 'ANTHROPIC_BASE_URL',
  launch: (def, remote = false) =>
    // Remote hosts run their own global install; the bundled adapter carries a platform-specific native build.
    remote
      ? { command: 'claude-agent-acp', args: [...def.args] }
      : { command: process.execPath, args: [resolveClaudeAdapterEntry(), ...def.args] },
  // Only claude is told of AIR: opencode validates capabilities strictly. Typed failure records
  // (session-failure.ts), each subagent's own end (acp-native-subagents.ts), and its background
  // tasks' lifecycle (acp-async-tasks.ts).
  capabilityMeta: () => ({
    jetbrains: {
      air: { version: 1, capabilities: [SESSION_FAILURE_CAPABILITY, NATIVE_SUBAGENT_SESSIONS, ASYNC_TASKS_CAPABILITY] },
    },
  }),
  reportsBackgroundTasks: true,
  quota: {
    read: readClaudeQuota,
    // Per agent: the relay and key it probes with are its own environment's.
    key: (def) => `agent:${def.id}`,
    interval: (failures) => claudeProbeInterval(failures),
  },
  reviewIsolation: {
    kind: 'acp',
    build: (_def, base) => ({ ...base, env: {}, meta: CLAUDE_NO_TOOLS_META }),
  },
  compactAt: (def, _model, size) => claudeCompactAt(def.env, size),
  compactionUpdates: true,
  compactionTokens: claudeCompactionTokens,
  supportsTruncatedFork: true,
  doctor: {
    command: () => 'claude-agent-acp',
    checkLocal: () => adapterResolves(() => resolveClaudeAdapterEntry()),
    authNote: (def, locale) => {
      const hasKey = Boolean(def.env?.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY);
      return hasKey ? tCli(locale, 'doctor.auth.apiKey') : tCli(locale, 'doctor.auth.claudeLogin');
    },
    missingNote: (locale) => tCli(locale, 'doctor.detail.claudeMissing'),
    extraChecks: ({ cfg, locale }) => [
      {
        name: tCli(locale, 'doctor.check.claudeTranscripts'),
        run: async () => {
          if (!cfg) return { ok: false, detail: tCli(locale, 'doctor.detail.configUnavailableAgents') };
          const allClaude = cfg.agents.filter((a) => a.harness === 'claude');
          if (allClaude.length === 0) return { ok: true, detail: tCli(locale, 'doctor.detail.noClaudeAgent') };
          const claudeAgents = allClaude.filter((a) => !a.host);
          const remote = allClaude
            .filter((a) => Boolean(a.host))
            .map((a) => tCli(locale, 'doctor.detail.remoteClaude', { id: a.id, host: a.host ?? '' }));
          const lines: string[] = [...remote];
          let anyMissing = false;
          for (const dir of new Set(claudeAgents.map((a) => claudeProjectsDir(a)))) {
            if (fs.existsSync(dir)) {
              lines.push(`${dir} ✓`);
            } else {
              anyMissing = true;
              lines.push(tCli(locale, 'doctor.detail.claudeDirMissing', { dir }));
            }
          }
          return anyMissing
            ? { ok: true, level: 'warn', detail: lines.join('; ') }
            : { ok: true, detail: lines.join('; ') };
        },
      },
    ],
  },
  setup: { defaultModel: 'claude-opus-4-8' },
  skillHomes: (home) => claudeSkillHomes(home),
  skillReaders: [{ name: 'claude', homes: claudeSkillHomes }],
  skillScanDirs: (opts) => [path.join(opts.home, '.claude', 'skills'), path.join(opts.cwd, '.claude', 'skills')],
  instructionsHome,
  instructionSources: (_def, home, delivered, file) => ({
    delivered: file,
    summary: `\`@\` references in \`${delivered}\`, and \`~/.claude/rules\``,
    files: [],
    ruleDirs: [path.posix.join(home, '.claude', 'rules')],
    syntax: { references: claudeReferences, resolve: resolveClaudeReference, hops: 4 },
  }),
  transcript: {
    projectsDir: claudeProjectsDir,
    remoteProjectsDir: remoteClaudeProjectsDir,
  },
};
