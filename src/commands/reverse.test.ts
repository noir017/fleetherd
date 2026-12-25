import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { renderResult, runReverse } from './reverse.js';
import type { IterateRow, ScheduleTaskView, SessionListResult, SessionReadResult, SessionSearchResult, TaskReadResult } from '../ipc/protocol.js';
import { SkillLibrary } from '../daemon/skill-library.js';
import { createSkill, writeSkillFile } from '../daemon/skills-store.js';

/** What an agent reads for `sessions read`: the row fields it must not have to guess at. */

const session: SessionReadResult['session'] = {
  id: 7,
  key: 'tg#x#',
  platform: 'tg',
  title: '话题',
  agent: 'cc',
  host: '',
  cwd: '',
  kind: 'normal',
  startedAt: '2026-11-05T00:00:00.000Z',
  lastAt: '2026-11-05T00:00:00.000Z',
  messages: 1,
};

const read = (data: SessionReadResult): string =>
  renderResult({ kind: 'sessions-read', session: '#7' }, data).stdout;

describe('sessions read output', () => {
  it('prints a row from before turns as unknown, never as a guessed number', () => {
    const out = read({
      session,
      messages: [
        {
          id: 3,
          at: '2026-11-05T00:00:00.000Z',
          role: 'user',
          kind: 'normal',
          text: '旧问题',
          turn: null,
          outcome: null,
          agent: '',
        },
      ],
    });
    // The table's turn and outcome columns say ?, unknown — not a number and not done.
    expect(out).toMatch(/user,\?,unknown,/);
    expect(out).toContain('旧问题');
  });

  it('carries the store note when a filtered read has nothing to show', () => {
    // Right after `/new` there is no finished turn in the new generation; the note is the
    // answer, and must not be replaced by "this conversation has no messages".
    const note = 'no turn of conversation 7 has ended normally for agent cc in generation 1 yet';
    const out = read({ session, messages: [], note });
    expect(out).toContain(note);
    expect(out).not.toContain('this conversation has no messages');
  });

  it('says a filtered read matched nothing, not that the conversation is empty', () => {
    const out = renderResult(
      { kind: 'sessions-read', session: '#7', grep: '找不到' },
      { session, messages: [] }
    ).stdout;
    expect(out).toContain('no rows match this filter');
    expect(out).not.toContain('this conversation has no messages');
  });
});

describe('skills show output', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reverse-skill-show-'));
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  createSkill({ name: 'deploy-check', description: 'Use when checking a deploy', body: 'the body', now: 0 }, dir);
  writeSkillFile({ name: 'deploy-check', file: 'references/more.md', content: 'more', now: 0 }, dir);
  createSkill({ name: 'bare', description: 'Use when nothing else applies', body: 'bare body', now: 0 }, dir);
  const library = new SkillLibrary(() => dir);
  const asker = { agent: 'cc', host: 'local', harness: 'claude' };
  const show = (name: string, file?: string): string =>
    renderResult({ kind: 'skills', action: 'show', name }, library.show(name, file, asker, { again: true }, 0)).stdout;

  it('prints the skill\'s other files, which show --file reads one of', () => {
    const out = show('deploy-check');
    expect(out).toMatch(/^files: references\/more\.md$/m);
    expect(out).toContain('\n\nthe body');
  });

  it('prints no files line when one of them is what was read, or when there are none', () => {
    const one = show('deploy-check', 'references/more.md');
    expect(one).toMatch(/^file: references\/more\.md$/m);
    expect(one).not.toMatch(/^files:/m);
    expect(show('bare')).not.toMatch(/^files:/m);
  });

  it('prints the note naming --again when this conversation already read that version', () => {
    const reader = { ...asker, conversation: 'web#main#again' };
    library.show('bare', undefined, reader, {}, 0);
    const out = renderResult({ kind: 'skills', action: 'show', name: 'bare' }, library.show('bare', undefined, reader, {}, 1)).stdout;
    expect(out).toMatch(/^unchanged: true$/m);
    expect(out).toMatch(/^note: .*--again/m);
    expect(out).toMatch(/^version: \S+$/m);
    // No empty status line, no empty body.
    expect(out).not.toMatch(/^status:/m);
    expect(out.endsWith('\n')).toBe(false);
  });

  it('prints --raw as the file alone on stdout, the header on stderr', () => {
    const data = library.show('deploy-check', undefined, asker, { raw: true }, 0) as { content: string; version: string };
    const out = renderResult({ kind: 'skills', action: 'show', name: 'deploy-check', raw: true }, data);
    // console.log adds the final newline back, so stdout + '\n' is the file byte for byte.
    expect(`${out.stdout}\n`).toBe(data.content);
    expect(out.stderr).toMatch(/^skill: deploy-check$/m);
    expect(out.stderr).toContain(`version: ${data.version}`);
    expect(out.stderr).toMatch(/^files: references\/more\.md$/m);
  });
});

