import { t as tr } from '../../i18n/index.js';
import type { OfflineMachine } from './types.js';

const OFFLINE_RECENT_MS = 20 * 3600000;

export function offWhen(
  at: number,
  formatClock: (ms: number) => string,
  now = Date.now(),
): string {
  return now - at < OFFLINE_RECENT_MS ? formatClock(at) : new Date(at).toLocaleString();
}

/** What a picker says of a machine that cannot be reached; `offSince` is 0 for one that can. */
export interface OfflineMarks {
  readonly offSince: (name: string) => number;
  readonly offWhen: (at: number) => string;
  readonly offTitle: (name: string) => string;
}

export function offlineMarks(list: readonly OfflineMachine[], formatClock: (ms: number) => string): OfflineMarks {
  const since = new Map(list.map((m) => [m.name, m.since]));
  const offSince = (name: string): number => (name ? (since.get(name) ?? 0) : 0);
  const when = (at: number): string => offWhen(at, formatClock);
  return { offSince, offWhen: when, offTitle: (name) => tr('chat.machineOfflineTitle', { name, when: when(offSince(name)) }) };
}
