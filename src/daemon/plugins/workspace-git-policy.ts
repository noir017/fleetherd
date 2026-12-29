import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';

/**
 * The options of one git command a plugin may write. Anything else is refused, and git is never handed a word
 * whose meaning hangs on the word before it: a value travels inside its option (`--since=x`, `-n5`), so what was
 * let through as a value cannot be read by git as an option (`log --pretty --output=<file>` once wrote that file).
 * `workspace-git-options.test.ts` holds every entry against the real git.
 */
export interface GitOptionTable {
  /** Takes no value, or one it can do without: the next word is not its value. */
  readonly flags: readonly string[];
  /** Accepted only as `--x=value`: git does not take the word after a bare `--x`, or not in every version. */
  readonly attached?: readonly string[];
  /** Accepted as `--x value` too, and handed on as `--x=value` (`-n 5` as `-n5`). */
  readonly valued?: readonly string[];
  /** Git knows these only as two words, and takes the second whatever it looks like. */
  readonly pairs?: readonly string[];
  /** `-5` for `-n5`. */
  readonly count?: boolean;
  /** `-U5`. */
  readonly unified?: boolean;
}

const DIFF_FLAGS = [
  '--no-color', '--color', '--name-only', '--name-status', '--stat', '--numstat', '--shortstat',
  '--no-patch', '-s', '--patch', '-p', '-z', '--no-ext-diff', '--no-textconv',
] as const;
const WALK_FLAGS = [
  '--reverse', '--first-parent', '--merges', '--no-merges', '--topo-order', '--date-order', '--author-date-order',
  '--all', '--branches', '--tags', '--remotes', '--parents', '--left-right', '--cherry-pick', '--cherry-mark', '--no-walk',
] as const;
const WALK_VALUED = [
  '-n', '--max-count', '--skip', '--since', '--after', '--until', '--before', '--author', '--committer', '--grep',
] as const;
const REF_FILTERS = ['--contains', '--no-contains', '--merged', '--no-merged', '--points-at'] as const;

