/**
 * Pure schema types, argument parser, help formatter, and param-doc generator for
 * plugin-declared standalone CLI commands (`contributes.cli`).
 *
 * Lives in `ipc/` so both `commands/` (CLI execution) and `daemon/` (manifest validation,
 * plugin-actions rendering, CLI shim sync) share a single source of truth without violating
 * layering rules.
 */

export const PLUGIN_CLI_NAME_RE = /^[a-z][a-z0-9-]{0,63}$/;
export const PLUGIN_CLI_ARG_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
export const PLUGIN_CLI_SHORT_RE = /^[a-zA-Z]$/;

export const RESERVED_PLUGIN_CLI_OPTION_NAMES: ReadonlySet<string> = new Set(['help', 'json']);
export const RESERVED_PLUGIN_CLI_SHORTS: ReadonlySet<string> = new Set(['h']);

export const PLUGIN_CLI_ARG_TYPES = ['string', 'number', 'integer', 'boolean', 'json'] as const;
export type PluginCliArgType = (typeof PLUGIN_CLI_ARG_TYPES)[number];

export const PLUGIN_CLI_OPTION_TYPES = [
  'string',
  'number',
  'integer',
  'boolean',
  'string[]',
  'number[]',
  'integer[]',
  'json',
] as const;
export type PluginCliOptionType = (typeof PLUGIN_CLI_OPTION_TYPES)[number];

export type PluginCliEnumValue = string | number | boolean;

export interface PluginCliArgSpec {
  readonly name: string;
  /** Target key in the action params object; defaults to `name`. */
  readonly param?: string;
  readonly type?: PluginCliArgType;
  /** Defaults to `true` for positional arguments. */
  readonly required?: boolean;
  readonly description?: string;
  readonly enum?: readonly PluginCliEnumValue[];
}

export interface PluginCliOptionSpec {
  /** Long flag name without leading `--` (e.g. `now`, `max-retries`). */
  readonly name: string;
  /** Single-letter short flag without leading `-` (e.g. `n`). */
  readonly short?: string;
  /** Target key in the action params object; defaults to `name`. */
  readonly param?: string;
  readonly type?: PluginCliOptionType;
  /** Defaults to `false` for options. */
  readonly required?: boolean;
  readonly description?: string;
  readonly enum?: readonly PluginCliEnumValue[];
}

export interface PluginCliSubcommandSpec {
  readonly name: string;
  readonly action: string;
  readonly description?: string;
  readonly args?: readonly PluginCliArgSpec[];
  readonly options?: readonly PluginCliOptionSpec[];
}

export interface PluginCliSpec {
  readonly name: string;
  readonly description?: string;
  readonly subcommands: readonly PluginCliSubcommandSpec[];
}

export type PluginCliParseResult =
  | { readonly kind: 'help'; readonly text: string }
  | { readonly kind: 'error'; readonly message: string }
  | {
      readonly kind: 'call';
      readonly subcommand: string;
      readonly action: string;
      readonly params: Record<string, unknown>;
      readonly inlineJson?: Record<string, unknown>;
      readonly readJsonFromStdin: boolean;
    };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseScalarValue(
  raw: string,
  type: 'string' | 'number' | 'integer' | 'boolean' | 'json',
  label: string
): { ok: true; value: unknown } | { ok: false; error: string } {
  switch (type) {
    case 'string':
      return { ok: true, value: raw };
    case 'number': {
      const trimmed = raw.trim();
      if (!trimmed) return { ok: false, error: `${label} expects a number, got empty string` };
      const n = Number(trimmed);
      if (!Number.isFinite(n)) return { ok: false, error: `${label} expects a number, got "${raw}"` };
      return { ok: true, value: n };
    }
    case 'integer': {
      const trimmed = raw.trim();
      if (!/^-?\d+$/.test(trimmed)) return { ok: false, error: `${label} expects an integer, got "${raw}"` };
      const n = Number(trimmed);
      if (!Number.isSafeInteger(n)) return { ok: false, error: `${label} integer out of safe range: "${raw}"` };
      return { ok: true, value: n };
    }
    case 'boolean': {
      const lower = raw.trim().toLowerCase();
      if (lower === 'true' || lower === '1') return { ok: true, value: true };
      if (lower === 'false' || lower === '0') return { ok: true, value: false };
      return { ok: false, error: `${label} expects a boolean (true/false), got "${raw}"` };
    }
    case 'json': {
      try {
        return { ok: true, value: JSON.parse(raw) };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return { ok: false, error: `${label} expects valid JSON: ${msg}` };
      }
    }
  }
}

