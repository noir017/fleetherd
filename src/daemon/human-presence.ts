export type HumanActivitySource =
  | 'webui:pointer'
  | 'webui:keyboard'
  | 'webui:touch'
  | 'webui:scroll'
  | 'webui:topic'
  | 'webui:button'
  | 'webui:message'
  | 'im:message'
  | 'im:button'
  | 'im:command';

export interface HumanActivitySignal {
  readonly source: HumanActivitySource;
  readonly platform?: string;
  readonly actorId?: string;
}

export interface HumanActivityEvent extends HumanActivitySignal {
  readonly at: number;
}

export interface HumanPresenceSnapshot {
  /** False after a fresh restart until a real human interaction is observed. */
  readonly known: boolean;
  /** True only when known === true and idle time meets or exceeds offlineThresholdMs. */
  readonly offline: boolean;
  readonly lastActivityAt?: number;
  readonly idleMs?: number;
  readonly lastSource?: HumanActivitySource;
  readonly lastPlatform?: string;
  readonly serverNow: number;
}

export interface HumanPresenceClock {
  now(): number;
}

const VALID_SOURCES: ReadonlySet<string> = new Set<HumanActivitySource>([
  'webui:pointer',
  'webui:keyboard',
  'webui:touch',
  'webui:scroll',
  'webui:topic',
  'webui:button',
  'webui:message',
  'im:message',
  'im:button',
  'im:command',
]);

export function isHumanActivitySource(value: string): value is HumanActivitySource {
  return VALID_SOURCES.has(value);
}

/**
 * Tracks the last verified real-human interaction across WebUI devices and IM platforms.
 *
 * Security & correctness properties:
 * - Always stamps time with the gateway server clock (client timestamps are ignored).
 * - SSE heartbeats, page visibility changes, periodic refreshes, and plugin/agent actions never call this.
 * - After a gateway restart, `known` starts `false` so offline proxy approval stays off until real
 *   human presence is observed (fail-closed to human approval).
 */
export class HumanPresenceTracker {
  private readonly clock: HumanPresenceClock;
  private lastActivityAt: number | undefined;
  private lastSource: HumanActivitySource | undefined;
  private lastPlatform: string | undefined;
  private lastActorId: string | undefined;
  private readonly listeners = new Set<(event: HumanActivityEvent) => void>();

  constructor(opts: { clock?: HumanPresenceClock } = {}) {
    this.clock = opts.clock ?? { now: () => Date.now() };
  }

  recordHumanActivity(signal: HumanActivitySignal): HumanActivityEvent {
    const now = this.clock.now();
    const at = this.lastActivityAt !== undefined ? Math.max(this.lastActivityAt, now) : now;
    this.lastActivityAt = at;
    this.lastSource = signal.source;
    if (signal.platform !== undefined) this.lastPlatform = signal.platform;
    if (signal.actorId !== undefined) this.lastActorId = signal.actorId;
    const event: HumanActivityEvent = {
      source: signal.source,
      ...(signal.platform !== undefined ? { platform: signal.platform } : {}),
      ...(signal.actorId !== undefined ? { actorId: signal.actorId } : {}),
      at,
    };
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Best-effort notification; never break inbound handling.
      }
    }
    return event;
  }

  onActivity(listener: (event: HumanActivityEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  snapshot(offlineThresholdMs?: number): HumanPresenceSnapshot {
    const serverNow = this.clock.now();
    if (this.lastActivityAt === undefined) {
      return {
        known: false,
        offline: false,
        serverNow,
      };
    }
    const idleMs = Math.max(0, serverNow - this.lastActivityAt);
    const offline =
      offlineThresholdMs !== undefined &&
      Number.isFinite(offlineThresholdMs) &&
      offlineThresholdMs > 0 &&
      idleMs >= offlineThresholdMs;
    return {
      known: true,
      offline,
      lastActivityAt: this.lastActivityAt,
      idleMs,
      ...(this.lastSource !== undefined ? { lastSource: this.lastSource } : {}),
      ...(this.lastPlatform !== undefined ? { lastPlatform: this.lastPlatform } : {}),
      serverNow,
    };
  }

  lastActor(): string | undefined {
    return this.lastActorId;
  }
}

/**
 * Checks whether an inbound message or button click comes from an authorized human
 * before updating presence. WebUI sessions are already authenticated by WebUI login;
 * IM platforms must pass `access.allowFrom` (when configured).
 */
export function isAuthorizedHumanActivity(
  allowFrom: readonly string[],
  platform: string,
  userId: string | undefined
): boolean {
  if (platform === 'web') return true;
  if (allowFrom.length === 0) return true;
  return Boolean(userId) && allowFrom.includes(`${platform}:${userId}`);
}