export const GIT_OPTIONS = {
  'rev-parse': {
    flags: [
      '--verify', '--short', '--abbrev-ref', '--quiet', '-q', '--show-toplevel', '--show-prefix', '--show-cdup',
      '--is-inside-work-tree', '--is-bare-repository', '--symbolic', '--symbolic-full-name', '--revs-only', '--no-revs',
    ],
    attached: ['--short', '--abbrev-ref'],
    pairs: ['--git-path'],
  },
  status: {
    flags: [
      '--porcelain', '--short', '-s', '--branch', '-b', '-z', '-u', '-uno', '-unormal', '-uall', '--untracked-files',
      '--ignored', '--no-renames', '--find-renames', '--ahead-behind', '--no-ahead-behind', '--long', '--no-column',
    ],
    attached: ['--porcelain', '--untracked-files', '--ignored', '--ignore-submodules'],
  },
  diff: {
    flags: [
      ...DIFF_FLAGS, '--summary', '--raw', '--cached', '--staged', '--quiet', '--exit-code', '--find-renames', '-M',
      '--find-copies', '--no-renames', '--ignore-space-change', '-b', '--ignore-all-space', '-w', '--ignore-blank-lines',
      '--check', '--binary', '--full-index', '--abbrev', '--no-prefix',
    ],
    attached: ['--unified', '--stat', '--find-renames', '--color', '--abbrev', '--inter-hunk-context'],
    valued: ['--diff-filter'],
    unified: true,
  },
  log: {
    flags: [...DIFF_FLAGS, ...WALK_FLAGS, '--oneline', '--abbrev-commit', '--no-abbrev-commit', '--decorate', '--no-decorate', '--graph'],
    attached: ['--format', '--pretty', '--decorate', '--color', '--abbrev'],
    valued: [...WALK_VALUED, '--date', '--diff-filter'],
    count: true,
  },
  show: {
    flags: [
      ...DIFF_FLAGS, '--oneline', '--raw', '--quiet', '-q', '--abbrev-commit', '--no-abbrev-commit', '--binary', '--full-index',
    ],
    attached: ['--format', '--pretty', '--color', '--abbrev', '--stat'],
    valued: ['--date', '--diff-filter'],
  },
  'ls-files': {
    flags: [
      '-c', '--cached', '-d', '--deleted', '-m', '--modified', '-o', '--others', '-i', '--ignored', '-s', '--stage',
      '-u', '--unmerged', '-k', '--killed', '-z', '--exclude-standard', '--full-name', '--error-unmatch', '--directory',
      '--no-empty-directory',
    ],
    valued: ['-x', '--exclude'],
  },
  'ls-tree': {
    flags: [
      '-d', '-r', '-t', '-l', '--long', '-z', '--name-only', '--name-status', '--object-only', '--full-name', '--full-tree',
      '--abbrev',
    ],
    attached: ['--abbrev'],
    valued: ['--format'],
  },
  'cat-file': { flags: ['-t', '-s', '-e', '-p'] },
  'for-each-ref': {
    flags: ['--ignore-case', '--color', '--no-color'],
    attached: ['--color'],
    valued: ['--format', '--sort', '--count', ...REF_FILTERS],
  },
  'merge-base': { flags: ['--is-ancestor', '--all', '-a', '--octopus', '--independent', '--fork-point'] },
  'check-ref-format': {
    flags: ['--normalize', '--allow-onelevel', '--no-allow-onelevel', '--refspec-pattern'],
    pairs: ['--branch'],
  },
  'show-ref': {
    flags: ['--head', '--heads', '--tags', '-d', '--dereference', '-s', '--hash', '--verify', '-q', '--quiet', '--exists'],
    attached: ['--hash', '--abbrev'],
  },
  'rev-list': {
    flags: [...WALK_FLAGS, '--count', '--left-only', '--right-only', '--objects', '--quiet'],
    attached: ['--format'],
    valued: WALK_VALUED,
    count: true,
  },
  branch: {
    flags: [
      '--show-current', '--list', '-a', '--all', '-r', '--remotes', '-v', '-vv', '--verbose', '-q', '--quiet', '-i',
      '--ignore-case', '--color', '--no-color', '--abbrev', '--no-abbrev', '--column', '--no-column', '-d', '-D', '--delete',
    ],
    attached: ['--color', '--abbrev', '--column'],
    valued: ['--format', '--sort', ...REF_FILTERS],
  },
  'symbolic-ref': { flags: ['--short', '-q', '--quiet', '--no-recurse'] },
  'worktree add': { flags: ['--detach', '-d', '-q', '--quiet', '--lock', '--no-checkout'], valued: ['-b'] },
  'worktree list': { flags: ['--porcelain', '-v', '--verbose', '-z'] },
  'worktree remove': { flags: ['-f', '--force'] },
  'worktree prune': { flags: ['--dry-run', '-n', '-v', '--verbose'] },
  merge: {
    flags: ['--no-ff', '--ff-only', '--ff', '--no-edit', '--no-commit', '--abort', '--quit'],
    valued: ['-m', '--message', '-s', '--strategy', '-X', '--strategy-option'],
  },
  'update-ref': { flags: ['--no-deref'], valued: ['-m'] },
  push: { flags: ['--porcelain'] },
} as const satisfies Readonly<Record<string, GitOptionTable>>;

export type GitCommandName = keyof typeof GIT_OPTIONS;

export interface GitOption {
  readonly name: string;
  readonly value?: string;
  /** What git is given for it. */
  readonly words: readonly string[];
}

export interface GitWords {
  readonly options: readonly GitOption[];
  /** Before a `--`. */
  readonly positionals: readonly string[];
  /** After it; undefined when there was none. */
  readonly paths: readonly string[] | undefined;
}

