import type { PluginContext } from '../../plugins/api.js';

export interface NotificationItem {
  readonly id: string;
  /** Milliseconds since the epoch, on the gateway's clock: what is new is decided by comparing these. */
  readonly at: number;
  readonly title: string;
  readonly meta?: string;
  readonly onClick?: () => void;
}

export interface NotificationGroup {
  readonly id: string;
  readonly title: string;
  readonly items: readonly NotificationItem[];
}

/**
 * One feature's contribution to the notifications view. `load` answers the groups to show now; a
 * source with nothing to say answers none, and one that fails keeps what it showed last.
 */
export interface NotificationSource {
  readonly id: string;
  load(api: PluginContext['api']): Promise<readonly NotificationGroup[]>;
}

export interface NotificationsPluginDeps {
  readonly sources?: readonly NotificationSource[];
  readonly onBadgeChange?: () => void;
  readonly formatAgo?: (at: number) => string;
  /** How often the sources are read again while the page is in front. */
  readonly pollMs?: number;
  readonly doc?: Document;
}
