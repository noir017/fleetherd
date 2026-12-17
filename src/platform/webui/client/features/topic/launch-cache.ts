import type { StorageService } from '../../services/storage.js';
import type { LaunchChoice, LaunchGroup, WorkdirScreen } from './transcript/types.js';

export const LAUNCH_CACHE_STORAGE_KEY = 'launch_cache_v1';
/** Kept in step with the gateway's `LAUNCH_TTL_MS` (room.ts): a copy this old is asked for again. */
export const LAUNCH_TTL_MS = 60 * 60_000;
const MAX_SCREENS = 60;
const MAX_STORED_ROOTS = 24;
const MAX_STORED_DIRS = 40;

/** The answer of `GET /api/launch` (protocol.ts `LaunchSnapshot`). */
export interface LaunchSnapshot {
  readonly agents?: LaunchChoice;
  readonly roots: readonly WorkdirScreen[];
  readonly age: number;
}

interface StoredLaunch {
  readonly agents?: LaunchChoice;
  readonly roots?: Record<string, WorkdirScreen>;
  readonly dirs?: readonly WorkdirScreen[];
  /** When the gateway listed it, by this page's clock; absent = as old as can be. */
  readonly at?: number;
  /** The gateway's answer is known, agents or none (one agent, nothing to choose). */
  readonly known?: boolean;
}

function isLaunchChoice(v: unknown): v is LaunchChoice {
  if (!v || typeof v !== 'object') return false;
  const c = v as { current?: unknown; groups?: unknown };
  return typeof c.current === 'string' && Array.isArray(c.groups);
}

function isScreen(v: unknown): v is WorkdirScreen {
  if (!v || typeof v !== 'object') return false;
  const s = v as { agentId?: unknown; browsing?: unknown; selectCurrent?: unknown };
  return typeof s.agentId === 'string' && typeof s.browsing === 'string' && Boolean(s.selectCurrent);
}

