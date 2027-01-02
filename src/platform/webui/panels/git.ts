import type {
  GitBranchesResult,
  GitCommitResult,
  GitFileResult,
  GitLogResult,
  GitMode,
  GitPanel,
  GitStatusResult,
} from '../../workbench.js';
import type { PanelHost } from './host.js';

export class RoomGitPanel {
  /** Read-only git for a topic's directory — see `useGitPanel`. */
  private gitPanel: GitPanel | null = null;

  constructor(private readonly host: PanelHost) {}

  /**
   * Accept the daemon's read-only view of the repository a topic's directory sits in. A facade
   * like the panels above: the git commands run on the machine the agent runs on, through
   * `ConversationRegistry.workspaceForRef`, so this side never assumes the daemon's own filesystem.
   */
  useGitPanel(panel: GitPanel): void {
    this.gitPanel = panel;
  }

  /** One comparison's change list, for the git window. */
  async gitStatus(topic: string, mode: GitMode, base?: string): Promise<GitStatusResult> {
    if (!this.gitPanel) return { ok: false, reason: 'error', text: 'This daemon offers no git window.' };
    if (!this.host.topics.has(topic)) return { ok: false, reason: 'error', text: 'No such topic.' };
    return this.gitPanel.status(this.host.conversation(topic), mode, base);
  }

  /** One changed file's two sides and patch, for the git window's diff. */
  async gitFile(topic: string, mode: GitMode, base: string | undefined, path: string): Promise<GitFileResult> {
    if (!this.gitPanel) return { ok: false, text: 'This daemon offers no git window.' };
    if (!this.host.topics.has(topic)) return { ok: false, text: 'No such topic.' };
    return this.gitPanel.file(this.host.conversation(topic), mode, base, path);
  }

  /** The branches a base may name, for the git window's picker. */
  async gitBranches(topic: string): Promise<GitBranchesResult> {
    if (!this.gitPanel) return { ok: false, text: 'This daemon offers no git window.' };
    if (!this.host.topics.has(topic)) return { ok: false, text: 'No such topic.' };
    return this.gitPanel.branches(this.host.conversation(topic));
  }

  /** One page of the repository's history, newest first. */
  async gitLog(topic: string, skip: number): Promise<GitLogResult> {
    if (!this.gitPanel) return { ok: false, reason: 'error', text: 'This daemon offers no git window.' };
    if (!this.host.topics.has(topic)) return { ok: false, reason: 'error', text: 'No such topic.' };
    return this.gitPanel.log(this.host.conversation(topic), skip);
  }

  /** One commit and the files it changed. */
  async gitCommit(topic: string, sha: string): Promise<GitCommitResult> {
    if (!this.gitPanel) return { ok: false, reason: 'error', text: 'This daemon offers no git window.' };
    if (!this.host.topics.has(topic)) return { ok: false, reason: 'error', text: 'No such topic.' };
    return this.gitPanel.commit(this.host.conversation(topic), sha);
  }

  /** One file of one commit, from its parent's version to the commit's. */
  async gitCommitFile(topic: string, sha: string, path: string): Promise<GitFileResult> {
    if (!this.gitPanel) return { ok: false, text: 'This daemon offers no git window.' };
    if (!this.host.topics.has(topic)) return { ok: false, text: 'No such topic.' };
    return this.gitPanel.commitFile(this.host.conversation(topic), sha, path);
  }
}
