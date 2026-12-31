import { describe, expect, it } from 'vitest';
import { externalAction, externalToolDefinition, iterateActionFor, iterateToolDefinition } from './external-tools.js';
import { REVERSE_COMMANDS } from './commands.js';
import { findNativeTool, SKILLS_TOOL_ACTIONS } from './tools.js';

/**
 * The external entrance's two tools (external-tools.ts): every call becomes the action the same
 * reverse command builds, `skills` never writes, and `tasks` takes only what each action uses.
 */

describe('externalAction: skills', () => {
  it('searches and shows, as the native tool does', () => {
    expect(externalAction('skills', { action: 'search', name: 'deploy check' })).toEqual({
      kind: 'skills',
      action: { kind: 'skills', action: 'search', query: 'deploy check' },
    });
    expect(externalAction('skills', { action: 'show', name: 'grilling', file: 'references/a.md' })).toEqual({
      kind: 'skills',
      action: { kind: 'skills', action: 'show', name: 'grilling', file: 'references/a.md' },
    });
  });

  it('refuses every write, and the options the writes would need', () => {
    for (const action of ['create', 'patch', 'archive', 'revert', 'write-file', 'list']) {
      expect(() => externalAction('skills', { action, name: 'x' })).toThrow(/action must be one of search, show/);
    }
    expect(() => externalAction('skills', { action: 'show', name: 'x', content: 'evil' })).toThrow(/unknown parameter\(s\) content/);
    expect(() => externalAction('skills', { action: 'show', name: 'x', replace: 'evil' })).toThrow(/unknown parameter\(s\) replace/);
  });

  it('lets a trusted caller patch part of SKILL.md with SEARCH/REPLACE blocks in one string', () => {
    const trusted = { trusted: true };
    const def = externalToolDefinition('skills', trusted) as { inputSchema: { properties: Record<string, { type?: string; description?: string }> } };
    expect(def.inputSchema.properties.replace).toMatchObject({ type: 'string', description: expect.stringContaining('SEARCH/REPLACE') });
    // Nothing for raw to do without a conversation or a stdout of its own.
    expect(def.inputSchema.properties).not.toHaveProperty('raw');
    const replace = '<<<<<<< SEARCH\n- step one\n=======\n- first\n>>>>>>> REPLACE';
    expect(externalAction('skills', { action: 'patch', name: 'my-skill', version: 'v1', replace }, trusted)).toEqual({
      kind: 'skills',
      action: { kind: 'skills', action: 'patch', name: 'my-skill', version: 'v1', replace: [{ old: '- step one', new: '- first' }] },
    });
    expect(() => externalAction('skills', { action: 'patch', name: 'my-skill', version: 'v1', replace: 'old text' }, trusted)).toThrow(
      /SEARCH\/REPLACE blocks/
    );
  });
});

