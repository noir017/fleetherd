import { mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { encode } from '@toon-format/toon';
import type { Config } from '../config/schema.js';
import { isReadableText } from '../core/attachment-ingest.js';
import type { McpToolText } from '../ipc/mcp-rpc.js';
import { inlineImageType } from '../platform/webui/room.js';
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

/**
 * The most the external MCP entrance hands a caller in one answer. Below the attachment cap: the
 * answer is one JSON body through the caller's proxy, and base64 makes a binary file a third larger.
 */
export const MAX_EXTERNAL_FILE_BYTES = 5 * 1024 * 1024;

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

/** The file as text, when its name says text and its bytes agree. */
function textOf(file: { name: string; bytes: Uint8Array }): string | undefined {
  if (!isReadableText(undefined, file.name)) return undefined;
  try {
    return strictUtf8.decode(file.bytes);
  } catch {
    return undefined;
  }
}

function mimeOf(name: string, text: boolean): string {
  if (text) return 'text/plain';
  if (/\.pdf$/i.test(name)) return 'application/pdf';
  return inlineImageType(name) ?? 'application/octet-stream';
}

/**
 * A fetched file as an MCP tool answer (`fetch_file`): a header, then the text itself when it is
 * text of at most `inlineMax` bytes; anything else embedded whole as a resource — its text, or the
 * bytes in base64 (`blob`).
 */
export function fileAnswer(file: { name: string; bytes: Uint8Array }, token: string, inlineMax: number): McpToolText {
  const text = textOf(file);
  const mimeType = mimeOf(file.name, text !== undefined);
  const head = { name: file.name, size: file.bytes.length, mimeType };
  if (text !== undefined && file.bytes.length <= inlineMax) return { text: encode(head), more: [{ type: 'text', text }] };
  const uri = `fleetherd://f/${token}/${encodeURIComponent(file.name)}`;
  const resource =
    text !== undefined ? { uri, mimeType, text } : { uri, mimeType, blob: Buffer.from(file.bytes).toString('base64') };
  return { text: encode({ ...head, note: 'the file is the embedded resource after this' }), more: [{ type: 'resource', resource }] };
}
