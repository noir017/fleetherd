import type { IterateRecord } from '../../../../../core/iterate.js';
import type { IteratePanelDetail, IteratePanelError, IteratePanelForm, IteratePanelPage, IteratePanelRow } from '../../../../workbench.js';
import type { OfflineMachine } from '../../components/agentpicker/index.js';
import type { ViewContribution } from '../../plugins/api.js';
import type { OverlayManager } from '../../services/overlays.js';

export const ITERATE_VIEW_ID = 'iterate';
export const ITERATE_EDITOR_KIND = 'iterate';

export type IteratePanelComponent = ReturnType<ViewContribution['component']>;
export type IteratePanelInitContext = Parameters<IteratePanelComponent['init']>[1];

export const ITERATE_TABS = ['results', 'direction', 'status', 'records', 'settings'] as const;
export type IterateTab = (typeof ITERATE_TABS)[number];

/** What one press does, without a dialog in between. */
export type IterateButton = 'pause' | 'resume' | 'go';

export interface IterateEditorInput {
  /** Absent for the form a new one is made from. */
  readonly id?: string;
  readonly tab?: IterateTab;
  /** The finished job to show on the results tab. */
  readonly job?: number;
  readonly title?: string;
}

export interface IteratePluginDeps {
  readonly overlays?: OverlayManager;
  readonly doc?: Document;
  readonly win?: Window;
  readonly now?: () => number;
  /** The topics in front of the person now. */
  readonly getOnScreen?: () => readonly string[];
  /** The machines the gateway cannot reach now. */
  readonly offline?: () => readonly OfflineMachine[];
  /** Opens a job's conversation: its topic, or once that was deleted what the history has, if the gateway keeps one. */
  readonly talks?: { readonly recorded: boolean; open(topic: string, title: string): void };
  /** A line at the foot of the window: what a button outside this feature's own pages came to. */
  readonly notify?: (message: string) => void;
}

export interface IterateListResponse {
  readonly enabled: boolean;
  readonly rows: IteratePanelRow[];
  readonly problems: string[];
}
export interface IterateFormResponse {
  readonly ok: true;
  readonly form: IteratePanelForm;
}
export interface IterateRecordsResponse {
  readonly records: IterateRecord[];
  readonly more: boolean;
}
export interface IterateRecordResponse {
  readonly ok: true;
  readonly record: IterateRecord;
}

export type Done<T> = ({ readonly ok: true } & T) | IteratePanelError;
export type DetailResult = Done<{ readonly detail: IteratePanelDetail }>;
export type PageResult = Done<{ readonly page: IteratePanelPage }>;