function refused(command: string, word: string, message = `git ${command} option "${word}" is not allowed`): never {
  throw new PluginRpcError(PROTOCOL_ERROR_CODES.PERMISSION_DENIED, message, { reason: 'git_flag_forbidden', flag: word });
}

function invalid(message: string): never {
  throw new PluginRpcError(PROTOCOL_ERROR_CODES.INVALID_PARAMS, message);
}

const PARENT_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;

function assertStaysInside(command: string, word: string): void {
  if (!/^[/\\~]/.test(word) && !PARENT_SEGMENT_RE.test(word)) return;
  throw new PluginRpcError(
    PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
    `git ${command} argument "${word}" cannot reference a path outside the workspace`,
    { reason: 'path_outside_workspace', subcommand: command, arg: word }
  );
}

const NUMBERS = new Set(['-n', '--max-count', '--skip', '--count', '--unified', '--inter-hunk-context']);
/** `git merge -s x` runs `git-merge-x` from the PATH. */
const MERGE_STRATEGIES = new Set(['ort', 'recursive', 'resolve', 'octopus', 'ours', 'subtree']);

function checkValue(command: string, name: string, value: string): void {
  // Without its value a short option would take the next word after all.
  if (!value && !name.startsWith('--')) invalid(`git ${command} option "${name}" requires a value`);
  if (NUMBERS.has(name) && !/^\d+$/.test(value)) invalid(`git ${command} option "${name}" requires a non-negative integer value`);
  if (name === '--git-path') assertStaysInside(command, value);
  if (command === 'merge' && (name === '-s' || name === '--strategy') && !MERGE_STRATEGIES.has(value)) refused(command, `${name} ${value}`);
}

function standsAlone(table: GitOptionTable, word: string): boolean {
  if (table.flags.includes(word)) return true;
  return (table.count === true && /^-[1-9]\d*$/.test(word)) || (table.unified === true && /^-U\d+$/.test(word));
}

/** Reads one option, and how many words it took. */
function readOption(command: GitCommandName, table: GitOptionTable, words: readonly string[], at: number): { option: GitOption; took: number } {
  const word = words[at]!;
  if (standsAlone(table, word)) return { option: { name: word, words: [word] }, took: 1 };
  const pair = table.pairs?.includes(word) === true;
  if (pair || table.valued?.includes(word)) {
    const value = words[at + 1];
    if (value === undefined) invalid(`git ${command} option "${word}" requires a value`);
    checkValue(command, word, value);
    const joined = pair ? [word, value] : [word.startsWith('--') ? `${word}=${value}` : word + value];
    return { option: { name: word, value, words: joined }, took: 2 };
  }
  const eq = word.indexOf('=');
  const name = word.slice(0, eq);
  if (eq > 0 && name.startsWith('--') && (table.attached?.includes(name) || table.valued?.includes(name))) {
    const value = word.slice(eq + 1);
    checkValue(command, name, value);
    return { option: { name, value, words: [word] }, took: 1 };
  }
  return refused(command, word);
}

/** Splits a command's words into options, positionals and paths. An option not in the table is refused, and so is a `--` where it has no meaning. */
export function readGitWords(command: GitCommandName, words: readonly string[], allowDashDash = false): GitWords {
  if (words.some((w) => w.includes('\0'))) invalid('git arguments cannot contain NUL');
  const table: GitOptionTable = GIT_OPTIONS[command];
  const options: GitOption[] = [];
  const positionals: string[] = [];
  for (let i = 0; i < words.length; ) {
    const word = words[i]!;
    if (word === '--' && allowDashDash) return { options, positionals, paths: words.slice(i + 1) };
    if (!word.startsWith('-')) {
      positionals.push(word);
      i += 1;
      continue;
    }
    const { option, took } = readOption(command, table, words, i);
    options.push(option);
    i += took;
  }
  return { options, positionals, paths: undefined };
}

export const optionWords = (read: GitWords): string[] => read.options.flatMap((o) => o.words);
export const hasOption = (read: GitWords, ...names: readonly string[]): boolean => read.options.some((o) => names.includes(o.name));

