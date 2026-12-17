import type { StorageService } from '../../services/storage.js';
import type { LaunchChoice, LaunchGroup, WorkdirScreen } from './transcript/types.js';

export const LAUNCH_CACHE_STORAGE_KEY = 'launch_cache_v1';
const MAX_SCREENS = 40;
const MAX_STORED_ROOTS = 24;

interface StoredLaunch {
  readonly agents?: LaunchChoice;
  readonly roots?: Record<string, WorkdirScreen>;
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
 * What a new topic's launcher draws before the server has answered: the agents on offer and the
 * folders already listed. Filled from what the page is sent anyway and kept until the person asks
 * for a refresh; the agents and each agent's root listing outlive a reload. A screen's `current`
 * belongs to the topic it was listed for — callers re-mark it for theirs.
 */
export class LaunchCache {
  private _agents: LaunchChoice | null = null;
  private readonly _screens = new Map<string, WorkdirScreen>();
  private readonly _storage: StorageService | null;

  constructor(storage: StorageService | null) {
    this._storage = storage;
    const stored = storage?.getJson<StoredLaunch>(LAUNCH_CACHE_STORAGE_KEY);
    if (!stored || typeof stored !== 'object') return;
    if (isLaunchChoice(stored.agents)) this._agents = { current: stored.agents.current, groups: stored.agents.groups };
    for (const [agentId, screen] of Object.entries(stored.roots ?? {})) {
      if (isScreen(screen) && screen.agentId === agentId) this._screens.set(agentId, screen);
    }
  }

  /** The agents a new topic offers, with the default agent as `current`; null until one was seen. */
  agents(): LaunchChoice | null {
    return this._agents;
  }

  /**
   * Keep a catalog the server sent. The list is the server's; its `current` is taken as the default
   * only from a topic with no agent chosen (or when `asDefault`), since a chosen one is that topic's.
   */
  takeAgents(choice: LaunchChoice, asDefault = false): void {
    const prev = this._agents;
    const current = asDefault || !choice.agentChosen || !prev ? choice.current : prev.current;
    if (prev && prev.current === current && sameGroups(prev.groups, choice.groups)) return;
    this._agents = { current, groups: choice.groups };
    this._save();
  }

  /** The server offers no choice (one agent): a new topic has no launcher to draw early. */
  clearAgents(): void {
    if (!this._agents) return;
    this._agents = null;
    this._save();
  }

  /** An agent's listing of `dir`, or with no `dir` the one it opens on. */
  screen(agentId: string, dir?: string): WorkdirScreen | undefined {
    return this._screens.get(dir === undefined ? agentId : `${agentId}\0${dir}`);
  }

  putScreen(screen: WorkdirScreen, isRoot = false): void {
    if (screen.error) return;
    this._touch(`${screen.agentId}\0${screen.browsing}`, screen);
    const root = isRoot || Boolean(screen.root && screen.browsing === screen.root);
    if (root) this._touch(screen.agentId, screen);
    while (this._screens.size > MAX_SCREENS) {
      const oldest = this._screens.keys().next().value;
      if (oldest === undefined) break;
      this._screens.delete(oldest);
    }
    if (root) this._save();
  }

  dropScreen(agentId: string, dir: string): void {
    this._screens.delete(`${agentId}\0${dir}`);
    const rootScreen = this._screens.get(agentId);
    if (rootScreen && rootScreen.browsing === dir) {
      this._screens.delete(agentId);
      this._save();
    }
  }

  clearScreens(): void {
    this._screens.clear();
    this._save();
  }

  private _touch(key: string, screen: WorkdirScreen): void {
    this._screens.delete(key);
    this._screens.set(key, screen);
  }

  private _save(): void {
    if (!this._storage) return;
    const roots: Record<string, WorkdirScreen> = {};
    const rootKeys = [...this._screens.keys()].filter((k) => !k.includes('\0')).slice(-MAX_STORED_ROOTS);
    for (const k of rootKeys) {
      const s = this._screens.get(k);
      if (s) roots[k] = s;
    }
    const value: StoredLaunch = { ...(this._agents ? { agents: this._agents } : {}), roots };
    if (!this._storage.setJson(LAUNCH_CACHE_STORAGE_KEY, value)) {
      // Over the quota: keep the agents, which are what make a new topic open at once.
      this._storage.setJson(LAUNCH_CACHE_STORAGE_KEY, { ...(this._agents ? { agents: this._agents } : {}) });
    }
  }
}
