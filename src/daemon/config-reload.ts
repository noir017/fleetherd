import { findAgent, type AgentDef, type Config, type PermissionLevel, type UserConfig } from '../config/schema.js';
import type { PluginReconcilePlan } from './plugins/supervisor.js';

/**
 * Applying an edited config.yaml to the running daemon (`/reload`, `fleetherd reload`) — the pure
 * half: what changed, which of it can take effect now, and the sentence that says so. The daemon
 * (Daemon.reloadConfig) reads the files and drives the side effects; the registry decides what
 * happens to the agent processes already running (ConversationRegistry.respawnAgents).
 *
 * ── Why in place ──────────────────────────────────────────────────────────────────────────────
 * Every component was handed the same Config object at startup and reads it when it needs a value
 * (`/setting` has relied on that since it was written). So a reload copies the new sections INTO
 * that object rather than building a new daemon around a new one: nothing has to be re-wired, and
 * a turn already running keeps working on what it started with — an agent definition is captured
 * by its session when the session is created, which is why changed agents need respawnAgents. Its
 * permission level is the exception: sessions look that up as it is now (permissionLevelOf).
 */

/**
 * How each section of config.yaml reaches a running daemon. A `satisfies Record` over the user
 * schema's keys, so a new section fails to compile until someone decides this for it.
 *
 * - live: read wherever it is used, so replacing it is the whole job.
 * - agents: replaced, and conversations running a changed agent are respawned onto it.
 * - restart: built into objects at startup — the platform adapters connect once, with these
 *   credentials — so a change is reported, not applied. Fields in LIVE_PLATFORM_FIELDS excepted.
 * - ignore: carries nothing that can change at runtime.
 */
const RELOAD_KIND = {
  version: 'ignore',
  platforms: 'restart',
  agents: 'agents',
  routing: 'live',
  session: 'live',
  access: 'live',
  stream: 'live',
  display: 'live',
  title: 'live',
  voice: 'live',
  // Live: the daemon rebuilds its host table from it after a reload (remoteHosts.configure), and an
  // agent on a host whose entry changed counts as changed itself (diffConfig), so it is respawned.
  hosts: 'live',
  // Live, and already applied by the time it is copied: readConfig folds it into each pod agent's
  // `model` (config/pods.ts mergePodAgents), so a change shows up as that agent changed and its
  // conversations are respawned like any other model edit. The copy keeps cfg.podModels true to the
  // file, which is what `/setting` reads to say where a model comes from.
  podModels: 'live',
  // Live, the same way: folded into each pod agent's `permissions` before the copy, so a change
  // is that agent changed.
  podPermissions: 'live',
  // Live: the review service reads config.review on every sweep, and one already queued is
  // abandoned rather than run against a definition the operator just removed.
  review: 'live',
  // Live: the skills repository's sync reads config.skills on every cycle, so a reload that adds,
  // moves or removes the remote takes effect within five minutes, or at the next write.
  skills: 'live',
  // Live: Delegation.propose reads it per task-new, so a /reload that flips it lands on the next
  // proposal — the same place /setting applies it.
  delegation: 'live',
  // Live: ScheduleService reads it for each task an agent adds or edits.
  schedule: 'live',
  // Live: read whenever one of an iteration's agents starts a session.
  iterate: 'live',
  // Live: the external MCP entrance reads its callers on every request, so a caller removed by a
  // reload is refused on its next call; a moved host or port re-binds the listener
  // (Daemon.reloadConfig → ExternalMcp.configure).
  mcp: 'live',
  // Live: rankedWorkdirs reads config.workdir per menu request (/new, /cd, agent switch).
  workdir: 'live',
  workdirSort: 'live',
  // Live: gateway messages and menus read config.locale on demand.
  locale: 'live',
  // Live: read when a connect agent session starts (`connectMeta`).
  projectInstructions: 'live',
  // Live: Daemon.reloadConfig re-runs resolveTrustedGatewayPlugins on every reload (including when
  // agent cwds or files.roots change) and reconciles plugin processes via GatewayPluginSupervisor.
  plugins: 'live',
} as const satisfies Record<keyof UserConfig, 'ignore' | 'restart' | 'agents' | 'live'>;

/** Platform fields a running adapter takes without a restart (Daemon.reloadConfig hands them over). */
const LIVE_PLATFORM_FIELDS = ['decide'] as const;

type Platforms = Config['platforms'];