/** Whether `git branch` reads this as a listing: these say so to git by themselves, `--format` and `--sort` do not. */
export const listsBranches = (read: GitWords): boolean => hasOption(read, '--list', ...REF_FILTERS);

/** The commands that only read, and how their positionals are to be taken. */
const READ_COMMANDS = {
  'rev-parse': {},
  status: { dashDash: true, paths: true },
  diff: { dashDash: true },
  log: { dashDash: true },
  show: { dashDash: true },
  'ls-files': { dashDash: true, paths: true },
  'ls-tree': { dashDash: true },
  'cat-file': { min: 1, max: 2 },
  'for-each-ref': {},
  'merge-base': { min: 1 },
  'check-ref-format': { max: 1 },
  'show-ref': { dashDash: true },
  'rev-list': { dashDash: true },
} as const satisfies Partial<Record<GitCommandName, { dashDash?: true; paths?: true; min?: number; max?: number }>>;

export type ReadGitCommand = keyof typeof READ_COMMANDS;
export const isReadGitCommand = (command: string): command is ReadGitCommand => Object.hasOwn(READ_COMMANDS, command);

/** What git is given for a command that only reads, and the words of it that are to stay in the workspace, links followed. */
export function readGitArgv(command: ReadGitCommand, words: readonly string[]): { argv: string[]; paths: string[] } {
  const rule: { dashDash?: true; paths?: true; min?: number; max?: number } = READ_COMMANDS[command];
  const read = readGitWords(command, words, rule.dashDash);
  const count = read.positionals.length + (read.paths?.length ?? 0);
  if (count < (rule.min ?? 0)) invalid(`git ${command} requires at least ${rule.min} argument(s)`);
  if (count > (rule.max ?? Infinity)) invalid(`git ${command} accepts at most ${rule.max} argument(s)`);
  if (!rule.paths) read.positionals.forEach((word) => assertStaysInside(command, word));
  // A revision may be a file as well: outside a repository `git diff` compares any two, links followed.
  const paths = [...read.positionals.map((word) => (rule.paths ? word : `./${word}`)), ...(read.paths ?? [])];
  const argv = [
    ...(command === 'diff' || command === 'log' || command === 'show' ? [command, '--no-ext-diff', '--no-textconv'] : [command]),
    ...optionWords(read),
    ...read.positionals,
    ...(read.paths ? ['--', ...read.paths] : []),
  ];
  return { argv, paths };
}

const NO_PROGRAM = '/dev/null';
const SIGNATURE_PROGRAMS = ['gpg.program', 'gpg.openpgp.program', 'gpg.x509.program', 'gpg.ssh.program'] as const;

/**
 * Put before every command. A repository's own config can name programs for git to start (a hook, a file watcher, a
 * signature checker, a submodule's diff tool); a plugin's command must not start them, nor find a repository in a
 * directory that merely looks like one, whose config may be the plugin's own.
 *
 * What stays on, and cannot be turned off here:
 * - `filter.<name>.clean`, `.smudge` and `.process` (git-lfs), run by `status`, `diff`, `worktree add` and `merge` for
 *   the files `.gitattributes` names: without them a checkout is wrong, and git has no switch for all of them;
 * - for a merge or a push, which a person granted: `merge.<name>.driver`, the program that signs (`commit.gpgSign`),
 *   ssh and the credential helper.
 * These come from the person's config. A plugin cannot write one: `workspace.*` refuses every git directory.
 */
export function gitPreamble(subcommand: string): string[] {
  const config = [`core.hooksPath=${NO_PROGRAM}`, 'core.fsmonitor=', 'diff.submodule=short', 'safe.bareRepository=explicit'];
  if (subcommand !== 'merge' && subcommand !== 'push') config.push(...SIGNATURE_PROGRAMS.map((key) => `${key}=${NO_PROGRAM}`));
  return ['--no-pager', ...config.flatMap((entry) => ['-c', entry])];
}
