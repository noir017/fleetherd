/**
 * The web UI's file window: the files of the machines agents run on, and the writes an editor needs.
 *
 * ── Aimed at a topic or at a machine ─────────────────────────────────────────
 * Every request names one (`FilesTarget`). A topic means its agent's machine, with a relative path
 * resolved against its working directory — what the changes tool, the diff editor and a chat's file
 * links know. A machine means absolute paths there: what the window browses by once the person has
 * left the topic's directory, or switched machine. `ConversationRegistry.workspaceForRef` and
 * workspace.ts `workspaceOn` give the same interface on both kinds of machine, so nothing here knows
 * which one it is talking to.
 *
 * ── What may be touched (security invariant 9) ─────────────────────────────
 * Decided in file-reach.ts, never by the page. A topic reaches its working directory, the git
 * repository that sits in, and `platforms.<id>.files.roots`. A machine reaches every configured
 * agent's working directory there, the working directory of every web UI topic whose agent runs
 * there, the repository each of those sits in, and `files.roots`. That is no wider than the topic
 * rule: whoever holds the login secret can open a topic with any agent and `/cd` to its root; a
 * machine target only skips opening one. Containment is decided on the PATH ITSELF: normalize it,
 * then require it to sit under one of those roots. A `..` that climbs out is refused, not clamped.
 *
 * Symlinks are followed, and deliberately not resolved for that check. A workspace laid out as
 * links into mounted volumes is a normal arrangement (workdir-scan.ts says so too), and a rule
 * that resolved every link would refuse to edit the very files the person opened the window for.
 * The cost is stated where the operator reads it: whatever a link inside a root points at is
 * writable through it. The ceiling is the agent's own — it already runs with full tool access on
 * that machine — and the terminal, which this feature is the sibling of.
 *
 * ── Why the write is not `workspace.writeFile` of the host's own ────────────
 * Because the editor is not the gateway writing its own file: the person may be editing something
 * an agent is editing too. `Workspace.writeFile` is exactly the checked, link-following,
 * mode-preserving write that needs (see its comment), and both machines implement it alike.
 *
 * ── Bytes, kept as they were ────────────────────────────────────────────────
 * A save must not change what the person did not edit. A UTF-8 BOM is decoded into the text
 * (`ignoreBOM: true`, so it is not eaten) and written back with it; the file's line ending is
 * reported as `eol`, because a textarea normalizes CRLF to LF and the page puts it back before
 * sending. The version a save carries is the size, mtime and SHA-256 the page read.
 *
 * ── In and out ──────────────────────────────────────────────────────────────
 * An upload is the same checked write with other bytes: `missing: true`, so a file already there is
 * a conflict, and `force` only when the person answered it with "overwrite". It is held whole while
 * it is written, up to `maxTransferBytes` — less on a remote host, whose write is one frame
 * (`Workspace.maxWriteBytes`). A download is read a piece at a time as it is sent.
 */
import { createHash } from 'node:crypto';

import type { ConversationRef } from '../core/conversation.js';
import type {
  FileGitStatus,
  FilesPanel,
  FilesPanelConflict,
  FilesPanelCreateResult,
  FilesPanelDownloadResult,
  FilesPanelEntry,
  FilesPanelFile,
  FilesPanelHit,
  FilesPanelHostsResult,
  FilesPanelListResult,
  FilesPanelReadResult,
  FilesPanelRemoveResult,
  FilesPanelRenameResult,
  FilesPanelSearchResult,
  FilesPanelTopic,
  FilesPanelUploadResult,
  FilesPanelWriteResult,
  FilesTarget,
} from '../platform/workbench.js';
import { renderWebMarkdown } from '../platform/web-markdown.js';
import {
  FileReach,
  FilesRefusal,
  inside,
  isRoot,
  locate,
  parentOf,
  relTo,
  sep,
  type FilesMachine,
  type Located,
  type Reach,
} from './file-reach.js';
import { WorkspaceConflictError, type Workspace } from './workspace.js';

export type { FilesMachine } from './file-reach.js';

