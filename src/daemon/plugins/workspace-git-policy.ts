import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';

export interface ReadGitSubcommandSpec {
  readonly boolFlags: ReadonlySet<string>;
  readonly valueFlags?: ReadonlySet<string>;
  readonly prefixFlags?: readonly string[];
  readonly allowNumericShortFlag?: boolean;
  readonly allowDashDash?: boolean;
  readonly positionalsArePaths?: boolean;
  readonly minPositionals?: number;
  readonly maxPositionals?: number;
  readonly validateFlagValue?: (flag: string, value: string) => void;
}

const PARENT_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const NUMERIC_SHORT_FLAG_RE = /^-[1-9]\d*$/;
const DIFF_UNIFIED_SHORT_RE = /^-U\d+$/;

function assertSafeGitPathValue(flag: string, value: string): void {
  if (
    !value ||
    value.includes('\0') ||
    value.startsWith('/') ||
    value.startsWith('\\') ||
    value.startsWith('-') ||
    PARENT_SEGMENT_RE.test(value)
  ) {
    throw new PluginRpcError(
      PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      `git option "${flag}" value "${value}" is not allowed`,
      { reason: 'path_outside_workspace', flag, value }
    );
  }
}

function assertPositiveIntValue(flag: string, value: string): void {
  if (!/^\d+$/.test(value)) {
    throw new PluginRpcError(
      PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      `git option "${flag}" requires a non-negative integer value`
    );
  }
}