function sameGroups(a: readonly LaunchGroup[], b: readonly LaunchGroup[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * What a new topic draws without asking anything: the agents on offer and every folder listed so
 * far. Filled from the gateway's launch snapshot (`GET /api/launch`, asked for when this copy is
 * `LAUNCH_TTL_MS` old, or by the launcher's refresh) and from what the page is sent anyway, and kept
 * across a reload. A screen's `current` belongs to whom it was listed for — callers re-mark it.
 */
export class LaunchCache {
  private _agents: LaunchChoice | null = null;
  private _known = false;
  private _at = 0;
  private readonly _screens = new Map<string, WorkdirScreen>();
  private readonly _storage: StorageService | null;

  constructor(storage: StorageService | null) {
    this._storage = storage;
    const stored = storage?.getJson<StoredLaunch>(LAUNCH_CACHE_STORAGE_KEY);
    if (!stored || typeof stored !== 'object') return;
    if (isLaunchChoice(stored.agents)) this._agents = { current: stored.agents.current, groups: stored.agents.groups };
    this._known = Boolean(stored.known) || Boolean(this._agents);
    if (typeof stored.at === 'number' && Number.isFinite(stored.at)) this._at = stored.at;
    for (const screen of stored.dirs ?? []) {
      if (isScreen(screen)) this._screens.set(`${screen.agentId}\0${screen.browsing}`, screen);
    }
    for (const [agentId, screen] of Object.entries(stored.roots ?? {})) {
      if (isScreen(screen) && screen.agentId === agentId) this._setRoot(screen);
    }
  }

  /** The agents a new topic offers, with the default agent as `current`; null with one agent or none seen. */
  agents(): LaunchChoice | null {
    return this._agents;
  }

  /** Whether the gateway's answer is here at all — `agents()` null then means one agent. */
  known(): boolean {
    return this._known;
  }

  /** Old enough (or never fetched) that the page should ask the gateway again. */
  isStale(now: number): boolean {
    return !this._at || now - this._at >= LAUNCH_TTL_MS;
  }

  /** Keep the gateway's launch snapshot: the agents, and each agent's starting folder. */
  takeSnapshot(snap: LaunchSnapshot, now: number): void {
    this._known = true;
    this._at = now - Math.max(0, Number(snap.age) || 0);
    this._agents = snap.agents && isLaunchChoice(snap.agents) ? { current: snap.agents.current, groups: snap.agents.groups } : null;
    for (const screen of snap.roots) {
      if (isScreen(screen) && !screen.error) this._setRoot(screen);
    }
    this._trim();
    this._save();
  }

  /**
   * Keep a catalog the server sent. The list is the server's; its `current` is taken as the default
   * only from a topic with no agent chosen (or when `asDefault`), since a chosen one is that topic's.
   */
  takeAgents(choice: LaunchChoice, asDefault = false): void {
    const prev = this._agents;
    const current = asDefault || !choice.agentChosen || !prev ? choice.current : prev.current;
    if (this._known && prev && prev.current === current && sameGroups(prev.groups, choice.groups)) return;
    this._known = true;
    this._agents = { current, groups: choice.groups };
    this._save();
  }

  /** The server offers no choice (one agent): a new topic has no launcher to draw. */
  clearAgents(): void {
    if (this._known && !this._agents) return;
    this._known = true;
    this._agents = null;
    this._save();
  }

  /** An agent's listing of `dir`, or with no `dir` the one it opens on. */
  screen(agentId: string, dir?: string): WorkdirScreen | undefined {
    return this._screens.get(dir === undefined ? agentId : `${agentId}\0${dir}`);
  }

  putScreen(screen: WorkdirScreen, isRoot = false): void {
    if (screen.error) return;
    if (isRoot || Boolean(screen.root && screen.browsing === screen.root)) this._setRoot(screen);
    else this._touch(`${screen.agentId}\0${screen.browsing}`, screen);
    this._trim();
    this._save();
  }

  dropScreen(agentId: string, dir: string): void {
    this._screens.delete(`${agentId}\0${dir}`);
    const rootScreen = this._screens.get(agentId);
    if (rootScreen && rootScreen.browsing === dir) this._screens.delete(agentId);
    this._save();
  }

  clearScreens(): void {
    this._screens.clear();
    this._save();
  }

  private _setRoot(screen: WorkdirScreen): void {
    this._touch(`${screen.agentId}\0${screen.browsing}`, screen);
    this._touch(screen.agentId, screen);
  }

  private _touch(key: string, screen: WorkdirScreen): void {
    this._screens.delete(key);
    this._screens.set(key, screen);
  }

  private _trim(): void {
    while (this._screens.size > MAX_SCREENS) {
      const oldest = this._screens.keys().next().value;
      if (oldest === undefined) break;
      this._screens.delete(oldest);
    }
  }

  private _save(): void {
    if (!this._storage) return;
    const roots: Record<string, WorkdirScreen> = {};
    const keys = [...this._screens.keys()];
    for (const k of keys.filter((k) => !k.includes('\0')).slice(-MAX_STORED_ROOTS)) {
      const s = this._screens.get(k);
      if (s) roots[k] = s;
    }
    const dirs: WorkdirScreen[] = [];
    for (const k of keys.filter((k) => k.includes('\0')).slice(-MAX_STORED_DIRS)) {
      const s = this._screens.get(k);
      if (s && roots[s.agentId] !== s) dirs.push(s);
    }
    const head = { ...(this._agents ? { agents: this._agents } : {}), at: this._at, known: this._known };
    if (this._storage.setJson(LAUNCH_CACHE_STORAGE_KEY, { ...head, roots, dirs })) return;
    // Over the quota: subfolders go first, then starting folders; the agents are what a new topic needs.
    if (this._storage.setJson(LAUNCH_CACHE_STORAGE_KEY, { ...head, roots })) return;
    this._storage.setJson(LAUNCH_CACHE_STORAGE_KEY, head);
  }
}