/** A file larger than this is shown with its details and no editor. */
export const MAX_EDIT_BYTES = 1 << 20;
/** An image larger than this is not turned into a data: URL — the answer would dwarf the page. */
export const MAX_IMAGE_BYTES = 5 << 20;
/** An upload or download when the daemon names no limit: `attachments.maxDownloadBytes`' default. */
const DEFAULT_TRANSFER_BYTES = 25 << 20;
/** A search answer carries at most this many hits; more is said to exist. */
export const SEARCH_MAX = 200;
/** The bounded walk's own ceilings, for a directory that is not a git repository. */
const WALK_MAX_DEPTH = 10;
const WALK_MAX_DIRS = 2_000;
const WALK_MAX_ENTRIES = 20_000;
/** Entries the walk never descends into: build output and dependency trees, never the file sought. */
const WALK_SKIP = new Set([
  'node_modules',
  '__pycache__',
  '.git',
  '.hg',
  '.svn',
  '.venv',
  'venv',
  'dist',
  'build',
  'target',
  'vendor',
  'coverage',
  '.next',
  '.nuxt',
  '.cache',
  '.tox',
]);
/** How long a listed directory's place in a repository is remembered: `git init` shows within it. */
const GIT_PREFIX_TTL_MS = 30_000;
const GIT_PREFIX_MAX = 1_000;

const IMAGE_TYPES: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

const MARKDOWN = /\.(md|markdown)$/i;
const BOM = '﻿';

export interface FilesPanelOptions {
  /** The `platforms:` key this panel belongs to; named in the write log. */
  instance: string;
  /** `files.roots`: directories reachable on every machine besides the working directories. */
  roots: readonly string[];
  /** The daemon's answer to "where does this conversation's agent run", or undefined when unknown. */
  workspaceForRef: (ref: ConversationRef) => Workspace | undefined;
  /** The machines a request may name, `local` first; none when absent (topic targets only). */
  machines?: () => readonly FilesMachine[];
  /** A workspace on that machine; undefined for one that is not configured. */
  machine?: (host: string) => Workspace | undefined;
  /** The largest upload or download; the daemon passes the attachments' own limit. */
  maxTransferBytes?: number;
  /** Where a write is recorded. The daemon's console by default. */
  log?: (line: string) => void;
  now?: () => number;
}

/** Everything the panel's operations share; built once per `buildFilesPanel`. */
interface PanelEnv {
  instance: string;
  log: (line: string) => void;
  reach: FileReach;
  maxTransferBytes: number;
  /** Which repository each listed directory is in (its `--show-prefix`, or null for none), briefly. */
  prefixes: Map<string, { at: number; prefix: string | null }>;
  now: () => number;
}

export function buildFilesPanel(opts: FilesPanelOptions): FilesPanel {
  const env: PanelEnv = {
    instance: opts.instance,
    log: opts.log ?? ((line: string) => console.log(line)),
    reach: new FileReach({
      roots: opts.roots,
      workspaceForRef: opts.workspaceForRef,
      machines: opts.machines ?? (() => []),
      machine: opts.machine ?? (() => undefined),
      ...(opts.now ? { now: opts.now } : {}),
    }),
    maxTransferBytes: opts.maxTransferBytes ?? DEFAULT_TRANSFER_BYTES,
    prefixes: new Map(),
    now: opts.now ?? Date.now,
  };
  return {
    hosts: async (topics) => {
      const r = await panelHosts(env, topics);
      if (!r.ok) return r;
      return { ok: true, hosts: r.hosts.map((h) => ({ ...h, maxUpload: uploadLimit(env, opts.machine?.(h.id)) })) };
    },
    list: (t, p) => panelList(env, t, p),
    read: (t, p, o) => panelRead(env, t, p, o),
    write: (t, p, text, expect) => panelWrite(env, t, p, text, expect),
    create: (t, p, dir) => panelCreate(env, t, p, dir),
    rename: (t, from, to) => panelRename(env, t, from, to),
    remove: (t, p) => panelRemove(env, t, p),
    maxTransferBytes: env.maxTransferBytes,
    upload: (t, p, data, o) => panelUpload(env, t, p, data, o),
    download: (t, p) => panelDownload(env, t, p),
    search: (t, q, under) => panelSearch(env, t, q, under),
  };
}

