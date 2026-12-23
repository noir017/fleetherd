import type {
  SchedulePanelAction,
  SchedulePanelFormContext,
  SchedulePanelTask,
  SchedulePanelTaskDetail,
  SchedulePanelTaskName,
} from '../../../../workbench.js';
import type { ScheduleTargetRequest } from '../../../protocol.js';
import type { MenuEntry } from '../../components/index.js';
import type { MenuLocation, TopicInfo, ViewContribution } from '../../plugins/api.js';
import type { ContributionRegistry, ResolvedMenuItem } from '../../plugins/registry.js';
import type { OverlayManager } from '../../services/overlays.js';
import type { TopicIcons } from '../topics/types.js';

export type SchedulePanelComponent = ReturnType<ViewContribution['component']>;
export type SchedulePanelInitContext = Parameters<SchedulePanelComponent['init']>[1];

export type ScheduleEditorMode = 'view' | 'edit' | 'new';

export interface ScheduleEditorInput {
  readonly id?: string | null;
  readonly mode?: ScheduleEditorMode;
  readonly title?: string;
}

export type ScheduleSubtab = 'tasks' | 'sessions';

/** The sessions scheduled runs opened: a view of their own, with its own button below Scheduled. */
export const SCHEDULE_SESSIONS_VIEW_ID = 'schedule-sessions';

export type TaskPageDetail = Omit<SchedulePanelTaskDetail, 'task'> & {
  task: SchedulePanelTask | null;
};

export interface TaskEditPayload {
  name?: string;
  cron?: string;
  at?: string;
  tz?: string;
  prompt?: string;
  command?: string;
  agent?: string;
  session?: 'fixed' | 'new' | 'daily';
  model?: string | null;
  cwd?: string | null;
  host?: string | null;
  timeoutMs?: number;
  notify?: string | null;
  notifyChannels?: string[];
  wake?: boolean;
  wakeOn?: string | null;
  wakeMax?: number | null;
  wakePrompt?: string | null;
  tags?: string[];
  priority?: number;
  target?: ScheduleTargetRequest;
}

/** `GET /api/models?agent=` — the daemon's ModelPickerList, as much of it as the task page reads. */
export interface AgentModelsResponse {
  readonly ok: boolean;
  readonly reason?: string;
  readonly options?: readonly { readonly value: string; readonly name?: string }[];
  readonly text?: string;
}

/** An agent's models for the task form's model field: its ids with their names, or why there are none. */
export type AgentModelChoices =
  | { readonly ok: true; readonly options: readonly { readonly value: string; readonly name: string }[] }
  | { readonly ok: false; readonly text: string };

export interface SchedulesListResponse {
  readonly enabled?: boolean;
  readonly tasks?: SchedulePanelTask[];
  readonly archived?: { readonly count: number; readonly names: readonly SchedulePanelTaskName[] };
}

export interface ScheduleArchiveResponse {
  readonly count: number;
  readonly tasks: readonly SchedulePanelTask[];
}

export interface ScheduleOpResponse {
  readonly ok?: boolean;
  readonly error?: string;
  readonly tasks?: SchedulePanelTask[];
}

export interface ScheduleDetailResponse {
  readonly ok?: boolean;
  readonly error?: string;
  readonly detail?: SchedulePanelTaskDetail;
  readonly tasks?: SchedulePanelTask[];
}

export interface ScheduleFormResponse {
  readonly ok?: boolean;
  readonly error?: string;
  readonly form?: SchedulePanelFormContext;
}

export interface SchedulesPluginDeps {
  readonly overlays?: OverlayManager;
  readonly registry?: Pick<ContributionRegistry, 'listMenuGroups'>;
  readonly getMenuGroups?: (where: MenuLocation, target: unknown) => readonly (readonly ResolvedMenuItem[])[];
  readonly getIcons?: () => Partial<TopicIcons>;
  readonly doc?: Document;
  readonly win?: Window;
  readonly now?: () => number;
  readonly unreadOf?: (topic: TopicInfo) => number;
  /** The topics in front of the person now; the active one when absent. */
  readonly getOnScreen?: () => readonly string[];
  readonly markAllRead?: (topics: readonly TopicInfo[]) => void | Promise<void>;
  readonly offSince?: (host: string) => number;
  readonly offTitle?: (host: string) => string;
  readonly canOpenInNewTab?: () => boolean;
  readonly onStarTopic?: (id: string, nextStarred: boolean) => void | Promise<void>;
  readonly onEndTopic?: (id: string) => void | Promise<void>;
  readonly resolveMenuEntries?: (where: MenuLocation, target: unknown) => readonly MenuEntry[];
  readonly onBadgeChange?: () => void;
  readonly onOp?: (id: string, action: SchedulePanelAction) => void;
}
