import { formatTarget, type ConversationAddress } from '../core/conversation.js';
import { StateFile } from '../platform/state-file.js';

/**
 * Which coordination topics an external caller opened (`<configDir>/external-topics.json`): the
 * external MCP entrance's `tasks open` (daemon/external-mcp.ts, docs/external-mcp.md).
 *
 * It is the one record of ownership, and ownership is the whole of what a caller may act on — it
 * sees and stops only sub-tasks under topics listed here under its own name. The title is not that
 * record: a person can rename a topic, and a name can be written by anyone who can open a topic.
 *
 * The key is the topic's own id — `<platform>:<channel>[/<thread>]` — not the conversation id it
 * happens to have now: that one is derived from `session.scope`, and a `/reload` that changes the
 * scope would otherwise lose every record (and with it `intercept`, ownership and the schedule
 * guard). Version-1 files, keyed by conversation id, are read by their platform and address and
 * rewritten in the stable form.
 *
 * Nothing else is kept. A coordination topic has no agent, no session and no turns of its own, so
 * the conversation store has no entry for it, and this file is how the gateway still knows where
 * it is after a restart. A topic deleted in the web UI is left here until a caller asks for it; the
 * daemon checks that the topic is still there before acting on it.
 *
 * 0600 and replaced in one rename, like everything beside it. A file that cannot be read starts
 * empty and says so: callers then find their old topics refused and open new ones, which is the
 * cost of losing the record — never a caller reaching a topic it did not open.
 */

export interface ExternalTopic {
  /** The topic's own id, `formatTarget(platform, address)`; independent of the session scope. */
  key: string;
  caller: string;
  platform: string;
  address: ConversationAddress;
  /** The topic's name as opened, for the cards and the log; the web UI's may since have changed. */
  title: string;
  openedAt: string;
}

/** What `add` takes: the key is derived from the platform and address, never passed in. */
export type NewExternalTopic = Omit<ExternalTopic, 'key'>;

interface ExternalTopicsFile {
  version: 2;
  topics: ExternalTopic[];
}

const VERSION = 2;

export class ExternalTopics {
  private readonly topics = new Map<string, ExternalTopic>();
  private readonly stateFile: StateFile;

  constructor(
    private readonly file: string,
    private readonly log: (line: string) => void = (l) => console.warn(l)
  ) {
    this.stateFile = new StateFile(file, {
      tag: 'external-mcp',
      unsaved: 'external topic changes will not be saved',
      lost: 'External topics started empty.',
      log: this.log,
    });
    const { topics, migrated } = this.read();
    for (const t of topics) this.topics.set(t.key, t);
    if (migrated) this.write();
  }

  get(platform: string, address: ConversationAddress): ExternalTopic | undefined {
    return this.topics.get(formatTarget(platform, address));
  }

  /** A caller's topics, newest first. */
  of(caller: string): ExternalTopic[] {
    return [...this.topics.values()].filter((t) => t.caller === caller).sort((a, b) => b.openedAt.localeCompare(a.openedAt));
  }

  /** Every record, for a lookup that has only a conversation id to go on. */
  all(): ExternalTopic[] {
    return [...this.topics.values()];
  }

  add(topic: NewExternalTopic): void {
    const key = formatTarget(topic.platform, topic.address);
    this.topics.set(key, { ...topic, key });
    this.write();
  }

  /** Forget a topic that is gone from its platform. */
  remove(platform: string, address: ConversationAddress): void {
    if (this.topics.delete(formatTarget(platform, address))) this.write();
  }

  /**
   * The records, with their keys recomputed from platform and address. A version-1 file keyed by
   * conversation id is migrated here: the old key is ignored, and the file is written back in the
   * stable form (`migrated`).
   */
  private read(): { topics: ExternalTopic[]; migrated: boolean } {
    const res = this.stateFile.read();
    if ('missing' in res) return { topics: [], migrated: false };
    if ('damage' in res) {
      this.stateFile.recover(res.damage, () => this.write());
      return { topics: [], migrated: false };
    }
    if (!Array.isArray(res.data.topics)) {
      this.stateFile.recover('it has no topics list', () => this.write());
      return { topics: [], migrated: false };
    }
    const topics: ExternalTopic[] = [];
    let migrated = res.data.version !== VERSION;
    for (const raw of res.data.topics) {
      if (!isTopic(raw)) continue;
      const key = formatTarget(raw.platform, raw.address);
      if (raw.key !== key) migrated = true;
      topics.push({ ...raw, key });
    }
    return { topics, migrated };
  }

  private write(): void {
    const data: ExternalTopicsFile = { version: VERSION, topics: [...this.topics.values()] };
    try {
      this.stateFile.write(`${JSON.stringify(data, null, 2)}\n`);
    } catch (e) {
      // Kept in memory for this process: the caller can go on using the topic until a restart.
      this.log(`[external-mcp] could not write ${this.file}: ${e instanceof Error ? e.message : e}`);
    }
  }
}

function isTopic(t: unknown): t is ExternalTopic {
  if (typeof t !== 'object' || t === null) return false;
  const v = t as Record<string, unknown>;
  const a = v.address as Record<string, unknown> | undefined;
  return (
    typeof v.key === 'string' &&
    typeof v.caller === 'string' &&
    typeof v.platform === 'string' &&
    typeof v.title === 'string' &&
    typeof v.openedAt === 'string' &&
    typeof a === 'object' &&
    a !== null &&
    typeof a.channel === 'string' &&
    (a.thread === undefined || typeof a.thread === 'string')
  );
}
