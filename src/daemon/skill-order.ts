import fs from 'node:fs';
import path from 'node:path';
import { usageRecords } from './skills-store.js';

/**
 * The library's skills by how much they are used, for the line that names them to every agent
 * (ipc/tools.ts libraryLine), which has room for some of them only.
 *
 * Taken once a day and kept in a file beside the usage records: the line is part of the prompt a
 * harness caches, so an order that followed every use, or every restart of the gateway, would
 * rewrite the bundled skill (bundled-skill.ts) and cost that cache each time two skills swapped.
 */

export const ORDER_FILE = 'skills-order.json';
const DAY_MS = 24 * 3_600_000;
/** Used within this, a skill comes before every one that was not, however often that was used once. */
const RECENT_MS = 28 * DAY_MS;

interface Snapshot {
  at: number;
  names: string[];
}

const held = new Map<string, Snapshot>();

/** Names of the skills used so far, the most used first; one missing here has not been used, or not until today. */
export function skillOrder(dir: string, now = Date.now()): readonly string[] {
  const known = held.get(dir) ?? readSnapshot(dir);
  const current = known && known.at <= now && now - known.at < DAY_MS ? known : takeSnapshot(dir, now);
  held.set(dir, current);
  return current.names;
}

function takeSnapshot(dir: string, now: number): Snapshot {
  const recent = (at: string | undefined): number => Number(now - (Date.parse(at ?? '') || 0) < RECENT_MS);
  const names = Object.entries(usageRecords(dir))
    .filter(([, u]) => u.uses > 0)
    .sort(([a, x], [b, y]) => recent(y.lastUsedAt) - recent(x.lastUsedAt) || y.uses - x.uses || (a < b ? -1 : 1))
    .map(([name]) => name);
  const snapshot = { at: now, names };
  if (names.length > 0) {
    try {
      fs.writeFileSync(path.join(dir, ORDER_FILE), `${JSON.stringify(snapshot)}\n`, { mode: 0o600 });
    } catch (e) {
      console.warn(`[skills] could not keep today's order of the library: ${e instanceof Error ? e.message : e}`);
    }
  }
  return snapshot;
}

function readSnapshot(dir: string): Snapshot | undefined {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dir, ORDER_FILE), 'utf8')) as Partial<Snapshot>;
    return typeof s.at === 'number' && Array.isArray(s.names) ? { at: s.at, names: s.names } : undefined;
  } catch {
    return undefined; // none yet, or cut short by a crash: taken again
  }
}
