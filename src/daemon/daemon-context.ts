import type { Config } from '../config/schema.js';
import type { ConversationAddress } from '../core/conversation.js';
import type { HistoryStore } from '../history/store.js';
import type { MessageKind, PlatformAdapter } from '../platform/adapter.js';
import type { AskCard, ConversationId, MessageRef } from '../types.js';
import type { ConversationRegistry } from './conversation.js';
import type { ConversationStore } from './conversation-store.js';
import type { CrossSessionGuard } from './cross-session.js';
import type { Delegation } from './delegation.js';
import type { ExternalTopics } from './external-topics.js';
import type { IterateService } from './iterate-service.js';
import type { GatewayPluginSupervisor } from './plugins/supervisor.js';
import type { ScheduleService } from './schedule-service.js';
import type { SkillLibrary } from './skill-library.js';
import type { SkillsRepo } from './skills-repo.js';
import type { SkillRecord } from './skills-store.js';
import type { VoiceIntake } from './voice.js';

export type AskOutcome =
  /** `redraw`, where a card can be drawn again: once more, when what was chosen has come to something. */
  | { kind: 'option'; labels: string[]; redraw?: (change: Partial<AskCard>) => void }
  | { kind: 'text'; text: string }
  | { kind: 'timeout' };

export interface AskButtonsOptions {
  acceptsText?: boolean;
  multi?: boolean;
  timeoutNote?: string;
  /** Said when half of the wait is over, in place of the words for a question. */
  reminderNote?: string;
  signal?: AbortSignal;
  /** What the card says once `signal` closes it: another card stands for it (the default), the agent took it back, or the gateway stops. */
  signalMeans?: 'replaced' | 'withdrawn' | 'stopped';
  kind?: MessageKind;
  /** The question as data (SendOptions.ask), kept in step with the message until it is settled. */
  card?: AskCard;
  /** Existing message to re-attach buttons to in place (e.g. after a restart); falls back to a new message if editing fails. */
  existingRef?: MessageRef;
  /** Called with the posted (or edited) message reference once the card is on screen. */
  onPosted?: (ref: MessageRef) => void;
}

/** What a command waiting on the person is told when the gateway stops first: no answer, and so never a yes. */
export class GatewayStopping extends Error {
  constructor() {
    super('the gateway is stopping and nobody had answered yet. That is no answer, not a yes: nothing was done. Run this again once the gateway is back');
  }
}

export const RELOAD_POD_TIMEOUT_MS = 20_000;

/** Shared view handed to Daemon collaborators so neither imports daemon.ts. */
export interface DaemonContext {
  readonly config: Config;
  readonly platforms: Map<string, PlatformAdapter>;
  readonly registry: ConversationRegistry;
  readonly store: ConversationStore | undefined;
  readonly history: HistoryStore | undefined;
  readonly voice: VoiceIntake;
  readonly schedules: ScheduleService | undefined;
  readonly iterates: IterateService | undefined;
  readonly plugins?: GatewayPluginSupervisor;
  readonly delegation: Delegation;
  readonly crossSessionGuard: CrossSessionGuard;
  readonly externalTopics: ExternalTopics;
  readonly skillsRepo: SkillsRepo;
  readonly skillLibrary: SkillLibrary;
  offlineNames: () => ReadonlySet<string>;
  /** For what a command waits on over IPC; rejects with GatewayStopping once the gateway stops. */
  askButtons: (
    platform: PlatformAdapter,
    address: ConversationAddress,
    prompt: string,
    labels: string[],
    timeoutMs: number,
    conversationId?: ConversationId,
    opts?: AskButtonsOptions
  ) => Promise<AskOutcome | null>;
  notifySkillArchived: (skill: SkillRecord, reason: 'unused' | 'manual') => void;
  reloadAll: () => Promise<{ ok: boolean; summary: string }>;
  podList: () => { gatewayKey: string; pods: Array<Record<string, string>> };
}
