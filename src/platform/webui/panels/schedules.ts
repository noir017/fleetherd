import type {
  SchedulePanel,
  SchedulePanelAction,
  SchedulePanelDetailResult,
  SchedulePanelEdit,
  SchedulePanelFormContext,
  SchedulePanelLogResult,
  SchedulePanelNew,
  SchedulePanelResult,
  SchedulePanelTask,
  SchedulePanelTaskDetail,
  SchedulePanelTaskName,
} from '../../workbench.js';
import { withPromptHtml, withPromptHtmlResult } from '../message-html.js';
import type { ScheduleTargetRequest } from '../protocol.js';
import type { PanelHost } from './host.js';

export class RoomSchedulePanel {
  /** The daemon's task list and its four operations — see `useSchedulePanel`. */
  private schedulePanel: SchedulePanel | null = null;

  constructor(
    private readonly host: PanelHost,
    private readonly scheduleTarget: (
      target: ScheduleTargetRequest
    ) => { ok: true; target: string } | { ok: false; error: string }
  ) {}

  /**
   * Accept the daemon's scheduled tasks and the four operations on them, which the page draws in
   * a panel of its own rather than in the topic list.
   *
   * A facade rather than a copy: the list is read on every request and every operation goes
   * through `ScheduleService.op`, so a change made in the panel is the same change the agent's
   * `schedule` commands and `/setting schedule` make, with the same state checks.
   */
  useSchedulePanel(panel: SchedulePanel): void {
    this.schedulePanel = panel;
  }

  /** Every task, for the panel. `enabled: false` when the daemon offered none (a test daemon). */
  schedules(): { enabled: boolean; tasks: SchedulePanelTask[]; archived?: { count: number; names: SchedulePanelTaskName[] } } {
    const panel = this.schedulePanel;
    if (!panel) return { enabled: false, tasks: [] };
    const tasks = panel.list();
    if (!panel.archive) return { enabled: true, tasks };
    // The archive grows for months; the page only needs the names its own topics' groups go by.
    const ids = new Set(this.host.topics.list().flatMap((t) => t.task ?? []));
    const names = [...ids].flatMap((id) => panel.archive?.name(id) ?? []);
    return { enabled: true, tasks, archived: { count: panel.archive.count(), names } };
  }

  /** A page of the archived tasks, for the panel's last group. */
  scheduleArchive(offset: number): { count: number; tasks: SchedulePanelTask[] } {
    const archive = this.schedulePanel?.archive;
    return archive ? { count: archive.count(), tasks: archive.page(offset) } : { count: 0, tasks: [] };
  }

  /** Carry out one action on a task, with the fresh list when it worked. */
  scheduleOp(id: string, action: SchedulePanelAction, tags?: string[]): SchedulePanelResult {
    if (!this.schedulePanel) return { ok: false, error: 'scheduled tasks are not enabled in this daemon' };
    return this.schedulePanel.op(id, action, tags);
  }

  /** One task's page, or why there is none. */
  scheduleDetail(id: string): { ok: true; detail: SchedulePanelTaskDetail } | { ok: false; error: string } {
    if (!this.schedulePanel) return { ok: false, error: 'scheduled tasks are not enabled in this daemon' };
    const detail = this.schedulePanel.detail(id);
    return detail ? { ok: true, detail: withPromptHtml(detail) } : { ok: false, error: `no scheduled task #${id}` };
  }

  /** One bash run's full log file, looked up by task id and recorded log stamp. */
  scheduleLog(id: string, stamp: string): SchedulePanelLogResult {
    if (!this.schedulePanel?.log) {
      return { ok: false, status: 404, error: 'scheduled task logs are not enabled in this daemon' };
    }
    return this.schedulePanel.log(id, stamp);
  }

  /**
   * Change a task in place, with its page and the list as they are after the change. A `target`
   * naming one of this page's topics becomes that topic's lane here, where the lanes are known.
   */
  async scheduleEdit(
    id: string,
    edit: Omit<SchedulePanelEdit, 'target'> & { target?: ScheduleTargetRequest }
  ): Promise<SchedulePanelDetailResult> {
    if (!this.schedulePanel) return { ok: false, error: 'scheduled tasks are not enabled in this daemon' };
    const { target, ...rest } = edit;
    if (target === undefined) return withPromptHtmlResult(await this.schedulePanel.edit(id, rest));
    const to = this.scheduleTarget(target);
    if (!to.ok) return to;
    return withPromptHtmlResult(await this.schedulePanel.edit(id, { ...rest, target: to.target }));
  }

  /** What the task form offers: the daemon's agents, machines, places and defaults. */
  scheduleForm(): { ok: true; form: SchedulePanelFormContext } | { ok: false; error: string } {
    if (!this.schedulePanel) return { ok: false, error: 'scheduled tasks are not enabled in this daemon' };
    return { ok: true, form: this.schedulePanel.form() };
  }

  /** Register a task from the form, answering with its page and the list. */
  async scheduleAdd(task: Omit<SchedulePanelNew, 'target'> & { target: ScheduleTargetRequest }): Promise<SchedulePanelDetailResult> {
    if (!this.schedulePanel) return { ok: false, error: 'scheduled tasks are not enabled in this daemon' };
    const to = this.scheduleTarget(task.target);
    if (!to.ok) return to;
    return withPromptHtmlResult(await this.schedulePanel.add({ ...task, target: to.target }));
  }
}