describe('task-read output', () => {
  const at = '2026-11-05T00:00:00.000Z';
  const taskRead = (data: TaskReadResult, action: Record<string, unknown> = {}): string =>
    renderResult({ kind: 'task-read', topic: 'web:main/t1', ...action }, data).stdout;

  it('prints --reply as prose: one header, then the body verbatim', () => {
    const out = taskRead(
      { topic: 'web:main/t1', messages: [], reply: { turn: 2, at, text: '第一行\n第二行，结论：合。' } },
      { reply: true }
    );
    expect(out).toMatch(/^topic: web:main\/t1$/m);
    expect(out).toMatch(/^turn: 2$/m);
    // The body is not one quoted line of `\n` escapes.
    expect(out).toContain('第一行\n第二行，结论：合。');
    expect(out).not.toContain('\\n');
    expect(out).not.toContain('count: 0');
  });

  it('accepts --reply --full, since the reply is whole either way', () => {
    const out = taskRead(
      { topic: 'web:main/t1', messages: [], reply: { turn: 2, at, text: 'ok' } },
      { reply: true, full: true }
    );
    expect(out).toContain('ok');
  });

  it('prints a single turn whole with --turn n --full, its body verbatim', () => {
    const out = taskRead(
      {
        topic: 'web:main/t1',
        messages: [{ id: 9, role: 'agent', at, text: '第一段\n第二段', turn: 3, outcome: 'done' }],
        turn: { turn: 3, at, outcome: 'done', agent: 'cc' },
      },
      { turn: '3', full: true }
    );
    expect(out).toMatch(/^turn: 3$/m);
    expect(out).toMatch(/^outcome: done$/m);
    expect(out).toMatch(/#9 agent .*\n第一段\n第二段/);
    expect(out).not.toContain('\\n');
  });

  it('keeps a plain --turn read a table, so a row keeps its fields', () => {
    const out = taskRead({
      topic: 'web:main/t1',
      messages: [{ id: 9, role: 'user', at, text: 'go', turn: 3, outcome: 'failed' }],
      turn: { turn: 3, at, outcome: 'failed', agent: 'cc', detail: 'Process exited 1:\nboom' },
    });
    expect(out).toContain('#9');
    expect(out).toContain('failed');
    expect(out).toContain('Process exited 1:');
  });

  it('says why there is no reply, not that the topic is empty', () => {
    const note = 'no turn in this topic has ended normally yet — nothing to reply with';
    const out = taskRead({ topic: 'web:main/t1', messages: [], note }, { reply: true });
    expect(out).toContain(note);
    expect(out).not.toContain('nothing has been said there yet');
  });
});

describe('task-agents output', () => {
  const detail = {
    agent: { id: 'gt', harness: 'custom', where: 'far', here: false, model: '', root: '/w', dirs: ['a', 'b'], permissions: 'ask', running: 2, cooling: true },
    models: [
      { value: 'base', name: 'Base', default: true },
      { value: 'fast', name: 'Fast', default: false },
    ],
    settings: [
      { id: 'account', label: 'Account', value: 'alice@example.com', name: 'Alice', note: '', default: true },
      { id: 'account', label: 'Account', value: 'bob@example.com', name: 'Bob', note: 'quota used up', default: false },
    ],
  };

  it('prints one agent in full as tables a model reads at a glance, and the list as before', () => {
    const out = renderResult({ kind: 'task-agents', agent: 'gt' }, detail).stdout;
    expect(out).toContain('dirs: "a, b"');
    expect(out).toContain('models[2]{value,name,default}:');
    expect(out).toContain('settings[2]{id,label,value,name,note,default}:');
    expect(out).toContain('account,Account,bob@example.com,Bob,quota used up,false');
    expect(out).toContain('task-new --agent <id> [--model <value>] [--option <id>=<value>');
    expect(out).not.toContain('error');
    const list = renderResult({ kind: 'task-agents' }, { agents: [detail.agent] }).stdout;
    expect(list).toContain('here=true: on the same machine as you');
  });

  it('lists each machine\'s directories once, not once per agent', () => {
    const row = (id: string, where: string, root: string, dirs: string[]) => ({ id, harness: 'claude', where, here: where === 'box', model: '', root, dirs });
    const out = renderResult(
      { kind: 'task-agents' },
      {
        agents: [
          row('cc@box', 'box', '/w', ['alpha', 'beta']),
          row('oc@box', 'box', '/w', ['alpha', 'beta', 'gamma']),
          row('cc@far', 'far', '/srv', ['delta']),
          row('ag@far', 'far', '/other', []),
        ],
      }
    ).stdout;
    expect(out).toContain('agents[4]{id,harness,where,here,model,root}:');
    expect(out).toContain('dirs[2]{where,root,dirs}:');
    expect(out).toContain('box,/w,"alpha, beta, gamma"');
    expect(out).toContain('far,/srv,delta');
    expect(out.match(/alpha/g)).toHaveLength(1);
  });

  it('says why the lists are empty when the agent could not be asked', () => {
    const out = renderResult({ kind: 'task-agents', agent: 'gt' }, { ...detail, models: [], settings: [], error: 'no answer in 45s' }).stdout;
    expect(out).toContain('error: no answer in 45s');
  });
});

describe('sessions list output', () => {
  const row = (id: number, key: string, lastAt = '2026-11-05T00:00:00.000Z'): SessionListResult['sessions'][number] => ({
    id,
    key,
    platform: 'web',
    title: `t${id}`,
    agent: 'cc',
    host: '',
    cwd: '',
    kind: 'normal',
    startedAt: lastAt,
    lastAt,
    messages: 1,
  });

  it('prints each row’s key, so the two id spaces line up', () => {
    const out = renderResult({ kind: 'sessions-list' }, {
      sessions: [row(7, 'web#main#c962cd3f')],
      days: 7,
      limit: 30,
    } satisfies SessionListResult).stdout;
    expect(out).toContain('web#main#c962cd3f');
  });

  it('says a full page may have more, and names the id and window to continue from', () => {
    const out = renderResult({ kind: 'sessions-list' }, {
      sessions: [row(9, 'web#main#a'), row(5, 'web#main#b')],
      days: 30,
      limit: 2,
    } satisfies SessionListResult).stdout;
    // Without --days the next page would fall back to 7 days, where these rows are not.
    expect(out).toContain('--days 30 --before 5');
  });

  it('says nothing about paging when the page is not full', () => {
    const out = renderResult({ kind: 'sessions-list' }, {
      sessions: [row(9, 'web#main#a')],
      days: 7,
      limit: 30,
    } satisfies SessionListResult).stdout;
    expect(out).not.toContain('--before');
  });
});

describe('sessions search output', () => {
  const search = (data: SessionSearchResult, action: Record<string, unknown> = {}): string =>
    renderResult({ kind: 'sessions-search', query: 'x', ...action }, data).stdout;

  it('names the library’s agents when --agent matches none, instead of blaming the library', () => {
    const out = search({ hits: [], limit: 10, agents: ['ag@uniagent', 'cc'] }, { agent: 'ag' });
    expect(out).toContain('no agent ag in the library');
    expect(out).toContain('ag@uniagent');
    expect(out).not.toContain('only holds conversations');
  });

  it('says the words matched nothing for a known agent, not that the agent is missing', () => {
    const out = search({ hits: [], limit: 10, agents: ['ag', 'cc'] }, { agent: 'ag' });
    expect(out).toContain('nothing matches those words for agent ag');
    expect(out).not.toContain('no agent ag in the library');
  });

  it('keeps the coverage note for a search with no agent filter', () => {
    const out = search({ hits: [], limit: 10 });
    expect(out).toContain('only holds conversations');
  });

  it('says a full hit list may have more', () => {
    const out = search(
      {
        hits: [
          { session: 1, message: 2, at: '2026-11-05T00:00:00.000Z', title: 't', agent: 'cc', platform: 'web', kind: 'normal', role: 'user', excerpt: 'x' },
        ],
        limit: 1,
      }
    );
    expect(out).toContain('there may be more');
  });
});

describe('sessions read output', () => {
  it('suggests --tail when a --role tool answer is over 50 KB, counting bytes', () => {
    // 200 Han characters are 600 bytes: the answer is under 50k characters but over 50 KB, which
    // is the bound a harness persists at.
    const many = Array.from({ length: 150 }, (_, i) => ({
      id: i + 1,
      at: '2026-11-05T00:00:00.000Z',
      role: 'tool',
      kind: 'normal',
      text: '汉'.repeat(200),
      turn: 1,
      outcome: 'done',
      agent: 'cc',
    }));
    const out = renderResult(
      { kind: 'sessions-read', session: '#7', role: 'tool' },
      { session, messages: many } satisfies SessionReadResult
    ).stdout;
    expect(Buffer.byteLength(out, 'utf8')).toBeGreaterThan(50_000);
    expect(out).toContain('--tail <n>');
    expect(out).toContain('--since <id>');
  });

  it('leaves a small --role tool answer alone', () => {
    const out = renderResult(
      { kind: 'sessions-read', session: '#7', role: 'tool' },
      {
        session,
        messages: [{ id: 1, at: '2026-11-05T00:00:00.000Z', role: 'tool', kind: 'normal', text: 'ls', turn: 1, outcome: 'done', agent: 'cc' }],
      } satisfies SessionReadResult
    ).stdout;
    expect(out).not.toContain('--tail <n>');
  });
});

describe('pods output', () => {
  it('prints the table before the gatewayKey line', () => {
    const out = renderResult({ kind: 'pod-list' }, {
      gatewayKey: 'restrict,from="192.0.2.1",command="/x" ssh-ed25519 AAAA',
      pods: [{ pod: 'laptop', ssh: 'user@192.0.2.9:10022', agents: 'cc@laptop' }],
    }).stdout;
    expect(out.indexOf('laptop')).toBeLessThan(out.indexOf('gatewayKey'));
  });
});

describe('schedule list output', () => {
  const row = { id: 'a1b2c3', name: 'build', state: 'done' };

  it('says how many ended tasks it leaves out, on an empty list too', () => {
    for (const tasks of [[row], []]) {
      expect(renderResult({ kind: 'schedule-list' }, { tasks, archived: 84 }).stdout).toContain('84 ended task(s) are archived and not shown');
      expect(renderResult({ kind: 'schedule-list' }, { tasks, archived: 0 }).stdout).not.toContain('archived');
    }
  });

  it('says when the archive has more than it printed', () => {
    const out = (archived: number): string => renderResult({ kind: 'schedule-list', archived: 1 }, { tasks: [row], archived }).stdout;
    expect(out(84)).toContain('newest 1 of 84; --archived 84 shows more');
    expect(out(1)).not.toContain('shows more');
    expect(renderResult({ kind: 'schedule-list', archived: 50 }, { tasks: [], archived: 0 }).stdout).toContain('no archived tasks');
  });
});

describe('schedule run --wait output', () => {
  const task: ScheduleTaskView = {
    id: 'a1b2c3',
    name: 'backup',
    tags: '',
    priority: 0,
    state: 'active',
    running: '',
    when: '`0 3 * * *` (Asia/Shanghai)',
    next: '2026-11-14 03:00',
    runs: 'gateway · bash · 10m limit',
    target: 'web:main/t1',
    iterate: '',
    last: 'ok 2026-11-13 03:00',
    count: 4,
    expires: '',
    here: true,
  };

  it('prints the run\'s own record beside the task, so the agent need not poll', () => {
    const out = renderResult({ kind: 'schedule-op', id: 'a1b2c3', op: 'run', waitMs: 600_000 }, {
      task,
      run: { at: '2026-11-13 10:00', status: 'failed', took: '1.2s', conversation: '', error: 'exit 2' },
    }).stdout;
    expect(out).toContain('failed');
    expect(out).toContain('1.2s');
    expect(out).toContain('exit 2');
  });

  it('carries the note when the wait ran out, so "no result" is not read as "no run"', () => {
    const note = 'still running after 10m; its output is posted to web:main/t1 when it ends';
    const out = renderResult({ kind: 'schedule-op', id: 'a1b2c3', op: 'run', waitMs: 600_000 }, { task, note }).stdout;
    expect(out).toContain(note);
    expect(out).not.toContain('run:');
  });

  it('says a card was posted only where one was, and otherwise that the person has to be told', () => {
    const pause = (carded?: string[]): string =>
      renderResult({ kind: 'schedule-op', id: 'a1b2c3', op: 'pause' }, { task: { ...task, ...(carded ? { carded } : {}) } }).stdout;
    expect(pause(['web:main/t1', 'web:main/t2'])).toContain('A card with this task was posted in web:main/t1 and web:main/t2. Manage it by its id (a1b2c3)');
    expect(pause([])).toContain('No card was posted, so the person has not been shown this');
    // A run has no card, and an older gateway does not say.
    expect(pause()).not.toMatch(/card/i);
    for (const out of [pause(['web:main/t1']), pause([])]) expect(out).not.toContain('carded');
  });
});

describe('iterate output', () => {
  const iteration: IterateRow = {
    id: 'a1b2c3',
    name: 'app',
    project: 'local:/home/me/projects/app',
    status: 'running',
    now: 'job #12 is being checked',
    job: '#12 Fix the search box',
    waiting: 3,
    asks: 1,
    topic: 'web:main/0c1d2e3f',
  };

  it('prints a hand-in\'s answer as the sentence it is', () => {
    const out = renderResult({ kind: 'iterate-hand-in', words: ['none'], text: 'x' }, { text: 'noted; end your turn' });
    expect(out.stdout).toBe('noted; end your turn');
  });

  it('prints the list as a table, and says so when there is none', () => {
    const out = renderResult({ kind: 'iterate-list' }, { iterations: [iteration] }).stdout;
    expect(out).toContain('count: 1');
    expect(out).toContain('#12 Fix the search box');
    expect(renderResult({ kind: 'iterate-list' }, { iterations: [] }).stdout).toMatch(/count: 0\n.*sets one up on the web UI/);
  });

  it('prints one as a header and its pages verbatim', () => {
    const out = renderResult(
      { kind: 'iterate-show' },
      { iteration, direction: '# Goals\n- search first', page: '', shelf: ['#9 Faster start'], records: ['- #8 Dark mode (in main)'] }
    ).stdout;
    expect(out).toMatch(/^iteration: a1b2c3 · app\nproject: local:/);
    expect(out).toContain('waiting: 3');
    expect(out).toContain('# Direction\n# Goals\n- search first');
    expect(out).toContain('# Status page\n(empty)');
    expect(out).toContain('# Finished, waiting for the person\n- #9 Faster start');
    expect(out).toContain('# Latest records\n- #8 Dark mode (in main)');
    // A gateway of before this says nothing of what was used.
    expect(out).not.toContain('# Usage');
    const usage = ['Since 2026-01-05 02:00 (UTC): agents 3', 'main agent: agents 1'];
    expect(renderResult({ kind: 'iterate-show' }, { iteration, direction: 'd', page: 'p', usage, shelf: [], records: [] }).stdout).toContain(`# Usage\n- ${usage[0]}\n- ${usage[1]}\n\n# Finished`);
    const worker = renderResult({ kind: 'iterate-show' }, { iteration, withheld: 'not for the one doing the job', shelf: [], records: [] }).stdout;
    expect(worker).toContain('# Direction, status page\nnot for the one doing the job');
    expect(worker).not.toMatch(/# Status page|undefined/);
    expect(renderResult({ kind: 'iterate-show' }, { iteration, direction: 'd', page: 'p', settings: ['lines: 2', 'after: |\n    x\n    y'], shelf: [], records: [] }).stdout).toContain(
      '# Settings, as `iterate set` takes them\nlines: 2\nafter: |\n    x\n    y\n\n# Finished'
    );
  });
});

describe('iterate page and records', () => {
  it('prints what the daemon wrote as it is, and fails for a page that was not saved', () => {
    const text = 'Status page of "app": 5 of at most 4000 characters\n\n# Now\n- a, b: c';
    expect(renderResult({ kind: 'iterate-page' }, { text })).toEqual({ stdout: text });
    expect(renderResult({ kind: 'iterate-records', job: '12' }, { text })).toEqual({ stdout: text });
    expect(renderResult({ kind: 'iterate-jobs', n: 12 }, { text })).toEqual({ stdout: text });
    expect(renderResult({ kind: 'iterate-page-write', text: 'x y' }, { text: 'saved' })).toEqual({ stdout: 'saved' });
    expect(renderResult({ kind: 'iterate-page-write', text: 'x y' }, { text, refused: true })).toEqual({ stdout: text, failed: true });
  });
});

describe('fetch-file and the links fetch-messages lists', () => {
  const token = '0123456789abcdef0123456789abcdef';
  const message = (over: Record<string, unknown>) => ({
    conversation: { platform: 'web', chatType: 'group', channelId: 'main', threadId: 't1' },
    platformType: 'webui',
    messageId: 'm1',
    content: 'see',
    timestamp: 0,
    authorIsBot: false,
    ...over,
  });

  it('points a web UI attachment at fetch-file, since curl only gets the login page', () => {
    const out = renderResult(
      { kind: 'fetch-messages', fields: ['messageId', 'attachments'] },
      { messages: [message({ attachments: [{ type: 'image', url: `f/${token}`, name: 'shot.png' }] })] }
    ).stdout;
    expect(out).toContain(`fleetherd fetch-file f/${token}`);
  });

  it('points a pasted link at it too, and says nothing where there is none', () => {
    const pasted = renderResult({ kind: 'fetch-messages' }, { messages: [message({ content: `https://chat.example.org/f/${token}` })] }).stdout;
    expect(pasted).toContain(`fleetherd fetch-file f/${token}`);
    const plain = renderResult(
      { kind: 'fetch-messages', fields: ['messageId', 'attachments'] },
      { messages: [message({ attachments: [{ type: 'file', url: 'https://cdn.example.org/a.pdf' }] })] }
    ).stdout;
    expect(plain).not.toContain('fetch-file');
  });

  it('prints where the fetched file went', () => {
    const out = renderResult({ kind: 'fetch-file', file: token }, { path: '/home/u/.fleetherd/attachments/ab12cd34-r.pdf', name: 'r.pdf', size: 3 }).stdout;
    expect(out).toContain('path: /home/u/.fleetherd/attachments/ab12cd34-r.pdf');
    expect(out).toContain('size: 3');
  });
});

describe('runReverse', () => {
  it("dials the socket it was handed, with no gateway config under the agent's HOME", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-reverse-'));
    const sock = path.join(dir, 'd.sock');
    const asked: unknown[] = [];
    const server = net.createServer((c) => {
      let buf = '';
      c.on('data', (d) => {
        buf += String(d);
        if (!buf.includes('\n')) return;
        asked.push(JSON.parse(buf.slice(0, buf.indexOf('\n'))));
        c.end(JSON.stringify({ ok: true, data: { sessions: [], days: 7, limit: 30 } }) + '\n');
      });
    });
    await new Promise<void>((resolve) => server.listen(sock, resolve));
    const saved = { ...process.env };
    const exitCode = process.exitCode;
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      Object.assign(process.env, {
        FLEETHERD_SOCKET: sock,
        FLEETHERD_TURN_TOKEN: 'tok',
        FLEETHERD_CONFIG_DIR: path.join(dir, 'no-config-here'),
      });
      await runReverse({ kind: 'sessions-list' });
      expect(process.exitCode).toBe(exitCode);
      expect(asked).toEqual([{ token: 'tok', action: { kind: 'sessions-list' } }]);
    } finally {
      log.mockRestore();
      process.exitCode = exitCode;
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
