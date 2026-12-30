import fs from 'node:fs';
import path from 'node:path';
import type { AgentDef } from '../config/schema.js';
import type { Welcome } from '../remote/connection.js';
import { HARNESS_PROFILES } from './harness/index.js';
import type { AgentProvision, HostFiles } from './provision.js';
import { selfInvocation } from './reverse-cli-shim.js';
import { syncSkillCopy } from './skill-copy.js';
import { allSkillDirs, clearWay, linkSkill, removeSkillLink, skillHomes } from './skill-link.js';
import { activeSkillFiles, archivedSkillNames, frontmatterFields, isResidentFor, SKILL_FILE, skillReaches, type SkillFileSet } from './skills-store.js';
import { envOf } from '../legacy-name.js';

/**
 * Delivering the gateway's managed skills to the machine an agent runs on.
 *
 * Each spawn (via `managedSkillsProvision`, run by `agent-common.ts` `buildAgentEnv` locally and `prepareRemoteSpawn` remotely)
 * copies the active skills to `<home>/.fleetherd/skills/<name>/` and links each one into the
 * directories that harness reads skills from (`skill-link.ts`). The copy is read-only, so an agent
 * that wants a change has to go through `fleetherd skills` — where it is versioned and can be
 * reverted — rather than editing the copy and having the next spawn silently overwrite it.
 *
 * ── What it will and will not touch ─────────────────────────────────────────────────────────────
 * The copy lives in a directory of the gateway's own (`~/.fleetherd/skills`), so it is replaced
 * whole when a version changes. A link is repointed only when it points inside that directory; a
 * real directory, a real file, or a link of the operator's own at `~/.claude/skills/<name>` is left
 * alone and logged. That is the same rule the bundled skills follow, tightened with `owned` because
 * a managed skill's name is arbitrary and may well collide with something the operator installed.
 *
 * Archived skills are taken back: their copy and every link of ours into it are removed on the
 * next spawn, in every directory a link could be in — not only the harness being spawned, since a
 * link made for another harness outlives this spawn. The same applies to any copy in
 * `~/.fleetherd/skills/` that is no longer in the active set (deleted or renamed in the repo).
 *
 * An unchanged version is not rewritten: local files are compared byte for byte, and the remote
 * side remembers the version it delivered per host and instance.
 */

/**
 * The harness as a skill's `fleetherd-harnesses` names it: the harness, except CodeBuddy, which runs
 * as a `custom` agent and is told apart by its command (the reading skillHomes gives it too).
 */
export function skillHarnessOf(def: AgentDef): string {
  return HARNESS_PROFILES[def.harness].skillHarnessName?.(def) ?? def.harness;
}

/** Whether `def` gets `skill` at all — its `fleetherd-hosts` / `fleetherd-harnesses`, if any. */
export function deliveredTo(skill: SkillFileSet, def: AgentDef): boolean {
  return skillReaches(skill.meta, def.host ?? 'local', skillHarnessOf(def));
}

/** The directory on a host that holds the copies; also what makes a link "ours". */
export function managedSkillsHome(home: string): string {
  return path.join(home, '.fleetherd', 'skills');
}

export type ManagedOutcome = 'placed' | 'current' | 'linked' | 'relinked' | 'removed' | 'occupied' | 'skipped' | 'failed';

export interface ManagedResult {
  name: string;
  path: string;
  outcome: ManagedOutcome;
  detail?: string;
  /** The copy a link points at (link outcomes only). */
  source?: string;
}

function ownedSkillNames(owned: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(owned, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  }
  return entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name);
}

function retractLocalSkill(name: string, home: string, owned: string, results: ManagedResult[]): void {
  const copy = path.join(owned, name);
  try {
    if (fs.existsSync(copy)) fs.rmSync(copy, { recursive: true, force: true });
  } catch (e) {
    results.push({ name, path: copy, outcome: 'failed', detail: e instanceof Error ? e.message : String(e) });
  }
  for (const d of allSkillDirs(home)) {
    const r = removeSkillLink(path.join(d, name), owned);
    if (r.outcome !== 'skipped') results.push({ name, path: r.link, outcome: r.outcome, ...(r.detail ? { detail: r.detail } : {}) });
  }
}