function checkEnum(
  value: unknown,
  allowed: readonly PluginCliEnumValue[] | undefined,
  label: string
): string | undefined {
  if (!allowed || allowed.length === 0) return undefined;
  if (!allowed.includes(value as PluginCliEnumValue)) {
    return `${label} must be one of: ${allowed.map((v) => String(v)).join(', ')} (got "${String(value)}")`;
  }
  return undefined;
}

function isArrayOptionType(type: PluginCliOptionType): type is 'string[]' | 'number[]' | 'integer[]' {
  return type === 'string[]' || type === 'number[]' || type === 'integer[]';
}

function arrayElementType(type: 'string[]' | 'number[]' | 'integer[]'): 'string' | 'number' | 'integer' {
  if (type === 'string[]') return 'string';
  if (type === 'number[]') return 'number';
  return 'integer';
}

function formatSubcommandUsageLine(cmdName: string, sub: PluginCliSubcommandSpec): string {
  const parts: string[] = [cmdName, sub.name];
  for (const arg of sub.args ?? []) {
    const req = arg.required !== false;
    parts.push(req ? `<${arg.name}>` : `[${arg.name}]`);
  }
  parts.push('[options]');
  return parts.join(' ');
}

/** Render `<command> --help` listing all subcommands. */
export function formatPluginCliHelp(cli: PluginCliSpec): string {
  const lines: string[] = [];
  lines.push(`Usage: ${cli.name} <subcommand> [args...] [options]`);
  if (cli.description) {
    lines.push('');
    lines.push(cli.description);
  }
  lines.push('');
  lines.push('Subcommands:');
  const entries = cli.subcommands.map((sub) => {
    const sigParts = [sub.name];
    for (const arg of sub.args ?? []) {
      sigParts.push(arg.required !== false ? `<${arg.name}>` : `[${arg.name}]`);
    }
    if ((sub.options?.length ?? 0) > 0) sigParts.push('[options]');
    return { sig: sigParts.join(' '), desc: sub.description ?? '' };
  });
  const pad = Math.min(40, Math.max(12, ...entries.map((e) => e.sig.length)) + 2);
  for (const e of entries) {
    lines.push(e.desc ? `  ${e.sig.padEnd(pad)}${e.desc}` : `  ${e.sig}`);
  }
  lines.push('');
  lines.push(`Run \`${cli.name} <subcommand> --help\` for subcommand arguments and options.`);
  return lines.join('\n');
}

/** Render `<command> <subcommand> --help` listing positional arguments and options. */
export function formatPluginCliSubcommandHelp(cli: PluginCliSpec, sub: PluginCliSubcommandSpec): string {
  const lines: string[] = [];
  lines.push(`Usage: ${formatSubcommandUsageLine(cli.name, sub)}`);
  if (sub.description) {
    lines.push('');
    lines.push(sub.description);
  }

  const args = sub.args ?? [];
  if (args.length > 0) {
    lines.push('');
    lines.push('Arguments:');
    const rows = args.map((a) => {
      const type = a.type ?? 'string';
      const req = a.required !== false ? 'required' : 'optional';
      const enumPart = a.enum?.length ? `, ${a.enum.map(String).join('|')}` : '';
      const sig = `${a.name} (${type}, ${req}${enumPart})`;
      return { sig, desc: a.description ?? '' };
    });
    const pad = Math.min(44, Math.max(12, ...rows.map((r) => r.sig.length)) + 2);
    for (const r of rows) {
      lines.push(r.desc ? `  ${r.sig.padEnd(pad)}${r.desc}` : `  ${r.sig}`);
    }
  }

  lines.push('');
  lines.push('Options:');
  const optRows: Array<{ sig: string; desc: string }> = [];
  for (const o of sub.options ?? []) {
    const type = o.type ?? 'string';
    const flag = o.short ? `-${o.short}, --${o.name}` : `--${o.name}`;
    const valueHint = type === 'boolean' ? '' : ` <${type}>`;
    const meta: string[] = [];
    if (o.required) meta.push('required');
    if (o.enum?.length) meta.push(o.enum.map(String).join('|'));
    const suffix = meta.length > 0 ? ` (${meta.join(', ')})` : '';
    optRows.push({ sig: `${flag}${valueHint}`, desc: `${o.description ?? ''}${suffix}`.trim() });
  }
  optRows.push({
    sig: '--json <json|->',
    desc: 'JSON object of params (or `-` to read from stdin; explicit flags override)',
  });
  optRows.push({ sig: '-h, --help', desc: 'Show help' });

  const optPad = Math.min(44, Math.max(12, ...optRows.map((r) => r.sig.length)) + 2);
  for (const r of optRows) {
    lines.push(r.desc ? `  ${r.sig.padEnd(optPad)}${r.desc}` : `  ${r.sig}`);
  }
  return lines.join('\n');
}

