import fs from 'node:fs';
import path from 'node:path';
import type { EvidenceFile } from '../core/iterate.js';
import type { Workspace } from './workspace.js';

/**
 * What a check left as proof, copied from the project's machine to the gateway: only what got here
 * counts as evidence, and the page shows it with that machine away. `<dir>/<job>/<check>/<name>`.
 */

const MAX_FILES = 20;
/** Evidence of a job that did not get in is kept this long. */
export const EVIDENCE_KEEP_MS = 30 * 24 * 60 * 60_000;

export interface TakenEvidence {
  files: EvidenceFile[];
  /** Too many or too large: left on the machine. */
  left: string[];
}

/** Copy the files directly in `from` to `<dir>/<rel>`, in place of what an earlier try brought there. */
export async function takeEvidence(ws: Workspace, from: string, dir: string, rel: string, maxBytes: number): Promise<TakenEvidence> {
  const names = (await ws.listDir(from).catch(() => [])).filter((e) => !e.dir).map((e) => e.name);
  const to = path.join(dir, rel);
  await fs.promises.rm(to, { recursive: true, force: true });
  await fs.promises.mkdir(to, { recursive: true, mode: 0o700 });
  const out: TakenEvidence = { files: [], left: [] };
  let room = maxBytes;
  for (const name of names.sort()) {
    const file = path.posix.join(from, name);
    const { size = 0 } = await ws.stat(file);
    if (size === 0) continue;
    if (out.files.length >= MAX_FILES || size > room) {
      out.left.push(name);
      continue;
    }
    room -= size;
    const safe = uniqueName(name, out.files.map((f) => f.name));
    const handle = await fs.promises.open(path.join(to, safe), 'w', 0o600);
    try {
      for await (const piece of ws.readPieces(file, size)) await handle.write(piece);
    } finally {
      await handle.close();
    }
    out.files.push({ file: `${rel}/${safe}`, name: safe, size });
  }
  if (out.left.length) console.warn(`[iterate] ${from}: ${out.left.length} file(s) of evidence were left there, too many or too large: ${out.left.join(', ')}`);
  return out;
}

/** Delete the evidence of every job `keep` does not want any more. */
export async function pruneEvidence(dir: string, keep: (n: number) => boolean): Promise<void> {
  const jobs = await fs.promises.readdir(dir).catch(() => []);
  for (const job of jobs) {
    if (/^\d+$/.test(job) && !keep(Number(job))) await fs.promises.rm(path.join(dir, job), { recursive: true, force: true });
  }
}

/** A name safe to keep and to put in a link, unlike any of `taken`. */
function uniqueName(name: string, taken: readonly string[]): string {
  const safe = name.replace(/[^\w.-]/g, '_').replace(/\.{2,}/g, '.').replace(/^\./, '') || 'file';
  const ext = path.extname(safe);
  const stem = safe.slice(0, safe.length - ext.length);
  let out = safe;
  for (let i = 2; taken.includes(out); i++) out = `${stem}-${i}${ext}`;
  return out;
}