type LiveSection = { [K in keyof typeof RELOAD_KIND]: (typeof RELOAD_KIND)[K] extends 'live' ? K : never }[keyof typeof RELOAD_KIND];

const LIVE_SECTIONS = (Object.keys(RELOAD_KIND) as Array<keyof typeof RELOAD_KIND>).filter(
  (k): k is LiveSection => RELOAD_KIND[k] === 'live'
);

/** What differs between the running config and the one just read. Names only, never values. */
export interface ConfigDiff {
  agentsAdded: string[];
  agentsRemoved: string[];
  /** Agents whose definition changed in any field (harness, args, env, cwd, model, hooks, …). */
  agentsChanged: string[];
  /** Live sections that changed. */
  sections: LiveSection[];
  /** Platform fields that changed and apply now, e.g. `platforms.web.decide`. */
  platformFields: string[];
  /** What changed but only takes effect after a restart, e.g. `platforms.web`. */
  restartNeeded: string[];
}

export function diffConfig(live: Config, next: Config): ConfigDiff {
  const before = new Map(live.agents.map((a) => [a.id, a]));
  const after = new Map(next.agents.map((a) => [a.id, a]));
  const ids = (m: Map<string, unknown>, other: Map<string, unknown>): string[] => [...m.keys()].filter((id) => !other.has(id));
  return {
    agentsAdded: ids(after, before),
    agentsRemoved: ids(before, after),
    agentsChanged: [...after.keys()].filter(
      (id) =>
        before.has(id) &&
        (!same(before.get(id), after.get(id)) || !same(hostOf(live, before.get(id)), hostOf(next, after.get(id))))
    ),
    sections: LIVE_SECTIONS.filter((k) => !same(live[k], next[k])),
    platformFields: changedPlatformFields(live.platforms, next.platforms),
    restartNeeded: diffKeys(withLiveFields(live.platforms, next.platforms), next.platforms).map((id) => `platforms.${id}`),
  };
}

export function isEmptyDiff(d: ConfigDiff): boolean {
  return [d.agentsAdded, d.agentsRemoved, d.agentsChanged, d.sections, d.platformFields, d.restartNeeded].every((l) => l.length === 0);
}

function changedPlatformFields(live: Platforms, next: Platforms): string[] {
  return Object.keys(live).flatMap((id) => {
    const a = live[id] as Record<string, unknown>;
    const b = next[id] as Record<string, unknown> | undefined;
    if (!b || a.type !== b.type) return [];
    return LIVE_PLATFORM_FIELDS.filter((f) => !same(a[f], b[f])).map((f) => `platforms.${id}.${f}`);
  });
}

/** `live` with the fields a reload applies taken from `next`; everything else as the adapters were built. */
function withLiveFields(live: Platforms, next: Platforms): Platforms {
  return Object.fromEntries(
    Object.entries(live).map(([id, entry]) => {
      const to = next[id] as Record<string, unknown> | undefined;
      if (!to || to.type !== entry.type) return [id, entry];
      const fields = LIVE_PLATFORM_FIELDS.filter((f) => f in to).map((f) => [f, to[f]]);
      return [id, { ...entry, ...Object.fromEntries(fields) }];
    })
  ) as Platforms;
}

/**
 * Copy everything a reload applies from `next` into the live config. `platforms` is left alone on
 * purpose, LIVE_PLATFORM_FIELDS apart (see RELOAD_KIND): the live map is what the running adapters
 * were built from, and the IPC server validates `--channel` instance ids against it.
 */
export function applyConfig(live: Config, next: Config): void {
  const removed = removedAgents.get(live) ?? new Map<string, AgentDef>();
  for (const def of live.agents) if (!findAgent(next, def.id)) removed.set(def.id, def);
  removedAgents.set(live, removed);
  // Spliced rather than reassigned: the array itself is shared, not just the Config around it.
  live.agents.splice(0, live.agents.length, ...next.agents);
  const copy = <K extends LiveSection>(k: K): void => {
    live[k] = next[k];
  };
  for (const k of LIVE_SECTIONS) copy(k);
  Object.assign(live.platforms, withLiveFields(live.platforms, next.platforms));
}

/** By live config, the agents reloads removed, each as it was when it went. */
const removedAgents = new WeakMap<Config, Map<string, AgentDef>>();

/**
 * The permission level in force for an agent (security invariant 1). An open session asks here, never
 * the definition it was created with: applyConfig replaces that object, and `/setting` writes the new
 * one. A removed agent keeps its last level; one nobody has heard of asks, so a miss is never a yes.
 */
