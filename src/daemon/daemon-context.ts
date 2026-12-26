import type { Config } from '../config/schema.js';
import type { ConversationAddress } from '../core/conversation.js';
import type { HistoryStore } from '../history/store.js';
import type { MessageKind, PlatformAdapter } from '../platform/adapter.js';
import type { AskCard, ConversationId } from '../types.js';
import type { ConversationRegistry } from './conversation.js';
import type { ConversationStore } from './conversation-store.js';
import type { CrossSessionGuard } from './cross-session.js';
import type { Delegation } from './delegation.js';
import type { ExternalTopics } from './external-topics.js';
import type { IterateService } from './iterate-service.js';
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
  /** What the card says once `signal` closes it: another card stands for it (the default), or the agent took it back. */
  signalMeans?: 'replaced' | 'withdrawn';
  kind?: MessageKind;
  /** The question as data (SendOptions.ask), kept in step with the message until it is settled. */
  card?: AskCard;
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
  readonly delegation: Delegation;
  readonly crossSessionGuard: CrossSessionGuard;
  readonly externalTopics: ExternalTopics;
  readonly skillsRepo: SkillsRepo;
  readonly skillLibrary: SkillLibrary;
  offlineNames: () => ReadonlySet<string>;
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
