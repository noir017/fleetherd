/**
 * Where the web UI's file window may land (security invariant 9): the roots of a topic or of a
 * machine, resolved on that machine, and one path from the page tested against them.
 * file-panel.ts does the operations; nothing there decides reach.
 *
 * Every directory is resolved where the files are — `realpath` here, `pwd` in it over there, where
 * a `~` is the host's — and both forms are kept as roots: the resolved one is what listings
 * report, the configured one is what a person types or a topic records. Both name the same tree.
 * Results are cached per machine until the machines or their agents change (a reload); a lookup
 * that failed is never cached, so a host that dropped one `pwd` is asked again next time.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ConversationRef } from '../core/conversation.js';
import type { FilesPanelHost, FilesPanelRootKind, FilesPanelTopic, FilesTarget } from '../platform/workbench.js';
import type { Workspace } from './workspace.js';

/** A refusal the page shows as a sentence, rather than a stack from inside the daemon. */
export class FilesRefusal extends Error {}

/** One machine the window may name, as the daemon's config describes it. */
export interface FilesMachine {
  /** `local` for the gateway's own machine, else a configured host id. */
  id: string;
  label: string;
  /** Reachable right now; `local` always is. */
  up: boolean;
  /** Every configured agent that works there, by its directory as configured (a remote one may start `~`). */
  agents: ReadonlyArray<{ id: string; dir: string }>;
}

export interface FileReachOptions {
  /** `files.roots`: reachable on every machine, a `~/` one expanded there. */
  roots: readonly string[];
  workspaceForRef: (ref: ConversationRef) => Workspace | undefined;
  /** Read on every request, so a reload shows at once. */
  machines: () => readonly FilesMachine[];
  /** A workspace on that machine; undefined for one that is not configured. */
  machine: (host: string) => Workspace | undefined;
  now?: () => number;
}

export interface ReachRoot {
  path: string;
  kind: FilesPanelRootKind;
  /** Agent ids or topic titles, for the page's labels. */
  labels: string[];
}

/** What one request may touch, on one machine. */
export interface Reach {
  ws: Workspace;
  home: string;
  roots: ReachRoot[];
  /** A topic target's resolved working directory: what a relative path resolves against. Absent for a machine. */
  cwd?: string;
}

/** One path from the page, resolved against a reach. */
export interface Located {
  abs: string;
  /** Relative to a topic's working directory; undefined outside it, and for a machine target. */
  rel?: string;
  /** The outermost root containing it: the reach boundary, and what rename/remove are fenced by. */
  root: string;
}

/** How long the machine list waits for a host's directories before naming them as configured. */
export const HOSTS_WAIT_MS = 4_000;
/** Resolving one directory on a host: a slow answer is a failed one, asked again next time. */
const RESOLVE_TIMEOUT_MS = 10_000;
/**
 * How long where each listed topic works is remembered. A machine request names every topic the page
 * has, and the registry's answer warns for each one whose recorded directory is gone: asked per
 * click, that is a log line per stale topic per click. A `/cd` reaches the machine's reach this late.
 */
const TOPIC_DIR_TTL_MS = 5_000;

type Wanted = { raw: string; kind: 'agent' | 'topic'; label: string };

export class FileReach {
  private readonly homes = new Map<string, Promise<string>>();
  private readonly knownHomes = new Map<string, string>();
  private readonly dirs = new Map<string, Promise<string>>();
  private readonly repos = new Map<string, Promise<string | undefined>>();
  private readonly topicDirs = new Map<string, { at: number; host?: string; root?: string }>();
  private stamp = '';

  constructor(private readonly opts: FileReachOptions) {}

  /** The reach of one request's target. */
  of(target: FilesTarget): Promise<Reach> {
    this.fresh();
    return target.kind === 'topic'
      ? this.topic(target.ref)
      : this.host(
          target.host,
          target.topics.map((ref) => ({ ref, title: '' }))
        );
  }

