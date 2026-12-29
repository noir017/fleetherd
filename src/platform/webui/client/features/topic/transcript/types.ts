import type { ElicitField, FormValues, PluginCard, SubagentEnd } from '../../../../../../types.js';
import type { LaunchGroup, OfflineMachine } from '../../../components/agentpicker/types.js';
import type { WorkdirScreen } from '../../../components/workdirpicker/types.js';

export type { LaunchGroup, OfflineMachine, WorkdirScreen };

export interface ButtonSpec {
  readonly id: string;
  readonly label?: string | null;
}

/** protocol.ts WebMessage.ask — mirrors src/types.ts AskCard. */
export interface AskCard {
  readonly variant: 'question' | 'permission' | 'form' | 'relay';
  readonly prompt: string;
  readonly target?: { readonly title: string; readonly agent: string; readonly topic?: string };
  readonly detail?: string;
  readonly step?: { readonly n: number; readonly of: number };
  readonly options: readonly AskCardOption[];
  readonly multi: boolean;
  readonly acceptsText: boolean;
  readonly timeoutMin?: number;
  readonly state: 'open' | 'answered' | 'timeout' | 'replaced' | 'withdrawn' | 'cancelled' | 'sent' | 'failed';
  readonly picked?: readonly number[];
  readonly typed?: string;
  readonly reason?: string;
  readonly emptyDone?: boolean;
  readonly fields?: readonly ElicitField[];
  readonly submitted?: FormValues;
  readonly problem?: string;
}

export interface AskCardOption {
  readonly label: string;
  readonly description?: string;
  readonly allows?: boolean;
  /** Allows more than this one request. */
  readonly always?: boolean;
}

export interface TurnChangeEntry {
  readonly turn: number;
  readonly files: number;
  readonly additions: number;
  readonly deletions: number;
  readonly truncated?: boolean;
}

export interface HandoffAction {
  readonly agentId: string;
  readonly agentName: string;
  readonly fromAgent: string;
  readonly sessionId: string;
  readonly workdir?: string;
  readonly sameHost?: boolean;
  readonly fromTopicId?: string;
  readonly fromTopicTitle?: string;
}

export interface MessageQuote {
  readonly html: string;
  readonly id?: string;
}

export interface MessageFile {
  readonly name: string;
  readonly url: string;
  readonly image?: boolean;
  readonly view?: string;
}

export interface TranscriptMessage {
  readonly id: string;
  readonly own?: boolean;
  readonly html: string;
  readonly at: number;
  readonly buttons?: readonly ButtonSpec[];
  readonly settings?: unknown;
  readonly wasSettings?: boolean;
  readonly workdir?: WorkdirScreen;
  readonly handoff?: HandoffAction;
  readonly ask?: AskCard;
  readonly pluginCard?: PluginCard;
  reactions?: string[];
  readonly quote?: MessageQuote;
  readonly file?: MessageFile;
  readonly nonce?: string;
  readonly kind?: string;
  /** The subagent this message is part of (protocol.ts WebMessage.series). */
  readonly series?: string;
  /** How that subagent ended, on its newest message (protocol.ts WebMessage.subagentEnd). */
  readonly subagentEnd?: SubagentEnd;
  readonly turnChanges?: TurnChangeEntry;
  readonly rewindTurn?: number;
  readonly g?: number;
  _g?: number;
  readonly _local?: boolean;
  _state?: string;
  readonly _nonce?: string;
  readonly _text?: string;
}

export interface LaunchChoice {
  readonly current: string;
  readonly agentChosen?: boolean;
  readonly cwdChosen?: boolean;
  readonly groups: readonly LaunchGroup[];
}

export interface TranscriptTopicLike {
  readonly id: string;
  readonly title?: string;
  readonly running?: boolean;
  readonly asking?: boolean;
  readonly stage?: string;
  readonly decide?: readonly string[];
  readonly outcome?: { readonly at: number };
  readonly forkOf?: string;
  readonly forkTurn?: number;
  readonly dir?: { readonly host?: string; readonly path?: string } | null;
  /** Set to how its job stands once that is done: no agent is there to go on with. */
  readonly iterate?: { readonly state?: string };
}

export interface TranscriptIcons {
  readonly icon: Readonly<Record<string, string>>;
  readonly mark: Readonly<Record<string, string>>;
  readonly reaction: Readonly<Record<string, string>>;
}

export type HighlightSpan = readonly [number, number, string];
export type HighlightFn = (src: string) => readonly HighlightSpan[];

export interface CodeViewModule {
  readonly highlighter?: (lang: string) => Promise<HighlightFn | null | undefined>;
}

export interface ToolOpenState {
  all: boolean;
  lines: Record<string, boolean>;
}

export interface ViewPosition {
  readonly key: string;
  readonly off: number;
}

export interface MsgMarkupResult {
  readonly cls: string;
  readonly h: string;
}

export interface GitWindowOptions {
  readonly title: string;
  readonly statusUrl: string;
  readonly fileUrl: string;
}
