import type {
  SkillPanelEntry,
  SkillPanelOp,
  SkillPanelResult,
  SkillPanelSearches,
  SkillsPanel,
} from '../../workbench.js';

export class RoomSkillsPanel {
  /** The daemon's managed skills and every operation on them — see `useSkillsPanel`. */
  private skillsPanel: SkillsPanel | null = null;

  /**
   * Accept the daemon's managed skills and every operation on them, which the page draws in a
   * window of its own rather than as a chat command.
   *
   * A facade, like the schedule panel above: every write is `daemon/skills-store.ts`'s, so the
   * page gets the same name/path validation, the same version guard on `patch`, the same
   * commit per change, and the same archive-instead-of-delete as `fleetherd skills`.
   */
  useSkillsPanel(panel: SkillsPanel): void {
    this.skillsPanel = panel;
  }

  /** Every managed skill, for the page. `enabled: false` when the daemon offered none. */
  skills(): { enabled: boolean; skills: SkillPanelEntry[]; agents?: string[] } {
    if (!this.skillsPanel) return { enabled: false, skills: [] };
    const agents = this.skillsPanel.agents?.();
    return {
      enabled: true,
      skills: this.skillsPanel.list(),
      ...(agents ? { agents } : {}),
    };
  }

  /**
   * The searches of the library worth a look, for the notifications view. A route of its own so
   * the page can poll it without reading every skill.
   */
  skillSearches(): { enabled: boolean; searches?: SkillPanelSearches } {
    if (!this.skillsPanel) return { enabled: false };
    const searches = this.skillsPanel.searches?.();
    return { enabled: true, ...(searches ? { searches } : {}) };
  }

  /** Carry out one skills operation, with the fresh list (and detail, for `show`). */
  async skillOp(op: SkillPanelOp): Promise<SkillPanelResult> {
    if (!this.skillsPanel) return { ok: false, error: 'skills are not enabled in this daemon' };
    return this.skillsPanel.op(op);
  }
}