  /** Every machine with something reachable on it, and its roots, for the window's machine list. */
  async hosts(topics: readonly FilesPanelTopic[]): Promise<FilesPanelHost[]> {
    this.fresh();
    const listed = await Promise.all(
      this.opts.machines().map(async (m): Promise<FilesPanelHost | undefined> => {
        const ws = this.opts.machine(m.id);
        if (!ws) return undefined;
        // A host that is down is not asked (every request would wait out the link's timeout), and
        // one that is slow is not waited for: both are named by their directories as configured.
        const resolved = m.up
          ? await within(
              this.resolveMachine(m, ws, topics)
                .then((r) => withoutMissingConfig(ws, r.roots))
                .catch(() => undefined),
              HOSTS_WAIT_MS
            )
          : undefined;
        const roots = resolved ?? this.unresolved(m, ws, topics);
        if (roots.length === 0) return undefined;
        return {
          id: m.id,
          label: m.label,
          up: m.up,
          roots: roots.map((r) => {
            const label = labelOf(r.labels);
            return { path: r.path, kind: r.kind, ...(label ? { label } : {}) };
          }),
        };
      })
    );
    return listed.filter((h): h is FilesPanelHost => h !== undefined);
  }

  /** Forget every resolved directory once the machines or their agents changed: a reload. */
  private fresh(): void {
    const stamp = JSON.stringify(this.opts.machines().map((m) => [m.id, m.agents]));
    if (stamp === this.stamp) return;
    this.stamp = stamp;
    this.homes.clear();
    this.knownHomes.clear();
    this.dirs.clear();
    this.repos.clear();
    this.topicDirs.clear();
  }

  /** A topic: its working directory, the repository that sits in, and `files.roots` — as before machines existed. */
  private async topic(ref: ConversationRef): Promise<Reach> {
    const ws = this.opts.workspaceForRef(ref);
    if (!ws) throw new FilesRefusal('this topic has no workspace: its agent is not in the config any more');
    const P = sep(ws);
    const dir = this.resolveDir(ws, ws.root);
    const homeP = this.homeOf(ws).catch(() => '');
    let cwd: string;
    try {
      cwd = await dir;
    } catch {
      throw new FilesRefusal(`could not find this topic's working directory on ${ws.host}`);
    }
    const home = await homeP;
    // A timeout here throws, as it always has: an answer without the repository would look like
    // a narrower window for no stated reason.
    const repo = await this.repoOf(ws, cwd);
    const roots: ReachRoot[] = [];
    add(roots, cwd, 'topic', [], P);
    const given = absolute(ws.root, home, P);
    if (given) add(roots, given, 'topic', [], P);
    if (repo) add(roots, repo, 'repo', [], P);
    for (const raw of this.opts.roots) {
      if (homeRelative(raw) && !home) {
        throw new FilesRefusal(`cannot resolve ${raw}: the home directory is not readable on ${ws.host}`);
      }
      add(roots, expandHome(raw, home, P), 'config', [], P);
    }
    return { ws, home, roots, cwd };
  }

  /** A machine: what every agent and every listed topic there works in, their repositories, and `files.roots`. */
  private async host(host: string, topics: readonly FilesPanelTopic[]): Promise<Reach> {
    const m = this.opts.machines().find((x) => x.id === host);
    const ws = m ? this.opts.machine(host) : undefined;
    if (!m || !ws) throw new FilesRefusal(`there is no machine "${host}" in the config`);
    if (!m.up) throw new FilesRefusal(`${host} cannot be reached right now`);
    return this.resolveMachine(m, ws, topics);
  }

