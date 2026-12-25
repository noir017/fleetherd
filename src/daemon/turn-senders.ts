import type { InboundMessage } from '../types.js';

/**
 * Synthetic sender IDs mapped to history-library triggers by `historyTriggerOf` (a typo records a
 * scheduled run as a person's). Turns of every sender follow the agent's permission level and still
 * ask the person when that level asks (invariant 1; see turn-runner.ts:122); UPDATE_SENDER stays
 * distinct so a `/super` topic is not named after its first update card.
 */
export const SCHEDULED_SENDER = 'schedule';
export const CONTINUE_SENDER = 'continue';
export const DELEGATE_SENDER = 'delegated';
export const UPDATE_SENDER = 'sub-agent-updates';
export const RECONNECT_SENDER = 'reconnect';

/** Senders the gateway writes as; messages from any other sender are typed by a person. */
export const GATEWAY_SENDERS: ReadonlySet<string> = new Set([
  SCHEDULED_SENDER,
  CONTINUE_SENDER,
  DELEGATE_SENDER,
  UPDATE_SENDER,
  RECONNECT_SENDER,
]);

/**
 * A person's own messages in a turn batch or merged into a running turn (excludes gateway senders).
 * `text` is the prompt as the agent read it (including quoted lines and voice transcripts); `attachments` are filenames only.
 */
export interface PersonWords {
  text: string;
  attachments: string[];
  turn?: number;
}

/** Who wrote what a turn is asked: a person, or another agent through the gateway (DELEGATE_SENDER). */
export type WordsOf = 'person' | 'agent';

/** Whether a person typed it: not the gateway, and not a web UI plugin, whose text says so (security invariant 12). */
export function isPersons(m: InboundMessage): boolean {
  return !GATEWAY_SENDERS.has(m.conversation.user) && !isPlugins(m);
}

/** Whether a web UI plugin sent it (security invariant 12: its text says so). */
export const isPlugins = (m: InboundMessage): boolean => /^\[plugin:[^\]]+\] /.test(m.content);

/** What goes to the agent in place of a person's own words, with them at its end, and what is told to whoever wrote the rest. */
export interface Introduction {
  prompt: string;
  /** The agent has it; may be said more than once. */
  went(): void;
  /** It turned out not to. */
  lost(): void;
}

export function attachmentNames(batch: readonly InboundMessage[]): string[] {
  const names: string[] = [];
  for (const m of batch) {
    for (const a of [...(m.attachments ?? []), ...(m.linkedFiles ?? [])]) names.push(a.name ?? 'attachment');
  }
  return names;
}
