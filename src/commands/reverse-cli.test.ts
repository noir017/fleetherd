import { Command } from 'commander';
import { describe, expect, it } from 'vitest';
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

  it('parses task-read --lines as an integer on the CLI and refuses --tail with guidance', () => {
    expect(parse(['task-read', 'web:main/t1', '--lines', '20'], taskReadSpec)).toMatchObject({
      kind: 'task-read',
      topic: 'web:main/t1',
      lines: 20,
    });
    expect(() => parse(['task-read', 'web:main/t1', '--lines', 'abc'], taskReadSpec)).toThrow(/must be an integer/);
    expect(() => parse(['task-read', 'web:main/t1', '--tail', '20'], taskReadSpec)).toThrow(/--lines.*--limit/);
    expect(() => parse(['task-read', 'web:main/t1', '--tail'], taskReadSpec)).toThrow(/--lines.*--limit/);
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