/**
 * Generate a concise JSON parameter summary from a CLI subcommand declaration, so `plugin-actions`
 * derives its param docs from `contributes.cli` without duplicating them in `sessionActions`.
 */
export function formatPluginCliActionParams(sub: PluginCliSubcommandSpec): string {
  const fields: string[] = [];
  for (const a of sub.args ?? []) {
    const key = a.param ?? a.name;
    const req = a.required !== false;
    const type = a.enum?.length ? a.enum.map((v) => JSON.stringify(v)).join(' | ') : (a.type ?? 'string');
    fields.push(`${key}${req ? '' : '?'}: ${type}`);
  }
  for (const o of sub.options ?? []) {
    const key = o.param ?? o.name;
    const req = o.required === true;
    const type = o.enum?.length
      ? `${o.enum.map((v) => JSON.stringify(v)).join(' | ')}${isArrayOptionType(o.type ?? 'string') ? '[]' : ''}`
      : (o.type ?? 'string');
    fields.push(`${key}${req ? '' : '?'}: ${type}`);
  }
  return fields.length > 0 ? `{ ${fields.join(', ')} }` : '{}';
}

/** Format a compact CLI usage string for `plugin-actions` output (e.g. `demo pause <iteration> [--now]`). */
export function formatPluginCliActionUsage(cmdName: string, sub: PluginCliSubcommandSpec): string {
  const parts: string[] = [cmdName, sub.name];
  for (const a of sub.args ?? []) {
    parts.push(a.required !== false ? `<${a.name}>` : `[${a.name}]`);
  }
  for (const o of sub.options ?? []) {
    const type = o.type ?? 'string';
    const flag = type === 'boolean' ? `--${o.name}` : `--${o.name} <${type}>`;
    parts.push(o.required ? flag : `[${flag}]`);
  }
  return parts.join(' ');
}

interface ParseState {
  readonly cli: PluginCliSpec;
  readonly sub: PluginCliSubcommandSpec;
  readonly byLong: ReadonlyMap<string, PluginCliOptionSpec>;
  readonly byShort: ReadonlyMap<string, PluginCliOptionSpec>;
  readonly positionals: string[];
  readonly params: Record<string, unknown>;
  readonly seenOptions: Set<string>;
  inlineJson: Record<string, unknown> | undefined;
  readJsonFromStdin: boolean;
}