export const READ_GIT_SUBCOMMAND_SPECS: Readonly<Record<string, ReadGitSubcommandSpec>> = {
  'rev-parse': {
    boolFlags: new Set([
      '--verify',
      '--short',
      '--abbrev-ref',
      '--quiet',
      '-q',
      '--show-toplevel',
      '--show-prefix',
      '--show-cdup',
      '--is-inside-work-tree',
      '--is-bare-repository',
      '--symbolic',
      '--symbolic-full-name',
      '--revs-only',
      '--no-revs',
    ]),
    valueFlags: new Set(['--git-path']),
    prefixFlags: ['--short=', '--abbrev-ref='],
    allowDashDash: false,
    validateFlagValue: (flag, value) => {
      if (flag === '--git-path') assertSafeGitPathValue(flag, value);
    },
  },
  status: {
    boolFlags: new Set([
      '--porcelain',
      '--short',
      '-s',
      '--branch',
      '-b',
      '-z',
      '-u',
      '-uno',
      '-unormal',
      '-uall',
      '--untracked-files',
      '--ignored',
      '--no-renames',
      '--find-renames',
      '--ahead-behind',
      '--no-ahead-behind',
      '--long',
      '--no-column',
      '--no-lock-index',
    ]),
    prefixFlags: ['--porcelain=', '--untracked-files=', '--ignored=', '--ignore-submodules='],
    allowDashDash: true,
    positionalsArePaths: true,
  },
  diff: {
    boolFlags: new Set([
      '--no-color',
      '--color',
      '--name-only',
      '--name-status',
      '--stat',
      '--numstat',
      '--shortstat',
      '--summary',
      '--raw',
      '--patch',
      '-p',
      '--no-patch',
      '-s',
      '--cached',
      '--staged',
      '--quiet',
      '-q',
      '--exit-code',
      '-z',
      '--find-renames',
      '-M',
      '--find-copies',
      '--no-renames',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-space-change',
      '-b',
      '--ignore-all-space',
      '-w',
      '--ignore-blank-lines',
      '--check',
      '--binary',
      '--full-index',
      '--abbrev',
      '--no-prefix',
    ]),
    valueFlags: new Set(['-U', '--unified', '--diff-filter']),
    prefixFlags: [
      '--diff-filter=',
      '--unified=',
      '--stat=',
      '--find-renames=',
      '--color=',
      '--abbrev=',
      '--inter-hunk-context=',
    ],
    allowDashDash: true,
    validateFlagValue: (flag, value) => {
      if (flag === '-U' || flag === '--unified') assertPositiveIntValue(flag, value);
    },
  },
  log: {
    boolFlags: new Set([
      '--oneline',
      '--reverse',
      '--no-color',
      '--color',
      '--stat',
      '--numstat',
      '--shortstat',
      '--name-only',
      '--name-status',
      '--first-parent',
      '--merges',
      '--no-merges',
      '--topo-order',
      '--date-order',
      '--author-date-order',
      '--abbrev-commit',
      '--no-abbrev-commit',
      '--decorate',
      '--no-decorate',
      '--no-patch',
      '-s',
      '--patch',
      '-p',
      '-z',
      '--all',
      '--branches',
      '--tags',
      '--remotes',
      '--parents',
      '--no-ext-diff',
      '--no-textconv',
      '--graph',
      '--left-right',
      '--cherry-pick',
      '--cherry-mark',
      '--no-walk',
    ]),
    valueFlags: new Set([
      '-n',
      '--max-count',
      '--skip',
      '--format',
      '--pretty',
      '--date',
      '--since',
      '--after',
      '--until',
      '--before',
      '--author',
      '--committer',
      '--grep',
      '--diff-filter',
    ]),
    prefixFlags: [
      '--max-count=',
      '--skip=',
      '--format=',
      '--pretty=',
      '--date=',
      '--since=',
      '--after=',
      '--until=',
      '--before=',
      '--author=',
      '--committer=',
      '--grep=',
      '--diff-filter=',
      '--decorate=',
      '--color=',
      '--abbrev=',
    ],
    allowNumericShortFlag: true,
    allowDashDash: true,
    validateFlagValue: (flag, value) => {
      if (flag === '-n' || flag === '--max-count' || flag === '--skip') {
        assertPositiveIntValue(flag, value);
      }
    },
  },
  show: {
    boolFlags: new Set([
      '--stat',
      '--numstat',
      '--shortstat',
      '--name-only',
      '--name-status',
      '--no-color',
      '--color',
      '--no-patch',
      '-s',
      '--patch',
      '-p',
      '--oneline',
      '--raw',
      '-z',
      '--quiet',
      '-q',
      '--abbrev-commit',
      '--no-abbrev-commit',
      '--no-ext-diff',
      '--no-textconv',
      '--binary',
      '--full-index',
    ]),
    valueFlags: new Set(['--format', '--pretty', '--date', '--diff-filter']),
    prefixFlags: ['--format=', '--pretty=', '--date=', '--diff-filter=', '--color=', '--abbrev=', '--stat='],
    allowDashDash: true,
  },
  'ls-files': {
    boolFlags: new Set([
      '-c',
      '--cached',
      '-d',
      '--deleted',
      '-m',
      '--modified',
      '-o',
      '--others',
      '-i',
      '--ignored',
      '-s',
      '--stage',
      '-u',
      '--unmerged',
      '-k',
      '--killed',
      '-z',
      '--exclude-standard',
      '--full-name',
      '--error-unmatch',
      '--directory',
      '--no-empty-directory',
    ]),
    valueFlags: new Set(['-x', '--exclude']),
    prefixFlags: ['--exclude='],
    allowDashDash: true,
    positionalsArePaths: true,
  },
  'ls-tree': {
    boolFlags: new Set([
      '-d',
      '-r',
      '-t',
      '-l',
      '--long',
      '-z',
      '--name-only',
      '--name-status',
      '--object-only',
      '--full-name',
      '--full-tree',
      '--abbrev',
    ]),
    valueFlags: new Set(['--format']),
    prefixFlags: ['--format=', '--abbrev='],
    allowDashDash: true,
  },
  'cat-file': {
    boolFlags: new Set(['-t', '-s', '-e', '-p']),
    allowDashDash: false,
    minPositionals: 1,
    maxPositionals: 2,
  },
  'for-each-ref': {
    boolFlags: new Set(['--ignore-case', '--color', '--no-color']),
    valueFlags: new Set([
      '--format',
      '--sort',
      '--count',
      '--contains',
      '--no-contains',
      '--merged',
      '--no-merged',
      '--points-at',
    ]),
    prefixFlags: [
      '--format=',
      '--sort=',
      '--count=',
      '--contains=',
      '--no-contains=',
      '--merged=',
      '--no-merged=',
      '--points-at=',
      '--color=',
    ],
    allowDashDash: false,
  },
  'merge-base': {
    boolFlags: new Set(['--is-ancestor', '--all', '-a', '--octopus', '--independent', '--fork-point']),
    allowDashDash: false,
    minPositionals: 1,
  },
  'check-ref-format': {
    boolFlags: new Set([
      '--branch',
      '--normalize',
      '--allow-onelevel',
      '--no-allow-onelevel',
      '--refspec-pattern',
    ]),
    allowDashDash: false,
    minPositionals: 1,
    maxPositionals: 1,
  },
  'show-ref': {
    boolFlags: new Set([
      '--head',
      '--heads',
      '--tags',
      '-d',
      '--dereference',
      '-s',
      '--hash',
      '--verify',
      '-q',
      '--quiet',
      '--exists',
    ]),
    prefixFlags: ['--hash=', '--abbrev='],
    allowDashDash: true,
  },
  'rev-list': {
    boolFlags: new Set([
      '--count',
      '--reverse',
      '--first-parent',
      '--merges',
      '--no-merges',
      '--all',
      '--branches',
      '--tags',
      '--remotes',
      '--parents',
      '--topo-order',
      '--date-order',
      '--author-date-order',
      '--left-right',
      '--left-only',
      '--right-only',
      '--cherry-pick',
      '--cherry-mark',
      '--no-walk',
      '--objects',
      '--quiet',
      '-q',
    ]),
    valueFlags: new Set([
      '-n',
      '--max-count',
      '--skip',
      '--since',
      '--after',
      '--until',
      '--before',
      '--author',
      '--committer',
      '--grep',
      '--format',
    ]),
    prefixFlags: [
      '--max-count=',
      '--skip=',
      '--since=',
      '--after=',
      '--until=',
      '--before=',
      '--author=',
      '--committer=',
      '--grep=',
      '--format=',
    ],
    allowNumericShortFlag: true,
    allowDashDash: true,
    validateFlagValue: (flag, value) => {
      if (flag === '-n' || flag === '--max-count' || flag === '--skip') {
        assertPositiveIntValue(flag, value);
      }
    },
  },
};