function where(at: Located): string {
  return at.rel === undefined ? at.abs : at.rel || '.';
}

function logWrite(env: PanelEnv, ws: Workspace, what: string, at: Located, extra = ''): void {
  // Who: the web UI has one identity, the operator the session cookie belongs to. Which machine:
  // the workspace's host, because the same path means different files on two of them.
  env.log(`[webui] files: owner@${env.instance} ${what} ${ws.host}:${at.abs}${extra}`);
}

function fail(e: unknown): { ok: false; error: string } {
  if (e instanceof FilesRefusal) return { ok: false, error: e.message };
  return { ok: false, error: e instanceof Error ? e.message : String(e) };
}

/** The reach of a target and one path located in it. */
async function aim(env: PanelEnv, target: FilesTarget, input: string): Promise<{ reach: Reach; ws: Workspace; at: Located }> {
  const reach = await env.reach.of(target);
  return { reach, ws: reach.ws, at: locate(reach, input) };
}

// ── the operations ───────────────────────────────────────────────────────────────────────────

async function panelHosts(env: PanelEnv, topics: readonly FilesPanelTopic[]): Promise<FilesPanelHostsResult> {
  try {
    return { ok: true, hosts: await env.reach.hosts(topics) };
  } catch (e) {
    return fail(e);
  }
}

