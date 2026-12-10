import type { PluginContext, TopicInfo } from '../../plugins/api.js';
import { createApiClient, type ApiClient } from '../../services/api.js';
import { readBootConfig } from '../../services/boot.js';
import type { FileEditorInput, FilesHttpResult, FilesPluginDeps, FilesSelector } from './types.js';

/** The gateway's own machine, as the daemon names it. */
export const LOCAL_HOST = 'local';

export interface FilesHttpClient {
  get(route: string, params: Record<string, string | undefined>): Promise<FilesHttpResult>;
  post(route: string, body: Record<string, unknown>): Promise<FilesHttpResult>;
}

function flag(value: boolean | (() => boolean) | undefined): boolean | undefined {
  if (typeof value === 'function') return Boolean(value());
  return value;
}

export function isFilesFeatureEnabled(deps: FilesPluginDeps): boolean {
  return flag(deps.filesEnabled) === true;
}

export function isTerminalEnabled(deps: FilesPluginDeps): boolean {
  const own = flag(deps.terminalEnabled);
  if (own !== undefined) return own;
  const doc = deps.doc ?? (typeof document !== 'undefined' ? document : undefined);
  return doc ? readBootConfig(doc).terminal : false;
}

export function resolveFilesApi(deps: FilesPluginDeps): Pick<ApiClient, 'get' | 'post'> {
  if (deps.api) return deps.api;
  if (deps.fetchFn) return createApiClient({ fetchFn: deps.fetchFn });
  return createApiClient();
}

export function createFilesHttpClient(api: Pick<ApiClient, 'get' | 'post'>): FilesHttpClient {
  return {
    async get(route, params): Promise<FilesHttpResult> {
      const qs: string[] = [];
      for (const [k, v] of Object.entries(params)) {
        if (v === undefined || (v === '' && k !== 'path')) continue;
        qs.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
      }
      const path = `/api/files/${route}${qs.length > 0 ? `?${qs.join('&')}` : ''}`;
      const res = await api.get(path, { cache: 'no-store' });
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      return { ok: res.ok && body.ok !== false, status: res.status, body };
    },
    async post(route, body): Promise<FilesHttpResult> {
      const res = await api.post(`/api/files/${route}`, body, 1);
      const parsed = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      return { ok: res.ok && parsed.ok !== false, status: res.status, body: parsed };
    },
  };
}

/** The query/body field that names the target: exactly one of `topic` or `host`. */
export function selectorParams(sel: FilesSelector): { topic: string } | { host: string } {
  return 'topic' in sel ? { topic: sel.topic } : { host: sel.host };
}

export function fileErrorMessage(ctx: PluginContext, res: { status: number }, body?: Record<string, unknown>): string {
  if (body && typeof body.error === 'string' && body.error) return body.error;
  return res.status === 404
    ? ctx.i18n.t('files.notEnabled')
    : ctx.i18n.t('files.requestFailed', { status: res.status });
}

export function sepOf(root: string): '/' | '\\' {
  return root && root.includes('\\') && !root.includes('/') ? '\\' : '/';
}

export function joinPath(dir: string, name: string, sep: '/' | '\\'): string {
  if (!dir) return name;
  const last = dir.charAt(dir.length - 1);
  return dir + (last === '/' || last === '\\' ? '' : sep) + name;
}

export function dirOf(filePath: string): string {
  const at = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  if (at < 0) return '';
  if (at === 0) return filePath.charAt(0);
  if (at === 2 && /^[A-Za-z]:$/.test(filePath.slice(0, 2))) return filePath.slice(0, 3);
  return filePath.slice(0, at);
}

export function baseName(filePath: string): string {
  const trimmed = filePath.length > 1 ? filePath.replace(/[\\/]+$/, '') : filePath;
  const at = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  return at < 0 ? trimmed : trimmed.slice(at + 1);
}

export function normalizePathSlashes(rawPath: string): string {
  const unified = rawPath.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (unified.length > 1 && unified.endsWith('/') && !/^[A-Za-z]:\/$/.test(unified)) {
    return unified.slice(0, -1);
  }
  return unified;
}

/** Absolute on its machine: `/…`, `C:\…`. `~` is not — only the machine can expand it. */
export function isAbsolutePath(p: string): boolean {
  return p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(p);
}

/** `target` is `dir` or below it. Decided on the written path; the daemon decides reach. */
export function isInsideDir(dir: string, target: string): boolean {
  if (!dir || !target) return false;
  const d = normalizePathSlashes(dir);
  const t = normalizePathSlashes(target);
  if (t === d) return true;
  return t.startsWith(d.endsWith('/') ? d : `${d}/`);
}

export function samePath(a: string, b: string): boolean {
  return normalizePathSlashes(a) === normalizePathSlashes(b);
}