describe('externalAction: tasks', () => {
  it('opens a topic, with or without a title', () => {
    expect(externalAction('tasks', { action: 'open' })).toEqual({ kind: 'open' });
    expect(externalAction('tasks', { action: 'open', title: 'Trip plan' })).toEqual({ kind: 'open', title: 'Trip plan' });
  });

  it('proposes in the topic it names, through task-new\'s own build', () => {
    expect(
      externalAction('tasks', { action: 'new', topic: 'web:main/aaaaaaaa', text: 'Fix it', agent: 'cc', cwd: 'repo', model: 'opus' })
    ).toEqual({
      kind: 'task',
      in: 'web:main/aaaaaaaa',
      action: { kind: 'task-new', agent: 'cc', text: 'Fix it', cwd: 'repo', title: undefined, model: 'opus' },
    });
  });

  it('takes the agent\'s own settings as option, parsed and refused exactly as task-new --option is', () => {
    expect(
      externalAction('tasks', { action: 'new', topic: 't', text: 'Fix it', agent: 'gt', option: 'account=alice@example.com, region=eu' })
    ).toMatchObject({ kind: 'task', in: 't', action: { kind: 'task-new', options: { account: 'alice@example.com', region: 'eu' } } });
    expect(() => externalAction('tasks', { action: 'new', topic: 't', text: 'x', agent: 'gt', option: 'account' })).toThrow(/key=value pairs/);
    expect(() => externalAction('tasks', { action: 'new', topic: 't', text: 'x', agent: 'gt', option: 'model=opus' })).toThrow(/use --model/);
    expect(() => externalAction('tasks', { action: 'list', topic: 't', option: 'account=a' })).toThrow(/option does not apply to list/);
  });

  it('lists the agents, or one in full when agents names it', () => {
    expect(externalAction('tasks', { action: 'agents' })).toEqual({ kind: 'task', action: { kind: 'task-agents' } });
    expect(externalAction('tasks', { action: 'agents', agent: 'gt' })).toEqual({ kind: 'task', action: { kind: 'task-agents', agent: 'gt' } });
    expect(() => externalAction('tasks', { action: 'agents', topic: 't' })).toThrow(/topic does not apply to agents/);
  });

  it('needs the topic and the agent for new: an external topic has no agent to default to', () => {
    expect(() => externalAction('tasks', { action: 'new', text: 'x', agent: 'cc' })).toThrow(/new needs topic/);
    expect(() => externalAction('tasks', { action: 'new', topic: 't', text: 'x' })).toThrow(/new needs agent/);
    expect(() => externalAction('tasks', { action: 'new', topic: 't', agent: 'cc' })).toThrow(/text is required/);
  });

  it('lists the caller\'s topics without a topic, and a topic\'s sub-tasks with one', () => {
    expect(externalAction('tasks', { action: 'list' })).toEqual({ kind: 'topics' });
    expect(externalAction('tasks', { action: 'list', topic: 'web:main/aaaaaaaa', limit: 5 })).toEqual({
      kind: 'task',
      in: 'web:main/aaaaaaaa',
      action: { kind: 'task-list', limit: 5 },
    });
    expect(() => externalAction('tasks', { action: 'list', limit: 5 })).toThrow(/limit applies to list with a topic/);
  });

  it('reads, checks and stops a sub-task by its own topic', () => {
    expect(externalAction('tasks', { action: 'read', topic: 'web:main/c1000000', reply: true })).toEqual({
      kind: 'task',
      action: { kind: 'task-read', topic: 'web:main/c1000000', reply: true },
    });
    // A model may send a switch as a string, and a number as a number.
    expect(externalAction('tasks', { action: 'read', topic: 'c1000000', full: 'true', turn: 3, reply: false })).toMatchObject({
      action: { kind: 'task-read', topic: 'c1000000', full: true, turn: '3' },
    });
    expect(externalAction('tasks', { action: 'status', topic: 'c1000000' })).toEqual({
      kind: 'task',
      action: { kind: 'task-status', topic: 'c1000000' },
    });
    expect(externalAction('tasks', { action: 'stop', topic: 'c1000000' })).toEqual({
      kind: 'task',
      action: { kind: 'task-stop', topic: 'c1000000' },
    });
    expect(externalAction('tasks', { action: 'agents' })).toEqual({ kind: 'task', action: { kind: 'task-agents' } });
  });

  it('refuses a parameter its action does not take, and anything that is not an action', () => {
    expect(() => externalAction('tasks', { action: 'stop', topic: 't', text: 'go on' })).toThrow(/text does not apply to stop; it takes topic/);
    expect(() => externalAction('tasks', { action: 'read', topic: 't', reply: 'maybe' })).toThrow(/reply is true or false/);
    // task-send is not among the actions: a caller cannot reach a running sub-agent.
    for (const action of ['send', 'task-send', 'schedule']) {
      expect(() => externalAction('tasks', { action, topic: 't', text: 'x' })).toThrow(
        `action must be one of open, agents, new, list, status, read, stop, got "${action}"`
      );
    }
    expect(() => externalAction('tasks', { action: ['new'], topic: 't' })).toThrow(/must be one of .*, got a list$/);
    expect(() => externalAction('tasks', { action: 7 })).toThrow(/must be one of .*, got a number$/);
    // Filled-in blanks are no parameter at all.
    expect(externalAction('tasks', { action: 'agents', topic: '', text: null })).toEqual({ kind: 'task', action: { kind: 'task-agents' } });
  });

  it('says the action is missing, and what the call carried instead, when a model leaves it out', () => {
    // The shape a web agent sent on 2026-11-27: every field of new but the action.
    expect(() => externalAction('tasks', { agent: 'cc', cwd: 'repo', text: 'do it', title: '', topic: 'c1000000' }, { trusted: true })).toThrow(
      'tasks: action is required — one of open, agents, new, send, list, status, read, stop, verdict; this call carried only agent, cwd, text, topic'
    );
    for (const action of [undefined, null, '']) {
      expect(() => externalAction('tasks', { action })).toThrow(/^tasks: action is required — one of open, agents, new, list, status, read, stop$/);
    }
    expect(() => externalAction('gateway', {}, { trusted: true })).toThrow(/^gateway: action is required — one of pods, pod_add, pod_remove, reload$/);
  });
});

