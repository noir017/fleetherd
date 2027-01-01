/** `fleetherd usage`: what the web UI recorded of its own use, read off this machine's disk. */
import path from 'node:path';

import { configDir } from '../config/load.js';
import { readUsage, readUsageCatalog, USAGE_KEEP_DAYS } from '../platform/webui/usage.js';
import { usageReport } from '../platform/webui/usage-report.js';

export function renderUsage(dir: string, daysText: string, now = Date.now()): string {
  const days = Number(daysText);
  if (!Number.isInteger(days) || days < 1 || days > USAGE_KEEP_DAYS) {
    throw new Error(`--days takes a whole number from 1 to ${USAGE_KEEP_DAYS}, not "${daysText}"`);
  }
  const { records, bad, files } = readUsage(dir, days, now);
  const skipped = bad ? `\n\n${bad} unreadable line${bad === 1 ? '' : 's'} skipped` : '';
  if (records.length === 0) {
    return (
      `No usage recorded in the last ${days} day${days === 1 ? '' : 's'} (${dir}).` +
      (files ? '' : '\nRecording is off by default: set `usage: { enabled: true }` on the web UI platform and restart the gateway.') +
      skipped
    );
  }
  return usageReport(records, readUsageCatalog(dir)) + skipped;
}

export function runUsage(opts: { days: string }): void {
  try {
    console.log(renderUsage(path.join(configDir(), 'usage'), opts.days));
  } catch (e) {
    console.log(`fleetherd: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
