import type { EditorContribution, MenuItem, TopicInfo, WebuiEvents } from '../../../plugins/api.js';
import type { OverlayManager } from '../../../services/overlays.js';
import type { ComposerController, ComposerDeps } from '../composer/types.js';
import type { TopicStatusController, TopicStatusDeps } from '../status/index.js';
import type { TranscriptController, TranscriptDeps, TurnDiffOutcome } from '../transcript/index.js';

export type TopicPanelComponent = ReturnType<EditorContribution['component']>;
export type TopicPanelInitContext = Parameters<TopicPanelComponent['init']>[1];
export type TopicPanelRef = TopicPanelInitContext['api'];

export type TopicStreamState = WebuiEvents['stream.state']['state'];

export type TopicEditorInput = string | { readonly topicId: string };

export interface TopicEditorToolDescriptor {
  readonly id: string;
  readonly title: string;
  readonly icon: string;
  readonly active?: boolean;
  readonly badge?: number | string | null;
  readonly danger?: boolean;
  readonly disabledReason?: string;
  readonly hint?: string;
}

/** The right side's toggle as the phone's topic header shows it. */
export interface TopicSecondaryToggle {
  readonly open: boolean;
  readonly badge: boolean;
}

export interface TopicEditorMenuEntry {
  readonly item: MenuItem;
  readonly disabled: boolean;
  readonly disabledReason?: string;
}

export interface MessageMenuTarget {
  readonly topicId: string;
  readonly messageKey: string;
  readonly text: string;
  readonly selectedText?: string;
  /** The link the menu was opened on. */
  readonly link?: HTMLAnchorElement;
  readonly element: HTMLElement;
  readonly own?: boolean;
  readonly rewindTurn?: number;
  readonly isHistory?: boolean;
}

export interface TopicEditorIcons {
  readonly menu?: string;
  readonly back: string;
  readonly more: string;
  readonly tools?: string;
  readonly plus: string;
  readonly mic: string;
  readonly stop: string;
  readonly send?: string;
  readonly copy: string;
  readonly check: string;
  readonly cross: string;
  readonly clock: string;
  readonly bolt: string;
  readonly undo: string;
  readonly rewind?: string;
  readonly fork: string;
  readonly power: string;
  readonly pause: string;
  readonly trash: string;
  readonly git: string;
  readonly folder: string;
  readonly terminal: string;
  readonly offline: string;
  readonly diff: string;
  readonly wrap: string;
}

export interface TopicEditorElements {
  readonly root: HTMLElement;
  readonly header: HTMLElement;
  readonly menuBtn: HTMLButtonElement;
  readonly backBtn: HTMLButtonElement;
  readonly statusDotHost: HTMLElement;
  readonly titleEl: HTMLElement;
  readonly statePillEl: HTMLElement;
  readonly connPillEl: HTMLElement;
  readonly toolsHost: HTMLElement;
  readonly moreBtn: HTMLButtonElement;
  /** The project's tools menu trigger; shown only on a phone, beside the right-side toggle. */
  readonly quickBtn: HTMLButtonElement;
  /** The right side's toggle and any view moved into the panel; shown only on a phone, where no activity bar is. */
  readonly sideHost: HTMLElement;
  readonly forkNote: HTMLButtonElement;
  /** The project's tools beside the transcript (editor/quick-tools.ts). */
  readonly quickEl: HTMLElement;
  readonly log: HTMLElement;
  readonly typingEl: HTMLElement;
  readonly noteEl: HTMLElement;
  readonly barEl: HTMLElement;
  readonly askBarEl: HTMLButtonElement;
  readonly pendingQueueEl: HTMLElement;
  readonly machineNoteEl: HTMLElement;
  readonly statusRowEl: HTMLElement;
  readonly statusEl: HTMLElement;
  readonly subagentTrayEl: HTMLElement;
  readonly planEl: HTMLElement;
  readonly goalEl: HTMLElement;
  readonly dirEl: HTMLElement;
  readonly dirNameEl: HTMLElement;
  readonly dirFullEl: HTMLElement;
  readonly powerBtn: HTMLButtonElement;
  readonly btwBox: HTMLElement;
  readonly btwQ: HTMLElement;
  readonly btwBody: HTMLElement;
  readonly btwClose: HTMLButtonElement;
  readonly modelPop: HTMLElement;
  readonly mpHeading: HTMLElement;
  readonly mpAgent: HTMLElement;
  readonly mpClose: HTMLButtonElement;
  readonly mpFilter: HTMLInputElement;
  readonly mpList: HTMLElement;
  readonly mpFoot: HTMLElement;
  readonly hints: HTMLElement;
  readonly chips: HTMLElement;
  readonly composerForm: HTMLFormElement;
  readonly input: HTMLTextAreaElement;
  readonly picker: HTMLInputElement;
  readonly attachBtn: HTMLButtonElement;
  /** The model and effort switches, in the composer's box. */
  readonly modelEl: HTMLElement;
  readonly micBtn: HTMLButtonElement;
  readonly stopBtn: HTMLButtonElement;
  readonly sendBtn: HTMLButtonElement;
}

