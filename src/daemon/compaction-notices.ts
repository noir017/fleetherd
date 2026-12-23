import { tRuntime } from '../core/i18n/runtime.js';
import { formatTokens } from '../core/runtime-footer.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { Locale } from '../core/i18n/index.js';
import type { CompactionTokens, ContextCompaction, ConversationAddress, ConversationId, MessageRef } from '../types.js';

/** How much of a failure's reason the line carries. */
const REASON_MAX = 200;

/** Conversations whose last notice is remembered; only one still being written to needs it. */
const MAX_REMEMBERED = 200;

const COMPACTED_KEYS = {
  manual: 'compactedTokens',
  automatic: 'compactedAutomatically',
  idle: 'compactedIdle',
} as const satisfies Record<CompactionTokens['trigger'], string>;

interface Notice {
  compaction: ContextCompaction;
  text: string;
  /** The message, once the writes so far have landed; undefined when none did. */
  ref: Promise<MessageRef | undefined>;
}

async function edited(
  platform: PlatformAdapter,
  sent: MessageRef,
  text: string,
  sendAnother: () => Promise<MessageRef | undefined>
): Promise<MessageRef | undefined> {
  try {
    await platform.editMessage(sent, text);
    return sent;
  } catch (e) {
    console.log(`[turn] could not edit a compaction's line, sending another:`, e instanceof Error ? e.message : e);
    return sendAnother();
  }
}

/** Runs a send in its place in the chat, below the text before it. */
export type PlaceNotice = (send: () => Promise<MessageRef>) => Promise<MessageRef>;

/**
 * One line in the chat per compaction: what is going on while it runs, edited in place into how it
 * ended. A platform that cannot edit gets the second line as a message of its own.
 */
export class CompactionNotices {
  private readonly last = new Map<ConversationId, Notice>();

  constructor(private readonly locale: () => Locale) {}

  show(id: ConversationId, platform: PlatformAdapter, address: ConversationAddress, reported: ContextCompaction, place: PlaceNotice): void {
    const known = this.last.get(id);
    const have = known?.compaction.id === reported.id ? known : undefined;
    // An end reported twice, the second time with the numbers or without the ones already given.
    const compaction = have?.compaction.tokens && !reported.tokens ? { ...reported, tokens: have.compaction.tokens } : reported;
    const text = compactionLine(compaction, this.locale());
    if (have?.text === text) return;
    const editable = platform.capabilities.editMessage;
    if (have && !editable && have.compaction.status === compaction.status) return;

    const failed = (e: unknown): undefined => {
      console.warn(`[turn] ${id}: could not show a compaction:`, e instanceof Error ? e.message : e);
    };
    // Placed now, not once an earlier write lands: what the agent says next must come below it.
    const send = (): Promise<MessageRef | undefined> =>
      place(() => platform.sendMessage(address, text, { kind: 'compaction' })).catch(failed);
    const ref = have && editable ? have.ref.then((sent) => (sent ? edited(platform, sent, text, send) : send())) : send();
    this.remember(id, { compaction, text, ref });
  }

  private remember(id: ConversationId, notice: Notice): void {
    this.last.delete(id);
    this.last.set(id, notice);
    if (this.last.size <= MAX_REMEMBERED) return;
    const oldest = this.last.keys().next().value;
    if (oldest !== undefined) this.last.delete(oldest);
  }
}

export function compactionLine(c: ContextCompaction, locale: Locale): string {
  switch (c.status) {
    case 'in_progress':
      return tRuntime(locale, 'compacting');
    case 'cancelled':
      return tRuntime(locale, 'compactionCancelled');
    case 'failed':
      return c.error
        ? tRuntime(locale, 'compactionFailedReason', { reason: c.error.replace(/\s+/g, ' ').slice(0, REASON_MAX) })
        : tRuntime(locale, 'compactionFailed');
    case 'completed': {
      if (c.tokens?.after === undefined) return tRuntime(locale, 'compacted');
      const sizes = { before: formatTokens(c.tokens.before), after: formatTokens(c.tokens.after) };
      return tRuntime(locale, COMPACTED_KEYS[c.tokens.trigger], sizes);
    }
    default: {
      const _exhaustive: never = c.status;
      return _exhaustive;
    }
  }
}
