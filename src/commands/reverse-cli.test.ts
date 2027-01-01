import { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { tIterate } from '../core/i18n/iterate.js';
import { handInBlocks, pageRefusal, parseHandIn } from '../core/iterate-hand-in.js';
import { TYPED } from '../core/iterate-typed.js';
import { HELP_TOPICS, REVERSE_COMMANDS } from '../ipc/commands.js';
import type { IpcAction } from '../ipc/protocol.js';
import { newProgram } from './program.js';
import { registerRemovedReverseCommands, registerReverseCommand, type StdinInput } from './reverse-cli.js';

/**
 * The command-line entry itself, not `build()` called with a hand-written array.
 *
 * Commander hands an action `(positional..., options, command)` and fills an omitted optional
 * positional with `undefined`: `sessions list` is `['list', undefined]`. A test that calls
 * `build(['list'])` cannot see that shape, which is how 2.31.0 shipped a `sessions list` that
 * refused itself with "takes no arguments". This parses a real argv through the same
 * registration `cli.ts` uses.
 */

const sessionsSpec = REVERSE_COMMANDS.find((c) => c.usage.startsWith('sessions'))!;
const taskNewSpec = REVERSE_COMMANDS.find((c) => c.usage.startsWith('task-new'))!;
const taskSendSpec = REVERSE_COMMANDS.find((c) => c.usage.startsWith('task-send'))!;
const taskReadSpec = REVERSE_COMMANDS.find((c) => c.usage.startsWith('task-read'))!;
const scheduleSpec = REVERSE_COMMANDS.find((c) => c.usage.startsWith('schedule'))!;
const skillsSpec = REVERSE_COMMANDS.find((c) => c.usage.startsWith('skills'))!;
const fetchSpec = REVERSE_COMMANDS.find((c) => c.usage.startsWith('fetch-messages'))!;
const sendMessageSpec = REVERSE_COMMANDS.find((c) => c.usage.startsWith('send-message'))!;
const replySpec = REVERSE_COMMANDS.find((c) => c.usage.startsWith('reply'))!;
const editMessageSpec = REVERSE_COMMANDS.find((c) => c.usage.startsWith('edit-message'))!;

/** Parse one argv and return the action the CLI would hand to `runReverse`. */
function parse(argv: string[], spec = sessionsSpec): IpcAction {
  const program = new Command();
  program.exitOverride(); // a usage error throws instead of exiting the test process
  let action: IpcAction | undefined;
  registerReverseCommand(program, spec, (a) => {
    action = a;
  });
  program.parse(['node', 'fleetherd', ...argv]);
  if (!action) throw new Error('the action was not run');
  return action;
}

async function parseAsync(argv: string[], spec: (typeof REVERSE_COMMANDS)[number], stdin?: StdinInput): Promise<IpcAction> {
  const program = new Command();
  program.exitOverride();
  let action: IpcAction | undefined;
  registerReverseCommand(
    program,
    spec,
    (a) => {
      action = a;
    },
    stdin
  );
  await program.parseAsync(['node', 'fleetherd', ...argv]);
  if (!action) throw new Error('the action was not run');
  return action;
}

describe('sessions on the command line', () => {
  it('builds list when the optional positional is omitted', () => {
    // The exact production shape: ['list', undefined]. Both with and without options.
    expect(parse(['sessions', 'list'])).toEqual({ kind: 'sessions-list', days: undefined, limit: undefined });
    expect(parse(['sessions', 'list', '--days', '7'])).toEqual({ kind: 'sessions-list', days: 7, limit: undefined });
    expect(parse(['sessions', 'ls'])).toEqual({ kind: 'sessions-list', days: undefined, limit: undefined });
  });

  it('builds search and read, which the same phantom slot must not disturb', () => {
    expect(parse(['sessions', 'search', '查询'])).toEqual({
      kind: 'sessions-search',
      query: '查询',
      agent: undefined,
      days: undefined,
      limit: undefined,
    });
    expect(parse(['sessions', 'read', '#12'])).toEqual({
      kind: 'sessions-read',
      session: '#12',
      around: undefined,
      window: undefined,
    });
    expect(parse(['sessions', 'read', '#12', '--around', '3', '--window', '2'])).toEqual({
      kind: 'sessions-read',
      session: '#12',
      around: 3,
      window: 2,
    });
  });

  it('still refuses what is really wrong', () => {
    expect(() => parse(['sessions', 'search'])).toThrow(/needs a word/);
    expect(() => parse(['sessions', 'read'])).toThrow(/missing required argument <session>/);
    expect(() => parse(['sessions', 'frobnicate'])).toThrow(/unknown sessions action/);
    expect(() => parse(['sessions', 'list', '--around', '3'])).toThrow(/--around does not apply/);
    // The range is named, not just "too small".
    expect(() => parse(['sessions', 'read', '#12', '--turns', '0'])).toThrow(/--turns must be at least 1/);
    // One cursor cannot serve a forward resume and a tail read.
    expect(() => parse(['sessions', 'read', '#12', '--since', '5', '--turn', 'done'])).toThrow(
      /cannot be combined/
    );
    expect(() => parse(['sessions', 'read', '#12', '--since', '5', '--turns', '2'])).toThrow(
      /cannot be combined/
    );
    expect(() => parse(['sessions', 'read', '#12', '--since', '5', '--role', 'tool', '--tail', '2'])).toThrow(
      /cannot be combined/
    );
  });
});

describe('task-new on the command line', () => {
  it('allows the agent to be omitted and carries --model through unchanged', () => {
    expect(parse(['task-new', 'review the fix'], taskNewSpec)).toEqual({
      kind: 'task-new',
      agent: undefined,
      text: 'review the fix',
      cwd: undefined,
      title: undefined,
      model: undefined,
    });
    expect(parse(['task-new', 'review the fix', '--model', 'fast-model'], taskNewSpec)).toMatchObject({
      kind: 'task-new',
      model: 'fast-model',
    });
  });

  it('parses task-read --tail as an integer on the CLI', () => {
    expect(parse(['task-read', 'web:main/t1', '--tail', '20'], taskReadSpec)).toMatchObject({
      kind: 'task-read',
      topic: 'web:main/t1',
      tail: 20,
    });
    expect(() => parse(['task-read', 'web:main/t1', '--tail', 'abc'], taskReadSpec)).toThrow(/must be an integer/);
  });
});

describe('stdin `-` support for long-text commands', () => {
  const piped = (text: string): StdinInput => ({ isTTY: false, read: async () => text });

  it('reads text from stdin for all long-text commands', async () => {
    const body = "line 1 with 'single' and \"double\" quotes\nline 2\n";
    expect(await parseAsync(['task-new', '--title', 'x', '-'], taskNewSpec, piped(body))).toMatchObject({
      kind: 'task-new',
      title: 'x',
      text: body,
    });
    expect(await parseAsync(['task-send', 'web:main/t1', '-'], taskSendSpec, piped(body))).toMatchObject({
      kind: 'task-send',
      topic: 'web:main/t1',
      text: body,
    });
    expect(await parseAsync(['schedule', 'add', '--at', '+1h', '--prompt', '-'], scheduleSpec, piped(body))).toMatchObject({
      kind: 'schedule-add',
      prompt: body,
    });
    expect(await parseAsync(['schedule', 'edit', 's1', '--prompt', '-'], scheduleSpec, piped(body))).toMatchObject({
      kind: 'schedule-edit',
      id: 's1',
      prompt: body,
    });
    expect(
      await parseAsync(['skills', 'create', 'my-skill', '--description', 'd', '--body', '-'], skillsSpec, piped(body))
    ).toMatchObject({ kind: 'skills', action: 'create', name: 'my-skill', body });
    expect(
      await parseAsync(['skills', 'patch', 'my-skill', '--version', 'v1', '--content', '-'], skillsSpec, piped(body))
    ).toMatchObject({ kind: 'skills', action: 'patch', name: 'my-skill', version: 'v1', content: body });
    expect(
      await parseAsync(['skills', 'write-file', 'my-skill', 'scripts/run.sh', '--content', '-'], skillsSpec, piped(body))
    ).toMatchObject({ kind: 'skills', action: 'write-file', name: 'my-skill', file: 'scripts/run.sh', content: body });
    expect(await parseAsync(['send-message', '-'], sendMessageSpec, piped(body))).toMatchObject({
      kind: 'send-message',
      text: body,
    });
    expect(await parseAsync(['reply', 'm1', '-'], replySpec, piped(body))).toMatchObject({
      kind: 'reply',
      messageId: 'm1',
      text: body,
    });
    expect(await parseAsync(['edit-message', 'm1', '-'], editMessageSpec, piped(body))).toMatchObject({
      kind: 'edit-message',
      messageId: 'm1',
      text: body,
    });
  });

  it('gives skills patch --replace its pairs from argv, repeated or not, and its blocks from stdin', async () => {
    const patch = ['skills', 'patch', 'my-skill', '--version', 'v1'];
    expect(parse([...patch, '--replace', 'old one', 'new one', '--replace', 'old two', 'new two'], skillsSpec)).toMatchObject({
      replace: [
        { old: 'old one', new: 'new one' },
        { old: 'old two', new: 'new two' },
      ],
    });
    const blocks = '<<<<<<< SEARCH\n- step one\n=======\n- first\n>>>>>>> REPLACE\n';
    expect(await parseAsync([...patch, '--replace', '-'], skillsSpec, piped(blocks))).toMatchObject({
      kind: 'skills',
      action: 'patch',
      replace: [{ old: '- step one', new: '- first' }],
    });
    // `-` as the new text of a pair is that text, not stdin.
    expect(parse([...patch, '--replace', 'x', '-'], skillsSpec)).toMatchObject({ replace: [{ old: 'x', new: '-' }] });
  });

  it('fails closed when stdin is a TTY, empty, or requested by multiple arguments', async () => {
    await expect(
      parseAsync(['task-new', '--title', 'x', '-'], taskNewSpec, { isTTY: true, read: async () => 'ignored' })
    ).rejects.toThrow(/stdin is a terminal/);
    await expect(
      parseAsync(['task-new', '--title', 'x', '-'], taskNewSpec, piped(''))
    ).rejects.toThrow(/stdin is empty/);
    await expect(
      parseAsync(['task-new', '--title', 'x', '-'], taskNewSpec, piped('   \n\t  '))
    ).rejects.toThrow(/stdin is empty/);
  });

  it('fails with a clear removal notice for --review-by, --review, --rounds, and task-verdict instead of treating them as task text', async () => {
    for (const argv of [
      ['task-new', '--review-by', 'cx', 'fix bug'],
      ['task-new', '--review-by=cx', 'fix bug'],
      ['task-new', '--review', 'check diff', 'fix bug'],
      ['task-new', '--rounds', '2', 'fix bug'],
    ]) {
      await expect(parseAsync(argv, taskNewSpec), argv.join(' ')).rejects.toThrow(/has been removed/);
    }
    const program = new Command();
    program.exitOverride();
    registerRemovedReverseCommands(program);
    await expect(program.parseAsync(['node', 'fleetherd', 'task-verdict', 'pass'])).rejects.toThrow(/task-verdict has been removed/);
    await expect(program.parseAsync(['node', 'fleetherd', 'task-verdict'])).rejects.toThrow(/task-verdict has been removed/);
  });

  it('respects FLEETHERD_STDIN_TTY=1 forwarded from remote hosts', async () => {
    const prev = process.env.FLEETHERD_STDIN_TTY;
    process.env.FLEETHERD_STDIN_TTY = '1';
    try {
      await expect(parseAsync(['send-message', '-'], sendMessageSpec)).rejects.toThrow(/stdin is a terminal/);
    } finally {
      if (prev === undefined) delete process.env.FLEETHERD_STDIN_TTY;
      else process.env.FLEETHERD_STDIN_TTY = prev;
    }
  });
});

describe('iterate on the command line', () => {
  const iterateSpec = REVERSE_COMMANDS.find((c) => c.usage.startsWith('iterate'))!;
  const piped = (text: string): StdinInput => ({ isTTY: false, read: async () => text });

  it('reads the text from stdin at the place each action has it', async () => {
    const body = 'what: one\nverify: two\n';
    for (const word of ['next', 'ask', 'none']) {
      expect(await parseAsync(['iterate', word, '-'], iterateSpec, piped(body))).toEqual({ kind: 'iterate-hand-in', words: [word], text: body });
    }
    expect(await parseAsync(['iterate', 'verdict', 'redo', '-'], iterateSpec, piped(body))).toEqual({
      kind: 'iterate-hand-in',
      words: ['verdict', 'redo'],
      text: body,
    });
    await expect(parseAsync(['iterate', 'verdict', '-'], iterateSpec, piped(body))).rejects.toThrow(/pass, redo or drop/);
    for (const word of ['decline', 'add', 'pause', 'unneeded']) {
      expect(await parseAsync(['iterate', word, '-'], iterateSpec, piped(body))).toEqual({ kind: 'iterate-hand-in', words: [word], text: body });
    }
    for (const word of ['next', 'decline']) {
      expect(await parseAsync(['iterate', word, '12', '-'], iterateSpec, piped(body))).toEqual({ kind: 'iterate-hand-in', words: [word, '12'], text: body });
    }
    // A number on stdin is the text, not the entry.
    expect(await parseAsync(['iterate', 'add', '-'], iterateSpec, piped('12\n'))).toEqual({ kind: 'iterate-hand-in', words: ['add'], text: '12\n' });
    expect(await parseAsync(['iterate', 'page', '-'], iterateSpec, piped('# Now\n'))).toEqual({ kind: 'iterate-page-write', text: '# Now\n' });
    // A heredoc ends its text with a newline: one word of it is still a text, not an id.
    expect(await parseAsync(['iterate', 'page', '-'], iterateSpec, piped('abc123\n'))).toEqual({ kind: 'iterate-page-write', text: 'abc123\n' });
    expect(parse(['iterate', 'show'], iterateSpec)).toEqual({ kind: 'iterate-show' });
    expect(parse(['iterate', 'page'], iterateSpec)).toEqual({ kind: 'iterate-page' });
    expect(parse(['iterate', 'jobs', '12'], iterateSpec)).toEqual({ kind: 'iterate-jobs', n: 12 });
    expect(parse(['iterate', 'pause'], iterateSpec)).toEqual({ kind: 'iterate-hand-in', words: ['pause'], text: '' });
    expect(parse(['iterate', 'move', '12', 'before', '7'], iterateSpec)).toEqual({ kind: 'iterate-hand-in', words: ['move', '12', 'before', '7'], text: '' });
    expect(parse(['iterate', 'records', '--all'], iterateSpec)).toEqual({ kind: 'iterate-records', all: true });
  });

  it('reads one long setting from stdin, and gives each the name the settings have for it', async () => {
    for (const option of ['work-rules', 'check-rules', 'setup', 'checks', 'after']) {
      expect(await parseAsync(['iterate', 'set', 'a1b2c3', `--${option}`, '-', '--lines', '2'], iterateSpec, piped('one\ntwo\n')), option).toEqual({ kind: 'iterate-set', id: 'a1b2c3', typed: { lines: '2', [option]: 'one\ntwo\n' } });
    }
    expect(await parseAsync(['iterate', 'new', '/srv/app', '--direction', '-'], iterateSpec, piped('Faster.\n'))).toEqual({ kind: 'iterate-new', dir: '/srv/app', direction: 'Faster.\n', typed: {} });
    await expect(async () => parseAsync(['iterate', 'set', 'a1b2c3', '--setup', '-', '--after', '-'], iterateSpec, piped('x'))).rejects.toThrow(/only one argument may read from stdin/);
    // Every one there is comes through commander, and the daemon knows it.
    const all = Object.fromEntries(TYPED.map((name) => [name, `a ${name}`]));
    expect(parse(['iterate', 'set', 'a1b2c3', ...TYPED.flatMap((name) => [`--${name}`, `a ${name}`])], iterateSpec)).toEqual({ kind: 'iterate-set', id: 'a1b2c3', typed: all });
  });

  // The agents are told the command in core/i18n/iterate.ts, which cannot see this catalog.
  it.each(['en', 'zh-CN'] as const)('takes every command the %s messages show, and what they show is a hand-in or a page', async (locale) => {
    const shown = (['pick.handIn', 'pick.old', 'main.draft', 'main.pageHow', 'reviewer.handIn'] as const).flatMap((key) => [
      ...tIterate(locale, key).matchAll(/^fleetherd (iterate .*) - <<'EOF'\n([\s\S]*?)\nEOF$/gm),
    ]);
    expect(shown).toHaveLength(10);
    for (const [, command, body] of shown) {
      const action = await parseAsync([...command!.split(' '), '-'], iterateSpec, piped(body!));
      if (action.kind === 'iterate-page-write') {
        expect(pageRefusal(action.text.trim()), command).toBeUndefined();
        continue;
      }
      if (action.kind !== 'iterate-hand-in') throw new Error(`${command} built ${action.kind}`);
      expect(parseHandIn(action.words, action.text), command).toMatchObject({ ok: true });
    }
  });

  it('takes a line the same from the command line as from a block, whatever words are in it', () => {
    const vocabulary = ['7', '#12', '0', '1.5', 'twelve', 'mended', '修好了', 'first', 'before', 'pass', '-x', '12:', '第12条', '第', '条', 'job', '12：修好', '(12)', 'what:'];
    const lines = ['next', 'ask', 'none', 'decline', 'add', 'move', 'pause', 'unneeded', 'verdict'].flatMap((word) => {
      const one = vocabulary.map((a) => [word, a]);
      const two = one.flatMap((w) => vocabulary.map((b) => [...w, b]));
      return [[word], ...one, ...two, ...two.flatMap((w) => ['7', '条', 'why'].map((c) => [...w, c]))];
    });
    const job = 'what: a\nevidence: b\ndone: c\nverify: d\n';
    // What stdin has comes last, and ends with the newline of its here-document.
    const texts = ['', '见 3.1\n', job];
    const typed = (words: string[]): unknown => {
      try {
        const action = iterateSpec.build(words, {});
        if (action.kind !== 'iterate-hand-in') throw new Error(action.kind);
        const parsed = parseHandIn(action.words, action.text);
        return parsed.ok ? parsed.hand : 'refused';
      } catch {
        return 'refused';
      }
    };
    const taken = texts.map((text) => {
      const same = lines.filter((words) => {
        const { hands, wrong } = handInBlocks(`\`\`\`\niterate ${words.join(' ')}\n${text}\`\`\``);
        const block = wrong.length ? 'refused' : hands[0];
        expect(block, `${words.join(' ')}\n${text}`).toEqual(typed(text ? [...words, text] : words));
        return block !== 'refused';
      });
      return same.length / lines.length;
    });
    // Not all of them refused, which would be the same as well.
    for (const share of taken) expect(share).toBeGreaterThan(0.3);
  });

  it.each(['en', 'zh-CN'] as const)('takes every command the %s messages about the list show, and each is what it is shown for', async (locale) => {
    const read = async (key: 'pick.handIn' | 'pick.old' | 'chat.how' | 'work.how'): Promise<string[]> => {
      const kinds: string[] = [];
      for (const [, command, body] of tIterate(locale, key).matchAll(/^fleetherd (iterate .*) - <<'EOF'\n([\s\S]*?)\nEOF$/gm)) {
        const action = await parseAsync([...command!.split(' '), '-'], iterateSpec, piped(body!));
        if (action.kind !== 'iterate-hand-in') {
          kinds.push(action.kind);
          continue;
        }
        const parsed = parseHandIn(action.words, action.text);
        kinds.push(parsed.ok ? parsed.hand.kind : `${command}: ${parsed.error}`);
      }
      // Named in a sentence, whole.
      for (const [, command] of tIterate(locale, key).matchAll(/`fleetherd (iterate (?:move|jobs|records|set --|show|start|resume)[^`]*)`/g)) kinds.push(parse(command!.split(' '), iterateSpec).kind);
      return kinds;
    };
    expect(await read('pick.handIn')).toEqual(['next', 'decline', 'ask', 'iterate-page-write', 'none']);
    expect(await read('pick.old')).toEqual(['add']);
    expect(await read('chat.how')).toEqual(['add', 'iterate-hand-in', 'iterate-jobs', 'iterate-jobs', 'iterate-records', 'iterate-set', 'iterate-show', 'iterate-start', 'iterate-resume']);
    expect(await read('work.how')).toEqual(['unneeded']);
  });
});

describe('schedule edit on the command line', () => {
  it('builds an edit from the id and its options', () => {
    expect(parse(['schedule', 'edit', 'a1b2c3', '--agent', 'oc'], scheduleSpec)).toMatchObject({
      kind: 'schedule-edit',
      id: 'a1b2c3',
      agent: 'oc',
    });
  });

  it('requires a unit on schedule --timeout for add, edit, background and bg, while leaving --wait and ask untouched', () => {
    const askSpec = REVERSE_COMMANDS.find((c) => c.usage.startsWith('ask'))!;
    for (const raw of ['1500', '  1500  ']) {
      expect(() => parse(['schedule', 'add', '--cron', '0 8 * * *', '--bash', 'true', '--timeout', raw], scheduleSpec)).toThrow(/unit/i);
      expect(() => parse(['schedule', 'edit', 'a1b2c3', '--timeout', raw], scheduleSpec)).toThrow(/unit/i);
      expect(() => parse(['schedule', 'background', '--bash', 'true', '--timeout', raw], scheduleSpec)).toThrow(/unit/i);
      expect(() => parse(['schedule', 'bg', '--bash', 'true', '--timeout', raw], scheduleSpec)).toThrow(/unit/i);
    }
    expect(parse(['schedule', 'add', '--cron', '0 8 * * *', '--bash', 'true', '--timeout', '1500ms'], scheduleSpec)).toMatchObject({
      kind: 'schedule-add',
      timeoutMs: 1_500,
    });
    expect(parse(['schedule', 'edit', 'a1b2c3', '--timeout', '1500s'], scheduleSpec)).toMatchObject({
      kind: 'schedule-edit',
      id: 'a1b2c3',
      timeoutMs: 1_500_000,
    });
    expect(parse(['schedule', 'background', '--bash', 'true', '--timeout', '1500ms'], scheduleSpec)).toMatchObject({
      kind: 'schedule-add',
      timeoutMs: 1_500,
    });
    expect(parse(['schedule', 'bg', '--bash', 'true', '--timeout', '1500s'], scheduleSpec)).toMatchObject({
      kind: 'schedule-add',
      timeoutMs: 1_500_000,
    });
    expect(parse(['schedule', 'run', 'a1b2c3', '--wait', '1500'], scheduleSpec)).toEqual({ kind: 'schedule-op', id: 'a1b2c3', op: 'run', waitMs: 1_500 });
    expect(parse(['ask', 'ok?', 'yes', 'no', '--timeout', '1500'], askSpec)).toMatchObject({ kind: 'ask', timeoutMs: 1_500 });
  });
});

describe('global options beside a command\'s own', () => {
  /**
   * Through the real top-level command (program.ts), whose `-c, --config` and `--version` share
   * their names with every command's `-c, --channel` and with `skills patch --version`.
   */
  function parseTop(argv: string[], spec: (typeof REVERSE_COMMANDS)[number]): { action?: IpcAction; out: string; config?: string } {
    const program = newProgram('9.9.9');
    let out = '';
    program.exitOverride().configureOutput({ writeOut: (s) => void (out += s) });
    let action: IpcAction | undefined;
    registerReverseCommand(program, spec, (a) => {
      action = a;
    });
    try {
      program.parse(['node', 'fleetherd', ...argv]);
    } catch (e) {
      if ((e as { code?: string }).code !== 'commander.version') throw e;
    }
    const config = program.opts().config as string | undefined;
    return { ...(action ? { action } : {}), out, ...(config ? { config } : {}) };
  }

  it('gives skills patch its own --version instead of printing the CLI\'s', () => {
    const r = parseTop(['skills', 'patch', 'deploy-check', '--version', 'abc123', '--content', 'x'], skillsSpec);
    expect(r.out).toBe('');
    expect(r.action).toMatchObject({ kind: 'skills', action: 'patch', name: 'deploy-check', version: 'abc123' });
  });

  it('gives -c after a command to that command as --channel, not to the config file', () => {
    const r = parseTop(['fetch-messages', '-c', 'main/abc'], fetchSpec);
    expect(r.config).toBeUndefined();
    expect(r.action).toMatchObject({ kind: 'fetch-messages', channelId: 'main/abc' });
  });

  it('still reads the global options before the command', () => {
    expect(parseTop(['--version'], fetchSpec).out.trim()).toBe('9.9.9');
    const r = parseTop(['-c', '/tmp/x.yaml', 'fetch-messages'], fetchSpec);
    expect(r.config).toBe('/tmp/x.yaml');
    expect(r.action).toMatchObject({ kind: 'fetch-messages', channelId: undefined });
  });
});

describe('--channel in a command\'s --help', () => {
  function helpOf(spec: (typeof REVERSE_COMMANDS)[number]): string {
    const program = new Command();
    registerReverseCommand(program, spec, () => undefined);
    return program.commands[0]!.helpInformation();
  }

  it('says what a reading command reads, not where it posts', () => {
    const help = helpOf(fetchSpec);
    expect(help).toMatch(/--channel <id>\s+which conversation to read/);
    expect(help).not.toContain('where to post');
    expect(helpOf(sendMessageSpec)).toMatch(/--channel <id>\s+where to post/);
  });

  it('leaves it out for a command that refuses it, and still gives that command its sentence', () => {
    expect(helpOf(sessionsSpec)).not.toContain('--channel');
    expect(() => parse(['sessions', 'list', '-c', 'main/abc'])).toThrow(/--channel does not apply/);
  });
});

describe('the quick reference on the help pages', () => {
  /** What each placeholder of an example stands for, as the command would be given it. */
  const VALUES: Record<string, string> = {
    '<action>': 'manage.view',
    '<agent>': 'cx',
    '<id>': 's1',
    '<message>': '40',
    '<name>': 'deploy-check',
    '<plugin>': 'iteration',
    '<session>': '12',
    '<topic>': 'web:main/c1000000',
    '<v>': 'abc123',
    '<why>': 'the data feed is down',
    '[json]': '{}',
  };

  /** A shell line's words, quotes removed, up to its redirection or heredoc. */
  function argvOf(line: string): string[] {
    const words = [...line.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!);
    const end = words.findIndex((w) => w === '<' || w === '>' || w.startsWith('<<'));
    return (end < 0 ? words : words.slice(0, end)).map((w) => {
      if (!/^(<[a-z]+>|\[[a-z]+\])$/.test(w)) return w;
      const value = VALUES[w];
      if (!value) throw new Error(`no value for the placeholder ${w}`);
      return value;
    });
  }

  it('parses every example as the command it shows', async () => {
    const examples = HELP_TOPICS.flatMap((t) => (t.quick ?? []).map(([example]) => example));
    expect(examples.length).toBeGreaterThan(20);
    for (const example of examples) {
      const [fh, name, ...rest] = argvOf(example);
      expect(fh, example).toBe('fh');
      const spec = REVERSE_COMMANDS.find((c) => c.usage.split(' ')[0] === name);
      expect(spec, example).toBeDefined();
      const action = await parseAsync([name!, ...rest], spec!, { isTTY: false, read: async () => 'a long text\n' });
      expect(action.kind, example).toBeTruthy();
    }
  });
});

describe('iterate panel operations on the command line', () => {
  const iterateSpec = REVERSE_COMMANDS.find((c) => c.usage.startsWith('iterate'))!;
  const piped = (text: string): StdinInput => ({ isTTY: false, read: async () => text });

  it('accepts variadic job numbers and reads stdin `-` for refuse, back, and skip', async () => {
    expect(parse(['iterate', 'accept', '1', '2', '3', '4', '--id', 'a1b2c3'], iterateSpec)).toEqual({
      kind: 'iterate-op',
      id: 'a1b2c3',
      op: { op: 'accept', items: [1, 2, 3, 4] },
    });
    const body = 'line one\nline two';
    expect(await parseAsync(['iterate', 'refuse', '12', '-', '--id', 'a1b2c3'], iterateSpec, piped(body))).toEqual({
      kind: 'iterate-op',
      id: 'a1b2c3',
      op: { op: 'refuse', item: 12, reason: body },
    });
    expect(await parseAsync(['iterate', 'back', '12', '-'], iterateSpec, piped(body))).toEqual({
      kind: 'iterate-op',
      op: { op: 'back', item: 12, text: body },
    });
    expect(await parseAsync(['iterate', 'skip', '12', '-'], iterateSpec, piped(body))).toEqual({
      kind: 'iterate-op',
      op: { op: 'skip', item: 12, reason: body },
    });
    expect(await parseAsync(['iterate', 'skip', '-'], iterateSpec, piped(body))).toEqual({
      kind: 'iterate-op',
      op: { op: 'skip', reason: body },
    });
    expect(parse(['iterate', 'go', '12', '--id', 'a1b2c3'], iterateSpec)).toEqual({
      kind: 'iterate-op',
      id: 'a1b2c3',
      op: { op: 'go', item: 12 },
    });
    expect(parse(['iterate', 'after', '--id', 'a1b2c3'], iterateSpec)).toEqual({
      kind: 'iterate-op',
      id: 'a1b2c3',
      op: { op: 'after' },
    });
  });

  it('parses when, verify, routine add/edit/drop/list (with stdin), and set --daily-tokens', async () => {
    expect(parse(['iterate', 'when', '12', 'now', '--id', 'a1b2c3'], iterateSpec)).toEqual({
      kind: 'iterate-op',
      id: 'a1b2c3',
      op: { op: 'when', item: 12, at: null },
    });
    expect(parse(['iterate', 'verify', '12', 'off', '--id', 'a1b2c3'], iterateSpec)).toEqual({
      kind: 'iterate-op',
      id: 'a1b2c3',
      op: { op: 'verify', item: 12, need: false },
    });
    expect(parse(['iterate', 'routine', 'list', '--id', 'a1b2c3'], iterateSpec)).toEqual({
      kind: 'iterate-op',
      id: 'a1b2c3',
      op: { op: 'routineList' },
    });
    const body = 'Check all dependencies\nand report issues';
    expect(
      await parseAsync(['iterate', 'routine', 'add', '--id', 'a1b2c3', '--cron', '0 9 * * *', '--what', '-', '--verify', 'npm test'], iterateSpec, piped(body))
    ).toEqual({
      kind: 'iterate-op',
      id: 'a1b2c3',
      op: { op: 'routine', cron: '0 9 * * *', what: body, verify: 'npm test' },
    });
    expect(
      await parseAsync(['iterate', 'routine', 'edit', 'rt01', '--verify', '-', '--enabled', 'off'], iterateSpec, piped('run e2e'))
    ).toEqual({
      kind: 'iterate-op',
      op: { op: 'routineEdit', id: 'rt01', verify: 'run e2e', off: true },
    });
    expect(parse(['iterate', 'routine', 'drop', 'rt01', '--id', 'a1b2c3'], iterateSpec)).toEqual({
      kind: 'iterate-op',
      id: 'a1b2c3',
      op: { op: 'routineDrop', id: 'rt01' },
    });
    expect(parse(['iterate', 'set', 'a1b2c3', '--daily-tokens', '50000'], iterateSpec)).toEqual({
      kind: 'iterate-set',
      id: 'a1b2c3',
      typed: { 'daily-tokens': '50000' },
    });
  });
});