export function permissionLevelOf(cfg: Config, agentId: string): PermissionLevel | undefined {
  const def = findAgent(cfg, agentId) ?? removedAgents.get(cfg)?.get(agentId);
  return def ? def.permissions : 'ask';
}

/** The agents whose level in force `next` changes. To be read before applyConfig. */
export function changedLevels(live: Config, next: Config): string[] {
  return next.agents.filter((a) => a.permissions !== permissionLevelOf(live, a.id)).map((a) => a.id);
}

/** What the registry did with the conversations that were running a changed or removed agent. */
export interface RespawnCounts {
  /** Idle conversations whose agent process was ended; the next message starts it on the new definition. */
  now: number;
  /** Conversations mid-turn: their process ends when the turn does. */
  afterTurn: number;
  /** Conversations whose harness cannot resume a session: left on the old definition rather than restarted blank. */
  kept: number;
}

/** The reply to `/reload` and the output of `fleetherd reload`. */
export function describeReload(
  d: ConfigDiff,
  respawn: RespawnCounts,
  envChanges: string[],
  warnings: string[] = [],
  plugins?: PluginReconcilePlan
): string {
  const pluginParts = formatPluginPlan(plugins);
  if (isEmptyDiff(d) && envChanges.length === 0 && pluginParts.length === 0) {
    return 'config.yaml reloaded: nothing changed.';
  }
  const lines = ['config.yaml reloaded.'];
  const agents = [
    d.agentsAdded.length ? `added ${d.agentsAdded.join(', ')}` : '',
    d.agentsChanged.length ? `changed ${d.agentsChanged.join(', ')}` : '',
    d.agentsRemoved.length ? `removed ${d.agentsRemoved.join(', ')}` : '',
  ].filter(Boolean);
  if (agents.length) lines.push(`- agents: ${agents.join('; ')}`);
  const applied = [...d.sections, ...d.platformFields];
  if (applied.length) lines.push(`- applied: ${applied.join(', ')}`);
  // Names only: a value from .env is usually a secret, and this text goes into a chat.
  if (envChanges.length) lines.push(`- .env: ${envChanges.join(', ')}`);
  if (pluginParts.length) lines.push(`- plugins: ${pluginParts.join('; ')}`);
  const moved = [
    respawn.now ? `${respawn.now} restart their agent on the next message` : '',
    respawn.afterTurn ? `${respawn.afterTurn} after the turn now running` : '',
    respawn.kept ? `${respawn.kept} stay on the old definition until /new (their agent cannot resume a session)` : '',
  ].filter(Boolean);
  if (moved.length) lines.push(`- conversations: ${moved.join('; ')}`);
  if (d.restartNeeded.length) lines.push(`- needs a daemon restart to take effect: ${d.restartNeeded.join(', ')}`);
  for (const w of warnings) lines.push(`- ⚠️ ${w}`);
  return lines.join('\n');
}

function formatPluginPlan(plugins: PluginReconcilePlan | undefined): string[] {
  if (!plugins) return [];
  const parts: string[] = [];
  if (plugins.starting.length) parts.push(`starting ${plugins.starting.join(', ')}`);
  if (plugins.restarting.length) parts.push(`restarting ${plugins.restarting.join(', ')}`);
  if (plugins.stopping.length) parts.push(`stopping ${plugins.stopping.join(', ')}`);
  if (plugins.rejected.length) {
    const list = plugins.rejected
      .map((r) => `${r.id ?? r.path} (${r.reason})`)
      .join(', ');
    parts.push(`rejected ${list}`);
  }
  return parts;
}

/** The `hosts:` entry an agent runs on, for comparing two configs. */
function hostOf(cfg: Config, def: Config['agents'][number] | undefined): unknown {
  return def?.host ? cfg.hosts?.[def.host] : undefined;
}

/** Keys added, removed or changed between two records. */
function diffKeys(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].filter((k) => !same(a[k], b[k])).sort();
}

/**
 * Structural equality by canonical JSON. Key order is normalised because it is NOT stable across
 * the two sides: `/setting` writes a field onto the live object (`def.model = …`), which puts it
 * last, while the same field read back from the file sits where the file has it.
 */
function same(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}

function canonical(v: unknown): string {
  return JSON.stringify(v, (_key, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)))
      : value
  );
}