/** Copy `files` into `copy`, touching only what changed. No guard — the tests drive this directly. */
export function applyManagedSkills(def: AgentDef, home: string, dir?: string): ManagedResult[] {
  const owned = managedSkillsHome(home);
  const results: ManagedResult[] = [];
  const active = activeSkillFiles(dir);
  const activeNames = new Set(active.map((s) => s.name));
  for (const skill of active) {
    if (!deliveredTo(skill, def)) continue;
    const copy = path.join(owned, skill.name);
    const files = syncSkillCopy(copy, skill.files);
    results.push({ name: skill.name, path: copy, ...files });
    if (files.outcome === 'failed') continue;
    // A library skill is on disk for the search to point at, never linked: a link would put its
    // description in this agent's context, which is what the library tier exists to avoid. One
    // that was resident before has its links taken back, in every directory a link could be in.
    if (!isResidentFor(skill.meta, def.id)) {
      // When targeted to specific agents, leave links another agent sharing this HOME may have made.
      if (!skill.meta.residentAgents?.length) {
        for (const d of allSkillDirs(home)) {
          const r = removeSkillLink(path.join(d, skill.name), owned);
          if (r.outcome !== 'skipped') results.push({ name: skill.name, path: r.link, outcome: r.outcome, ...(r.detail ? { detail: r.detail } : {}) });
        }
      }
      continue;
    }
    for (const h of skillHomes(def.harness, home, def.command)) {
      const r = linkSkill(copy, h, skill.name, owned);
      results.push({ name: skill.name, path: r.link, source: copy, outcome: r.outcome, ...(r.detail ? { detail: r.detail } : {}) });
    }
  }
  const stale = new Set<string>(archivedSkillNames(dir));
  for (const name of ownedSkillNames(owned)) {
    if (!activeNames.has(name)) stale.add(name);
  }
  for (const name of stale) retractLocalSkill(name, home, owned, results);
  return results;
}

/** Problems already reported, so a spawn-time call does not repeat the warning. */
const warned = new Set<string>();

function report(r: ManagedResult): void {
  if (r.outcome === 'placed') console.log(`[skills] placed ${r.name} at ${r.path}`);
  else if (r.outcome === 'linked') console.log(`[skills] linked ${r.path} → ${r.source ?? ''}`);
  else if (r.outcome === 'relinked') console.log(`[skills] repointed ${r.path} → ${r.source ?? ''} (was ${r.detail})`);
  else if (r.outcome === 'removed') console.log(`[skills] took back ${r.path} (archived, removed, or in the library now)`);
  else if (r.outcome === 'occupied' || r.outcome === 'failed') {
    const key = `${r.path}:${r.outcome}:${r.detail ?? ''}`;
    if (warned.has(key)) return;
    warned.add(key);
    console.warn(
      r.outcome === 'occupied'
        ? `[skills] ${r.path} is ${r.detail}, not a link — leaving it alone; that copy is what agents will read`
        : `[skills] could not place ${r.path}: ${r.detail}`
    );
  }
}

/**
 * Deliver the managed skills for one local agent's harness under `home`. Best-effort and guarded
 * like `placeInstructions`: it writes into the operator's directories, so a test worker must never
 * reach it, and FLEETHERD_NO_SKILL_LINK=1 keeps a test daemon off the live files.
 */
export function placeManagedSkills(def: AgentDef, home: string, dir?: string): ManagedResult[] {
  if (envOf('NO_SKILL_LINK')) return [];
  if (!selfInvocation()) return [];
  const results = applyManagedSkills(def, home, dir);
  for (const r of results) report(r);
  return results;
}