  private async resolveMachine(m: FilesMachine, ws: Workspace, topics: readonly FilesPanelTopic[]): Promise<Reach> {
    const P = sep(ws);
    const home = await this.homeOf(ws).catch(() => '');
    // One directory that does not resolve (an agent never started there, a host's `pwd` that timed
    // out) closes only itself, never the machine.
    const found = await Promise.all(
      this.wantedOn(m, topics).map(async (w) => {
        const abs = await this.resolveDir(ws, w.raw).catch(() => undefined);
        if (!abs) return undefined;
        const repo = await this.repoOf(ws, abs).catch(() => undefined);
        return { ...w, abs, repo, given: absolute(w.raw, home, P) };
      })
    );
    const roots: ReachRoot[] = [];
    for (const kind of ['agent', 'topic'] as const) {
      for (const f of found) {
        if (!f || f.kind !== kind) continue;
        add(roots, f.abs, kind, [f.label], P);
        if (f.given) add(roots, f.given, kind, [f.label], P);
      }
    }
    for (const f of found) if (f?.repo) add(roots, f.repo, 'repo', [f.label], P);
    for (const raw of this.opts.roots) {
      if (homeRelative(raw) && !home) continue;
      add(roots, expandHome(raw, home, P), 'config', [], P);
    }
    return { ws, home, roots };
  }

  /** The directories of a machine nobody asked yet, named as configured — the machine list's fallback. */
  private unresolved(m: FilesMachine, ws: Workspace, topics: readonly FilesPanelTopic[]): ReachRoot[] {
    const P = sep(ws);
    const home = ws.host === 'local' ? os.homedir() : (this.knownHomes.get(ws.host) ?? '');
    const roots: ReachRoot[] = [];
    const named = (raw: string): string | undefined => absolute(raw, home, P) ?? (homeRelative(raw) ? raw : undefined);
    for (const w of this.wantedOn(m, topics)) {
      const p = named(w.raw);
      if (p) add(roots, p, w.kind, [w.label], P);
    }
    for (const raw of this.opts.roots) {
      const p = named(raw);
      if (p) add(roots, p, 'config', [], P);
    }
    return roots;
  }

  /** Every agent's directory on this machine, then every listed topic's whose agent runs here. */
  private wantedOn(m: FilesMachine, topics: readonly FilesPanelTopic[]): Wanted[] {
    const out: Wanted[] = m.agents.map((a) => ({ raw: a.dir, kind: 'agent' as const, label: a.id }));
    for (const t of topics) {
      const tw = this.topicDir(t.ref);
      if (tw.root !== undefined && tw.host === m.id) out.push({ raw: tw.root, kind: 'topic', label: t.title });
    }
    return out;
  }

  private topicDir(ref: ConversationRef): { host?: string; root?: string } {
    const now = this.opts.now?.() ?? Date.now();
    const key = JSON.stringify([ref.platform, ref.channel, ref.thread ?? '']);
    const hit = this.topicDirs.get(key);
    if (hit && now - hit.at < TOPIC_DIR_TTL_MS) return hit;
    const ws = this.opts.workspaceForRef(ref);
    const known = { at: now, ...(ws ? { host: ws.host, root: ws.root } : {}) };
    if (this.topicDirs.size >= 1_000) this.topicDirs.clear();
    this.topicDirs.set(key, known);
    return known;
  }

  private homeOf(ws: Workspace): Promise<string> {
    if (ws.host === 'local') return Promise.resolve(os.homedir());
    return memo(this.homes, ws.host, async () => {
      const h = await ws.run(['printenv', 'HOME'], { timeoutMs: RESOLVE_TIMEOUT_MS });
      const home = h.code === 0 && !h.spawnError ? h.output.toString('utf8').trim() : '';
      // Checked, not best-effort: an unread HOME would silently leave every `~/…` root unresolved.
      if (!home) throw new FilesRefusal(`the home directory is not readable on ${ws.host}`);
      this.knownHomes.set(ws.host, home);
      return home;
    });
  }