export interface TopicEditorControllerFactories {
  readonly createTranscript?: (els: TopicEditorElements, getTopicId: () => string) => TranscriptController;
  readonly createStatus?: (els: TopicEditorElements, getTopicId: () => string) => TopicStatusController;
  readonly createComposer?: (els: TopicEditorElements, getTopicId: () => string) => ComposerController;
}

export interface TopicEditorQuickPickModelItem {
  readonly value: string;
  readonly name?: string;
  readonly current?: boolean;
  readonly configured?: boolean;
  readonly description?: string;
}

export interface TopicEditorQuickPickAdapter {
  readonly listModels?: (topicId: string) => Promise<readonly TopicEditorQuickPickModelItem[]>;
  readonly selectModel?: (topicId: string, value: string) => Promise<void>;
  readonly listOptionChoices?: (
    topicId: string,
    optId: string,
  ) => Promise<{ readonly title: string; readonly items: readonly TopicEditorQuickPickModelItem[] }>;
  readonly selectOption?: (topicId: string, optId: string, value: string) => Promise<void>;
}

export interface TopicEditorDeps {
  readonly getTopicInfo: (id: string) => TopicInfo | undefined;
  /** A turn running in a topic under this one, at any depth: Stop ends those too. */
  readonly hasTurnsBelow?: (id: string) => boolean;
  readonly getStreamState?: () => TopicStreamState;
  readonly getTopicTools?: (topic: TopicInfo) => readonly TopicEditorToolDescriptor[];
  readonly onToggleTopicTool?: (toolId: string, topicId: string) => void;
  /** What belongs to the topic's own project, listed beside the transcript (editor/quick-tools.ts). */
  readonly getQuickTools?: (topic: TopicInfo) => readonly TopicEditorToolDescriptor[];
  readonly onQuickTool?: (toolId: string, topicId: string) => void;
  readonly getTitleMenuGroups?: (topic: TopicInfo) => readonly (readonly TopicEditorMenuEntry[])[];
  readonly getMessageMenuGroups?: (target: MessageMenuTarget) => readonly (readonly TopicEditorMenuEntry[])[];
  /** Actions on the floating bar over a text selection inside one message. */
  readonly getSelectionMenuGroups?: (target: MessageMenuTarget) => readonly (readonly TopicEditorMenuEntry[])[];
  /** What a long press on a link in a message offers. */
  readonly getLinkMenuGroups?: (target: MessageMenuTarget) => readonly (readonly TopicEditorMenuEntry[])[];
  readonly isNarrow?: () => boolean;
  readonly onRewindMessage?: (topicId: string, turn: number) => void;
  readonly onOpenTurnDiffSideBySide?: (topicId: string, turn: number, panelId?: string) => Promise<TurnDiffOutcome | void> | void;
  readonly canOpenSideDiff?: () => boolean;
  readonly onBack?: () => void;
  readonly onToggleSidebar?: () => void;
  /** How many topics wait for the person, on the button that opens the list. */
  readonly getWaitingCount?: () => number;
  readonly getSideViews?: () => readonly TopicEditorToolDescriptor[];
  readonly onToggleSideView?: (viewId: string) => void;
  readonly getSecondaryToggle?: () => TopicSecondaryToggle | undefined;
  readonly onToggleSecondary?: () => void;
  readonly onTopicChange?: (nextTopicId: string, prevTopicId: string) => void;
  readonly onMount?: (handle: TopicEditorHandle) => void;
  readonly onFocus?: (handle: TopicEditorHandle) => void;
  readonly onDispose?: (handle: TopicEditorHandle) => void;
  readonly resolveIcon?: (name: string) => string;
  readonly icons?: Partial<TopicEditorIcons>;
  readonly overlays?: OverlayManager;
  readonly controllers?: TopicEditorControllerFactories;
  readonly transcriptDeps?: (els: TopicEditorElements, getTopicId: () => string) => TranscriptDeps;
  readonly statusDeps?: (els: TopicEditorElements, getTopicId: () => string) => TopicStatusDeps;
  readonly composerDeps?: (els: TopicEditorElements, getTopicId: () => string) => ComposerDeps;
  readonly quickPick?: TopicEditorQuickPickAdapter;
  readonly doc?: Document;
  readonly win?: Window;
  readonly storage?: Storage;
}

export interface TopicEditorHandle extends TopicPanelComponent {
  readonly els: TopicEditorElements;
  readonly transcript: TranscriptController | null;
  readonly status: TopicStatusController | null;
  readonly composer: ComposerController | null;
  getTopicId(): string;
  getPanelId(): string | undefined;
  /**
   * The new topic this editor shows (no id yet) is the topic `id` now: only what it belongs to
   * changes — the box, a menu left open and the launcher are left as they are. `update()` is a switch.
   */
  adoptTopicId(id: string): void;
  refreshHeader(): void;
  setStreamState(state: TopicStreamState): void;
  openTitleMenu(): void;
  insertIntoComposer(text: string): void;
  /** Makes what is in the box a side question (`/btw`), to be typed on and sent. */
  startAside(): void;
  openModelQuickPick(optId?: string | null): Promise<boolean>;
}

export function parseTopicEditorInput(params: unknown): string {
  if (typeof params === 'string') return params.trim();
  if (params && typeof params === 'object' && 'topicId' in params) {
    const raw = (params as { readonly topicId?: unknown }).topicId;
    if (typeof raw === 'string') return raw.trim();
  }
  return '';
}
