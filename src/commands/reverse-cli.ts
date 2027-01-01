import { Option, type Command } from 'commander';
import {
  CHANNEL_OPTION,
  channelOptionOf,
  CliExitError,
  TASK_READ_TAIL_RENAMED_ERROR,
  type ReverseCommandSpec,
  type StdinTarget,
} from '../ipc/commands.js';
import type { IpcAction } from '../ipc/protocol.js';
import { envOf } from '../legacy-name.js';

/** Hard cap matching the IPC socket line limit so an unbounded pipe cannot OOM the CLI. */
const MAX_STDIN_BYTES = 1024 * 1024;

export interface StdinInput {
  isTTY?: boolean;
  read(): Promise<string>;
}

function matchStdinTargets(
  targets: readonly StdinTarget[],
  positionals: string[],
  opts: Record<string, unknown>
): StdinTarget[] {
  const action = positionals[0]?.toLowerCase();
  return targets.filter((t) => {
    if (t.actions && (!action || !t.actions.includes(action))) return false;
    if (t.kind === 'positional') return positionals[t.index] === '-';
    // A variadic option (`skills patch --replace -`) arrives from commander as a list.
    const v = opts[t.key];
    return v === '-' || (Array.isArray(v) && v.length === 1 && v[0] === '-');
  });
}

function stdinError(message: string, exitCode?: number): Error {
  return exitCode !== undefined ? new CliExitError(exitCode, message) : new Error(message);
}

async function readProcessStdin(maxBytes = MAX_STDIN_BYTES, exitCode?: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.length;
    if (total > maxBytes) {
      const limitLabel = maxBytes >= 1024 * 1024 ? `${maxBytes / (1024 * 1024)} MiB` : `${maxBytes} bytes`;
      throw stdinError(`stdin exceeds the ${limitLabel} limit`, exitCode);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function resolveStdin(
  matched: StdinTarget[],
  positionals: string[],
  opts: Record<string, unknown>,
  stdin?: StdinInput
): Promise<{ positionals: string[]; opts: Record<string, unknown> }> {
  if (matched.length > 1) {
    const names = matched.map((t) => (t.kind === 'positional' ? t.label : t.flag)).join(' and ');
    throw new Error(`only one argument may read from stdin ("-"); got ${names}`);
  }
  const target = matched[0]!;
  const label = target.kind === 'positional' ? target.label : target.flag;
  const limit = target.maxBytes ?? MAX_STDIN_BYTES;
  const isTTY = stdin ? Boolean(stdin.isTTY) : Boolean(process.stdin.isTTY) || envOf('STDIN_TTY') === '1';
  if (isTTY) {
    throw stdinError(
      `cannot read ${label} from stdin ("-"): stdin is a terminal; pipe input or use a heredoc (<<'EOF')`,
      target.oversizeExitCode
    );
  }
  const content = await (stdin ? stdin.read() : readProcessStdin(limit, target.oversizeExitCode));
  if (Buffer.byteLength(content, 'utf8') > limit) {
    const limitLabel = limit >= 1024 * 1024 ? `${limit / (1024 * 1024)} MiB` : `${limit} bytes`;
    throw stdinError(`stdin exceeds the ${limitLabel} limit`, target.oversizeExitCode);
  }
  if (content.trim().length === 0) {
    throw stdinError(`cannot read ${label} from stdin ("-"): stdin is empty`, target.oversizeExitCode);
  }
  if (target.kind === 'positional') {
    const next = [...positionals];
    next[target.index] = content;
    return { positionals: next, opts };
  }
  return { positionals, opts: { ...opts, [target.key]: content } };
}

/**
 * Register one reverse command from its catalog spec.
 *
 * Split out of `cli.ts` so the parsing entry can be tested without importing the whole CLI —
 * which parses `process.argv` on import.
 *
 * The subtle part is the action's arguments. Commander calls an action as
 * `(positional..., options, command)`, and an OPTIONAL positional that was not typed still
 * occupies a slot, as `undefined`: `sessions list` arrives as `['list', undefined]`, while
 * `sessions read 12` arrives as `['read', '12']`. So the array handed to `build` is filtered to
 * the strings that were really typed — a build()'s length check is about arguments the caller
 * gave, never about how many slots the parser filled. (2.31.0 shipped without this filter and
 * `sessions list` refused itself with "takes no arguments".)
 */
const REMOVED_TASK_NEW_OPTIONS: ReadonlyArray<{ flag: string; name: string; key: string }> = [
  { flag: '--review-by [id]', name: '--review-by', key: 'reviewBy' },
  { flag: '--review [text]', name: '--review', key: 'review' },
  { flag: '--rounds [n]', name: '--rounds', key: 'rounds' },
];

function removedReviewLoopError(what: string): Error {
  return new Error(`${what} has been removed along with the sub-agent automatic review loop`);
}

/** Register hidden CLI shims for removed reverse commands so old callers get a clear removal notice. */
export function registerRemovedReverseCommands(program: Command): void {
  program
    .command('task-verdict', { hidden: true })
    .allowUnknownOption()
    .allowExcessArguments()
    .action(() => {
      throw removedReviewLoopError('task-verdict');
    });
}

export function registerReverseCommand(
  program: Command,
  spec: ReverseCommandSpec,
  run: (action: IpcAction) => void | Promise<void>,
  stdin?: StdinInput
): void {
  const cmd = program.command(spec.usage).description(spec.description);
  for (const opt of spec.options) {
    if (opt.parse) cmd.option(opt.flags, opt.description ?? '', opt.parse);
    else cmd.option(opt.flags, opt.description ?? '');
  }
  const isTaskNew = spec.usage.split(' ')[0] === 'task-new';
  const isTaskRead = spec.usage.split(' ')[0] === 'task-read';
  if (isTaskNew) {
    for (const removed of REMOVED_TASK_NEW_OPTIONS) {
      cmd.addOption(
        new Option(removed.flag).hideHelp().argParser(() => {
          throw removedReviewLoopError(removed.name);
        })
      );
    }
  }
  if (isTaskRead) {
    cmd.addOption(
      new Option('--tail [n]').hideHelp().argParser(() => {
        throw new Error(TASK_READ_TAIL_RENAMED_ERROR);
      })
    );
  }
  // A command that refuses --channel still registers it, so passing it gets build()'s sentence
  // rather than commander's "unknown option" — but its --help does not advertise it.
  const channel = channelOptionOf(spec);
  cmd.addOption(channel ? new Option(channel.flags, channel.description) : new Option(CHANNEL_OPTION.flags).hideHelp());
  cmd.action((...args: unknown[]) => {
    args.pop(); // command object
    const opts = (args.pop() ?? {}) as Record<string, unknown>;
    if (isTaskNew) {
      for (const removed of REMOVED_TASK_NEW_OPTIONS) {
        if (opts[removed.key] !== undefined) throw removedReviewLoopError(removed.name);
      }
    }
    if (isTaskRead && opts.tail !== undefined) {
      throw new Error(TASK_READ_TAIL_RENAMED_ERROR);
    }
    const positionals = args.flatMap((a) => (Array.isArray(a) ? a : [a])).filter((a): a is string => typeof a === 'string');
    const matched = spec.stdin ? matchStdinTargets(spec.stdin, positionals, opts) : [];
    if (matched.length > 0) {
      return resolveStdin(matched, positionals, opts, stdin).then((r) => run(spec.build(r.positionals, r.opts)));
    }
    // Returned, not just called: `cli.ts` runs `parseAsync`, which awaits an action's promise —
    // so a rejection reaches its catch exactly as it did when this loop lived there.
    return run(spec.build(positionals, opts));
  });
}