  /**
   * A directory as the machine names it: `realpath` here, `pwd` run in it over there — the host
   * expands a `~` only when it reads a path, so a remote agent's `~/work` is asked, not assumed.
   */
  private resolveDir(ws: Workspace, raw: string): Promise<string> {
    return memo(this.dirs, `${ws.host}\u0000${raw}`, async () => {
      const P = sep(ws);
      if (ws.host === 'local') {
        const given = P.resolve(expandHome(raw, os.homedir(), P));
        return P.normalize(await fs.promises.realpath(given).catch(() => given));
      }
      const r = await ws.run(['pwd'], { cwd: raw, timeoutMs: RESOLVE_TIMEOUT_MS });
      const out = r.output.toString('utf8').trim();
      if (r.spawnError || r.code !== 0 || !out || !P.isAbsolute(out)) {
        throw new FilesRefusal(`could not find ${raw} on ${ws.host}`);
      }
      return P.normalize(out);
    });
  }

  private repoOf(ws: Workspace, abs: string): Promise<string | undefined> {
    return memo(this.repos, `${ws.host}\u0000${abs}`, () => repoRoot(ws, abs));
  }
}

/**
 * One path from the page, resolved against a reach.
 *
 * Normalized and then tested for containment — never clamped: a path that normalizes outside every
 * root is refused with the sentence the page shows. A relative path resolves against a topic's
 * working directory (what `openFileEditor(path)` means); a machine target takes absolute paths and
 * `~`, `~/…` only, since there is no directory to be relative to.
 *
 * The path is taken as written, spaces included (a name may end in one), except that a separator at
 * its end is dropped: `isRoot` compares paths, and a root spelled with one must still be a root.
 */
export function locate(reach: Reach, input: string): Located {
  const { ws, home, roots, cwd } = reach;
  const P = sep(ws);
  const raw = input || (cwd !== undefined ? '.' : '');
  if (!raw) throw new FilesRefusal(`a path on ${ws.host} must be absolute`);
  const wantsHome = homeRelative(raw);
  if (wantsHome && !home) throw new FilesRefusal(`cannot resolve ${raw}: the home directory is not readable on ${ws.host}`);
  const normalized = tidy(wantsHome ? expandHome(raw, home, P) : raw, P);
  let abs: string;
  if (P.isAbsolute(normalized)) {
    abs = normalized;
  } else if (cwd === undefined) {
    throw new FilesRefusal(`${raw} is not an absolute path on ${ws.host}`);
  } else if (normalized === '..' || normalized.startsWith(`..${P.sep}`)) {
    throw new FilesRefusal(`${raw} climbs out of the workspace`);
  } else {
    abs = P.normalize(P.join(cwd, normalized === '.' ? '' : normalized));
  }
  const root = outermost(roots, abs, P);
  if (!root) {
    throw new FilesRefusal(
      cwd !== undefined ? `${raw} is outside this topic's workspace` : `${raw} is outside what the file window reaches on ${ws.host}`
    );
  }
  return { abs, rel: cwd === undefined ? undefined : relTo(abs, cwd, P), root };
}

/** The directory above `abs` while it is still reachable; undefined at the boundary. */
export function parentOf(reach: Reach, abs: string): string | undefined {
  const P = sep(reach.ws);
  const up = P.dirname(abs);
  return up !== abs && reach.roots.some((r) => inside(up, r.path, P)) ? up : undefined;
}

/** Whether `abs` is one of the roots itself, which is never renamed or deleted. */
export function isRoot(reach: Reach, abs: string): boolean {
  return reach.roots.some((r) => r.path === abs);
}

export function inside(abs: string, root: string, P: typeof path.posix): boolean {
  return abs === root || abs.startsWith(root.endsWith(P.sep) ? root : root + P.sep);
}

/** `abs` relative to `base`, or undefined when it is not under it. */
export function relTo(abs: string, base: string, P: typeof path.posix): string | undefined {
  if (abs === base) return '';
  return inside(abs, base, P) ? abs.slice(base.length + (base.endsWith(P.sep) ? 0 : 1)) : undefined;
}

/** Which path library a workspace's paths are written in. A remote host is POSIX whatever we are. */
export function sep(ws: Workspace): typeof path.posix {
  return (ws.host === 'local' ? path : path.posix) as typeof path.posix;
}

