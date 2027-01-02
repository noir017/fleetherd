import path from 'node:path';

const CWD_KEYS = new Set(['cwd', 'workdir', 'working_dir', 'workingdirectory']);

const PATH_KEYS = new Set([
  'file_path',
  'filepath',
  'path',
  'paths',
  'target_file',
  'targetfile',
  'absolutepath',
  'absolute_path',
  'directorypath',
  'directory_path',
  'searchpath',
  'search_path',
  'dir',
  'directory',
  'root',
  'file',
  'files',
  'source',
  'destination',
  'old_path',
  'new_path',
  'rename_to',
  ...CWD_KEYS,
]);

const COMMAND_KEYS = new Set(['command', 'cmd', 'commandline', 'command_line', 'script']);

const MAX_PATHS_PER_CALL = 24;
const SKIP_ABS_PREFIXES = ['/dev/', '/proc/', '/sys/'];
const URL_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const SED_RE = /^[sy]\/.*\/.*\/[a-zA-Z]*$/;
const NUMERIC_SLASH_RE = /^\d+(?:\/\d+)+$/;

/**
 * Extract candidate filesystem paths from a unified tool event's structured `input` (file path
 * fields, `cwd`, and absolute / `~` / cwd-relative paths inside command text).
 *
 * Pure and harness-agnostic: does not branch by harness or touch the filesystem.
 */
export function extractToolPaths(input: unknown, baseCwd: string, home: string): string[] {
  if (!isPlainObject(input)) return [];

  const objects: Array<Record<string, unknown>> = [input];
  if (isPlainObject(input.args)) objects.push(input.args);

  // Resolve a tool-local cwd first so relative paths in the same call resolve against it.
  let effectiveCwd = normalizePath(baseCwd, baseCwd, home) ?? baseCwd;
  for (const obj of objects) {
    for (const [k, v] of Object.entries(obj)) {
      if (CWD_KEYS.has(k.toLowerCase()) && typeof v === 'string') {
        const resolved = normalizePath(v.trim(), effectiveCwd, home);
        if (resolved) effectiveCwd = resolved;
      }
    }
  }

  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string): void => {
    if (out.length >= MAX_PATHS_PER_CALL) return;
    const resolved = normalizePath(raw, effectiveCwd, home);
    if (!resolved || seen.has(resolved)) return;
    seen.add(resolved);
    out.push(resolved);
  };

  for (const obj of objects) {
    for (const [k, v] of Object.entries(obj)) {
      const lk = k.toLowerCase();
      if (PATH_KEYS.has(lk)) {
        collectStructuredPaths(v, add);
      } else if (COMMAND_KEYS.has(lk)) {
        if (typeof v === 'string') collectCommandPaths(v, add);
        else if (Array.isArray(v)) collectCommandTokens(v.filter((x): x is string => typeof x === 'string'), add);
      } else if (lk === 'args' && Array.isArray(v)) {
        collectCommandTokens(v.filter((x): x is string => typeof x === 'string'), add);
      }
    }
  }

  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function collectStructuredPaths(value: unknown, add: (raw: string) => void): void {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed && !looksNonPath(trimmed)) add(trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') {
        const trimmed = item.trim();
        if (trimmed && !looksNonPath(trimmed)) add(trimmed);
      } else if (isPlainObject(item)) {
        for (const [k, v] of Object.entries(item)) {
          if (PATH_KEYS.has(k.toLowerCase()) && typeof v === 'string') {
            const trimmed = v.trim();
            if (trimmed && !looksNonPath(trimmed)) add(trimmed);
          }
        }
      }
    }
  }
}

function collectCommandPaths(command: string, add: (raw: string) => void): void {
  const tokens = tokenizeShell(command);
  collectCommandTokens(tokens, add);
}

function collectCommandTokens(tokens: readonly string[], add: (raw: string) => void): void {
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (!tok || isShellSeparator(tok)) continue;

    if (isDirArgCommand(tok)) {
      i += takeNextDirArg(tokens[i + 1], add);
      continue;
    }
    if (tok.startsWith('-C') && tok.length > 2) {
      addIfPath(tok.slice(2), add);
      continue;
    }
    if (tok === 'worktree' && tokens[i + 1] === 'add') {
      extractWorktreeAddPath(tokens, i + 2, add);
      continue;
    }
    extractTokenPath(tok, add);
  }
}