async function panelList(env: PanelEnv, target: FilesTarget, input: string): Promise<FilesPanelListResult> {
  try {
    const { reach, ws, at } = await aim(env, target, input);
    let entries: Array<{ name: string; dir: boolean }>;
    try {
      entries = await ws.listDir(at.abs);
    } catch (e) {
      // Asked only once a listing failed, so a directory costs no extra round trip: a path that is
      // a file is the page's cue to open it rather than a failed jump.
      const st = await ws.stat(at.abs).catch(() => undefined);
      if (st?.exists && !st.dir) return { ok: false, error: `${where(at)} is a file`, isFile: true };
      throw e;
    }
    const sorted = [...entries].sort((a, b) => {
      if (a.dir !== b.dir) return a.dir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    const statuses = await gitStatusForDir(env, ws, at.abs);
    const annotated: FilesPanelEntry[] =
      statuses.size > 0
        ? sorted.map((e) => {
            const gitStatus = statuses.get(e.name);
            return gitStatus ? { ...e, gitStatus } : e;
          })
        : sorted;
    const parent = parentOf(reach, at.abs);
    return {
      ok: true,
      host: ws.host,
      path: at.abs,
      ...(at.rel !== undefined ? { rel: at.rel } : {}),
      root: at.root,
      ...(parent !== undefined ? { parent } : {}),
      entries: annotated,
    };
  } catch (e) {
    return fail(e);
  }
}

const GIT_STATUS_PRIORITY: Readonly<Record<FileGitStatus, number>> = {
  U: 6,
  M: 5,
  A: 4,
  R: 3,
  D: 2,
  '?': 1,
};

function mapPorcelainStatus(xy: string): FileGitStatus {
  if (xy === '??') return '?';
  if (xy.includes('U') || xy === 'AA' || xy === 'DD') return 'U';
  if (xy.includes('R') || xy.includes('C')) return 'R';
  if (xy.includes('A')) return 'A';
  if (xy.includes('D')) return 'D';
  return 'M';
}

/** Parse `git status --porcelain=v1 -z` output into direct child entry badges under `prefix`. */
export function parseDirGitStatus(text: string, prefix: string): Map<string, FileGitStatus> {
  const out = new Map<string, FileGitStatus>();
  const pfx = prefix && !prefix.endsWith('/') ? `${prefix}/` : prefix;
  const parts = text.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    if (!rec || rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    const rel = rec.slice(3);
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') i += 1;
    if (pfx && !rel.startsWith(pfx)) continue;
    const sub = (pfx ? rel.slice(pfx.length) : rel).replace(/\/+$/, '');
    if (!sub) continue;
    const slash = sub.indexOf('/');
    const name = slash >= 0 ? sub.slice(0, slash) : sub;
    const badge = mapPorcelainStatus(xy);
    const prev = out.get(name);
    if (!prev || GIT_STATUS_PRIORITY[badge] > GIT_STATUS_PRIORITY[prev]) out.set(name, badge);
  }
  return out;
}

/**
 * Where a listed directory sits in its repository (`--show-prefix`), or null outside one — for the
 * repository THAT directory is in, which on a machine target is rarely the topic's. Remembered
 * briefly so a tree being expanded costs one git call per directory, not two; a timeout is not kept.
 */
async function gitPrefix(env: PanelEnv, ws: Workspace, dir: string): Promise<string | null> {
  const key = `${ws.host}\u0000${dir}`;
  const hit = env.prefixes.get(key);
  if (hit && env.now() - hit.at < GIT_PREFIX_TTL_MS) return hit.prefix;
  const r = await ws.run(['git', '-C', dir, 'rev-parse', '--show-prefix'], { env: { GIT_OPTIONAL_LOCKS: '0' } });
  if (r.timedOut) return null;
  const prefix = r.code === 0 && !r.spawnError ? r.output.toString('utf8').replace(/\r?\n$/, '') : null;
  if (env.prefixes.size >= GIT_PREFIX_MAX) env.prefixes.clear();
  env.prefixes.set(key, { at: env.now(), prefix });
  return prefix;
}

/** Best-effort read-only git status for one already-located directory (invariant 9). */
async function gitStatusForDir(env: PanelEnv, ws: Workspace, dir: string): Promise<Map<string, FileGitStatus>> {
  try {
    const prefix = await gitPrefix(env, ws, dir);
    if (prefix === null) return new Map();
    // `-- .` is the listed directory itself; porcelain names every path from the repository root,
    // which is what the prefix strips.
    const r = await ws.run(
      ['git', '-C', dir, '--literal-pathspecs', '-c', 'core.quotepath=off', 'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--', '.'],
      { env: { GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' }, maxBytes: 2 << 20 }
    );
    if (r.spawnError || r.timedOut || r.code !== 0 || r.truncated) return new Map();
    return parseDirGitStatus(r.output.toString('utf8'), prefix);
  } catch {
    return new Map();
  }
}

async function panelRead(
  env: PanelEnv,
  target: FilesTarget,
  input: string,
  o: { preview?: boolean } = {}
): Promise<FilesPanelReadResult> {
  try {
    const { ws, at } = await aim(env, target, input);
    const r = await readForEditor(ws, at.abs, { rel: at.rel, preview: o.preview, shown: where(at) });
    // The machine with the absolute path is what an editor tab is keyed by, whichever way it was asked.
    return r.ok ? { ...r, host: ws.host } : r;
  } catch (e) {
    return fail(e);
  }
}

/**
 * One file as the editor gets it: text with its version, or what it is instead (image, binary, too
 * big). The read half of the window, after the path has been allowed — exported for the other caller
 * that decides its own paths (instructions-panel.ts) and must hand the page the same answer.
 * `shown` is how a refusal names the file. Throws for a missing file or a directory.
 */
export async function readForEditor(
  ws: Workspace,
  abs: string,
  o: { rel?: string; preview?: boolean; shown?: string } = {}
): Promise<FilesPanelReadResult> {
  const shown = o.shown ?? abs;
  const st = await ws.stat(abs);
  if (!st.exists) throw new FilesRefusal(`${shown} does not exist`);
  if (st.dir) throw new FilesRefusal(`${shown} is a directory`);
  const base: Omit<FilesPanelFile, 'kind'> = {
    path: abs,
    dir: sep(ws).dirname(abs),
    ...(o.rel !== undefined ? { rel: o.rel } : {}),
    name: sep(ws).basename(abs),
    size: st.size ?? 0,
    mtimeMs: st.mtimeMs ?? 0,
  };
  const image = IMAGE_TYPES[extOf(base.name)];
  if (image) return await readImage(ws, abs, base, image);
  if (base.size > MAX_EDIT_BYTES) {
    return {
      ok: true,
      ...base,
      kind: 'big',
      note: `Too large to edit here (${byteText(base.size)}, over ${byteText(MAX_EDIT_BYTES)}). It can still be read and changed on that machine.`,
    };
  }
  const bytes = await ws.readFile(abs, MAX_EDIT_BYTES);
  return decodeRead(base, bytes, o.preview === true);
}

async function readImage(
  ws: Workspace,
  abs: string,
  base: Omit<FilesPanelFile, 'kind'>,
  mime: string
): Promise<FilesPanelReadResult> {
  if (base.size > MAX_IMAGE_BYTES) {
    return {
      ok: true,
      ...base,
      kind: 'big',
      note: `Too large to preview (${byteText(base.size)}, over ${byteText(MAX_IMAGE_BYTES)}).`,
    };
  }
  const bytes = await ws.readFile(abs, MAX_IMAGE_BYTES);
  return { ok: true, ...base, kind: 'image', dataUrl: `data:${mime};base64,${bytes.toString('base64')}` };
}

/**
 * What a file's bytes are to an editor: text (with the version and the facts a save needs to put
 * it back byte for byte), or the reason it is shown and not edited.
 */
function decodeRead(
  base: Omit<FilesPanelFile, 'kind'>,
  bytes: Buffer,
  preview: boolean
): FilesPanelReadResult {
  // A NUL byte in the first block is the same test `file` uses for "binary", and it is the one
  // that keeps a PNG without an extension from filling an editor with mojibake.
  if (bytes.includes(0)) {
    return { ok: true, ...base, kind: 'binary', note: 'Binary file: shown for its details, not edited.' };
  }
  let text: string;
  try {
    // ignoreBOM: true means "do not treat the BOM specially" — it stays in the string, and so in
    // the bytes written back. Without it a save would silently drop a byte the person never saw.
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { ok: true, ...base, kind: 'binary', note: 'Not valid UTF-8: shown for its details, not edited.' };
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const bom = text.startsWith(BOM);
  // The page puts this back before saving: a textarea hands back LF whatever was in it.
  const { eol, warning } = lineEndings(text);
  // Rendered without the BOM, which is not part of the first line's markdown.
  const html = preview && MARKDOWN.test(base.name) ? renderWebMarkdown(bom ? text.slice(1) : text) : undefined;
  return {
    ok: true,
    ...base,
    kind: 'text',
    text,
    sha256,
    eol,
    ...(warning ? { eolWarning: warning } : {}),
    ...(bom ? { bom: true } : {}),
    ...(html !== undefined ? { html } : {}),
  };
}

/**
 * The line ending a save will write, and whether that is a change to what is there.
 *
 * Uniform LF and uniform CRLF are byte-exact through a save. Anything else — mixed endings, or a
 * file that uses only CR, which the editor cannot even hold (a textarea normalizes every ending to
 * LF) — is normalized to one ending, and `warning` is what makes the page say so above the editor
 * rather than changing the file behind the person's back.
 */
export function lineEndings(text: string): { eol: 'crlf' | 'lf'; warning?: 'mixed' | 'cr' } {
  const { crlf, lf, cr, first } = countEndings(text);
  if (crlf > 0 && lf === 0 && cr === 0) return { eol: 'crlf' };
  if (lf > 0 && crlf === 0 && cr === 0) return { eol: 'lf' };
  // Only CR breaks: nothing an editor can hold. A file with no breaks at all is just LF-shaped.
  if (crlf === 0 && lf === 0) return cr > 0 ? { eol: 'lf', warning: 'cr' } : { eol: 'lf' };
  // Mixed. The ending of the FIRST break wins a tie, which is what a person reading the top of
  // the file sees; with more of one than the other, the majority wins.
  const eol = crlf > lf ? 'crlf' : lf > crlf ? 'lf' : first === 'crlf' ? 'crlf' : 'lf';
  return { eol, warning: 'mixed' };
}

/** How many CRLF, LF and lone-CR breaks a text has, and which kind comes first. */
function countEndings(text: string): { crlf: number; lf: number; cr: number; first?: 'crlf' | 'lf' | 'cr' } {
  const counts: { crlf: number; lf: number; cr: number; first?: 'crlf' | 'lf' | 'cr' } = { crlf: 0, lf: 0, cr: 0 };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '\r' && ch !== '\n') continue;
    const kind = ch === '\n' ? 'lf' : text[i + 1] === '\n' ? 'crlf' : 'cr';
    if (kind === 'crlf') i += 1;
    counts[kind] += 1;
    if (!counts.first) counts.first = kind;
  }
  return counts;
}

async function panelWrite(
  env: PanelEnv,
  target: FilesTarget,
  input: string,
  text: string,
  expect: { mtimeMs?: number; size?: number; sha256?: string; missing?: boolean; force?: boolean }
): Promise<FilesPanelWriteResult> {
  try {
    const { ws, at } = await aim(env, target, input);
    const data = Buffer.from(text, 'utf8');
    if (data.length > MAX_EDIT_BYTES) {
      throw new FilesRefusal(`that is ${byteText(data.length)}; the editor writes at most ${byteText(MAX_EDIT_BYTES)}`);
    }
    const out = await ws.writeFile(at.abs, data, expect);
    const sha256 = createHash('sha256').update(data).digest('hex');
    logWrite(env, ws, 'wrote', at, ` (${data.length} bytes)`);
    return { ok: true, mtimeMs: out.mtimeMs, size: out.size, sha256 };
  } catch (e) {
    if (e instanceof WorkspaceConflictError) {
      const conflict: FilesPanelConflict = {
        ok: false,
        conflict: true,
        exists: e.exists,
        ...(e.size !== undefined ? { size: e.size } : {}),
        ...(e.mtimeMs !== undefined ? { mtimeMs: e.mtimeMs } : {}),
        error: e.exists ? 'The file changed since it was opened.' : 'The file is gone.',
      };
      return conflict;
    }
    return fail(e);
  }
}

async function panelCreate(
  env: PanelEnv,
  target: FilesTarget,
  input: string,
  dir: boolean
): Promise<FilesPanelCreateResult> {
  try {
    const { ws, at } = await aim(env, target, input);
    if (dir) {
      const exists = await ws.stat(at.abs);
      if (exists.exists) throw new FilesRefusal(`${where(at)} already exists`);
      await ws.mkdirp(at.abs);
    } else {
      await ws.writeFile(at.abs, new Uint8Array(0), { missing: true });
    }
    logWrite(env, ws, dir ? 'created directory' : 'created', at);
    return { ok: true, path: at.abs, dir };
  } catch (e) {
    if (e instanceof WorkspaceConflictError) return { ok: false, error: `${input} already exists` };
    return fail(e);
  }
}

async function panelRename(
  env: PanelEnv,
  target: FilesTarget,
  fromInput: string,
  toInput: string
): Promise<FilesPanelRenameResult> {
  try {
    const { reach, ws, at: from } = await aim(env, target, fromInput);
    const to = locate(reach, toInput);
    // Any root, not only the outermost: a topic's directory inside its agent's stays where it is.
    if (isRoot(reach, from.abs)) throw new FilesRefusal('a root itself cannot be moved');
    if (from.root !== to.root) throw new FilesRefusal('a file cannot be moved between two different roots');
    await ws.rename(from.abs, to.abs, from.root);
    logWrite(env, ws, 'renamed', from, ` to ${to.abs}`);
    return { ok: true, path: to.abs };
  } catch (e) {
    return fail(e);
  }
}

async function panelRemove(env: PanelEnv, target: FilesTarget, input: string): Promise<FilesPanelRemoveResult> {
  try {
    const { reach, ws, at } = await aim(env, target, input);
    if (isRoot(reach, at.abs)) throw new FilesRefusal('a root itself cannot be deleted');
    const r = await ws.remove(at.abs, at.root);
    // A directory that still holds something is the one refusal a person can act on. Both machines
    // report it as a flag — recognised by errno, never by the message — and the sentence is written
    // here once.
    if (r.notEmpty) return { ok: false, notEmpty: true, error: 'That folder is not empty. Delete its contents first.' };
    // Both machines answer the same for a file that was already gone, and both say which it was:
    // "deleted" when something went, "was already gone" when nothing did.
    logWrite(env, ws, r.removed ? 'deleted' : 'found already gone', at);
    return { ok: true, removed: r.removed };
  } catch (e) {
    return fail(e);
  }
}

function uploadLimit(env: PanelEnv, ws: Workspace | undefined): number {
  return Math.min(env.maxTransferBytes, ws?.maxWriteBytes ?? Infinity);
}

async function panelUpload(
  env: PanelEnv,
  target: FilesTarget,
  input: string,
  data: Uint8Array,
  o: { overwrite?: boolean }
): Promise<FilesPanelUploadResult> {
  try {
    const { ws, at } = await aim(env, target, input);
    const limit = uploadLimit(env, ws);
    if (data.length > limit) {
      throw new FilesRefusal(`that is ${byteText(data.length)}; an upload to ${ws.host} takes at most ${byteText(limit)}`);
    }
    const out = await ws.writeFile(at.abs, data, o.overwrite ? { force: true } : { missing: true });
    logWrite(env, ws, 'uploaded', at, ` (${data.length} bytes${o.overwrite ? ', overwriting' : ''})`);
    return { ok: true, path: at.abs, size: out.size };
  } catch (e) {
    if (!(e instanceof WorkspaceConflictError)) return fail(e);
    return {
      ok: false,
      conflict: true,
      exists: e.exists,
      ...(e.size !== undefined ? { size: e.size } : {}),
      ...(e.mtimeMs !== undefined ? { mtimeMs: e.mtimeMs } : {}),
      error: `${input} already exists`,
    };
  }
}

async function panelDownload(env: PanelEnv, target: FilesTarget, input: string): Promise<FilesPanelDownloadResult> {
  try {
    const { ws, at } = await aim(env, target, input);
    const st = await ws.stat(at.abs);
    if (!st.exists) throw new FilesRefusal(`${where(at)} does not exist`);
    if (st.dir) throw new FilesRefusal(`${where(at)} is a directory`);
    const size = st.size ?? 0;
    if (size > env.maxTransferBytes) {
      throw new FilesRefusal(`${where(at)} is ${byteText(size)}; a download is at most ${byteText(env.maxTransferBytes)}`);
    }
    const name = sep(ws).basename(at.abs);
    return { ok: true, name, size, body: exactly(ws.readPieces(at.abs, size), size, name) };
  } catch (e) {
    return fail(e);
  }
}

/** `pieces`, or an error at the end when they add up to less than was promised. */
async function* exactly(pieces: AsyncIterable<Uint8Array>, size: number, name: string): AsyncGenerator<Uint8Array> {
  let sent = 0;
  for await (const piece of pieces) {
    sent += piece.length;
    yield piece;
  }
  if (sent !== size) throw new Error(`${name} changed while it was being sent (${sent} of ${size} bytes)`);
}

async function panelSearch(
  env: PanelEnv,
  target: FilesTarget,
  query: string,
  under?: string
): Promise<FilesPanelSearchResult | { ok: false; error: string }> {
  try {
    const q = query.trim();
    if (!q) throw new FilesRefusal('a search needs a word to look for');
    if (q.length > 200) throw new FilesRefusal('that search is too long');
    const reach = await env.reach.of(target);
    if (under === undefined && reach.cwd === undefined) {
      throw new FilesRefusal('a search on a machine needs the directory to search under');
    }
    const at = locate(reach, under ?? '');
    const { hits, truncated } = await searchIn(reach.ws, at.abs, q);
    return { ok: true, hits, truncated };
  } catch (e) {
    return fail(e);
  }
}

// ── search ───────────────────────────────────────────────────────────────────────────────────

/**
 * Filename matches under `root`, by whatever the machine can do cheapest.
 *
 * Inside a git repository, `git ls-files -co --exclude-standard` run IN `root`: tracked and
 * untracked files that git does not ignore, under that directory only, named relative to it —
 * exactly the set a person means by "the files here", in one process instead of a walk. Outside one
 * that fails, and the directory is walked, bounded on every axis: depth, directories, entries and
 * hits. The walk skips the trees nobody means (`node_modules`, build output, VCS metadata) rather
 * than enumerating them and filtering afterwards.
 */
async function searchIn(ws: Workspace, root: string, query: string): Promise<{ hits: FilesPanelHit[]; truncated: boolean }> {
  return (await searchGit(ws, root, query)) ?? searchWalk(ws, root, query);
}

/** `git ls-files`, or undefined when git did not answer (not a repository, no git, unreadable). */
async function searchGit(
  ws: Workspace,
  root: string,
  query: string
): Promise<{ hits: FilesPanelHit[]; truncated: boolean } | undefined> {
  const P = sep(ws);
  // `-z`: a file name may contain a newline, and splitting on those would invent two files.
  const ls = await ws.run(['git', '-C', root, 'ls-files', '-co', '--exclude-standard', '-z'], { maxBytes: 8 << 20 });
  if (ls.code !== 0 || ls.spawnError) return undefined;
  const needle = query.toLowerCase();
  const matched = ls.output
    .toString('utf8')
    .split('\0')
    .filter((rel) => rel && rel.toLowerCase().includes(needle))
    .map((rel) => P.normalize(P.join(root, rel)))
    .filter((abs) => inside(abs, root, P));
  const hits: FilesPanelHit[] = matched.slice(0, SEARCH_MAX).map((abs) => {
    const rel = relTo(abs, root, P);
    return { path: abs, ...(rel !== undefined ? { rel } : {}), name: P.basename(abs), dir: false };
  });
  return { hits, truncated: matched.length > SEARCH_MAX || ls.truncated };
}

/** A bounded depth-first walk, for a directory that is not a repository. */
async function searchWalk(
  ws: Workspace,
  root: string,
  query: string
): Promise<{ hits: FilesPanelHit[]; truncated: boolean }> {
  const P = sep(ws);
  const needle = query.toLowerCase();
  const hits: FilesPanelHit[] = [];
  let dirs = 0;
  let seen = 0;
  const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  while (stack.length > 0) {
    const { dir, depth } = stack.pop() as { dir: string; depth: number };
    if (++dirs > WALK_MAX_DIRS) return { hits, truncated: true };
    let entries: Array<{ name: string; dir: boolean }>;
    try {
      entries = await ws.listDir(dir);
    } catch {
      continue; // unreadable directory: not a reason to fail the whole search
    }
    for (const e of entries) {
      if (++seen > WALK_MAX_ENTRIES) return { hits, truncated: true };
      const abs = P.join(dir, e.name);
      // The walk starts at the searched directory, so every hit is under it; rel is what the page
      // shows in place of an absolute path that would be noise on every row.
      const rel = relTo(abs, root, P);
      if (e.name.toLowerCase().includes(needle)) {
        if (hits.length >= SEARCH_MAX) return { hits, truncated: true };
        hits.push({ path: abs, name: e.name, dir: e.dir, ...(rel !== undefined ? { rel } : {}) });
      }
      if (e.dir && !WALK_SKIP.has(e.name) && !e.name.startsWith('.') && depth < WALK_MAX_DEPTH) {
        stack.push({ dir: abs, depth: depth + 1 });
      }
    }
  }
  return { hits, truncated: false };
}

// ── small helpers ───────────────────────────────────────────────────────────────────────────

function extOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase();
}

function byteText(n: number): string {
  return n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