/**
 * The root of the git repository `base` is in, asked of the machine that has the files.
 *
 * Undefined for a directory that is not a repository, and for a machine where git is not installed
 * (`spawnError`): neither is a reason to refuse the window. A timeout IS a failure to answer, and
 * throws so it is not cached as "no repository here" — the next request asks again.
 */
async function repoRoot(ws: Workspace, base: string): Promise<string | undefined> {
  const r = await ws.run(['git', '-C', base, 'rev-parse', '--show-toplevel'], { timeoutMs: RESOLVE_TIMEOUT_MS });
  if (r.spawnError || r.code !== 0) {
    if (r.timedOut) throw new FilesRefusal(`git did not answer on ${ws.host}; try opening the file again`);
    return undefined;
  }
  const P = sep(ws);
  const top = P.normalize(r.output.toString('utf8').trim());
  return top && P.isAbsolute(top) ? top : undefined;
}

/** A cached answer that is forgotten again when it fails, so a failure is never a fact about the machine. */
function memo<T>(map: Map<string, Promise<T>>, key: string, make: () => Promise<T>): Promise<T> {
  const known = map.get(key);
  if (known) return known;
  const made = make();
  map.set(key, made);
  made.catch(() => {
    if (map.get(key) === made) map.delete(key);
  });
  return made;
}

/** Normalized, without a separator at the end; `/` (and `C:\`) keeps its own. */
function tidy(p: string, P: typeof path.posix): string {
  const n = P.normalize(p);
  return n.length > P.parse(n).root.length && n.endsWith(P.sep) ? n.slice(0, -1) : n;
}

function add(roots: ReachRoot[], raw: string, kind: FilesPanelRootKind, labels: readonly string[], P: typeof path.posix): void {
  const p = tidy(raw, P);
  const have = roots.find((r) => r.path === p);
  if (!have) {
    roots.push({ path: p, kind, labels: labels.filter(Boolean) });
    return;
  }
  if (have.kind !== kind) return;
  for (const l of labels) if (l && !have.labels.includes(l)) have.labels.push(l);
}

function outermost(roots: readonly ReachRoot[], abs: string, P: typeof path.posix): string | undefined {
  let best: string | undefined;
  for (const r of roots) {
    if (inside(abs, r.path, P) && (best === undefined || r.path.length < best.length)) best = r.path;
  }
  return best;
}

/** A directory as written, made absolute when it can be: `~` expanded with the machine's home. */
function absolute(raw: string, home: string, P: typeof path.posix): string | undefined {
  const p = homeRelative(raw) ? (home ? expandHome(raw, home, P) : '') : raw;
  return p && P.isAbsolute(p) ? P.normalize(p) : undefined;
}

function homeRelative(p: string): boolean {
  return p === '~' || p.startsWith('~/');
}

export function expandHome(p: string, home: string, P: typeof path.posix): string {
  if (!home) return p;
  if (p === '~') return home;
  if (p.startsWith('~/')) return P.join(home, p.slice(2));
  return p;
}

function labelOf(labels: readonly string[]): string | undefined {
  const named = [...new Set(labels.filter(Boolean))];
  if (named.length === 0) return undefined;
  return named.length <= 3 ? named.join(', ') : `${named.slice(0, 3).join(', ')} +${named.length - 3}`;
}

/**
 * The roots without a `files.roots` entry that is not a directory on this machine: the list applies
 * to every machine, and offering a place that only errors when picked helps nobody. Reach keeps it.
 */
async function withoutMissingConfig(ws: Workspace, roots: ReachRoot[]): Promise<ReachRoot[]> {
  const usable = await Promise.all(
    roots.map(async (r) => r.kind !== 'config' || (await ws.stat(r.path).then((st) => st.exists && st.dir === true, () => false)))
  );
  return roots.filter((_, i) => usable[i]);
}

/** `p`'s answer if it comes within `ms`, else undefined; `p` keeps running (and filling caches). */
async function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([p, late]);
  } finally {
    clearTimeout(timer);
  }
}