function isDirArgCommand(tok: string): boolean {
  return tok === 'cd' || tok === 'pushd' || tok === '-C';
}

function takeNextDirArg(next: string | undefined, add: (raw: string) => void): number {
  if (!next || isShellSeparator(next) || next.startsWith('-') || looksNonPath(next)) return 0;
  add(next);
  return 1;
}

function addIfPath(raw: string, add: (raw: string) => void): void {
  if (!looksNonPath(raw)) add(raw);
}

function extractWorktreeAddPath(tokens: readonly string[], start: number, add: (raw: string) => void): void {
  let j = start;
  while (j < tokens.length) {
    const arg = tokens[j]!;
    if (isShellSeparator(arg)) return;
    if (arg === '-b' || arg === '-B' || arg === '--reason') {
      j += 2;
      continue;
    }
    if (arg.startsWith('-')) {
      j += 1;
      continue;
    }
    addIfPath(arg, add);
    return;
  }
}

function extractTokenPath(tok: string, add: (raw: string) => void): void {
  const eq = tok.indexOf('=');
  if (eq > 0 && eq < tok.length - 1) {
    const rhs = stripQuotes(tok.slice(eq + 1));
    if (looksLikeCommandPath(rhs)) add(rhs);
    return;
  }
  if (looksLikeCommandPath(tok)) add(tok);
}

const SHELL_SEPARATORS = new Set([';', '|', '&', '(', ')', '>', '<', '`']);

function tokenizeShell(text: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  const flush = (): void => {
    if (!cur) return;
    tokens.push(cur);
    cur = '';
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < text.length) {
        cur += text[++i]!;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < text.length) {
      cur += text[++i]!;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      flush();
    } else if (SHELL_SEPARATORS.has(ch)) {
      flush();
      tokens.push(ch);
    } else {
      cur += ch;
    }
  }
  flush();
  return tokens;
}

function isShellSeparator(tok: string): boolean {
  return SHELL_SEPARATORS.has(tok);
}

function stripQuotes(s: string): string {
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function looksNonPath(s: string): boolean {
  if (!s || s.includes('\0') || s.includes('\n')) return true;
  if (URL_RE.test(s)) return true;
  if (s.startsWith('git@')) return true;
  if (SED_RE.test(s)) return true;
  if (NUMERIC_SLASH_RE.test(s)) return true;
  return false;
}

function looksLikeCommandPath(tok: string): boolean {
  if (looksNonPath(tok)) return false;
  if (tok.startsWith('-')) return false;
  if (tok.startsWith('/') && tok.length > 1) return true;
  if (tok === '~' || tok.startsWith('~/')) return true;
  if (tok.includes('/')) {
    // Reject obvious non-path tokens containing slashes (e.g. `origin/main`? No, could be relative dir,
    // git rev-parse will simply reject non-existent paths cheaply via stat).
    // Reject tokens starting with glob wildcards or shell expansions.
    if (tok.startsWith('*') || tok.startsWith('$') || tok.startsWith('?')) return false;
    return true;
  }
  return false;
}

function stripGlobSuffix(p: string): string {
  const globIdx = p.search(/[*?[\]]/);
  if (globIdx < 0) return p;
  const prefix = p.slice(0, globIdx);
  const slash = prefix.lastIndexOf('/');
  return slash >= 0 ? prefix.slice(0, slash) || '/' : '';
}

function normalizePath(raw: string, baseCwd: string, home: string): string | undefined {
  const cleaned = stripGlobSuffix(raw.trim());
  if (!cleaned || looksNonPath(cleaned)) return undefined;

  let expanded = cleaned;
  if (expanded === '~') {
    expanded = home;
  } else if (expanded.startsWith('~/')) {
    expanded = path.posix.join(home, expanded.slice(2));
  }

  const abs = expanded.startsWith('/') ? path.posix.normalize(expanded) : path.posix.resolve(baseCwd, expanded);
  if (abs === '/') return undefined;
  for (const prefix of SKIP_ABS_PREFIXES) {
    if (abs.startsWith(prefix)) return undefined;
  }
  return abs;
}