function setOptionValue(
  state: ParseState,
  opt: PluginCliOptionSpec,
  rawVal: string,
  flagDisplay: string
): string | undefined {
  const type = opt.type ?? 'string';
  const key = opt.param ?? opt.name;
  if (isArrayOptionType(type)) {
    const parsed = parseScalarValue(rawVal, arrayElementType(type), flagDisplay);
    if (!parsed.ok) return parsed.error;
    const enumErr = checkEnum(parsed.value, opt.enum, flagDisplay);
    if (enumErr) return enumErr;
    const list = (state.params[key] as unknown[] | undefined) ?? [];
    list.push(parsed.value);
    state.params[key] = list;
    state.seenOptions.add(opt.name);
    return undefined;
  }
  if (state.seenOptions.has(opt.name)) {
    return `${state.cli.name} ${state.sub.name}: option --${opt.name} cannot be specified more than once`;
  }
  const parsed = parseScalarValue(rawVal, type, flagDisplay);
  if (!parsed.ok) return parsed.error;
  const enumErr = checkEnum(parsed.value, opt.enum, flagDisplay);
  if (enumErr) return enumErr;
  state.params[key] = parsed.value;
  state.seenOptions.add(opt.name);
  return undefined;
}

function parseJsonFlag(
  state: ParseState,
  eqVal: string | undefined,
  rest: readonly string[],
  index: number
): { ok: true; nextIndex: number } | { ok: false; error: string } {
  const prefix = `${state.cli.name} ${state.sub.name}`;
  if (state.inlineJson !== undefined || state.readJsonFromStdin) {
    return { ok: false, error: `${prefix}: --json cannot be specified more than once` };
  }
  let rawJson = eqVal;
  let nextIndex = index;
  if (rawJson === undefined) {
    if (index + 1 >= rest.length) {
      return { ok: false, error: `${prefix}: --json requires a JSON object or "-"` };
    }
    rawJson = rest[++nextIndex]!;
  }
  if (rawJson === '-') {
    state.readJsonFromStdin = true;
    return { ok: true, nextIndex };
  }
  const parsed = parseJsonObjectPayload(rawJson, `${prefix} --json`);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  state.inlineJson = parsed.value;
  return { ok: true, nextIndex };
}

function tryParseNegatedLongOption(
  state: ParseState,
  name: string,
  eqVal: string | undefined,
  index: number
): { matched: false } | { matched: true; result: { ok: true; nextIndex: number } | { ok: false; error: string } } {
  if (!name.startsWith('no-') || state.byLong.has(name)) return { matched: false };
  const boolOpt = state.byLong.get(name.slice(3));
  if (!boolOpt || (boolOpt.type ?? 'string') !== 'boolean') return { matched: false };
  if (eqVal !== undefined) {
    return { matched: true, result: { ok: false, error: `${state.cli.name} ${state.sub.name}: --${name} does not take a value` } };
  }
  const err = setOptionValue(state, boolOpt, 'false', `--${name}`);
  return { matched: true, result: err ? { ok: false, error: err } : { ok: true, nextIndex: index } };
}

function parseLongOption(
  state: ParseState,
  tok: string,
  rest: readonly string[],
  index: number
): { ok: true; nextIndex: number } | { ok: false; error: string } {
  const body = tok.slice(2);
  const eq = body.indexOf('=');
  const name = eq >= 0 ? body.slice(0, eq) : body;
  const eqVal = eq >= 0 ? body.slice(eq + 1) : undefined;
  const prefix = `${state.cli.name} ${state.sub.name}`;

  if (name === 'json') return parseJsonFlag(state, eqVal, rest, index);

  const neg = tryParseNegatedLongOption(state, name, eqVal, index);
  if (neg.matched) return neg.result;

  const opt = state.byLong.get(name);
  if (!opt) {
    return { ok: false, error: `${prefix}: unknown option "--${name}". Run \`${prefix} --help\`.` };
  }
  const type = opt.type ?? 'string';
  if (type === 'boolean') {
    const err = setOptionValue(state, opt, eqVal ?? 'true', `--${name}`);
    return err ? { ok: false, error: err } : { ok: true, nextIndex: index };
  }

  let rawVal = eqVal;
  let nextIndex = index;
  if (rawVal === undefined) {
    if (index + 1 >= rest.length) {
      return { ok: false, error: `${prefix}: option --${name} requires a <${type}> value` };
    }
    rawVal = rest[++nextIndex]!;
  }
  const err = setOptionValue(state, opt, rawVal, `--${name}`);
  return err ? { ok: false, error: err } : { ok: true, nextIndex };
}