export const ALLOWED_WORKTREE_LIST_FLAGS = new Set(['--porcelain', '-v', '--verbose', '-z']);
export const ALLOWED_WORKTREE_PRUNE_FLAGS = new Set(['--dry-run', '-n', '-v', '--verbose']);

function isAllowedReadFlag(subcommand: string, spec: ReadGitSubcommandSpec, token: string): boolean {
  if (spec.boolFlags.has(token)) return true;
  if (spec.prefixFlags?.some((p) => token.startsWith(p))) return true;
  if (spec.allowNumericShortFlag && NUMERIC_SHORT_FLAG_RE.test(token)) return true;
  if (subcommand === 'diff' && DIFF_UNIFIED_SHORT_RE.test(token)) return true;
  return false;
}

function assertSafeNonPathPositional(subcommand: string, token: string): void {
  if (
    token.includes('\0') ||
    token.startsWith('/') ||
    token.startsWith('\\') ||
    token.startsWith('~') ||
    PARENT_SEGMENT_RE.test(token)
  ) {
    throw new PluginRpcError(
      PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      `git ${subcommand} argument "${token}" cannot reference a path outside the workspace`,
      { reason: 'path_outside_workspace', subcommand, arg: token }
    );
  }
}

function consumeReadFlag(
  subcommand: string,
  spec: ReadGitSubcommandSpec,
  rest: readonly string[],
  index: number
): number {
  const token = rest[index]!;
  if (spec.valueFlags?.has(token)) {
    if (index + 1 >= rest.length) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        `git ${subcommand} option "${token}" requires a value`
      );
    }
    spec.validateFlagValue?.(token, rest[index + 1]!);
    return 1;
  }
  if (isAllowedReadFlag(subcommand, spec, token)) return 0;
  throw new PluginRpcError(
    PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
    `git ${subcommand} option "${token}" is not allowed`,
    { reason: 'git_flag_forbidden', flag: token }
  );
}

export function validateReadGitSubcommandArgs(
  subcommand: string,
  rest: readonly string[],
  assertScopedPath: (rawPath: string) => void
): void {
  const spec = READ_GIT_SUBCOMMAND_SPECS[subcommand];
  if (!spec) {
    throw new PluginRpcError(
      PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      `git subcommand "${subcommand}" is not allowed`,
      { reason: 'git_subcommand_forbidden', subcommand }
    );
  }
  let afterDashDash = false;
  let positionalCount = 0;
  for (let i = 0; i < rest.length; i += 1) {
    const token = rest[i]!;
    if (!afterDashDash && token === '--') {
      if (!spec.allowDashDash) {
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
          `git ${subcommand} option "--" is not allowed`,
          { reason: 'git_flag_forbidden', flag: '--' }
        );
      }
      afterDashDash = true;
      continue;
    }
    if (!afterDashDash && token.startsWith('-')) {
      i += consumeReadFlag(subcommand, spec, rest, i);
      continue;
    }
    positionalCount += 1;
    if (afterDashDash || spec.positionalsArePaths) {
      assertScopedPath(token);
    } else {
      assertSafeNonPathPositional(subcommand, token);
    }
  }
  if (spec.minPositionals !== undefined && positionalCount < spec.minPositionals) {
    throw new PluginRpcError(
      PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      `git ${subcommand} requires at least ${spec.minPositionals} argument(s)`
    );
  }
  if (spec.maxPositionals !== undefined && positionalCount > spec.maxPositionals) {
    throw new PluginRpcError(
      PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      `git ${subcommand} accepts at most ${spec.maxPositionals} argument(s)`
    );
  }
}