describe('externalAction: sessions', () => {
  it('lists, searches, and reads through the sessions reverse command spec', () => {
    expect(externalAction('sessions', { action: 'list', days: 14, limit: 20, before: '#42' })).toEqual({
      kind: 'sessions',
      action: { kind: 'sessions-list', days: 14, limit: 20, before: 42 },
    });
    expect(externalAction('sessions', { action: 'search', query: 'deploy check', agent: 'cc', days: 7, limit: 5, tools: true })).toEqual({
      kind: 'sessions',
      action: { kind: 'sessions-search', query: 'deploy check', agent: 'cc', days: 7, limit: 5, tools: true },
    });
    expect(externalAction('sessions', { action: 'read', session: 'web:main/2e233c24', reply: true })).toEqual({
      kind: 'sessions',
      action: { kind: 'sessions-read', session: 'web:main/2e233c24', role: 'agent', turn: 'done' },
    });
    expect(externalAction('sessions', { action: 'read', session: '2e233c24', around: '#87', window: 5 })).toEqual({
      kind: 'sessions',
      action: {
        kind: 'sessions-read',
        session: '2e233c24',
        around: 87,
        window: 5,
        role: undefined,
        turn: undefined,
        turns: undefined,
        since: undefined,
        grep: undefined,
        tail: undefined,
      },
    });
    expect(externalAction('sessions', { action: 'read', session: '#12', role: 'user', turns: 3, grep: 'reload', full: 'true' })).toMatchObject({
      kind: 'sessions',
      action: { kind: 'sessions-read', session: '#12', role: 'user', turns: 3, grep: 'reload' },
    });
  });

  it('requires query on search and session on read, and refuses stray or conflicting parameters', () => {
    expect(() => externalAction('sessions', { action: 'search' })).toThrow(/search needs query/);
    expect(() => externalAction('sessions', { action: 'read' })).toThrow(/read needs session/);
    expect(() => externalAction('sessions', { action: 'list', query: 'x' })).toThrow(/query does not apply to list/);
    expect(() => externalAction('sessions', { action: 'search', query: 'x', session: '#1' })).toThrow(/session does not apply to search/);
    expect(() => externalAction('sessions', { action: 'read', session: '#1', reply: true, limit: 5 })).toThrow(/--reply selects one turn/);
    expect(() => externalAction('sessions', { action: 'delete', session: '#1' })).toThrow(/action must be one of list, search, read/);
    // Untrusted callers cannot use sessions send.
    expect(() => externalAction('sessions', { action: 'send', session: 'web:main/2e233c24', text: 'hi' })).toThrow(
      /action must be one of list, search, read/
    );
    // Filled-in blanks are ignored as absent.
    expect(externalAction('sessions', { action: 'list', query: '', session: null })).toEqual({
      kind: 'sessions',
      action: { kind: 'sessions-list', days: undefined, limit: undefined },
    });
  });
});