function parseShortOption(
  state: ParseState,
  tok: string,
  rest: readonly string[],
  index: number
): { ok: true; nextIndex: number } | { ok: false; error: string } {
  const body = tok.slice(1);
  const eq = body.indexOf('=');
  const flagChar = body[0]!;
  const prefix = `${state.cli.name} ${state.sub.name}`;
  const opt = state.byShort.get(flagChar);
  if (!opt) {
    return { ok: false, error: `${prefix}: unknown option "-${flagChar}". Run \`${prefix} --help\`.` };
  }
  const type = opt.type ?? 'string';
  if (type === 'boolean') {
    if (eq === 1) {
      const err = setOptionValue(state, opt, body.slice(2), `-${flagChar}`);
      return err ? { ok: false, error: err } : { ok: true, nextIndex: index };
    }
    if (body.length > 1) {
      return { ok: false, error: `${prefix}: unexpected characters in "-${body}"; pass short flags separately` };
    }
    const err = setOptionValue(state, opt, 'true', `-${flagChar}`);
    return err ? { ok: false, error: err } : { ok: true, nextIndex: index };
  }

  let rawVal: string;
  let nextIndex = index;
  if (eq === 1) rawVal = body.slice(2);
  else if (body.length > 1) rawVal = body.slice(1);
  else {
    if (index + 1 >= rest.length) {
      return { ok: false, error: `${prefix}: option -${flagChar} requires a <${type}> value` };
    }
    rawVal = rest[++nextIndex]!;
  }
  const err = setOptionValue(state, opt, rawVal, `-${flagChar}`);
  return err ? { ok: false, error: err } : { ok: true, nextIndex };
}

function bindPositionals(state: ParseState): string | undefined {
  const argSpecs = state.sub.args ?? [];
  const prefix = `${state.cli.name} ${state.sub.name}`;
  if (state.positionals.length > argSpecs.length) {
    const extra = state.positionals[argSpecs.length]!;
    return `${prefix}: unexpected extra argument "${extra}". Run \`${prefix} --help\`.`;
  }
  for (let i = 0; i < argSpecs.length; i++) {
    const spec = argSpecs[i]!;
    const raw = state.positionals[i];
    if (raw === undefined) {
      if (spec.required !== false && state.inlineJson === undefined && !state.readJsonFromStdin) {
        return `${prefix}: missing required argument <${spec.name}>. Run \`${prefix} --help\`.`;
      }
      continue;
    }
    const parsed = parseScalarValue(raw, spec.type ?? 'string', `argument <${spec.name}>`);
    if (!parsed.ok) return `${prefix}: ${parsed.error}`;
    const enumErr = checkEnum(parsed.value, spec.enum, `argument <${spec.name}>`);
    if (enumErr) return `${prefix}: ${enumErr}`;
    state.params[spec.param ?? spec.name] = parsed.value;
  }
  return undefined;
}

function parseTokens(state: ParseState, rest: readonly string[]): string | undefined {
  let afterDoubleDash = false;
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!;
    if (afterDoubleDash) {
      state.positionals.push(tok);
      continue;
    }
    if (tok === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (tok.startsWith('--')) {
      const res = parseLongOption(state, tok, rest, i);
      if (!res.ok) return res.error;
      i = res.nextIndex;
      continue;
    }
    if (tok.startsWith('-') && tok.length >= 2 && /^[a-zA-Z]/.test(tok[1]!)) {
      const res = parseShortOption(state, tok, rest, i);
      if (!res.ok) return res.error;
      i = res.nextIndex;
      continue;
    }
    state.positionals.push(tok);
  }
  return undefined;
}

