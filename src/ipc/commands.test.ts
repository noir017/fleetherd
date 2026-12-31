import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  HELP_QUICK_MAX,
  HELP_TOPICS,
  READ_FILTER_OPTIONS,
  REVERSE_COMMANDS,
  actionsOf,
  commandHint,
  helpCommandWords,
  isBridgedCommand,
  optionActions,
  renderHelpCommand,
  renderHelpIndex,
  renderHelpTopic,
} from './commands.js';
import { parseIpcRequest, type IpcAction } from './protocol.js';

/**
 * The catalog as the agent meets it: through `fleetherd help`, and through commander parsing
 * `schedule …` into an action. The help pages are the only place the commands that are not native
 * tools are documented to the agent (the skill points here), so "every command is on a page" is a
 * property worth pinning.
 */

const spec = (usage: string) => REVERSE_COMMANDS.find((c) => c.usage.startsWith(usage))!;
const schedule = (positionals: string[], opts: Record<string, unknown> = {}): IpcAction => spec('schedule').build(positionals, opts);

describe('help topics', () => {
  it('puts every command on a page that exists, and every page has something on it or to say', () => {
    const names = new Set(HELP_TOPICS.map((t) => t.name));
    for (const c of REVERSE_COMMANDS) expect(names.has(c.topic)).toBe(true);
    for (const t of HELP_TOPICS) {
      const commands = REVERSE_COMMANDS.filter((c) => c.topic === t.name);
      expect(commands.length + t.notes.length).toBeGreaterThan(0);
    }
  });

  it('the index names every topic on one line each', () => {
    const index = renderHelpIndex();
    for (const t of HELP_TOPICS) expect(index).toMatch(new RegExp(`^  ${t.name}\\s+${t.summary.slice(0, 20)}`, 'm'));
  });

  it('the index also names the commands, so a topic name is not mistaken for one', () => {
    // `fleetherd history` / `status` / `agents` were typed as commands seven times in a week.
    const index = renderHelpIndex();
    expect(index).toMatch(/^ +commands: fetch-messages$/m);
    expect(index).toMatch(/^ +commands: send-message, reply, edit-message, react, delete$/m);
    expect(index).toContain('task-agents');
    expect(index).toContain('sessions');
  });

  it('points a name that is not a command at the nearest one, or at its topic', () => {
    // A help topic is a page, not a command.
    expect(commandHint('history')).toMatch(/help topic.*help history/);
    // `status` and `agents` are the tails of real commands.
    expect(commandHint('status')).toBe('Did you mean `task-status`?');
    expect(commandHint('agents')).toBe('Did you mean `task-agents`?');
    expect(commandHint('task')).toBe('Did you mean `tasks`?');
    // A typo is still found.
    expect(commandHint('sesions')).toBe('Did you mean `sessions`?');
    expect(commandHint('frobnicate')).toBeUndefined();
  });

  it('says nothing about where the agent is running — only what the commands do', () => {
    // The framing the injected hint was removed for ("your replies reach the user automatically")
    // must not come back through the page the skill sends an agent to.
    expect(renderHelpIndex()).not.toMatch(/reach the user|gateway tools/i);
  });

  it('the bundled skill names every topic, since the skill is how an agent finds them', () => {
    // skill/SKILL.md is static markdown, so its topic table is a copy; this keeps it whole.
    const skill = readFileSync(fileURLToPath(new URL('../../skill/SKILL.md', import.meta.url)), 'utf8');
    for (const t of HELP_TOPICS) expect(skill, t.name).toContain(`| \`${t.name}\` |`);
    expect(skill).not.toMatch(/streams back|reach the user automatically|you are running inside/i);
    // High-frequency command quick reference avoids a second `fleetherd help <topic>` hop.
    for (const cmd of ['task-new', 'task-send', 'task-read', 'task-agents', 'sessions search', 'sessions list', 'sessions read', 'skills search', 'skills show', 'skills patch']) {
      expect(skill, cmd).toContain(cmd);
    }
    // super skill no longer forces an upfront `fleetherd help tasks` hop and documents batching + stdin `-`.
    const superSkill = readFileSync(fileURLToPath(new URL('../../skill-super/SKILL.md', import.meta.url)), 'utf8');
    expect(superSkill).not.toMatch(/run\s+`fleetherd help tasks`\s+once before the first one/i);
    expect(superSkill).toContain("<<'EOF'");
    expect(superSkill).toContain('last 20 lines of each message');
  });

  it('a topic page carries its commands, their flags and its rules', () => {
    const page = renderHelpTopic('schedule')!;
    expect(page).toContain('fleetherd schedule <action> [id]');
    expect(page).toContain('--cron <expr>');
    expect(page).toContain('-c, --channel <id>');
    // The rule that makes the whole feature worth having must be on the page the agent reads.
    expect(page).toMatch(/rather than a scheduling tool built into your own harness/);
    expect(page).toMatch(/--prompt with --session fixed/);
    expect(page).not.toMatch(/lives 24h/);
    // Where the accepted models are listed, so nobody passes a wrong one to read the refusal's list.
    expect(page).toMatch(/--model <id>\s+add\/edit: .*`fleetherd task-agents <agent>`/);
  });

  it('opens the long pages with a quick reference of at most HELP_QUICK_MAX lines', () => {
    // help tasks and help schedule are ~10 KB; agents cut them with `head -60` and missed the rest.
    for (const name of ['tasks', 'schedule', 'sessions', 'skills', 'iterate']) {
      expect(HELP_TOPICS.find((t) => t.name === name)!.quick?.length, name).toBeGreaterThan(0);
    }
    for (const t of HELP_TOPICS.filter((x) => x.quick)) {
      const lines = renderHelpTopic(t.name)!.split('\n');
      expect(lines[2], t.name).toMatch(/^Quick reference \(`fleetherd help \S+ <(command|action)>`/);
      const block = lines.slice(2, lines.indexOf('', 2));
      expect(block.length, t.name).toBeLessThanOrEqual(HELP_QUICK_MAX);
      for (const line of block.slice(1)) expect(line, t.name).toMatch(/^ {2}fleetherd \S.*  # \S/);
    }
    expect(renderHelpTopic('schedule')).toMatch(/^Quick reference \(`fleetherd help schedule <action>`/m);
    expect(renderHelpTopic('tasks')).toMatch(/^Quick reference \(`fleetherd help tasks <command>`/m);
  });

  it('shows one command of a page: its options, its examples and the notes about it', () => {
    const part = renderHelpCommand('tasks', 'task-read')!;
    expect(part).toMatch(/^task-read — one part of `fleetherd help tasks`/);
    expect(part).toContain('  fleetherd task-read <topic>');
    expect(part).toContain('--reply');
    expect(part).toMatch(/^Examples:\n {2}fleetherd task-read <topic> --reply/m);
    expect(part).toMatch(/`task-read <topic> --reply` is the last turn/);
    // Not the other commands, their flags or the notes only about them.
    expect(part).not.toContain('fleetherd task-new <text>');
    expect(part).not.toContain('--worktree');
    expect(part).not.toMatch(/task-new proposes ONE sub-task/);
    // A rule about the whole topic, naming no command or flag, comes along.
    expect(part).toMatch(/Web UI only: each sub-agent/);
    expect(part.length).toBeLessThan(renderHelpTopic('tasks')!.length / 2);
    expect(renderHelpCommand('TASKS', 'Task-Read')).toBe(part);
  });

  it('shows one action of a command typed `<command> <action>`, with that action\'s options only', () => {
    const log = renderHelpCommand('schedule', 'log')!;
    expect(log).toContain('  fleetherd schedule log <id> [--run <n>]');
    expect(log).toContain('--run <n>');
    expect(log).toContain('-c, --channel <id>');
    expect(log).not.toContain('--cron');
    expect(log).toMatch(/`log <id> \[--run <n>\]` prints the full log/);
    expect(log).not.toMatch(/`run <id>` runs it once/);
    expect(log).toMatch(/rather than a scheduling tool built into your own harness/);

    const add = renderHelpCommand('schedule', 'add')!;
    expect(add).toContain('--cron <expr>');
    expect(add).not.toContain('--run <n>');
    expect(add).not.toContain('--wait [duration]');
    expect(add).toMatch(/--prompt with --session fixed/);
    expect(add).not.toMatch(/lives 24h/);
    expect(add).toMatch(/^Examples:\n {2}fleetherd schedule add /m);

    // `sessions read` is typed two ways; the shared read filters are read's alone.
    const read = renderHelpCommand('sessions', 'read')!;
    expect(read).toContain('  fleetherd sessions read <session> [--around <message>] [--window]');
    expect(read).toContain('  fleetherd sessions read <session> [filters]');
    expect(read).toContain('--role <role>');
    const search = renderHelpCommand('sessions', 'search')!;
    expect(search).toContain('--tools');
    expect(search).not.toMatch(/^ {6}--role/m);
    expect(search).not.toMatch(/^ {6}--around/m);

    // A `|` inside the brackets of a synopsis does not split it.
    expect(renderHelpCommand('skills', 'patch')).toContain('  fleetherd skills patch <name> --version … (--content … | --replace <old> <new>)');
    expect(renderHelpCommand('skills', 'replace')).toBeUndefined();
  });

  it('gives every option of a command typed `<command> <action>` the actions it is for', () => {
    // The part views are cut by the `add/edit:` prefix of each option's description; an option
    // without one would show on every action's part.
    for (const spec of REVERSE_COMMANDS) {
      const actions = actionsOf(spec);
      if (!actions) continue;
      expect(actions.length, spec.usage).toBeGreaterThan(1);
      for (const a of actions) expect(renderHelpCommand(spec.topic, a.name), `${spec.usage}: ${a.name}`).toBeDefined();
      for (const opt of spec.options) expect(optionActions(opt, actions), `${spec.usage}: ${opt.flags}`).toBeDefined();
    }
    expect(helpCommandWords('schedule')).toEqual(expect.arrayContaining(['add', 'list', 'show', 'log', 'edit', 'run', 'rm']));
    expect(helpCommandWords('tasks')).toContain('task-read');
    expect(helpCommandWords('nope')).toEqual([]);
  });

  it('gives a page with one command all of its notes, and nothing for a name it does not have', () => {
    expect(renderHelpCommand('files', 'send-file')).toMatch(/Where you have a send_file tool/);
    expect(renderHelpCommand('tasks', 'nope')).toBeUndefined();
    expect(renderHelpCommand('nope', 'tasks')).toBeUndefined();
  });

  it('answers undefined for a page that does not exist (the CLI then tries a command name)', () => {
    expect(renderHelpTopic('nope')).toBeUndefined();
    expect(renderHelpTopic('SCHEDULE')).toBeDefined();
  });

  it('leaves --channel off the pages of the commands that refuse it', () => {
    // Each of these refuses the flag with its own sentence; a page that lists it anyway is the
    // mismatch that made `tasks -c web:main` look supported (reported 11-07).
    for (const topic of ['tasks', 'pods', 'skills', 'sessions', 'voice', 'channels', 'config', 'iterate']) {
      expect(renderHelpTopic(topic), topic).not.toContain('-c, --channel <id>');
    }
    // The ones that do take it still say so.
    expect(renderHelpTopic('messages')).toContain('-c, --channel <id>');
    expect(renderHelpTopic('files')).toContain('-c, --channel <id>');
  });
});

describe('task commands', () => {
  it('builds task-read’s --full and --tail, task-send’s --interrupt, and task-status', () => {
    expect(spec('task-read').build(['web:main/t1'], { full: true, tail: 20, limit: 5 })).toEqual({
      kind: 'task-read',
      topic: 'web:main/t1',
      limit: 5,
      full: true,
      tail: 20,
    });
    expect(spec('task-send').build(['web:main/t1', 'go'], { interrupt: true })).toEqual({
      kind: 'task-send',
      topic: 'web:main/t1',
      text: 'go',
      interrupt: true,
    });
    expect(spec('task-send').build(['web:main/t1', 'go'], { forward: 'web:main/t2' })).toEqual({
      kind: 'task-send',
      topic: 'web:main/t1',
      text: 'go',
      forward: 'web:main/t2',
    });
    expect(spec('task-status').build(['web:main/t1'], {})).toEqual({ kind: 'task-status', topic: 'web:main/t1' });
  });

  it('builds task-new’s review loop and task-verdict, refusing the halves that cannot run alone', () => {
    expect(spec('task-new').build(['go'], { agent: 'cc', reviewBy: 'cx', review: 'check it', rounds: 2 })).toEqual({
      kind: 'task-new',
      agent: 'cc',
      text: 'go',
      reviewBy: 'cx',
      review: 'check it',
      rounds: 2,
    });
    expect(() => spec('task-new').build(['go'], { reviewBy: 'cx' })).toThrow(/--review-by and --review go together/);
    expect(() => spec('task-new').build(['go'], { review: 'check it' })).toThrow(/--review-by and --review go together/);
    expect(() => spec('task-new').build(['go'], { rounds: 2 })).toThrow(/--rounds applies only with --review-by/);
    expect(spec('task-verdict').build(['changes'], {})).toEqual({ kind: 'task-verdict', verdict: 'changes' });
    expect(() => spec('task-verdict').build(['maybe'], {})).toThrow(/pass, nits or changes/);
  });

  it('builds task-new --worktree with an optional name', () => {
    expect(spec('task-new').build(['go'], { worktree: true, title: 'Fix Bug' })).toEqual({
      kind: 'task-new',
      text: 'go',
      title: 'Fix Bug',
      worktree: true,
    });
    expect(spec('task-new').build(['go'], { worktree: 'feat-a' })).toEqual({
      kind: 'task-new',
      text: 'go',
      worktree: 'feat-a',
    });
    expect(() => spec('task-new').build(['go'], { worktree: '   ' })).toThrow(/--worktree name cannot be empty/);
  });

  it('task-agents lists every agent, or one in full when it names one', () => {
    expect(spec('task-agents').usage).toBe('task-agents [agent]');
    expect(spec('task-agents').build([], {})).toEqual({ kind: 'task-agents' });
    expect(spec('task-agents').build(['gt'], {})).toEqual({ kind: 'task-agents', agent: 'gt' });
    expect(() => spec('task-agents').build([], { channel: 'web:main' })).toThrow(/--channel does not apply/);
  });

  it('parses task-new --option as key=value pairs, comma-separated and repeatable', () => {
    const flag = spec('task-new').options.find((o) => o.flags.startsWith('--option'))!;
    const parse = flag.parse as (v: string, prev?: Record<string, string>) => Record<string, string>;
    expect(parse(' account = alice@example.com ,region=eu')).toEqual({ account: 'alice@example.com', region: 'eu' });
    // Commander hands each repeat the result so far; a value may itself hold `=`.
    expect(parse('token=a=b', parse('account=alice'))).toEqual({ account: 'alice', token: 'a=b' });
    expect(spec('task-new').build(['go'], { agent: 'gt', option: { account: 'alice' } })).toMatchObject({
      kind: 'task-new',
      agent: 'gt',
      options: { account: 'alice' },
    });
    expect(() => parse('account')).toThrow(/key=value pairs separated by commas.*"account"/);
    expect(() => parse('account=a,')).toThrow(/got ""/);
    expect(() => parse('=a')).toThrow(/key=value/);
    expect(() => parse('account=')).toThrow(/key=value/);
    expect(() => parse('model=opus')).toThrow(/use --model/);
    expect(() => parse('account=b', { account: 'a' })).toThrow(/names "account" twice/);
    // An id that names an Object.prototype member is just an id: never a prototype write, never "twice".
    expect(Object.getPrototypeOf(parse('__proto__=x'))).toBe(Object.prototype);
    expect(parse('constructor=x')).toEqual({ constructor: 'x' });
  });

  it('task-read reuses the sessions-read filters, and its own --tail stays out of them', () => {
    const action = spec('task-read').build(['t'], {
      role: 'tool',
      turn: 'done',
      grep: 'test',
      tail: 5,
    }) as Extract<IpcAction, { kind: 'task-read' }>;
    expect(action).toMatchObject({ role: 'tool', turn: 'done', grep: 'test', tail: 5 });
    expect(spec('task-read').build(['t'], { since: 12 })).toMatchObject({ since: 12 });
    // One `--tail`, two meanings: task-read's is lines of each message, so it must not be taken
    // for the tool-row count sessions read refuses without --role tool.
    expect(() => spec('task-read').build(['t'], { turns: 2, tail: 5 })).not.toThrow();
    expect(spec('task-read').build(['t'], { turns: 2, tail: 5 })).toMatchObject({ turns: 2, tail: 5 });
    // The same validation as sessions read, from the same builder.
    expect(() => spec('task-read').build(['t'], { role: 'bot' })).toThrow(/--role must be user, agent or tool/);
    expect(() => spec('task-read').build(['t'], { turn: 'soon' })).toThrow(/--turn takes last, done/);
    expect(() => spec('task-read').build(['t'], { turn: 'last', turns: 2 })).toThrow(/use one/);
    // A page of a forward read: the first five after #3.
    expect(spec('task-read').build(['t'], { since: 3, limit: 5 })).toMatchObject({ since: 3, limit: 5 });
    expect(() => spec('task-read').build(['t'], { tail: 0 })).toThrow(/--tail must be between 1 and 500/);
    expect(() => spec('task-read').build(['t'], { tail: 501 })).toThrow(/--tail must be between 1 and 500/);
    expect(spec('task-read').options.find((o) => o.flags.includes('--tail'))?.parse?.('20')).toBe(20);
  });

  it('task-read --reply stands alone: it selects the turn itself', () => {
    expect(spec('task-read').build(['t'], { reply: true })).toEqual({ kind: 'task-read', topic: 't', reply: true });
    // `--full` is the one it tolerates: the reply is whole either way, and agents type them together.
    expect(spec('task-read').build(['t'], { reply: true, full: true })).toEqual({ kind: 'task-read', topic: 't', reply: true });
    for (const extra of [{ limit: 5 }, { tail: 3 }, { role: 'agent' }, { turn: 'last' }, { grep: 'x' }]) {
      expect(() => spec('task-read').build(['t'], { reply: true, ...extra })).toThrow(/--reply reads one turn's whole reply/);
    }
  });

  it('refuses --channel: each names its conversation itself', () => {
    for (const usage of ['task-agents', 'tasks', 'task-new', 'task-send', 'task-read', 'task-status', 'task-stop']) {
      expect(() => spec(usage).build(['t'], { channel: 'c1' }), usage).toThrow(/names its conversation itself/);
    }
  });
});

describe('skills <action>', () => {
  const skills = (positionals: string[], opts: Record<string, unknown> = {}): IpcAction => spec('skills').build(positionals, opts);

  it('maps the read and write actions onto one IpcAction', () => {
    expect(skills(['list'])).toEqual({ kind: 'skills', action: 'list' });
    expect(skills(['show', 'deploy-check'])).toEqual({ kind: 'skills', action: 'show', name: 'deploy-check' });
    expect(skills(['show', 'deploy-check', 'references/api.md'])).toEqual({
      kind: 'skills',
      action: 'show',
      name: 'deploy-check',
      file: 'references/api.md',
    });
    expect(skills(['create', 'deploy-check'], { description: 'when deploying', body: '# Steps' })).toEqual({
      kind: 'skills',
      action: 'create',
      name: 'deploy-check',
      description: 'when deploying',
      body: '# Steps',
    });
    expect(skills(['patch', 'deploy-check'], { version: 'abc123', content: 'x' })).toEqual({
      kind: 'skills',
      action: 'patch',
      name: 'deploy-check',
      version: 'abc123',
      content: 'x',
    });
    expect(skills(['write-file', 'deploy-check', 'references/api.md'], { content: 'API' })).toEqual({
      kind: 'skills',
      action: 'write-file',
      name: 'deploy-check',
      file: 'references/api.md',
      content: 'API',
    });
    expect(skills(['remove-file', 'deploy-check', 'references/api.md'])).toEqual({
      kind: 'skills',
      action: 'remove-file',
      name: 'deploy-check',
      file: 'references/api.md',
    });
    expect(skills(['revert', 'deploy-check', '001-abc'])).toEqual({ kind: 'skills', action: 'revert', name: 'deploy-check', id: '001-abc' });
    for (const action of ['archive', 'restore', 'pin', 'unpin', 'history']) {
      expect(skills([action, 'deploy-check'])).toEqual({ kind: 'skills', action, name: 'deploy-check' });
    }
    expect(skills(['create', 'deploy-check'], { description: 'check deploy', category: '自定义' })).toEqual({
      kind: 'skills',
      action: 'create',
      name: 'deploy-check',
      description: 'check deploy',
      category: '自定义',
    });
    expect(skills(['category', 'deploy-check', '自定义'])).toEqual({
      kind: 'skills',
      action: 'category',
      name: 'deploy-check',
      category: '自定义',
    });
    expect(skills(['category', 'deploy-check'], { category: '运维' })).toEqual({
      kind: 'skills',
      action: 'category',
      name: 'deploy-check',
      category: '运维',
    });
    expect(skills(['category', 'deploy-check'])).toEqual({
      kind: 'skills',
      action: 'category',
      name: 'deploy-check',
    });
  });

  it('refuses a write without the version show printed, and a create without a description', () => {
    expect(() => skills(['patch', 'deploy-check'], { content: 'x' })).toThrow(/needs --version/);
    expect(() => skills(['patch', 'deploy-check'], { version: 'abc123' })).toThrow(/needs --content/);
    expect(() => skills(['create', 'deploy-check'])).toThrow(/needs --description/);
    expect(() => skills(['write-file', 'deploy-check', 'references/a.md'])).toThrow(/needs --content/);
  });

  it('passes show --raw through, beside --again', () => {
    expect(skills(['show', 'deploy-check'], { raw: true })).toEqual({ kind: 'skills', action: 'show', name: 'deploy-check', raw: true });
  });

  it('builds patch --replace from <old> <new> pairs, and from SEARCH/REPLACE blocks', () => {
    const v = { version: 'abc123' };
    expect(skills(['patch', 'deploy-check'], { ...v, replace: ['old one', 'new one', 'old two', ''] })).toEqual({
      kind: 'skills',
      action: 'patch',
      name: 'deploy-check',
      version: 'abc123',
      replace: [
        { old: 'old one', new: 'new one' },
        { old: 'old two', new: '' },
      ],
    });
    // What `--replace -` reads from stdin, and what a tool call passes as its one string.
    const blocks = [
      '<<<<<<< SEARCH',
      '- step one',
      '- step two',
      '=======',
      '- the only step',
      '>>>>>>> REPLACE',
      '',
      '<<<<<<< SEARCH',
      'gone',
      '=======',
      '>>>>>>> REPLACE',
      '',
    ].join('\n');
    expect(skills(['patch', 'deploy-check'], { ...v, replace: blocks })).toMatchObject({
      replace: [
        { old: '- step one\n- step two', new: '- the only step' },
        { old: 'gone', new: '' },
      ],
    });
    expect(skills(['patch', 'deploy-check'], { ...v, replace: [blocks] })).toMatchObject({ replace: [{ old: '- step one\n- step two' }, { old: 'gone' }] });
  });

  it('refuses --replace that is not pairs or blocks, has nothing to find, or comes with --content', () => {
    const v = { version: 'abc123' };
    expect(() => skills(['patch', 'deploy-check'], { ...v, replace: ['a', 'b', 'c'] })).toThrow(/<old> <new> pairs; got 3/);
    expect(() => skills(['patch', 'deploy-check'], { ...v, replace: ['', 'b'] })).toThrow(/edit 1 has no text to find/);
    expect(() => skills(['patch', 'deploy-check'], { ...v, replace: 'just some text' })).toThrow(/line 1 is outside any block/);
    expect(() => skills(['patch', 'deploy-check'], { ...v, replace: '<<<<<<< SEARCH\nx\n=======\ny\n' })).toThrow(/not closed with >>>>>>> REPLACE/);
    expect(() => skills(['patch', 'deploy-check'], { ...v, replace: '<<<<<<< SEARCH\nx\n' })).toThrow(/not closed with =======/);
    expect(() => skills(['patch', 'deploy-check'], { ...v, content: 'x', replace: ['a', 'b'] })).toThrow(/not both/);
    expect(() => skills(['patch', 'deploy-check'], { ...v, replace: Array.from({ length: 102 }, (_, i) => `t${i}`) })).toThrow(/at most 50 edits/);
    expect(() => skills(['patch', 'deploy-check'], v)).toThrow(/--replace <old> <new>/);
  });

  it('refuses --channel, is gateway-wide, and names an unknown action', () => {
    expect(() => skills(['list'], { channel: 'tg:1' })).toThrow(/--channel does not apply/);
    expect(() => skills(['frobnicate'])).toThrow(/unknown skills action/);
    expect(() => skills(['show'])).toThrow(/needs a <name>/);
  });
});

describe('schedule <action> [id]', () => {
  it('builds an add from its options, --channel as the target', () => {
    expect(
      schedule(['add'], { cron: '0 8 * * *', prompt: 'brief', session: 'new', agent: 'oc', channel: 'tg:586', timeout: undefined })
    ).toEqual({
      kind: 'schedule-add',
      channelId: 'tg:586',
      cron: '0 8 * * *',
      prompt: 'brief',
      session: 'new',
      agent: 'oc',
      name: undefined,
      at: undefined,
      tz: undefined,
      bash: undefined,
      cwd: undefined,
      host: undefined,
      timeoutMs: undefined,
    });
  });

  it('builds background as a one-time waking bash task, an hour long unless told', () => {
    expect(schedule(['background'], { bash: 'make release', host: 'box', cwd: '/srv/app', wakePrompt: 'then ship it' })).toEqual({
      kind: 'schedule-add',
      channelId: undefined,
      name: undefined,
      tags: undefined,
      priority: undefined,
      at: '+1s',
      bash: 'make release',
      cwd: '/srv/app',
      host: 'box',
      timeoutMs: 3_600_000,
      wake: true,
      wakePrompt: 'then ship it',
    });
    expect(schedule(['bg'], { bash: 'make', timeout: 120_000, channel: 'web:main/t9' })).toMatchObject({
      kind: 'schedule-add',
      channelId: 'web:main/t9',
      timeoutMs: 120_000,
      wake: true,
    });
  });

  it('refuses what background decides itself, and a background with no command', () => {
    expect(() => schedule(['background'], {})).toThrow(/needs the command: --bash/);
    expect(() => schedule(['background', 'a1b2c3'], { bash: 'make' })).toThrow(/takes no id/);
    for (const [key, value] of [
      ['cron', '0 8 * * *'],
      ['at', '+1h'],
      ['prompt', 'hi'],
      ['session', 'new'],
      ['wakeOn', 'nonzero'],
      ['notify', 'never'],
    ] as const) {
      expect(() => schedule(['background'], { bash: 'make', [key]: value }), key).toThrow(/does not apply to `schedule background`/);
    }
    expect(() => schedule(['background'], { bash: 'make', wait: 1000 })).toThrow(/--wait only applies to `schedule run`/);
  });

  it('parses --timeout as a duration', () => {
    const parse = spec('schedule').options.find((o) => o.flags.startsWith('--timeout'))!.parse!;
    expect(parse('90s')).toBe(90_000);
    expect(parse('10m')).toBe(600_000);
    expect(parse('1h')).toBe(3_600_000);
    expect(parse('1500ms')).toBe(1_500);
    expect(parse(' 1500 ms ')).toBe(1_500);
    expect(parse('1500s')).toBe(1_500_000);
    expect(() => parse('1500')).toThrow(/duration like 90s/);
    expect(() => parse('1500')).toThrow(/unit/i);
    expect(() => parse('  1500  ')).toThrow(/duration like 90s/);
    expect(() => parse('  1500  ')).toThrow(/unit/i);
    expect(() => parse('soon')).toThrow(/duration like 90s/);
  });

  it.each([
    [['list'], { kind: 'schedule-list' }],
    [['ls'], { kind: 'schedule-list' }],
    [['show', 'a1b2c3'], { kind: 'schedule-list', id: 'a1b2c3' }],
    [['log', 'a1b2c3'], { kind: 'schedule-log', id: 'a1b2c3' }],
    [['log', '#a1b2c3'], { kind: 'schedule-log', id: 'a1b2c3' }],
    [['pause', '#a1b2c3'], { kind: 'schedule-op', id: 'a1b2c3', op: 'pause' }],
    [['resume', 'a1b2c3'], { kind: 'schedule-op', id: 'a1b2c3', op: 'resume' }],
    [['run', 'a1b2c3'], { kind: 'schedule-op', id: 'a1b2c3', op: 'run' }],
    [['rm', 'a1b2c3'], { kind: 'schedule-op', id: 'a1b2c3', op: 'remove' }],
    [['delete', 'a1b2c3'], { kind: 'schedule-op', id: 'a1b2c3', op: 'remove' }],
  ])('schedule %j', (positionals, want) => {
    expect(schedule(positionals)).toEqual(want);
  });

  it('lists the archive with --archived, bare or with a number, on list alone', () => {
    const parse = spec('schedule').options.find((o) => o.flags.startsWith('--archived'))!.parse!;
    expect(parse('true')).toBe(50);
    expect(parse('200')).toBe(200);
    expect(() => parse('0')).toThrow(/1 to 1000/);
    expect(() => parse('1001')).toThrow(/1 to 1000/);
    expect(schedule(['list'], { archived: true })).toEqual({ kind: 'schedule-list', archived: 50 });
    expect(schedule(['ls'], { archived: 200 })).toEqual({ kind: 'schedule-list', archived: 200 });
    for (const p of [['show', 'a1b2c3'], ['log', 'a1b2c3'], ['rm', 'a1b2c3'], ['edit', 'a1b2c3']]) {
      expect(() => schedule(p, { archived: true, name: undefined })).toThrow(/--archived only applies to `schedule list`/);
    }
    expect(() => schedule(['background'], { bash: 'true', archived: true })).toThrow(/--archived only applies/);
  });

  it('takes --keep-context on add and edit alone, a blank one left for the daemon to judge', () => {
    expect(schedule(['add'], { at: '+3h', prompt: 'x', keepContext: 'why' })).toMatchObject({ kind: 'schedule-add', keepContext: 'why' });
    expect(schedule(['edit', 'a1b2c3'], { keepContext: '' })).toMatchObject({ kind: 'schedule-edit', id: 'a1b2c3', keepContext: '' });
    expect(() => schedule(['background'], { bash: 'make', keepContext: 'why' })).toThrow(/--keep-context does not apply to `schedule background`/);
    expect(() => schedule(['pause', 'a1b2c3'], { keepContext: 'why' })).toThrow(/--keep-context only applies to `schedule add` and `schedule edit`/);
    for (const page of [renderHelpTopic('schedule')!, renderHelpCommand('schedule', 'add')!, renderHelpCommand('schedule', 'edit')!]) {
      expect(page).toContain('      --keep-context <why>  add/edit:');
      expect(page).toMatch(/refused without a reason: use --session new instead/);
    }
  });

  it('takes --iterate on add and edit alone, turning none into null', () => {
    expect(schedule(['add'], { cron: '0 8 * * *', bash: 'make', iterate: 'abc123' })).toMatchObject({ kind: 'schedule-add', iterate: 'abc123' });
    expect(schedule(['add'], { cron: '0 8 * * *', bash: 'make', iterate: 'none' })).toMatchObject({ kind: 'schedule-add', iterate: null });
    expect(schedule(['edit', 'a1b2c3'], { iterate: 'abc123' })).toMatchObject({ kind: 'schedule-edit', id: 'a1b2c3', iterate: 'abc123' });
    expect(schedule(['edit', 'a1b2c3'], { iterate: 'none' })).toMatchObject({ kind: 'schedule-edit', id: 'a1b2c3', iterate: null });
    expect(() => schedule(['edit', 'a1b2c3'], { iterate: '   ' })).toThrow(/--iterate needs an iteration id/);
    expect(() => schedule(['background'], { bash: 'make', iterate: 'abc123' })).toThrow(/--iterate does not apply to `schedule background`/);
    expect(() => schedule(['pause', 'a1b2c3'], { iterate: 'abc123' })).toThrow(/--iterate only applies to `schedule add` and `schedule edit`/);
  });

  it('parses schedule log with optional --run and refuses stray flags', () => {
    expect(schedule(['log', 'a1b2c3'], { run: 3 })).toEqual({ kind: 'schedule-log', id: 'a1b2c3', run: 3 });
    expect(() => schedule(['log'])).toThrow(/needs a task id/);
    expect(() => schedule(['log', 'a1b2c3'], { run: 0 })).toThrow(/positive integer/);
    expect(() => schedule(['list'], { run: 1 })).toThrow(/--run only applies to `schedule log`/);
    expect(() => schedule(['add'], { cron: '0 8 * * *', bash: 'true', run: 1 })).toThrow(/--run only applies to `schedule log`/);
    expect(() => schedule(['edit', 'a1b2c3'], { name: 'x', run: 1 })).toThrow(/--run only applies to `schedule log`/);
    expect(() => schedule(['log', 'a1b2c3'], { wait: 1000 })).toThrow(/--wait only applies to `schedule run`/);
  });

  it('builds an edit from its id and options, with no session or channel of its own', () => {
    expect(schedule(['edit', '#a1b2c3'], { agent: 'oc', cwd: '/srv/app', timeout: undefined })).toEqual({
      kind: 'schedule-edit',
      id: 'a1b2c3',
      name: undefined,
      cron: undefined,
      at: undefined,
      tz: undefined,
      prompt: undefined,
      bash: undefined,
      agent: 'oc',
      cwd: '/srv/app',
      host: undefined,
      model: undefined,
      timeoutMs: undefined,
    });
  });

  it('--host is the machine a --cwd is on, and rides with add and edit', () => {
    expect(schedule(['add'], { cron: '0 8 * * *', prompt: 'x', session: 'new', agent: 'oc', cwd: '/srv/app', host: 'box' })).toMatchObject({
      kind: 'schedule-add',
      cwd: '/srv/app',
      host: 'box',
    });
    expect(schedule(['edit', 'a1b2c3'], { host: 'box', cwd: '/srv/app' })).toMatchObject({ kind: 'schedule-edit', host: 'box' });
    expect(() => schedule(['list'], { host: 'box' })).toThrow(/--host only applies to `schedule add` and `schedule edit`/);
  });

  it('edit takes what add takes: a new kind, a session, and --channel to move the task', () => {
    expect(schedule(['edit', 'a1b2c3'], { prompt: 'check the disk', session: 'new', agent: 'oc' })).toMatchObject({
      kind: 'schedule-edit',
      id: 'a1b2c3',
      prompt: 'check the disk',
      session: 'new',
      agent: 'oc',
    });
    expect(schedule(['edit', 'a1b2c3'], { bash: 'df -h', host: 'box' })).toMatchObject({ kind: 'schedule-edit', bash: 'df -h', host: 'box' });
    // --channel alone is something to change: it moves the task.
    expect(schedule(['edit', 'a1b2c3'], { channel: 'tg:-100/7' })).toMatchObject({ kind: 'schedule-edit', id: 'a1b2c3', channelId: 'tg:-100/7' });
    expect(schedule(['edit', 'a1b2c3'], { session: 'daily' })).toMatchObject({ session: 'daily' });
  });

  it('refuses a relative or ~ --cwd under --host, since it would be resolved here', () => {
    // reverse.ts resolves it against the caller's directory, so it would arrive absolute and
    // naming a place on the wrong machine; nothing downstream could tell.
    for (const cwd of ['srv/app', './app', '~/app', '~']) {
      expect(() => schedule(['add'], { cron: '0 8 * * *', prompt: 'x', session: 'new', agent: 'oc', cwd, host: 'box' })).toThrow(
        /has to be an absolute path when --host is given/
      );
      expect(() => schedule(['edit', 'a1b2c3'], { cwd, host: 'box' })).toThrow(/has to be an absolute path when --host is given/);
    }
    // Without --host, relative is still resolved by the CLI and allowed — that is the local case.
    expect(schedule(['add'], { cron: '0 8 * * *', prompt: 'x', session: 'new', agent: 'oc', cwd: 'srv/app' })).toMatchObject({ cwd: 'srv/app' });
  });

  it('--wait waits for a run, defaulting to ten minutes, and only on run', () => {
    expect(schedule(['run', 'a1b2c3'], { wait: true })).toEqual({ kind: 'schedule-op', id: 'a1b2c3', op: 'run', waitMs: 600_000 });
    const parse = spec('schedule').options.find((o) => o.flags.startsWith('--wait'))!.parse!;
    expect(parse('30s')).toBe(30_000);
    expect(parse('1500')).toBe(1_500);
    // The native tool sends every value as a string, including a bare flag.
    expect(parse('true')).toBe(600_000);
    expect(schedule(['run', 'a1b2c3'], { wait: parse('2m') })).toEqual({ kind: 'schedule-op', id: 'a1b2c3', op: 'run', waitMs: 120_000 });
    expect(schedule(['run', 'a1b2c3'])).toEqual({ kind: 'schedule-op', id: 'a1b2c3', op: 'run' });
    expect(() => schedule(['pause', 'a1b2c3'], { wait: true })).toThrow(/--wait only applies to `schedule run`/);
    // Not silently ignored on the two actions that take options of their own.
    expect(() => schedule(['add'], { cron: '0 8 * * *', prompt: 'x', wait: true })).toThrow(/--wait only applies to `schedule run`/);
    expect(() => schedule(['edit', 'a1b2c3'], { name: 'x', wait: true })).toThrow(/--wait only applies to `schedule run`/);
  });

  it('refuses a --wait of zero and one past an hour, in words rather than zod', () => {
    const parse = spec('schedule').options.find((o) => o.flags.startsWith('--wait'))!.parse!;
    expect(parse('1h')).toBe(3_600_000);
    expect(() => parse('0')).toThrow(/too short: give at least 1s/);
    expect(() => parse('500ms')).toThrow(/too short: give at least 1s/);
    expect(() => parse('2h')).toThrow(/longer than the 60m maximum/);
    expect(() => parse('soon')).toThrow(/duration like 90s/);
  });

  it('parses --tag as a comma-separated list, empty pieces dropped, and "" as clearing', () => {
    expect(
      schedule(['add'], { cron: '0 8 * * *', prompt: 'x', tag: ' CI, deploy ,,' })
    ).toMatchObject({ tags: ['CI', 'deploy'] });
    // An empty string is a defined empty list: edit reads it as "clear", not as "not given".
    expect(schedule(['edit', 'a1b2c3'], { tag: '' })).toMatchObject({ tags: [] });
    // A tag alone is something to change.
    expect(schedule(['edit', 'a1b2c3'], { tag: 'ops' })).toMatchObject({ tags: ['ops'] });
    // Not naming it leaves it undefined, so an edit keeps the task's own set.
    const untagged = schedule(['add'], { cron: '0 8 * * *', prompt: 'x' }) as { tags?: string[] };
    expect(untagged.tags).toBeUndefined();
  });

  it('parses --priority as an integer, negatives and 0 included, and counts it as something to change', () => {
    const parse = spec('schedule').options.find((o) => o.flags.startsWith('--priority'))!.parse!;
    expect(parse('-2')).toBe(-2);
    expect(parse('0')).toBe(0);
    expect(() => parse('high')).toThrow(/--priority must be an integer/);
    expect(() => parse('1.5')).toThrow(/--priority must be an integer/);
    expect(schedule(['add'], { cron: '0 8 * * *', prompt: 'x', priority: 3 })).toMatchObject({ priority: 3 });
    expect(schedule(['edit', 'a1b2c3'], { priority: 0 })).toMatchObject({ kind: 'schedule-edit', priority: 0 });
    expect((schedule(['add'], { cron: '0 8 * * *', prompt: 'x' }) as { priority?: number }).priority).toBeUndefined();
    expect(() => schedule(['list'], { priority: 1 })).toThrow(/--priority only applies to `schedule add` and `schedule edit`/);
  });

  it('builds fail from the quoted reason, and refuses it without one or with a task\'s options', () => {
    expect(schedule(['fail', ' the quote tool is not available '], {})).toEqual({ kind: 'schedule-fail', reason: 'the quote tool is not available' });
    expect(() => schedule(['fail'], {})).toThrow(/schedule fail needs the reason, quoted/);
    expect(() => schedule(['fail', 'x'], { cron: '0 8 * * *' })).toThrow(/--cron only applies to `schedule add` and `schedule edit`/);
  });

  it.each([
    [['pause'], {}, /needs a task id/],
    [['list'], { tag: 'ci' }, /--tag only applies to `schedule add` and `schedule edit`/],
    [['frobnicate'], {}, /unknown schedule action "frobnicate"/],
    [['list'], { cron: '0 8 * * *' }, /--cron only applies to `schedule add` and `schedule edit`/],
    [['rm', 'x'], { channel: 'tg:1' }, /--channel only applies to `schedule add` and `schedule edit`/],
    [['list'], { session: 'new' }, /--session only applies to `schedule add` and `schedule edit`/],
    [['edit', 'a1b2c3'], { session: 'forever' }, /--session must be fixed, new or daily/],
    [['add', 'x'], { cron: '0 8 * * *' }, /takes no id/],
    [['add'], { session: 'forever' }, /--session must be fixed, new or daily/],
    [['edit'], {}, /needs a task id/],
    [['edit', 'a1b2c3'], {}, /needs something to change/],
    [['edit', 'a1b2c3'], { prompt: 'x', bash: 'y' }, /at most one of --prompt/],
    [['edit', 'a1b2c3'], { cron: '0 8 * * *', at: '+1h' }, /at most one of --cron/],
  ])('refuses %j %j', (positionals, opts, why) => {
    expect(() => schedule(positionals, opts)).toThrow(why);
  });
});

describe('iterate <action> [arg] [text]', () => {
  const iterate = (positionals: string[], opts: Record<string, unknown> = {}): IpcAction => spec('iterate').build(positionals, opts);

  it('hands in under the words parseHandIn reads, the text whole', () => {
    const text = 'what: fix the search box\nevidence: it drops every fourth key\n';
    for (const word of ['next', 'ask', 'none']) {
      expect(iterate([word, text])).toEqual({ kind: 'iterate-hand-in', words: [word], text });
    }
    expect(iterate(['Verdict', 'redo', 'the list still jumps'])).toEqual({
      kind: 'iterate-hand-in',
      words: ['verdict', 'redo'],
      text: 'the list still jumps',
    });
    // What a verdict may be is refused in one place, in the iteration's own words (core/iterate.ts).
    expect(iterate(['verdict', 'maybe', 'x'])).toMatchObject({ words: ['verdict', 'maybe'] });
    const long = iterate(['verdict', 'a reason given where the word belongs, far too long', 'x']);
    expect(parseIpcRequest({ token: 't', action: long })).toMatchObject({ ok: true });
  });

  it('says how the text is given when there is none', () => {
    expect(() => iterate(['next'])).toThrow(/iterate next needs its text: .*fleetherd iterate next - <<'EOF'/);
    expect(() => iterate(['none', '  '])).toThrow(/needs its text/);
    expect(() => iterate(['verdict'])).toThrow(/pass, redo or drop/);
    expect(() => iterate(['verdict', 'pass'])).toThrow(/then the reason: .*verdict pass - <<'EOF'/);
    // `-` where the word belongs: the verdict was forgotten, not the text.
    expect(() => iterate(['verdict', '-'])).toThrow(/pass, redo or drop/);
  });

  it('lists every iteration, and shows one or the conversation\'s own', () => {
    expect(iterate(['list'])).toEqual({ kind: 'iterate-list' });
    expect(iterate(['show'])).toEqual({ kind: 'iterate-show' });
    expect(iterate(['show', 'a1b2c3'])).toEqual({ kind: 'iterate-show', id: 'a1b2c3' });
    expect(() => iterate(['list', 'a1b2c3'])).toThrow(/takes no arguments/);
    expect(() => iterate(['show', 'a', 'b'])).toThrow(/one iteration id/);
  });

  it('reads the status page, one\'s own or another\'s, and writes only what cannot be an id', () => {
    expect(iterate(['page'])).toEqual({ kind: 'iterate-page' });
    expect(iterate(['page', 'a1b2c3'])).toEqual({ kind: 'iterate-page', id: 'a1b2c3' });
    // Written over the caller's own page, this would be all that is left of it.
    expect(iterate(['page', 'show'])).toEqual({ kind: 'iterate-page', id: 'show' });
    expect(iterate(['page', '# Now\nit works\n'])).toEqual({ kind: 'iterate-page-write', text: '# Now\nit works\n' });
    expect(iterate(['page', 'it works', 'now'])).toEqual({ kind: 'iterate-page-write', text: 'it works now' });
    // Said by the daemon, with what became of the page.
    expect(iterate(['page', ''])).toEqual({ kind: 'iterate-page-write', text: '' });
    expect(() => iterate(['page', 'a1b2c3', '-'])).toThrow(/an iteration's id, to read its page, or the whole new text/);
    expect(parseIpcRequest({ token: 't', action: { kind: 'iterate-page-write', id: 'a1b2c3', text: 'x' } })).toMatchObject({ ok: false });
  });

  it('reads the records: a list, all of it, or one job, of one\'s own or of another', () => {
    expect(iterate(['records'])).toEqual({ kind: 'iterate-records' });
    expect(iterate(['records'], { all: true })).toEqual({ kind: 'iterate-records', all: true });
    expect(iterate(['records', '12'])).toEqual({ kind: 'iterate-records', job: '12' });
    expect(iterate(['records', '#12'])).toEqual({ kind: 'iterate-records', job: '12' });
    expect(iterate(['records', 'r3'])).toEqual({ kind: 'iterate-records', job: 'r3' });
    expect(iterate(['records', 'a1b2c3'], { all: true })).toEqual({ kind: 'iterate-records', id: 'a1b2c3', all: true });
    for (const args of [['a1b2c3', '12'], ['12', 'a1b2c3']]) expect(iterate(['records', ...args])).toEqual({ kind: 'iterate-records', id: 'a1b2c3', job: '12' });
    // Six digits are an id: no iteration has that many jobs.
    expect(iterate(['records', '123456'])).toEqual({ kind: 'iterate-records', id: '123456' });
    for (const args of [['1', '2'], ['a1b2c3', 'd4e5f6'], ['the search box']]) expect(() => iterate(['records', ...args]), args.join()).toThrow(/either or both/);
    expect(() => iterate(['records', '12'], { all: true })).toThrow(/leave it out/);
    expect(() => iterate(['page'], { all: true })).toThrow(/--all is for `iterate records`/);
    for (const args of [['page'], ['page', 'a b'], ['records', 'a1b2c3', '12']]) expect(parseIpcRequest({ token: 't', action: iterate(args) }), args.join()).toMatchObject({ ok: true });
  });

  it('names the entry a job, a "no" or a move is about, and sends the rest as it was written', () => {
    const sent = (args: string[], words: string[], text = ''): void => {
      const action = iterate(args);
      expect(action, args.join(' ')).toEqual({ kind: 'iterate-hand-in', words, text });
      expect(parseIpcRequest({ token: 't', action }), args.join(' ')).toMatchObject({ ok: true });
    };
    const job = 'what: fix the search box\nevidence: it drops every fourth key\n';
    sent(['next', '12', job], ['next', '12'], job);
    sent(['next', '#12', job], ['next', '#12'], job);
    sent(['decline', '7', 'it is mended'], ['decline', '7'], 'it is mended');
    sent(['decline', 'The queue\nit works'], ['decline'], 'The queue\nit works');
    sent(['add', 'show', 'the length'], ['add'], 'show the length');
    sent(['unneeded', 'it is mended'], ['unneeded'], 'it is mended');
    sent(['move', '12', 'before', '7'], ['move', '12', 'before', '7']);
    sent(['move', '12', 'last'], ['move', '12', 'last']);
    // Which places there are is said in one place, in the iteration's own words.
    sent(['move', '12', 'up'], ['move', '12', 'up']);
    sent(['pause'], ['pause']);
    sent(['pause', 'until Friday'], ['pause'], 'until Friday');
    // Meant for a number, and told so where a number is read. Words that were not quoted are the text.
    sent(['next', 'twelve', job], ['next', 'twelve'], job);
    sent(['decline', 'seven', 'it is mended'], ['decline', 'seven'], 'it is mended');
    sent(['next', '1.5', job], ['next', '1.5'], job);
    sent(['decline', 'mended', 'already'], ['decline'], 'mended already');
    // A number that begins a text of several words is one only where something follows it.
    sent(['add', '3 more tests'], ['add'], '3 more tests');
  });

  it('says what those need when it is not there', () => {
    expect(() => iterate(['next', '12'])).toThrow(/iterate next 12 needs its text: .*iterate next 12 - <<'EOF'/);
    expect(() => iterate(['decline', '7', ' '])).toThrow(/iterate decline 7 needs its text/);
    for (const word of ['decline', 'add', 'unneeded']) expect(() => iterate([word]), word).toThrow(new RegExp(`iterate ${word} needs its text`));
    for (const args of [['move'], ['move', '12'], ['move', '12', ''], ['move', '1', '2', '3', '4']]) expect(() => iterate(args), args.join()).toThrow(/iterate move 12 before 7/);
  });

  it('shows the jobs that are not over, or one of them, of one\'s own or of another', () => {
    expect(iterate(['jobs'])).toEqual({ kind: 'iterate-jobs' });
    expect(iterate(['jobs', '#12'])).toEqual({ kind: 'iterate-jobs', n: 12 });
    expect(iterate(['jobs', 'a1b2c3'])).toEqual({ kind: 'iterate-jobs', id: 'a1b2c3' });
    for (const args of [['a1b2c3', '12'], ['12', 'a1b2c3']]) expect(iterate(['jobs', ...args])).toEqual({ kind: 'iterate-jobs', id: 'a1b2c3', n: 12 });
    for (const args of [['1', '2'], ['a1b2c3', 'd4e5f6'], ['r3', 'a1b2c3'], ['the search box']]) expect(() => iterate(['jobs', ...args]), args.join()).toThrow(/iterate jobs takes .*either or both/);
    expect(() => iterate(['jobs'], { all: true })).toThrow(/--all is for `iterate records`/);
    for (const args of [['jobs'], ['jobs', 'a1b2c3', '12']]) expect(parseIpcRequest({ token: 't', action: iterate(args) }), args.join()).toMatchObject({ ok: true });
    for (const n of [0, 1.5, 100_000]) expect(parseIpcRequest({ token: 't', action: { kind: 'iterate-jobs', n } }), String(n)).toMatchObject({ ok: false });
  });

  // `pause` is the one the main agent has, decided with the operator on 2026-12-24: it can only stop what the person started.
  // `set`, `new`, `start` and `resume` are for whoever they ask, decided on 2026-12-25.
  // `accept`, `refuse`, `back`, `skip`, `go` and `after` are available when delegation.confirm is false, decided on 2026-12-27; the rest is theirs still.
  it('offers nothing that ends, clears or deletes one, or changes its direction or routines (security invariant 6)', () => {
    for (const word of ['create', 'continue', 'unpause', 'end', 'edit', 'settings', 'rules', 'take', 'merge', 'delete', 'rm', 'clear', 'direction']) {
      expect(() => iterate([word, 'a1b2c3']), word).toThrow(/there is no `iterate \w+`: only the person can .*take a job.*on its web page/);
    }
    expect(actionsOf(spec('iterate'))!.map((a) => a.name)).toEqual(['next', 'ask', 'none', 'decline', 'add', 'move', 'pause', 'done', 'unneeded', 'verdict', 'page', 'records', 'jobs', 'list', 'show', 'set', 'new', 'start', 'resume', 'accept', 'refuse', 'back', 'skip', 'go', 'after', 'when', 'routine', 'verify']);
  });

  it('parses accept, refuse, back, skip, go and after with optional --id and rejects bad arguments', () => {
    expect(iterate(['accept', '1'])).toEqual({ kind: 'iterate-op', op: { op: 'accept', items: [1] } });
    expect(iterate(['accept', '#1', '2', '#12'], { id: 'a1b2c3' })).toEqual({ kind: 'iterate-op', id: 'a1b2c3', op: { op: 'accept', items: [1, 2, 12] } });
    expect(iterate(['refuse', '12', 'wrong approach'])).toEqual({ kind: 'iterate-op', op: { op: 'refuse', item: 12, reason: 'wrong approach' } });
    expect(iterate(['refuse', '#12', 'wrong', 'approach'], { id: 'a1b2c3' })).toEqual({ kind: 'iterate-op', id: 'a1b2c3', op: { op: 'refuse', item: 12, reason: 'wrong approach' } });
    expect(iterate(['back', '12', 'add tests'])).toEqual({ kind: 'iterate-op', op: { op: 'back', item: 12, text: 'add tests' } });
    expect(iterate(['back', '#12', 'add', 'tests'], { id: 'a1b2c3' })).toEqual({ kind: 'iterate-op', id: 'a1b2c3', op: { op: 'back', item: 12, text: 'add tests' } });
    expect(iterate(['skip'])).toEqual({ kind: 'iterate-op', op: { op: 'skip' } });
    expect(iterate(['skip', '12'], { id: 'a1b2c3' })).toEqual({ kind: 'iterate-op', id: 'a1b2c3', op: { op: 'skip', item: 12 } });
    expect(iterate(['skip', '#12', 'stuck on test'])).toEqual({ kind: 'iterate-op', op: { op: 'skip', item: 12, reason: 'stuck on test' } });
    expect(iterate(['skip', 'stuck', 'on', 'test'])).toEqual({ kind: 'iterate-op', op: { op: 'skip', reason: 'stuck on test' } });
    expect(iterate(['go'])).toEqual({ kind: 'iterate-op', op: { op: 'go' } });
    expect(iterate(['go', '#12'], { id: 'a1b2c3' })).toEqual({ kind: 'iterate-op', id: 'a1b2c3', op: { op: 'go', item: 12 } });
    expect(iterate(['after'])).toEqual({ kind: 'iterate-op', op: { op: 'after' } });
    expect(iterate(['after'], { id: 'a1b2c3' })).toEqual({ kind: 'iterate-op', id: 'a1b2c3', op: { op: 'after' } });

    for (const [args, opts] of [
      [['accept', '1', '2'], { id: 'a1b2c3' }],
      [['refuse', '12', 'why'], {}],
      [['back', '12', 'fix it'], {}],
      [['skip'], {}],
      [['skip', '12', 'stuck'], {}],
      [['go', '12'], {}],
      [['after'], { id: 'a1b2c3' }],
    ] as const) {
      expect(parseIpcRequest({ token: 't', action: iterate([...args], opts) }), args.join(' ')).toMatchObject({ ok: true });
    }

    for (const args of [['accept'], ['accept', '0'], ['accept', 'abc'], ['refuse'], ['refuse', '12'], ['refuse', '12', '  '], ['refuse', 'abc', 'why'], ['back'], ['back', '12'], ['back', '12', ' '], ['back', 'abc', 'fix'], ['go', 'abc'], ['go', '1', '2'], ['after', '1']]) {
      expect(() => iterate(args), args.join(' ')).toThrow();
    }
    for (const word of ['accept', 'refuse', 'back', 'skip', 'go', 'after']) {
      expect(renderHelpCommand('iterate', word), word).toBeDefined();
    }
    expect(() => iterate(['accept', '1'], { each: true })).toThrow(/--each/);
    expect(() => iterate(['after'], { lines: '2' })).toThrow(/--lines does not apply/);
  });

  it('parses when, verify, routine add|edit|drop|list, and set --daily-tokens with optional --id', () => {
    expect(iterate(['when', '12', '+2h'])).toEqual({ kind: 'iterate-op', op: { op: 'when', item: 12, at: '+2h' } });
    expect(iterate(['when', '#12', '2026-10-01', '08:00'], { id: 'a1b2c3' })).toEqual({ kind: 'iterate-op', id: 'a1b2c3', op: { op: 'when', item: 12, at: '2026-10-01 08:00' } });
    expect(iterate(['when', '12', 'now'], { id: 'a1b2c3' })).toEqual({ kind: 'iterate-op', id: 'a1b2c3', op: { op: 'when', item: 12, at: null } });

    expect(iterate(['verify', '12', 'on'])).toEqual({ kind: 'iterate-op', op: { op: 'verify', item: 12, need: true } });
    expect(iterate(['verify', '#12', 'OFF'], { id: 'a1b2c3' })).toEqual({ kind: 'iterate-op', id: 'a1b2c3', op: { op: 'verify', item: 12, need: false } });

    expect(iterate(['routine', 'list'])).toEqual({ kind: 'iterate-op', op: { op: 'routineList' } });
    expect(iterate(['routine', 'list'], { id: 'a1b2c3' })).toEqual({ kind: 'iterate-op', id: 'a1b2c3', op: { op: 'routineList' } });
    expect(
      iterate(['routine', 'add'], { id: 'a1b2c3', cron: '0 9 * * *', what: 'Audit deps', verify: 'npm test', done: 'Clean', touches: 'src/,package.json', check: 'off', enabled: 'off' })
    ).toEqual({
      kind: 'iterate-op',
      id: 'a1b2c3',
      op: { op: 'routine', cron: '0 9 * * *', what: 'Audit deps', verify: 'npm test', done: 'Clean', touches: ['src/', 'package.json'], check: false, off: true },
    });
    expect(
      iterate(['routine', 'edit', 'rt01'], { id: 'a1b2c3', cron: '0 8 * * *', done: '', touches: '', check: 'default', enabled: 'on' })
    ).toEqual({
      kind: 'iterate-op',
      id: 'a1b2c3',
      op: { op: 'routineEdit', id: 'rt01', cron: '0 8 * * *', done: null, touches: null, check: null, off: false },
    });
    expect(iterate(['routine', 'drop', 'rt01'], { id: 'a1b2c3' })).toEqual({ kind: 'iterate-op', id: 'a1b2c3', op: { op: 'routineDrop', id: 'rt01' } });

    expect(iterate(['set', 'a1b2c3'], { dailyTokens: '100000' })).toEqual({ kind: 'iterate-set', id: 'a1b2c3', typed: { 'daily-tokens': '100000' } });
    expect(iterate(['set', 'a1b2c3'], { dailyTokens: 'none', lines: '2' })).toEqual({ kind: 'iterate-set', id: 'a1b2c3', typed: { lines: '2', 'daily-tokens': 'none' } });
    // Existing set --verify semantics remain unchanged.
    expect(iterate(['set', 'a1b2c3'], { verify: 'none' })).toEqual({ kind: 'iterate-set', id: 'a1b2c3', typed: { verify: 'none' } });

    for (const [args, opts] of [
      [['when', '12', '+2h'], { id: 'a1b2c3' }],
      [['when', '12', 'now'], {}],
      [['verify', '12', 'off'], { id: 'a1b2c3' }],
      [['routine', 'list'], { id: 'a1b2c3' }],
      [['routine', 'add'], { cron: '0 9 * * *', what: 'Audit', verify: 'npm test' }],
      [['routine', 'edit', 'rt01'], { cron: '0 8 * * *' }],
      [['routine', 'drop', 'rt01'], {}],
      [['set', 'a1b2c3'], { dailyTokens: '100000' }],
    ] as const) {
      expect(parseIpcRequest({ token: 't', action: iterate([...args], opts) }), args.join(' ')).toMatchObject({ ok: true });
    }

    for (const [args, opts] of [
      [['when'], {}],
      [['when', '12'], {}],
      [['when', 'abc', 'now'], {}],
      [['verify', '12'], {}],
      [['verify', '12', 'maybe'], {}],
      [['verify', '12', 'on', 'extra'], {}],
      [['routine'], {}],
      [['routine', 'unknown'], {}],
      [['routine', 'list', 'extra'], {}],
      [['routine', 'add'], { cron: '0 9 * * *', what: 'Audit' }],
      [['routine', 'edit'], { cron: '0 8 * * *' }],
      [['routine', 'edit', 'rt01'], {}],
      [['routine', 'drop'], {}],
      [['routine', 'add'], { cron: '0 9 * * *', what: 'Audit', verify: 'test', check: 'maybe' }],
      [['routine', 'add'], { cron: '0 9 * * *', what: 'Audit', verify: 'test', enabled: 'maybe' }],
      [['set', 'a1b2c3'], { cron: '0 9 * * *' }],
      [['when', '12', 'now'], { lines: '2' }],
    ] as const) {
      expect(() => iterate([...args], opts), `${args.join(' ')} ${JSON.stringify(opts)}`).toThrow();
    }
    for (const word of ['when', 'routine', 'verify']) {
      expect(renderHelpCommand('iterate', word), word).toBeDefined();
    }
  });

  it('changes the settings that are given and no other, sets one up, starts it and goes on with it', () => {
    expect(iterate(['set', 'a1b2c3'], { lines: '2', quotaFloor: '0', merge: 'src,test' })).toEqual({ kind: 'iterate-set', id: 'a1b2c3', typed: { lines: '2', 'quota-floor': '0', merge: 'src,test' } });
    // The main agent leaves the id out; what is emptied is given all the same.
    expect(iterate(['set'], { workRules: '', afterAuto: 'on' })).toEqual({ kind: 'iterate-set', typed: { 'work-rules': '', 'after-auto': 'on' } });
    expect(iterate(['new', '/srv/app'], { host: 'laptop', direction: 'Faster.', worker: 'cx,gpt-5' })).toEqual({ kind: 'iterate-new', dir: '/srv/app', host: 'laptop', direction: 'Faster.', typed: { worker: 'cx,gpt-5' } });
    expect(iterate(['new', '~/app'])).toEqual({ kind: 'iterate-new', dir: '~/app', typed: {} });
    expect(iterate(['new', '/srv/book'], { inPlace: true })).toEqual({ kind: 'iterate-new', dir: '/srv/book', inPlace: true, typed: {} });
    expect(parseIpcRequest({ token: 't', action: iterate(['new', '/srv/book'], { inPlace: true }) })).toMatchObject({ ok: true });
    expect(() => iterate(['set', 'a1b2c3'], { lines: '2', inPlace: true })).toThrow(/--in-place is for `iterate new`/);
    expect(iterate(['done', 'it is in the book'])).toEqual({ kind: 'iterate-hand-in', words: ['done'], text: 'it is in the book' });
    expect([iterate(['start', 'a1b2c3']), iterate(['resume'])]).toEqual([{ kind: 'iterate-start', id: 'a1b2c3' }, { kind: 'iterate-resume' }]);
    for (const [args, opts] of [[['set', 'a1b2c3'], { lines: '2' }], [['new', '/srv/app'], {}], [['start'], {}], [['resume', 'a1b2c3'], {}]] as const) expect(parseIpcRequest({ token: 't', action: iterate([...args], opts) }), args.join()).toMatchObject({ ok: true });
    expect(parseIpcRequest({ token: 't', action: { kind: 'iterate-set', typed: { lines: '2', direction: 'x' } } })).toMatchObject({ ok: false });
  });

  it('says what those need, and has their options go with nothing else', () => {
    expect(() => iterate(['set', 'a1b2c3'])).toThrow(/needs what is to change.*help iterate set/);
    expect(() => iterate(['set', 'lines', '2'], { lines: '2' })).toThrow(/what changes as options/);
    expect(() => iterate(['set', 'a1b2c3'], { direction: 'x' })).toThrow(/direction of one that is there only the person changes/);
    expect(() => iterate(['set', 'a1b2c3'], { lines: '2', host: 'x' })).toThrow(/--host is for `iterate new`/);
    for (const args of [['new'], ['new', '/a', '/b']]) expect(() => iterate(args)).toThrow(/takes the project's directory/);
    for (const args of [['start', 'a1b2c3', 'now'], ['resume', 'the one']]) expect(() => iterate(args)).toThrow(/takes an iteration's id/);
    for (const args of [['show', 'a1b2c3'], ['start', 'a1b2c3'], ['pause'], ['add', 'x'], ['list']]) expect(() => iterate(args, { lines: '2' }), args.join()).toThrow(/--lines does not apply to `iterate \w+`/);
  });

  it('passes --id on add, move, decline, pause and --each on add, and refuses them elsewhere', () => {
    expect(iterate(['add', 'fix the footer'], { id: 'a1b2c3' })).toEqual({ kind: 'iterate-hand-in', words: ['add'], text: 'fix the footer', id: 'a1b2c3' });
    expect(iterate(['add', 'one\ntwo'], { id: 'a1b2c3', each: true })).toEqual({ kind: 'iterate-hand-in', words: ['add'], text: 'one\ntwo', id: 'a1b2c3', each: true });
    expect(iterate(['move', '2', 'first'], { id: 'a1b2c3' })).toEqual({ kind: 'iterate-hand-in', words: ['move', '2', 'first'], text: '', id: 'a1b2c3' });
    expect(iterate(['move', '2', 'before', '1'], { id: 'a1b2c3' })).toEqual({ kind: 'iterate-hand-in', words: ['move', '2', 'before', '1'], text: '', id: 'a1b2c3' });
    expect(iterate(['decline', '2', 'out of scope'], { id: 'a1b2c3' })).toEqual({ kind: 'iterate-hand-in', words: ['decline', '2'], text: 'out of scope', id: 'a1b2c3' });
    expect(iterate(['pause', 'waiting on deploy'], { id: 'a1b2c3' })).toEqual({ kind: 'iterate-hand-in', words: ['pause'], text: 'waiting on deploy', id: 'a1b2c3' });
    expect(iterate(['pause'], { id: 'a1b2c3' })).toEqual({ kind: 'iterate-hand-in', words: ['pause'], text: '', id: 'a1b2c3' });
    expect(parseIpcRequest({ token: 't', action: iterate(['add', 'a\nb'], { id: 'a1b2c3', each: true }) })).toMatchObject({ ok: true });
    for (const args of [['next', 'what: x'], ['verdict', 'pass', 'ok'], ['done', 'ok'], ['unneeded', 'ok'], ['ask', 'q?'], ['none', 'ok'], ['set', 'a1b2c3'], ['list']]) {
      expect(() => iterate(args, { id: 'a1b2c3' }), args.join()).toThrow(/--id/);
    }
    for (const args of [['move', '1', 'first'], ['decline', '1', 'why'], ['pause'], ['next', 'what: x']]) expect(() => iterate(args, { each: true }), args.join()).toThrow(/--each/);
  });

  it('has a page for whoever changes one the first time: every option, what it takes, an example, and who may', () => {
    const page = renderHelpCommand('iterate', 'set')!;
    for (const flag of ['name', 'main', 'worker', 'reviewer', 'look', 'look-max', 'hours', 'lines', 'verify', 'merge', 'only', 'work-rules', 'check-rules', 'setup', 'checks', 'after', 'after-auto', 'card-at', 'quota-floor']) {
      expect(page).toMatch(new RegExp(`^ +--${flag} <[^>]+>  set/new: \\S`, 'm'));
    }
    expect(page).toContain('fleetherd iterate set a1b2c3 --lines 2 --quota-floor 0 --merge src,test');
    expect(page).toMatch(/they get a card in this conversation/);
    expect(page).not.toMatch(/--all|--host <id>|verdict pass/);
    expect(renderHelpCommand('iterate', 'new')).toMatch(/--host <id>[^]*--direction <text>[^]*--lines <n>/);
    for (const word of ['start', 'resume']) expect(renderHelpCommand('iterate', word), word).toMatch(/for when the person asks you/);
  });

  it('refuses --channel', () => {
    expect(() => iterate(['list'], { channel: 'web:main' })).toThrow(/--channel does not apply/);
  });
});

describe('sessions <action> [arg]', () => {
  const sessions = (positionals: string[], opts: Record<string, unknown> = {}): IpcAction =>
    spec('sessions').build(positionals, opts);

  it('builds a search, joining unquoted words', () => {
    expect(sessions(['search', 'git', 'status'], { agent: 'cc', days: 30, limit: 5 })).toEqual({
      kind: 'sessions-search',
      query: 'git status',
      agent: 'cc',
      days: 30,
      limit: 5,
    });
  });

  it('takes --tools for a search only', () => {
    expect(sessions(['search', 'git', 'push'], { tools: true })).toMatchObject({ kind: 'sessions-search', tools: true });
    expect(sessions(['search', 'git'])).not.toHaveProperty('tools');
    expect(() => sessions(['read', '#12'], { tools: true })).toThrow(/--tools does not apply to `sessions read`/);
    expect(() => sessions(['list'], { tools: true })).toThrow(/--tools does not apply/);
  });

  it('builds a read with its window', () => {
    expect(sessions(['read', '#12'], { around: 87, window: 3 })).toEqual({
      kind: 'sessions-read',
      session: '#12',
      around: 87,
      window: 3,
    });
  });

  it('builds a read with its filters, and keeps them off every other action', () => {
    expect(
      sessions(['read', '#12'], { role: 'tool', turn: 'done', grep: '查询', tail: 20 })
    ).toMatchObject({
      kind: 'sessions-read',
      session: '#12',
      role: 'tool',
      turn: 'done',
      grep: '查询',
      tail: 20,
    });
    // --tail works with any role or without --role to select the newest n matching messages.
    expect(sessions(['read', '#12'], { tail: 10 })).toMatchObject({ kind: 'sessions-read', session: '#12', tail: 10 });
    expect(sessions(['read', '#12'], { role: 'agent', tail: 8 })).toMatchObject({
      kind: 'sessions-read',
      session: '#12',
      role: 'agent',
      tail: 8,
    });
    // `--since` reads forward from an id, so it goes with the row filters, not the tail ones.
    expect(sessions(['read', '#12'], { since: 40, grep: '查询' })).toMatchObject({
      kind: 'sessions-read',
      session: '#12',
      since: 40,
      grep: '查询',
    });
    expect(sessions(['read', '12'], { turn: 'last' })).toMatchObject({ kind: 'sessions-read', turn: 'last' });
    expect(sessions(['read', '12'], { turns: 2 })).toMatchObject({ kind: 'sessions-read', turns: 2 });
  });

  it('takes task-read’s --limit, --full and --reply, so the same word works in both commands', () => {
    expect(sessions(['read', '#12'], { limit: 40 })).toMatchObject({ kind: 'sessions-read', session: '#12', limit: 40 });
    // `--full` is accepted and changes nothing: a read is already whole.
    expect(sessions(['read', '#12'], { full: true })).toEqual({
      kind: 'sessions-read',
      session: '#12',
      around: undefined,
      window: undefined,
    });
    // `--reply` is the selection it is made of, and stands alone like task-read's.
    expect(sessions(['read', '#12'], { reply: true })).toEqual({
      kind: 'sessions-read',
      session: '#12',
      role: 'agent',
      turn: 'done',
    });
    expect(sessions(['read', '#12'], { reply: true, full: true })).toMatchObject({ role: 'agent', turn: 'done' });
    expect(() => sessions(['read', '#12'], { reply: true, limit: 5 })).toThrow(/--reply selects one turn's reply/);
    expect(sessions(['read', '#12'], { limit: 5, since: 40 })).toMatchObject({ kind: 'sessions-read', since: 40, limit: 5 });
    expect(() => sessions(['read', '#12'], { tail: 5, since: 40 })).toThrow(/--since resumes forward/);
    expect(() => sessions(['read', '#12'], { around: 3, limit: 5 })).toThrow(/--around reads a window of its own/);
  });

  it('takes a message id exactly as read prints it, with or without #', () => {
    const parse = (flag: string) => spec('sessions').options.find((o) => o.flags.includes(flag))!.parse!;
    expect(parse('--since')('#87')).toBe(87);
    expect(parse('--since')('87')).toBe(87);
    expect(parse('--around')('#12')).toBe(12);
    expect(() => parse('--since')('#')).toThrow(/positive message id/);
    // `--before` takes the id `sessions list` printed, `#` included.
    expect(parse('--before')('#42')).toBe(42);
    expect(parse('--before')('42')).toBe(42);
  });

  it('keeps --tail out of the shared filter list task-read will reuse', () => {
    // task-read's own --tail means "the last n lines of each message"; one command cannot carry
    // two --tail options, so the phase-2 reuse is the builder, not this list.
    expect(READ_FILTER_OPTIONS.some((o) => o.flags.includes('--tail'))).toBe(false);
    expect(spec('sessions').options.some((o) => o.flags.includes('--tail'))).toBe(true);
  });

  it('builds a list, and pages it with --before', () => {
    expect(sessions(['list'], { days: 7, limit: 10 })).toEqual({ kind: 'sessions-list', days: 7, limit: 10 });
    expect(sessions(['ls'])).toEqual({ kind: 'sessions-list', days: undefined, limit: undefined });
    expect(sessions(['list'], { days: 7, before: 42 })).toMatchObject({ kind: 'sessions-list', before: 42 });
  });

  it('builds sessions send for full topic ids, 8-char short ids, and #sessionId', () => {
    expect(sessions(['send', 'web:main/3a9f0c12', 'hello there'])).toEqual({
      kind: 'sessions-send',
      session: 'web:main/3a9f0c12',
      text: 'hello there',
    });
    expect(sessions(['send', '3a9f0c12', 'ping'])).toEqual({
      kind: 'sessions-send',
      session: '3a9f0c12',
      text: 'ping',
    });
    expect(sessions(['send', '#12', 'part1', 'part2'])).toEqual({
      kind: 'sessions-send',
      session: '#12',
      text: 'part1 part2',
    });
  });

  it('refuses a --limit over the bound in the command’s own words, not the schema path', () => {
    // `action.limit Number must be less than or equal to 200` is what the IPC boundary says, and
    // it names a field the caller never typed.
    expect(() => sessions(['list'], { limit: 500 })).toThrow(/--limit is at most 200 for sessions list/);
    expect(() => sessions(['search', 'x'], { limit: 300 })).toThrow(/--limit is at most 100 for sessions search/);
    expect(() => sessions(['read', '#12'], { limit: 501 })).toThrow(/--limit is at most 500 for sessions read/);
    expect(sessions(['read', '#12'], { limit: 300 })).toMatchObject({ limit: 300 });
  });

  it('ignores the undefined slot commander leaves for an omitted optional positional', () => {
    // `sessions list` reaches build() as ['list', undefined]; length is not "was an argument given".
    const phantom = undefined as unknown as string;
    expect(sessions(['list', phantom])).toEqual({ kind: 'sessions-list', days: undefined, limit: undefined });
    expect(sessions(['ls', phantom], { days: 7 })).toEqual({ kind: 'sessions-list', days: 7, limit: undefined });
    expect(sessions(['read', '#12', phantom])).toEqual({
      kind: 'sessions-read',
      session: '#12',
      around: undefined,
      window: undefined,
    });
    expect(sessions(['search', 'x', phantom])).toMatchObject({ kind: 'sessions-search', query: 'x' });
  });

  it.each([
    [['search'], {}, /needs a word/],
    [['read'], {}, /missing required argument <session>/],
    [['read', '1', '2'], {}, /one conversation id/],
    [['list', 'extra'], {}, /takes no arguments/],
    [['frobnicate'], {}, /unknown sessions action "frobnicate"/],
    [['search', 'x'], { around: 3 }, /--around does not apply/],
    [['read', '1'], { days: 7 }, /--days does not apply/],
    [['list'], { window: 3 }, /--window does not apply/],
    [['search', 'x'], { channel: 'tg:1' }, /--channel does not apply/],
    [['send'], {}, /needs <session> <text>/],
    [['send', '#12'], {}, /needs non-empty <text>/],
    [['send', '#12', '   '], {}, /needs non-empty <text>/],
    [['send', '#12', 'hi'], { days: 7 }, /--days does not apply/],
    [['send', '#12', 'hi'], { channel: 'web:main/a' }, /--channel does not apply/],
    [['list'], { role: 'tool' }, /--role does not apply/],
    [['read', '1'], { role: 'robot' }, /--role must be user, agent or tool/],
    [['read', '1'], { turn: 'soon' }, /--turn takes last, done/],
    [['read', '1'], { turn: 'last', turns: 2 }, /use one/],
    [['read', '1'], { tail: 0 }, /--tail must be between 1 and 500/],
    [['read', '1'], { tail: 501 }, /--tail must be between 1 and 500/],
    [['read', '1'], { tail: 5, limit: 10 }, /--tail and --limit both select/],
    [['read', '1'], { around: 3, role: 'tool' }, /--around reads a window of its own/],
  ])('refuses %j %j', (positionals, opts, why) => {
    expect(() => sessions(positionals, opts)).toThrow(why);
  });
});

describe('fetch-file <link>', () => {
  const token = '0123456789abcdef0123456789abcdef';

  it('takes the link in every shape an agent is given it, down to the bare id', () => {
    for (const link of [token, `f/${token}`, `https://chat.example.org/f/${token}`, `https://chat.example.org/base/view/${token}?x=1`]) {
      expect(spec('fetch-file').build([link], {})).toEqual({ kind: 'fetch-file', file: token, out: undefined });
    }
    expect(spec('fetch-file').build([token], { out: 'got.pdf' })).toEqual({ kind: 'fetch-file', file: token, out: 'got.pdf' });
  });

  it('refuses what is not a web UI file link, and --channel', () => {
    expect(() => spec('fetch-file').build(['https://example.org/report.pdf'], {})).toThrow(/web UI file link/);
    expect(() => spec('fetch-file').build([`f/${token}0`], {})).toThrow(/web UI file link/);
    expect(() => spec('fetch-file').build([token], { channel: 'web:main/t2' })).toThrow(/--channel does not apply/);
  });
});

describe('isBridgedCommand', () => {
  it('lets a remote agent run reverse commands, the tools server and help — nothing else', () => {
    for (const ok of [['send-message', 'hi'], ['send-file', 'x'], ['schedule', 'list'], ['schedule', 'edit', 'a1b2c3', '--name', 'x'], ['mcp'], ['help'], ['--help']]) {
      expect(isBridgedCommand(ok)).toBe(true);
    }
    for (const no of [[], ['start'], ['setup'], ['doctor'], ['--migrate-config']]) {
      expect(isBridgedCommand(no)).toBe(false);
    }
  });

  it('follows the catalog, so a new reverse command is bridged without a second list', () => {
    for (const spec of REVERSE_COMMANDS) expect(isBridgedCommand([spec.usage.split(' ')[0]!])).toBe(true);
  });
});
