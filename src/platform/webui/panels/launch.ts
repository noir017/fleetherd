import type { ConversationRef } from '../../../core/conversation.js';
import type { AgentCatalog, WorkdirScreen } from '../../../types.js';
import type { WorkdirBrowseResult, WorkdirCreateResult } from '../../workbench.js';
import type { LaunchSnapshot } from '../protocol.js';
import { UNOPENED_TOPIC, type PanelHost } from './host.js';

/**
 * How long a launch snapshot (`launchSnapshot`) is handed out before a page's ask lists the folders
 * again. Pages ask about this often while they are open, and nothing lists when none is.
 */
export const LAUNCH_TTL_MS = 60 * 60_000;
/** A host that has not listed its folder by then is left out of a snapshot; its last listing stays. */
const LAUNCH_LIST_WAIT_MS = 10_000;

export class RoomLaunchPanel {
  /** The last launch snapshot, and when it was listed. See `launchSnapshot`. */
  launchHeld: { at: number; agents?: AgentCatalog; roots: Map<string, WorkdirScreen> } | null = null;
  private launchListing: Promise<void> | null = null;
  /** Browse one level of directories for a topic's selected agent. */
  private workdirBrowser:
    | ((
        ref: ConversationRef,
        opts?: { agent?: string; dir?: string; atRoot?: boolean; cachedOnly?: boolean; refresh?: boolean }
      ) => Promise<WorkdirBrowseResult>)
    | null = null;
  /** Create one subdirectory inside a browsed directory for a topic's agent. */
  private workdirCreator:
    | ((
        ref: ConversationRef,
        opts: { agent?: string; dir: string; name: string }
      ) => Promise<WorkdirCreateResult>)
    | null = null;

  constructor(
    private readonly host: PanelHost,
    private readonly catalogFor: (topicId: string) => AgentCatalog | undefined
  ) {}

  /**
   * What a new topic offers, for the page to keep and draw every new topic from: the agents, and
   * each agent's starting folder. Listed at most once per `LAUNCH_TTL_MS` however many pages ask,
   * unless `refresh` (the launcher's refresh button). Nothing lists it unless a page asks.
   */
  async launchSnapshot(refresh = false): Promise<LaunchSnapshot> {
    const held = this.launchHeld;
    if (refresh || !held || Date.now() - held.at >= LAUNCH_TTL_MS) {
      this.launchListing ??= this.listLaunch().finally(() => {
        this.launchListing = null;
      });
      await this.launchListing;
    }
    const now = this.launchHeld;
    if (!now) return { roots: [], age: 0 };
    return { ...(now.agents ? { agents: now.agents } : {}), roots: [...now.roots.values()], age: Date.now() - now.at };
  }

  private async listLaunch(): Promise<void> {
    const agents = this.catalogFor(UNOPENED_TOPIC);
    const roots = new Map<string, WorkdirScreen>();
    const browse = this.workdirBrowser;
    if (agents && browse) {
      const ref = this.host.conversation(UNOPENED_TOPIC);
      const ids = agents.groups.flatMap((g) => g.agents.map((a) => a.id));
      const listed = await Promise.all(ids.map((agent) => listRoot(browse, ref, agent)));
      const before = this.launchHeld?.roots;
      ids.forEach((agent, i) => {
        // A host that did not answer this time keeps the folders it listed last.
        const screen = listed[i] ?? before?.get(agent);
        if (screen) roots.set(agent, screen);
      });
    }
    this.launchHeld = { at: Date.now(), ...(agents ? { agents } : {}), roots };
  }

  useWorkdirBrowser(
    browse: (
      ref: ConversationRef,
      opts?: { agent?: string; dir?: string; atRoot?: boolean; cachedOnly?: boolean; refresh?: boolean }
    ) => Promise<WorkdirBrowseResult>
  ): void {
    this.workdirBrowser = browse;
  }

  /** `topic` '' is a new topic the page has not opened yet: the folders of `opts.agent`, as one would start. */
  async browseWorkdir(
    topic: string,
    opts?: { agent?: string; dir?: string; atRoot?: boolean; cachedOnly?: boolean; refresh?: boolean }
  ): Promise<WorkdirBrowseResult> {
    if (!this.workdirBrowser) return { ok: false, error: 'This daemon does not support directory browsing.' };
    const ref = this.launchRef(topic);
    if (!ref) return { ok: false, error: 'No such topic.' };
    return this.workdirBrowser(ref, opts);
  }

  private launchRef(topic: string): ConversationRef | undefined {
    if (!topic) return this.host.conversation(UNOPENED_TOPIC);
    return this.host.topics.has(topic) ? this.host.conversation(topic) : undefined;
  }

  useWorkdirCreator(
    create: (
      ref: ConversationRef,
      opts: { agent?: string; dir: string; name: string }
    ) => Promise<WorkdirCreateResult>
  ): void {
    this.workdirCreator = create;
  }

  async createWorkdir(
    topic: string,
    opts: { agent?: string; dir: string; name: string }
  ): Promise<WorkdirCreateResult> {
    if (!this.workdirCreator) return { ok: false, error: 'This daemon does not support creating directories.' };
    const ref = this.launchRef(topic);
    if (!ref) return { ok: false, error: 'No such topic.' };
    return this.workdirCreator(ref, opts);
  }

  /**
   * Launcher payload for a newly created empty topic: the agent catalog plus the default agent's
   * directory screen when already local or cached (never blocks on a cold remote host scan).
   */
  async launchData(topicId: string): Promise<{ agents?: AgentCatalog; workdir?: WorkdirScreen }> {
    const agents = this.catalogFor(topicId);
    if (!agents) return {};
    if (!this.workdirBrowser) return { agents };
    try {
      const res = await this.workdirBrowser(this.host.conversation(topicId), { agent: agents.current, cachedOnly: true });
      return res.ok ? { agents, workdir: res.screen } : { agents };
    } catch {
      return { agents };
    }
  }
}

/** One agent's starting folder, listed afresh; undefined when it failed or took past `LAUNCH_LIST_WAIT_MS`. */
async function listRoot(
  browse: (ref: ConversationRef, opts: { agent: string; atRoot: true; refresh: true }) => Promise<WorkdirBrowseResult>,
  ref: ConversationRef,
  agent: string
): Promise<WorkdirScreen | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), LAUNCH_LIST_WAIT_MS);
  });
  try {
    const res = await Promise.race([browse(ref, { agent, atRoot: true, refresh: true }).catch(() => undefined), late]);
    return res?.ok && !res.screen.error ? res.screen : undefined;
  } finally {
    clearTimeout(timer);
  }
}