function resolveHelpOrSubcommand(
  cli: PluginCliSpec,
  argv: readonly string[]
): PluginCliParseResult | { kind: 'sub'; sub: PluginCliSubcommandSpec; rest: readonly string[] } {
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
    return { kind: 'help', text: formatPluginCliHelp(cli) };
  }
  const first = argv[0]!;
  if (first === 'help') {
    if (argv.length === 1) return { kind: 'help', text: formatPluginCliHelp(cli) };
    const sub = cli.subcommands.find((s) => s.name === argv[1]);
    if (!sub) {
      const names = cli.subcommands.map((s) => s.name).join(', ');
      return {
        kind: 'error',
        message: `${cli.name}: unknown subcommand "${argv[1]!}". Available subcommands: ${names}. Run \`${cli.name} --help\`.`,
      };
    }
    return { kind: 'help', text: formatPluginCliSubcommandHelp(cli, sub) };
  }
  const sub = cli.subcommands.find((s) => s.name === first);
  if (!sub) {
    const names = cli.subcommands.map((s) => s.name).join(', ');
    return {
      kind: 'error',
      message: `${cli.name}: unknown subcommand "${first}". Available subcommands: ${names}. Run \`${cli.name} --help\`.`,
    };
  }
  const rest = argv.slice(1);
  for (const tok of rest) {
    if (tok === '--') break;
    if (tok === '-h' || tok === '--help') return { kind: 'help', text: formatPluginCliSubcommandHelp(cli, sub) };
  }
  return { kind: 'sub', sub, rest };
}

/**
 * Parse a plugin CLI invocation's arguments (everything after the command name).
 * Pure and synchronous; if `--json -` was passed, sets `readJsonFromStdin: true` for the caller
 * to read and merge via `mergePluginCliJsonParams`.
 */
export function parsePluginCliArgs(cli: PluginCliSpec, argv: readonly string[]): PluginCliParseResult {
  const resolved = resolveHelpOrSubcommand(cli, argv);
  if (resolved.kind !== 'sub') return resolved;
  const { sub, rest } = resolved;

  const byLong = new Map<string, PluginCliOptionSpec>();
  const byShort = new Map<string, PluginCliOptionSpec>();
  for (const opt of sub.options ?? []) {
    byLong.set(opt.name, opt);
    if (opt.short) byShort.set(opt.short, opt);
  }

  const state: ParseState = {
    cli,
    sub,
    byLong,
    byShort,
    positionals: [],
    params: {},
    seenOptions: new Set<string>(),
    inlineJson: undefined,
    readJsonFromStdin: false,
  };

  const tokErr = parseTokens(state, rest);
  if (tokErr) return { kind: 'error', message: tokErr };

  const posErr = bindPositionals(state);
  if (posErr) return { kind: 'error', message: posErr };

  const { inlineJson, readJsonFromStdin, params } = state;
  if (!readJsonFromStdin) {
    const merged = inlineJson ? { ...inlineJson, ...params } : params;
    const missingErr = validateRequiredFields(cli.name, sub, merged);
    if (missingErr) return { kind: 'error', message: missingErr };
    return {
      kind: 'call',
      subcommand: sub.name,
      action: sub.action,
      params: merged,
      readJsonFromStdin: false,
    };
  }

  return {
    kind: 'call',
    subcommand: sub.name,
    action: sub.action,
    params,
    inlineJson,
    readJsonFromStdin: true,
  };
}

export function validateRequiredFields(
  cmdName: string,
  sub: PluginCliSubcommandSpec,
  merged: Record<string, unknown>
): string | undefined {
  for (const spec of sub.args ?? []) {
    if (spec.required === false) continue;
    const key = spec.param ?? spec.name;
    if (!(key in merged) || merged[key] === undefined) {
      return `${cmdName} ${sub.name}: missing required argument <${spec.name}>. Run \`${cmdName} ${sub.name} --help\`.`;
    }
  }
  for (const opt of sub.options ?? []) {
    if (!opt.required) continue;
    const key = opt.param ?? opt.name;
    if (!(key in merged) || merged[key] === undefined) {
      return `${cmdName} ${sub.name}: missing required option --${opt.name}. Run \`${cmdName} ${sub.name} --help\`.`;
    }
  }
  return undefined;
}

export function parseJsonObjectPayload(
  raw: string,
  label: string,
  maxBytes?: number
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (maxBytes !== undefined && Buffer.byteLength(raw, 'utf8') > maxBytes) {
    return { ok: false, error: `${label} exceeds the ${maxBytes} byte limit` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: `${label} must be valid JSON: ${msg}` };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, error: `${label} must be a JSON object` };
  }
  return { ok: true, value: parsed };
}