export function relativePath(root: string, targetPath: string): string {
  if (!root || !targetPath) return '';
  const normRoot = normalizePathSlashes(root);
  const normTarget = normalizePathSlashes(targetPath);
  if (normTarget === normRoot) return '';
  const prefix = normRoot.endsWith('/') ? normRoot : `${normRoot}/`;
  if (normTarget.startsWith(prefix)) {
    return normTarget.slice(prefix.length);
  }
  return '';
}

export function ancestorDirs(root: string, targetPath: string, sep: '/' | '\\'): string[] {
  const rel = relativePath(root, targetPath);
  if (!rel) return [];
  const segments = rel.split('/').filter(Boolean);
  if (segments.length <= 1) return [];
  const dirs: string[] = [];
  let current = root;
  for (let i = 0; i < segments.length - 1; i++) {
    current = joinPath(current, segments[i]!, sep);
    dirs.push(current);
  }
  return dirs;
}

export interface PathCrumb {
  readonly name: string;
  readonly path: string;
}

/** `/home/me/app` → `/`, `/home`, `/home/me`, `/home/me/app`; `C:\x` and `~/x` likewise. */
export function pathCrumbs(path: string): PathCrumb[] {
  if (!path) return [];
  const sep = sepOf(path);
  let root = '';
  let rest = path;
  const drive = /^[A-Za-z]:[\\/]?/.exec(path);
  if (drive) {
    root = `${path.slice(0, 2)}${sep}`;
    rest = path.slice(drive[0].length);
  } else if (path.startsWith('/') || path.startsWith('\\')) {
    root = sep;
    rest = path.slice(1);
  } else if (path === '~' || path.startsWith('~/') || path.startsWith('~\\')) {
    root = '~';
    rest = path.slice(2);
  }
  const out: PathCrumb[] = root ? [{ name: root, path: root }] : [];
  let current = root;
  for (const seg of rest.split(/[\\/]+/).filter(Boolean)) {
    current = joinPath(current, seg, sep);
    out.push({ name: seg, path: current });
  }
  return out;
}

export function fileTabKey(host: string, path: string): string {
  return `${host}\0${normalizePathSlashes(path)}`;
}

/** A tab's key before the daemon has said where a topic-relative path lives. */
export function topicTabKey(topicId: string, path: string): string {
  return `topic:${topicId}\0${normalizePathSlashes(path)}`;
}

export function keyOfInput(input: FileEditorInput): string {
  if (input.host) return fileTabKey(input.host, input.path);
  return topicTabKey(input.topicId ?? '', input.path);
}

/**
 * A topic-only input made into a machine + absolute path from the topic list. `null`: the topic
 * is gone. `undefined`: the topic list does not say (no working directory), so the daemon must.
 */
export function resolveTopicInput(
  input: FileEditorInput,
  topics: readonly TopicInfo[],
): FileEditorInput | null | undefined {
  if (input.host) return input;
  if (!input.topicId) return undefined;
  const topic = topics.find((t) => t.id === input.topicId);
  if (!topic) return null;
  const dir = topic.dir;
  if (!dir?.path || (!isAbsolutePath(input.path) && !isAbsolutePath(dir.path))) return undefined;
  const path = isAbsolutePath(input.path) ? input.path : joinPath(dir.path, input.path, sepOf(dir.path));
  return {
    host: dir.host || LOCAL_HOST,
    path,
    topicId: input.topicId,
    name: input.name ?? baseName(path),
  };
}

export function isValidSegment(name: string): boolean {
  return Boolean(name) && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\\');
}

export function toEditorDoc(raw: unknown): string {
  return String(raw || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function fromEditorDoc(doc: string, eol: 'crlf' | 'lf'): string {
  const lf = String(doc || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return eol === 'crlf' ? lf.replace(/\n/g, '\r\n') : lf;
}

export function eolWarningText(ctx: PluginContext, warning: unknown, eol: 'crlf' | 'lf'): string {
  if (warning === 'cr') return ctx.i18n.t('files.eolCr');
  if (warning === 'mixed') return ctx.i18n.t('files.eolMixed', { eol: eol === 'crlf' ? 'CRLF' : 'LF' });
  return '';
}

export function isFileEditorInput(value: unknown): value is FileEditorInput {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.path !== 'string' || obj.path.length === 0) return false;
  const host = typeof obj.host === 'string' && obj.host.length > 0;
  const topic = typeof obj.topicId === 'string' && obj.topicId.length > 0;
  return host || topic;
}

export function fileEditorTitle(input: unknown, fallbackTitle: string): string {
  if (!isFileEditorInput(input)) return fallbackTitle;
  return input.name || baseName(input.path) || input.path;
}

export function isMarkdownFilename(name: string): boolean {
  return /\.(md|markdown)$/i.test(name);
}

export async function copyToClipboard(deps: FilesPluginDeps, text: string): Promise<boolean> {
  if (deps.copyText) return deps.copyText(text);
  const nav = (deps.doc?.defaultView ?? (typeof window !== 'undefined' ? window : undefined))?.navigator;
  if (!nav?.clipboard?.writeText) return false;
  try {
    await nav.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
