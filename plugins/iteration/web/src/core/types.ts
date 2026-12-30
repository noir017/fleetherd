import type { BoardResponse } from './board-state.js';
import type { PendingDecisionItem } from './d2c-state.js';
import type { HeldWork } from './landing-hold.js';
import type { FleetherdUI, UiActionItem, WebviewClient } from 'fleetherd-webview-sdk';

export type IterationStatus =
  | 'draft'
  | 'running'
  | 'paused_scheduling'
  | 'paused_immediate'
  | 'completed'
  | 'terminated';

export interface IterationUsageSummary {
  readonly dayKey: string;
  readonly managerTokens: number;
  readonly workerTokens: number;
  readonly reviewerTokens?: number;
  readonly totalTokens: number;
  readonly managerDailyLimit: number;
  readonly workerDailyLimit: number;
}

export interface CurrentTask {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly agentId?: string;
}

export interface IterationSummary {
  readonly id: string;
  readonly title: string;
  readonly direction: string;
  readonly status: IterationStatus;
  readonly version: number;
  readonly maxConcurrency: number;
  readonly verificationMode: 'all' | 'on_demand' | 'none';
  readonly activeCount: number;
  readonly waitingHumanCount: number;
  readonly queuedCount: number;
  readonly doneCount: number;
  readonly failedCount: number;
  readonly totalCount: number;
  /** Done, but on a branch of its own: the target branch does not have it yet. */
  readonly landingHold?: HeldWork;
  readonly todayUsage: IterationUsageSummary;
  /** The first tasks being done or checked, with the agent at each. */
  readonly current?: readonly CurrentTask[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface IterationEventRecord {
  readonly seq: number;
  readonly eventId: string;
  readonly iterationId: string;
  readonly taskId?: string;
  readonly attemptNo?: number;
  readonly kind: string;
  readonly actor?: string;
  readonly payloadJson: string;
  readonly createdAt: number;
}

export interface SyncResponse {
  readonly revision: number;
  readonly latestSeq: number;
  readonly events: readonly IterationEventRecord[];
  readonly resyncRequired: boolean;
}

export interface IterationsListResponse {
  readonly iterations: readonly IterationSummary[];
  readonly todayDayKey: string;
  readonly revision: number;
  readonly latestSeq: number;
}

export interface IterationHeaderResponse {
  readonly iteration: IterationSummary;
  readonly revision: number;
  readonly latestSeq: number;
}

export type IterationViewMethods = {
  'ui.sync': {
    params?: { sinceSeq?: number; sinceRevision?: number; limit?: number; locale?: string };
    result: SyncResponse;
  };
  'ui.iterations.list': {
    params?: Record<string, never>;
    result: IterationsListResponse;
  };
  'ui.iteration.header': {
    params: { iterationId: string };
    result: IterationHeaderResponse;
  };
  readonly [method: string]: { readonly params?: unknown; readonly result: unknown };
};

export type IterationViewEvents = {
  'state.changed': { readonly revision: number; readonly latestSeq: number };
  readonly [event: string]: unknown;
};

export type IterationSDK = WebviewClient<IterationViewMethods, IterationViewEvents>;

export interface Route {
  readonly page: string;
  readonly iterationId?: string;
  readonly tab?: string;
  readonly params?: Readonly<Record<string, string>>;
}

export interface PushEvent {
  readonly kind: 'state.changed' | 'sync.caught_up' | 'custom';
  readonly event: string;
  readonly revision?: number;
  readonly latestSeq?: number;
  readonly data?: unknown;
}

export interface PageContext {
  readonly sdk: IterationSDK;
  readonly ui: FleetherdUI;
  readonly container: HTMLElement;
  readonly route: Route;
  readonly locale: string;
  readonly t: (key: string, vars?: Record<string, string | number>) => string;
  navigate(route: Route): void;
  /** Open (or bring forward) the full page for this route in the editor area. Only the side bar list has it. */
  openPage?(route: Route): void;
  onPush(handler: (ev: PushEvent) => void): () => void;
  recordCursor(revision: number, latestSeq: number): void;
}

export interface PageHandle {
  update?(ctx: PageContext): void | Promise<void>;
  onLocaleChange?(locale: string): void;
  dispose(): void;
}

export interface PageDef {
  readonly id: string;
  readonly order: number;
  mount(ctx: PageContext): PageHandle | Promise<PageHandle>;
}

export interface TabContext extends PageContext {
  readonly iterationId: string;
  readonly header: IterationSummary;
  /** The detail page's board and to-dos, read once for the header and the task list. */
  readonly store: DetailStore;
  /** Switches the detail page to another of its tabs. */
  openTab(tab: string, params?: Readonly<Record<string, string>>): void;
  /** The end of the tab bar, for the tab's own search and buttons. */
  readonly toolbar: HTMLElement;
}

export interface DetailStore {
  get(): DetailData;
  reload(): Promise<void>;
  subscribe(listener: () => void): () => void;
}

export interface DetailData {
  readonly board: BoardResponse | null;
  readonly todos: readonly PendingDecisionItem[];
  readonly loading: boolean;
  readonly error: string | null;
}

export interface TabHandle {
  update?(ctx: TabContext): void | Promise<void>;
  onLocaleChange?(locale: string): void;
  dispose(): void;
}

export interface TabDef {
  readonly id: string;
  readonly order: number;
  readonly labelKey: string;
  readonly icon?: string;
  readonly badge?: (header: IterationSummary) => number | undefined;
  mount(ctx: TabContext): TabHandle | Promise<TabHandle>;
}

export interface ListActionDef {
  readonly id: string;
  readonly order: number;
  build(ctx: PageContext): UiActionItem | null;
}

export interface DetailActionDef {
  readonly id: string;
  readonly order: number;
  build(ctx: PageContext, header: IterationSummary): UiActionItem | null;
}