describe('externalAction: fetch_file', () => {
  const token = '0123456789abcdef0123456789abcdef';

  it('takes the topic and the file in whatever shape the caller was given it', () => {
    for (const file of [token, `f/${token}`, `https://chat.example.org/f/${token}`]) {
      expect(externalAction('fetch_file', { topic: ' web:main/e1000000 ', file })).toEqual({ kind: 'file', topic: 'web:main/e1000000', file: token });
    }
  });

  it('refuses what it cannot use, saying what it takes', () => {
    expect(() => externalAction('fetch_file', { file: token })).toThrow(/topic is required/);
    expect(() => externalAction('fetch_file', { topic: 'web:main/e1000000' })).toThrow(/file is required/);
    expect(() => externalAction('fetch_file', { topic: 'web:main/e1000000', file: '/etc/passwd' })).toThrow(/web UI file link/);
    expect(() => externalAction('fetch_file', { topic: 'web:main/e1000000', file: token, path: '/x' })).toThrow(/path does not apply/);
  });

  it('is read-only, for any caller, and needs both parameters', () => {
    const def = externalToolDefinition('fetch_file');
    expect(def.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(def.inputSchema).toMatchObject({ required: ['topic', 'file'], additionalProperties: false });
    expect(externalToolDefinition('fetch_file', { trusted: true })).toEqual(def);
  });
});

describe('externalToolDefinition', () => {
  it('describes skills for a caller with no skill list, and leaves the native description word for word', () => {
    const def = externalToolDefinition('skills') as { description: string };
    expect(def.description).not.toMatch(/skill list/i);
    expect(def.description).toMatch(/^The skill library\. Search it when/);
    // The half both audiences share is the native tool's own text, not a second copy.
    expect(def.description.endsWith(SKILLS_TOOL_ACTIONS)).toBe(true);
    expect(findNativeTool('skills')!.description).toBe(
      'The skill library. Most skills are not in your skill list: before work your listed skills do not cover, search here. ' +
        'search: name is what you need, in a few words; up to 5 skills come back. ' +
        "show: name is a skill; its SKILL.md comes back whole with the list of its other files, which file reads one of."
    );
  });

  it('describes tasks only in terms a caller has', () => {
    const def = externalToolDefinition('tasks') as { description: string };
    expect(def.description).not.toMatch(/skill list|this conversation|your listed/i);
    expect(def.description).toMatch(/topics you opened/);
  });

  it('offers skills with the native tool\'s schema: search and show only', () => {
    const def = externalToolDefinition('skills') as { inputSchema: { properties: Record<string, { enum?: string[] }> } };
    expect(def.inputSchema.properties.action?.enum).toEqual(['search', 'show']);
    expect(Object.keys(def.inputSchema.properties).sort()).toEqual(['action', 'file', 'name']);
  });

  it('declares MCP annotations so clients treat skills as read-only and tasks as non-destructive', () => {
    expect(externalToolDefinition('skills').annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(externalToolDefinition('sessions').annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(externalToolDefinition('tasks').annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    });
  });

  it('describes every sessions parameter, with boolean switches and role enum', () => {
    const def = externalToolDefinition('sessions') as {
      description: string;
      inputSchema: { required: string[]; properties: Record<string, { type: string; enum?: string[]; description?: string }> };
    };
    expect(def.description).toMatch(/Read-only/);
    expect(def.inputSchema.required).toEqual(['action']);
    expect(def.inputSchema.properties.action?.enum).toEqual(['list', 'search', 'read']);
    expect(def.inputSchema.properties.role?.enum).toEqual(['user', 'agent', 'tool']);
    expect(def.inputSchema.properties.tools?.type).toBe('boolean');
    expect(def.inputSchema.properties.full?.type).toBe('boolean');
    expect(def.inputSchema.properties.reply?.type).toBe('boolean');
    for (const p of Object.values(def.inputSchema.properties)) expect(p.description).toBeTruthy();
  });

  it('describes every tasks parameter, with the switches as booleans', () => {
    const def = externalToolDefinition('tasks') as {
      inputSchema: { required: string[]; properties: Record<string, { type: string; enum?: string[]; description?: string }> };
    };
    expect(def.inputSchema.required).toEqual(['action']);
    expect(def.inputSchema.properties.action?.enum).toEqual(['open', 'agents', 'new', 'list', 'status', 'read', 'stop']);
    expect(def.inputSchema.properties.reply?.type).toBe('boolean');
    expect(def.inputSchema.properties.full?.type).toBe('boolean');
    expect(def.inputSchema.properties.limit?.type).toBe('string');
    for (const p of Object.values(def.inputSchema.properties)) expect(p.description).toBeTruthy();
  });

  it('unlocks full skills, tasks, schedule, send_file, messages and gateway for trusted callers', () => {
    const trusted = { trusted: true };
    expect(externalToolDefinition('skills', trusted).annotations?.readOnlyHint).toBe(false);
    expect(
      externalAction('skills', { action: 'create', name: 'my-skill', description: 'Use when testing', body: '# Hi' }, trusted)
    ).toEqual({
      kind: 'skills',
      action: { kind: 'skills', action: 'create', name: 'my-skill', description: 'Use when testing', body: '# Hi' },
    });
    expect(
      externalAction('tasks', { action: 'send', topic: 'web:main/c1000000', text: 'Continue', interrupt: true, forward: 'web:main/c2000000' }, trusted)
    ).toEqual({
      kind: 'task',
      action: { kind: 'task-send', topic: 'web:main/c1000000', text: 'Continue', interrupt: true, forward: 'web:main/c2000000' },
    });
    expect(
      externalAction(
        'tasks',
        { action: 'new', topic: 'web:main/aaaaaaaa', text: 'Ship it', agent: 'cc', reviewBy: 'codex', review: 'Check diff', rounds: 2 },
        trusted
      )
    ).toMatchObject({
      kind: 'task',
      in: 'web:main/aaaaaaaa',
      action: { kind: 'task-new', agent: 'cc', text: 'Ship it', reviewBy: 'codex', review: 'Check diff', rounds: 2 },
    });
    expect(
      externalAction('tasks', { action: 'read', topic: 'c1000000', role: 'agent', turns: 2, grep: 'ok' }, trusted)
    ).toMatchObject({
      kind: 'task',
      action: { kind: 'task-read', topic: 'c1000000', role: 'agent', turns: 2, grep: 'ok' },
    });
    for (const verdict of ['pass', 'nits', 'changes'] as const) {
      expect(externalAction('tasks', { action: 'verdict', topic: 'web:main/aaaaaaaa', verdict }, trusted)).toEqual({
        kind: 'task',
        in: 'web:main/aaaaaaaa',
        action: { kind: 'task-verdict', verdict },
      });
    }
    expect(() => externalAction('tasks', { action: 'verdict', verdict: 'pass' }, trusted)).toThrow(/verdict needs topic/);
    expect(() => externalAction('tasks', { action: 'verdict', topic: 'web:main/aaaaaaaa', verdict: 'maybe' }, trusted)).toThrow(/pass, nits, or changes/);
    expect(() => externalAction('tasks', { action: 'verdict', topic: 'web:main/aaaaaaaa', verdict: 'pass' })).toThrow(/action must be one of/);
    const topic = (externalToolDefinition('schedule', trusted).inputSchema as { properties: { topic: { description: string } } }).properties.topic;
    expect(topic.description).toMatch(/Pass it with every background, add, edit, pause, resume and rm, also when channel is given/);
    expect(externalAction('schedule', { topic: 'web:main/aaaaaaaa', action: 'list' }, trusted)).toEqual({
      kind: 'reverse',
      topic: 'web:main/aaaaaaaa',
      action: { kind: 'schedule-list', id: undefined },
    });
    expect(externalAction('send_file', { topic: 'web:main/aaaaaaaa', path: '/tmp/a.png', caption: 'hi' }, trusted)).toEqual({
      kind: 'reverse',
      topic: 'web:main/aaaaaaaa',
      action: { kind: 'send-file', path: '/tmp/a.png', name: undefined, caption: 'hi', channelId: undefined },
    });
    expect(externalAction('messages', { action: 'channels', platform: 'web', limit: 5 }, trusted)).toEqual({
      kind: 'reverse',
      action: { kind: 'list-channels', platform: 'web', query: undefined, limit: 5 },
    });
    expect(
      externalAction('messages', { action: 'ask', topic: 'web:main/aaaaaaaa', prompt: 'Pick one', options: 'A, B', timeout: 5000 }, trusted)
    ).toEqual({
      kind: 'reverse',
      topic: 'web:main/aaaaaaaa',
      action: { kind: 'ask', prompt: 'Pick one', options: ['A', 'B'], timeoutMs: 5000, channelId: undefined },
    });
    expect(externalAction('gateway', { action: 'reload' }, trusted)).toEqual({
      kind: 'reverse',
      action: { kind: 'reload-config' },
    });
    expect(
      externalAction(
        'sessions',
        { action: 'send', topic: 'web:main/aaaaaaaa', session: 'web:main/bbbbbbbb', text: 'Ready to merge' },
        trusted
      )
    ).toEqual({
      kind: 'reverse',
      topic: 'web:main/aaaaaaaa',
      action: { kind: 'sessions-send', session: 'web:main/bbbbbbbb', text: 'Ready to merge' },
    });
    expect(() => externalAction('sessions', { action: 'send', session: '#12', text: '   ' }, trusted)).toThrow(/non-empty text/);
    expect((externalToolDefinition('sessions', trusted).annotations as { readOnlyHint?: boolean }).readOnlyHint).toBe(false);
    expect((externalToolDefinition('sessions').annotations as { readOnlyHint?: boolean }).readOnlyHint).toBe(true);
    for (const tool of ['schedule', 'send_file', 'messages', 'gateway', 'iterate', 'plugins'] as const) {
      expect(() => externalAction(tool, { action: 'list' })).toThrow(/requires a trusted caller/);
    }
  });
});

describe('externalAction: iterate', () => {
  const trusted = { trusted: true };
  const topic = 'web:main/aaaaaaaa';

  it('derives schema and description from REVERSE_COMMANDS including hand-in actions', () => {
    const def = externalToolDefinition('iterate', trusted) as {
      description: string;
      inputSchema: { required: string[]; properties: Record<string, { type?: string; description?: string; items?: { type?: string } }> };
    };
    expect(def.inputSchema.required).toEqual(['topic', 'action']);
    expect(def.inputSchema.properties.topic?.type).toBe('string');
    expect(def.inputSchema.properties.action?.type).toBe('string');
    expect(def.inputSchema.properties.args).toMatchObject({ type: 'array', items: { type: 'string' } });
    expect(def.inputSchema.properties.clear).toMatchObject({ type: 'array', items: { type: 'string' } });
    expect(def.inputSchema.properties).not.toHaveProperty('channel');
    expect(def.inputSchema.properties.lines?.type).toBe('string');
    expect(def.inputSchema.properties.each?.type).toBe('boolean');
    expect(def.inputSchema.properties.all?.type).toBe('boolean');
    expect(def.inputSchema.properties.inPlace?.type).toBe('boolean');
    // Description lists all actions (including move with inner pipes intact and all 6 hand-ins).
    expect(def.description).toContain('move <n> (first | last | before <m>)');
    expect(def.description).toContain('accept <n…>');
    expect(def.description).toMatch(/clear/i);
    for (const handIn of ['next [n]', 'ask <text>', 'none <text>', 'done <text>', 'unneeded <text>', 'verdict (pass']) {
      expect(def.description).toContain(handIn);
    }
    expect(def.description).not.toMatch(/Hand-in actions are not offered/i);
    expect(def.description).toContain('verdict (pass | redo | drop)');
  });

  it('requires trusted caller and non-empty topic', () => {
    expect(() => externalAction('iterate', { topic, action: 'list' })).toThrow(/requires a trusted caller/);
    expect(() => externalAction('iterate', { action: 'list' }, trusted)).toThrow(/topic is required/);
    expect(() => externalAction('iterate', { topic: '   ', action: 'list' }, trusted)).toThrow(/topic is required/);
  });

  it('builds all six hand-in actions for trusted callers and refuses untrusted callers', () => {
    expect(externalAction('iterate', { topic, action: 'next', args: ['Job text'] }, trusted)).toEqual({
      kind: 'iterate',
      topic,
      action: { kind: 'iterate-hand-in', words: ['next'], text: 'Job text' },
    });
    expect(externalAction('iterate', { topic, action: 'none', args: ['Nothing to do'] }, trusted)).toEqual({
      kind: 'iterate',
      topic,
      action: { kind: 'iterate-hand-in', words: ['none'], text: 'Nothing to do' },
    });
    expect(externalAction('iterate', { topic, action: 'ask', args: ['Need clarification'] }, trusted)).toEqual({
      kind: 'iterate',
      topic,
      action: { kind: 'iterate-hand-in', words: ['ask'], text: 'Need clarification' },
    });
    expect(externalAction('iterate', { topic, action: 'done', args: ['Finished'] }, trusted)).toEqual({
      kind: 'iterate',
      topic,
      action: { kind: 'iterate-hand-in', words: ['done'], text: 'Finished' },
    });
    expect(externalAction('iterate', { topic, action: 'unneeded', args: ['Already fixed'] }, trusted)).toEqual({
      kind: 'iterate',
      topic,
      action: { kind: 'iterate-hand-in', words: ['unneeded'], text: 'Already fixed' },
    });
    expect(externalAction('iterate', { topic, action: 'verdict', args: ['pass', 'Looks good'] }, trusted)).toEqual({
      kind: 'iterate',
      topic,
      action: { kind: 'iterate-hand-in', words: ['verdict', 'pass'], text: 'Looks good' },
    });
    expect(() => externalAction('iterate', { topic, action: 'verdict', args: ['pass', 'ok'] })).toThrow(/requires a trusted caller/);
  });

  it('builds every non-hand-in action identically to the CLI, including multi-arg arrays and omitted id', () => {
    expect(externalAction('iterate', { topic, action: 'list' }, trusted)).toEqual({
      kind: 'iterate',
      topic,
      action: { kind: 'iterate-list' },
    });
    expect(externalAction('iterate', { topic, action: 'show' }, trusted)).toEqual({
      kind: 'iterate',
      topic,
      action: { kind: 'iterate-show' },
    });
    expect(externalAction('iterate', { topic, action: 'show', args: ['a1b2c3'] }, trusted)).toEqual({
      kind: 'iterate',
      topic,
      action: { kind: 'iterate-show', id: 'a1b2c3' },
    });
    expect(externalAction('iterate', { topic, action: 'accept', args: ['12', '13'], id: 'a1b2c3' }, trusted)).toEqual({
      kind: 'iterate',
      topic,
      action: { kind: 'iterate-op', id: 'a1b2c3', op: { op: 'accept', items: [12, 13] } },
    });
    expect(externalAction('iterate', { topic, action: 'accept', args: [12, 13] }, trusted)).toEqual({
      kind: 'iterate',
      topic,
      action: { kind: 'iterate-op', op: { op: 'accept', items: [12, 13] } },
    });
    expect(externalAction('iterate', { topic, action: 'move', args: ['12', 'before', '7'], id: 'a1b2c3' }, trusted)).toEqual({
      kind: 'iterate',
      topic,
      action: { kind: 'iterate-hand-in', words: ['move', '12', 'before', '7'], text: '', id: 'a1b2c3' },
    });
    expect(externalAction('iterate', { topic, action: 'refuse', args: ['12', 'Out of scope'], id: 'a1b2c3' }, trusted)).toEqual({
      kind: 'iterate',
      topic,
      action: { kind: 'iterate-op', id: 'a1b2c3', op: { op: 'refuse', item: 12, reason: 'Out of scope' } },
    });
    expect(externalAction('iterate', { topic, action: 'add', args: ['Line one\nLine two'], id: 'a1b2c3' }, trusted)).toEqual({
      kind: 'iterate',
      topic,
      action: { kind: 'iterate-hand-in', words: ['add'], text: 'Line one\nLine two', id: 'a1b2c3' },
    });
    expect(externalAction('iterate', { topic, action: 'add', args: ['Job A\nJob B'], each: true, id: 'a1b2c3' }, trusted)).toEqual({
      kind: 'iterate',
      topic,
      action: { kind: 'iterate-hand-in', words: ['add'], text: 'Job A\nJob B', id: 'a1b2c3', each: true },
    });
  });

  it('ignores empty strings on unused set options and clears explicit fields via clear', () => {
    expect(
      externalAction(
        'iterate',
        {
          topic,
          action: 'set',
          args: ['a1b2c3'],
          lines: '2',
          only: '',
          workRules: '',
          checkRules: '',
          setup: '',
          checks: '',
          after: '',
          clear: [],
        },
        trusted
      )
    ).toEqual({
      kind: 'iterate',
      topic,
      action: { kind: 'iterate-set', id: 'a1b2c3', typed: { lines: '2' } },
    });

    expect(
      externalAction(
        'iterate',
        {
          topic,
          action: 'set',
          args: ['a1b2c3'],
          clear: ['only', 'work-rules', 'checkRules', 'setup', 'checks', 'after'],
        },
        trusted
      )
    ).toEqual({
      kind: 'iterate',
      topic,
      action: {
        kind: 'iterate-set',
        id: 'a1b2c3',
        typed: { only: '', 'work-rules': '', 'check-rules': '', setup: '', checks: '', after: '' },
      },
    });

    expect(() =>
      externalAction('iterate', { topic, action: 'set', args: ['a1b2c3'], only: 'src', clear: ['only'] }, trusted)
    ).toThrow(/cannot both set and clear/);
    expect(() => externalAction('iterate', { topic, action: 'list', clear: ['only'] }, trusted)).toThrow(/clear only applies to/);
  });

  it('automatically supports a new action added to the iterate spec without changing the tool', () => {
    const base = REVERSE_COMMANDS.find((s) => s.usage.split(' ')[0] === 'iterate')!;
    const extended = {
      ...base,
      description: `${base.description} | future <n>`,
      build: (p: string[], opts: Record<string, unknown>) =>
        p[0] === 'future' ? ({ kind: 'iterate-show', id: p[1] } as const) : base.build(p, opts),
    };
    const def = iterateToolDefinition(extended);
    expect(def.description).toContain('future <n>');
    expect(iterateActionFor({ topic, action: 'future', args: ['z9y8x7'] }, extended)).toEqual({
      kind: 'iterate',
      topic,
      action: { kind: 'iterate-show', id: 'z9y8x7' },
    });
  });

  it('strips CLI-only syntax (stdin, empty-string clear, and --flag hints) from the MCP description and options', () => {
    const def = externalToolDefinition('iterate', trusted) as {
      description: string;
      inputSchema: { properties: Record<string, { description?: string }> };
    };
    const allTexts = [def.description, ...Object.values(def.inputSchema.properties).map((p) => p.description ?? '')];
    for (const text of allTexts) {
      expect(text).not.toMatch(/\bstdin\b/i);
      expect(text).not.toContain('""');
      expect(text).not.toMatch(/;\s*;|;\s*$|;\s*\(/);
    }

    expect(def.inputSchema.properties.only?.description).toBe(
      'set/new: the only files and directories a job may change, by commas; use clear: ["only"] for the whole project'
    );
    expect(def.inputSchema.properties.direction?.description).toBe(
      'new: what it is to work towards, at most 8000 characters (default: its main agent drafts it)'
    );
    expect(def.inputSchema.properties.workRules?.description).toBe('set/new: what every job has to keep to');
    expect(def.inputSchema.properties.checkRules?.description).toBe('set/new: what every check has to do');
    expect(def.inputSchema.properties.checks?.description).toBe(
      "set/new: the project's own checks (types, lint, tests), one command a line, run before anything goes in; waits for the person's tap"
    );
    expect(def.inputSchema.properties.after?.description).toBe(
      "set/new: run once what the person took is in, such as a deployment; waits for the person's tap"
    );

    expect(def.description).not.toMatch(/--(?:id|each|all)\b/);
    expect(def.description).toContain('Pass id, each, and all as separate parameters, not in args');
    expect(def.description).toContain('id: decline/add/move/pause/accept/refuse/back/skip/go/after');
    expect(def.description).toContain('each: add');
    expect(def.description).toContain('all: records');
  });

  it('automatically strips - reads stdin from a newly added iterate option', () => {
    const base = REVERSE_COMMANDS.find((s) => s.usage.split(' ')[0] === 'iterate')!;
    const extended = {
      ...base,
      description: `${base.description} | future <text> [--id <id>]`,
      options: [
        ...base.options,
        { flags: '--extra-notes <text>', description: "set/new: extra notes for every job; - reads stdin; waits for the person's tap" },
      ],
    };
    const def = iterateToolDefinition(extended) as {
      description: string;
      inputSchema: { properties: Record<string, { description?: string }> };
    };
    expect(def.inputSchema.properties.extraNotes?.description).toBe("set/new: extra notes for every job; waits for the person's tap");
    expect(def.description).not.toContain('--id');
    expect(def.description).toContain('future <text>');
    expect(def.description).toContain('/future');
  });
});

describe('externalAction: plugins', () => {
  const trusted = { trusted: true };
  const topic = 'web:main/aaaaaaaa';

  it('describes topic, tools, and call for callers without CLI context', () => {
    const def = externalToolDefinition('plugins', trusted) as {
      description: string;
      inputSchema: { required: string[]; properties: Record<string, { type?: string; enum?: string[]; description?: string }> };
    };
    expect(def.description).toContain('answering');
    expect(def.inputSchema.required).toEqual(['op', 'topic']);
    expect(def.inputSchema.properties.op?.enum).toEqual(['tools', 'actions', 'call']);
    expect(def.description).toMatch(/call it yourself/);
    expect(def.inputSchema.properties.topic?.description).toContain('answering');
    expect(def.inputSchema.properties.params?.type).toBe('object');
  });

  it('builds plugin-tools and plugin-call actions and validates arguments', () => {
    expect(() => externalAction('plugins', { op: 'tools', topic })).toThrow(/requires a trusted caller/);
    expect(() => externalAction('plugins', { op: 'tools' }, trusted)).toThrow(/topic is required/);
    expect(() => externalAction('plugins', { op: 'bogus', topic }, trusted)).toThrow(/op must be "tools", "actions" or "call"/);
    expect(() => externalAction('plugins', { op: 'tools', topic, plugin: 'demo' }, trusted)).toThrow(/plugin does not apply to tools/);
    expect(() => externalAction('plugins', { op: 'call', topic }, trusted)).toThrow(/call needs plugin/);
    expect(() => externalAction('plugins', { op: 'call', topic, plugin: 'demo' }, trusted)).toThrow(/call needs action/);
    expect(() => externalAction('plugins', { op: 'call', topic, plugin: 'demo', action: 'run', params: [1, 2] }, trusted)).toThrow(/JSON object/);
    expect(() => externalAction('plugins', { op: 'call', topic, plugin: 'demo', action: 'run', extra: 1 }, trusted)).toThrow(/unknown parameter/);

    expect(externalAction('plugins', { op: 'tools', topic: ` ${topic} ` }, trusted)).toEqual({
      kind: 'plugin',
      topic,
      action: { kind: 'plugin-tools' },
    });
    expect(externalAction('plugins', { op: 'actions', topic }, trusted)).toEqual({ kind: 'plugin', topic, action: { kind: 'plugin-actions' } });
    expect(externalAction('plugins', { op: 'actions', topic, plugin: ' iteration ' }, trusted)).toEqual({
      kind: 'plugin',
      topic,
      action: { kind: 'plugin-actions', plugin: 'iteration' },
    });
    expect(() => externalAction('plugins', { op: 'actions', topic, action: 'x' }, trusted)).toThrow(/action does not apply to actions/);
    expect(externalAction('plugins', { op: 'call', topic, plugin: 'demo', action: 'run' }, trusted)).toEqual({
      kind: 'plugin',
      topic,
      action: { kind: 'plugin-call', plugin: 'demo', action: 'run' },
    });
    expect(externalAction('plugins', { op: 'call', topic, plugin: 'demo', action: 'run', params: { x: 1 } }, trusted)).toEqual({
      kind: 'plugin',
      topic,
      action: { kind: 'plugin-call', plugin: 'demo', action: 'run', params: { x: 1 } },
    });
  });
});
