import type { Config } from '../config/schema.js';

export type ConfirmTier = Config['delegation']['confirm'];

/**
 * Whether an own agent's action waits for a tap on a card (`delegation.confirm`, decided with the
 * operator on 2026-12-27): when the switch is `false`, nothing waits; otherwise the 4.1.1 rule
 * (`whenOn`) decides. External coordination topics and unhosted external callers do not pass here.
 */
export function needsConfirm(confirm: ConfirmTier, whenOn: boolean): boolean {
  return confirm !== false && whenOn;
}