/** Resident skills reaching `def` (sorted by name for stable hashing on the agent side). */
function connectResidentSkills(def: AgentDef, dir?: string): Array<{ name: string; description: string }> {
  const out: Array<{ name: string; description: string }> = [];
  for (const skill of activeSkillFiles(dir)) {
    if (!isResidentFor(skill.meta, def.id) || !deliveredTo(skill, def)) continue;
    const raw = skill.files.get(SKILL_FILE)?.toString('utf8') ?? '';
    const description = frontmatterFields(raw).get('description')?.trim();
    if (description) out.push({ name: skill.name, description });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Upper bound on concurrent remote host RPCs during managed-skill sync to avoid saturating one SSH channel. */
const REMOTE_SYNC_CONCURRENCY = 8;

type RpcLimiter = <T>(fn: () => Promise<T>) => Promise<T>;

function createLimiter(max: number): RpcLimiter {
  let active = 0;
  const queue: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) {
      await new Promise<void>((resolve) => queue.push(resolve));
    }
    active++;
    try {
      return await fn();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}

/** Delete files the copy still has that this version no longer carries (always after writing). */
async function pruneManagedFiles(
  host: HostFiles,
  copy: string,
  skill: { files: Map<string, Buffer> },
  limit: RpcLimiter
): Promise<void> {
  const have = await limit(() => host.listFiles(copy));
  const stale = have.filter((rel) => !skill.files.has(rel));
  await Promise.all(stale.map((rel) => limit(() => host.removePath(`${copy}/${rel}`, copy))));
}

async function remoteStaleSkillNames(host: HostFiles, owned: string, activeNames: ReadonlySet<string>): Promise<string[]> {
  const names = new Set<string>();
  for (const rel of await host.listFiles(owned)) {
    const slash = rel.indexOf('/');
    if (slash <= 0) continue;
    const name = rel.slice(0, slash);
    if (name.startsWith('.') || activeNames.has(name)) continue;
    names.add(name);
  }
  return [...names];
}

async function linkManaged(host: HostFiles, copy: string, where: { dir: string; requires: string }, name: string, owned: string): Promise<string> {
  const r = await host.ensureLink(copy, `${where.dir}/${name}`, where.requires, owned);
  if (r.outcome === 'linked' || r.outcome === 'relinked') console.log(`[skills] ${host.id}: ${r.outcome} ${r.link} → ${copy}`);
  else if (r.outcome === 'occupied' || r.outcome === 'failed') {
    console.warn(`[skills] ${host.id}: ${r.link}: ${r.outcome} (${r.detail ?? ''}) — leaving it alone`);
  }
  return r.outcome;
}

async function unlinkManaged(
  host: HostFiles,
  dir: string,
  name: string,
  owned: string,
  why: 'archived' | 'removed' | 'in the library now'
): Promise<void> {
  const r = await host.removeLink(`${dir}/${name}`, owned);
  if (r.outcome === 'removed') console.log(`[skills] ${host.id}: took back ${r.link} (${why})`);
  else if (r.outcome === 'kept') console.warn(`[skills] ${host.id}: ${r.link} is ${r.detail ?? 'not ours'} — leaving it alone`);
}

interface RemoteSkillCache {
  readonly files: Map<string, string>;
  readonly links: Map<string, string>;
  readonly archived: Set<string>;
  readonly ownedCheckedFor: Map<string, string>;
}

async function unlinkLibrarySkill(
  host: HostFiles,
  home: string,
  key: string,
  name: string,
  owned: string,
  cache: RemoteSkillCache,
  limit: RpcLimiter
): Promise<void> {
  const dirs = allSkillDirs(home).filter((d) => cache.links.get(`${key}@${d}`) !== 'absent');
  await Promise.all(
    dirs.map(async (d) => {
      const linkKey = `${key}@${d}`;
      try {
        await limit(() => unlinkManaged(host, d, name, owned, 'in the library now'));
        cache.links.set(linkKey, 'absent');
      } catch (e) {
        console.warn(`[skills] ${host.id}: could not take back "${name}" from ${d}:`, e instanceof Error ? e.message : e);
      }
    })
  );
}

async function syncOneActiveSkill(
  host: HostFiles,
  def: AgentDef,
  home: string,
  homes: ReadonlyArray<{ dir: string; requires: string }>,
  owned: string,
  w: Welcome,
  skill: SkillFileSet,
  cache: RemoteSkillCache,
  limit: RpcLimiter
): Promise<void> {
  const key = `${host.id}@${w.instance}@${skill.name}`;
  cache.archived.delete(key);
  if (!deliveredTo(skill, def)) return;
  const copy = `${owned}/${skill.name}`;
  try {
    if (cache.files.get(key) !== skill.version) {
      await clearWay(host, copy, skill.files, limit);
      await Promise.all(
        [...skill.files].map(([rel, data]) =>
          limit(() => host.writeFile(`${copy}/${rel}`, data, rel.startsWith('scripts/') ? 0o555 : 0o444, { atomic: true }))
        )
      );
      await pruneManagedFiles(host, copy, skill, limit);
      cache.files.set(key, skill.version);
    }
  } catch (e) {
    console.warn(`[skills] ${host.id}: could not place "${skill.name}":`, e instanceof Error ? e.message : e);
    return;
  }
  if (!isResidentFor(skill.meta, def.id)) {
    if (!skill.meta.residentAgents?.length) {
      await unlinkLibrarySkill(host, home, key, skill.name, owned, cache, limit);
    }
    return;
  }
  const pendingHomes = homes.filter((h) => {
    const state = cache.links.get(`${key}@${h.dir}`);
    return state !== 'linked' && state !== 'occupied';
  });
  await Promise.all(
    pendingHomes.map(async (h) => {
      const linkKey = `${key}@${h.dir}`;
      try {
        const outcome = await limit(() => linkManaged(host, copy, h, skill.name, owned));
        if (outcome === 'linked' || outcome === 'relinked' || outcome === 'current') cache.links.set(linkKey, 'linked');
        else if (outcome === 'occupied') cache.links.set(linkKey, 'occupied');
      } catch (e) {
        console.warn(`[skills] ${host.id}: could not link "${skill.name}" for ${h.dir}:`, e instanceof Error ? e.message : e);
      }
    })
  );
}

async function retireManagedSkills(
  host: HostFiles,
  home: string,
  owned: string,
  w: Welcome,
  active: SkillFileSet[],
  dir: string | undefined,
  cache: RemoteSkillCache,
  limit: RpcLimiter
): Promise<void> {
  const activeNames = new Set(active.map((s) => s.name));
  const archived = new Set(archivedSkillNames(dir));
  const stale = new Set<string>(archived);
  const instanceKey = `${host.id}@${w.instance}`;
  const activeKey = [...activeNames].sort().join('\0');
  const needScan = cache.ownedCheckedFor.get(instanceKey) !== activeKey;
  let scanOk = true;
  if (needScan) {
    try {
      for (const name of await limit(() => remoteStaleSkillNames(host, owned, activeNames))) stale.add(name);
    } catch (e) {
      scanOk = false;
      console.warn(`[skills] ${host.id}: could not list ${owned}:`, e instanceof Error ? e.message : e);
    }
  }
  let allRetired = true;
  const pendingStale = [...stale].filter((name) => !cache.archived.has(`${instanceKey}@${name}`));
  const dirs = allSkillDirs(home);
  await Promise.all(
    pendingStale.map(async (name) => {
      const key = `${instanceKey}@${name}`;
      const why = archived.has(name) ? 'archived' : 'removed';
      try {
        await Promise.all(
          dirs.map(async (d) => {
            await limit(() => unlinkManaged(host, d, name, owned, why));
            cache.links.set(`${key}@${d}`, 'absent');
          })
        );
        await limit(() => host.removePath(`${owned}/${name}`, owned));
        cache.files.set(key, 'absent');
        cache.archived.add(key);
      } catch (e) {
        allRetired = false;
        console.warn(`[skills] ${host.id}: could not take back ${why} "${name}":`, e instanceof Error ? e.message : e);
      }
    })
  );
  if (needScan && scanOk && allRetired) cache.ownedCheckedFor.set(instanceKey, activeKey);
}

/**
 * Managed skills provision (local + remote). Remote files (`host@instance@skill`) and links
 * (`host@instance@skill@dir`) are cached separately — a single key caused a second harness on the
 * same host to skip linking entirely; archived skills are retired once per instance.
 */
export function createManagedSkillsProvision(dir?: string): AgentProvision<ManagedResult[], void> {
  const cache: RemoteSkillCache = {
    files: new Map<string, string>(),
    links: new Map<string, string>(),
    archived: new Set<string>(),
    ownedCheckedFor: new Map<string, string>(),
  };
  const inFlight = new Map<string, Promise<void>>();

  return {
    name: 'managed-skills',
    skills: true,
    local: (def, home) => placeManagedSkills(def, home, dir),
    remote: async (host, def, home, w) => {
      if (envOf('NO_SKILL_LINK') || def.connect) return;
      const instanceKey = `${host.id}@${w.instance}`;
      const prev = inFlight.get(instanceKey);
      const run = (prev ? prev.catch(() => {}) : Promise.resolve()).then(async () => {
        const limit = createLimiter(REMOTE_SYNC_CONCURRENCY);
        const owned = managedSkillsHome(home);
        const active = activeSkillFiles(dir);
        const homes = skillHomes(def.harness, home, def.command);
        await Promise.all(active.map((skill) => syncOneActiveSkill(host, def, home, homes, owned, w, skill, cache, limit)));
        await retireManagedSkills(host, home, owned, w, active, dir, cache, limit);
      });
      inFlight.set(instanceKey, run);
      try {
        await run;
      } finally {
        if (inFlight.get(instanceKey) === run) inFlight.delete(instanceKey);
      }
    },
    meta: (def) => {
      const skills = connectResidentSkills(def, dir);
      return skills.length > 0 ? { skills } : undefined;
    },
  };
}

export const managedSkillsProvision = createManagedSkillsProvision();
