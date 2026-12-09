import { mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../config/schema.js';
import type { RemoteHost } from '../remote/host.js';
import { createAttachmentIngestDeps, remoteAttachmentSave, sanitizeFilename } from './attachment-io.js';

/**
 * `fetch-file`: a file the web UI published, written onto the calling agent's own machine. The
 * agent cannot fetch it itself — the page's links sit behind its login (and, deployed, an access
 * proxy) — and an agent on a host runs its commands here, so the gateway does the writing: on this
 * machine directly, on a host over its link, the way an inbound attachment is placed.
 */

/** The agent's machine, as far as placing one file needs it. */
export interface FileTarget {
  /** Where a file goes when no `--out` was given: the attachments directory, named like an inbound one. */
  save(name: string, bytes: Uint8Array): Promise<string>;
  stat(p: string): Promise<{ exists: boolean; dir?: boolean }>;
  /** Writes a new file, making its directory; refuses one that exists. */
  write(p: string, bytes: Uint8Array): Promise<void>;
  join(dir: string, name: string): string;
}

/**
 * Write `file` to `out` — a new file, or into an existing directory under its own name — or, with
 * no `out`, where inbound attachments go. Never over an existing file: the path came from an agent,
 * and a fetch that silently replaced something it named by mistake would lose that file.
 */
export async function placeFetchedFile(target: FileTarget, file: { name: string; bytes: Uint8Array }, out?: string): Promise<string> {
  if (out === undefined) return target.save(file.name, file.bytes);
  const at = await target.stat(out);
  const dest = at.dir ? target.join(out, sanitizeFilename(file.name)) : out;
  const taken = at.dir ? (await target.stat(dest)).exists : at.exists;
  if (taken) throw new Error(`${dest} already exists; give --out a new file name, or remove it first`);
  await target.write(dest, file.bytes);
  return dest;
}

/** This machine: the gateway's attachments directory by default. */
export function localFileTarget(config: Config): FileTarget {
  return {
    save: createAttachmentIngestDeps(config).save,
    stat: (p) =>
      stat(p).then(
        (s) => ({ exists: true, dir: s.isDirectory() }),
        () => ({ exists: false })
      ),
    write: async (p, bytes) => {
      await mkdir(path.dirname(p), { recursive: true });
      await writeFile(p, bytes, { mode: 0o600, flag: 'wx' });
    },
    join: (dir, name) => path.join(dir, name),
  };
}

/** A host: `~/.fleetherd/attachments` there by default, everything over its link. */
export function hostFileTarget(host: RemoteHost): FileTarget {
  return {
    save: remoteAttachmentSave(host),
    stat: (p) => host.stat(p),
    // The existence check is placeFetchedFile's: the host's write truncates whatever is there.
    write: (p, bytes) => host.writeFile(p, bytes, 0o600),
    join: (dir, name) => path.posix.join(dir, name),
  };
}
