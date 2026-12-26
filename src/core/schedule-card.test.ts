import { describe, expect, it } from 'vitest';
import { buildTask, editTask, type EditTaskInput, type NewTaskContext, type ScheduleTask } from './schedule.js';
import { cardText, lineDiff, taskCard, taskCardText, taskChanges } from './schedule-card.js';

const SH = 'Asia/Shanghai';
/** 2026-09-30 10:00 in Shanghai. */
const NOW = Date.UTC(2026, 8, 30, 2, 0, 0);

const ctx = (over: Partial<NewTaskContext> = {}): NewTaskContext => ({
  now: NOW,
  id: 'a1b2c3',
  defaultTz: SH,
  agents: ['cc', 'oc'],
  from: { key: 'web#main#t1', platform: 'web', agent: 'cc', cwd: '/work' },
  target: { platform: 'web', address: { channel: 'main', thread: 't1' } },
  targetConversation: { key: 'web#main#t1', agent: 'cc' },
  canOpenTopic: true,
  ...over,
});

const built = (input: Parameters<typeof buildTask>[0], c = ctx()): ScheduleTask => {
  const r = buildTask(input, c);
  if (!r.ok) throw new Error(r.error);
  return r.task;
};

const PROMPT = '# Brief\n\n1. read CI\r\n2. summarise';
const TG = ctx({ notifyTargets: [{ platform: 'tg', address: { channel: '42' } }] });

describe('taskCard: the card as data', () => {
  it('holds the header, the facts as rows and the whole text, in the gateway\'s language', () => {
    const task = built({ cron: '0 8 * * *', prompt: PROMPT, session: 'new', name: 'CI brief', tags: ['ops'], notifyChannels: ['tg:42'] }, TG);
    const card = taskCard(task, 'registered', NOW, 'zh-CN');

    expect(card).toMatchObject({ verb: 'registered', title: '定时任务已注册', id: 'a1b2c3', name: 'CI brief', state: 'active', stateLabel: '启用' });
    expect(card.rows.map((r) => [r.key, r.label, r.value])).toEqual([
      ['when', '执行时间', '`0 8 * * *` (Asia/Shanghai) · 下次执行 2026-10-01 08:00'],
      ['runs', '运行模式', 'cc · 每次新建会话'],
      ['postsTo', '发送至', '每次运行新开一个话题（从 `web:main/t1` 开出）'],
      ['notifyChannels', '同步通知', '`tg:42`'],
      ['tags', '标签', '`ops`'],
      ['cwd', '工作目录', '`/work`'],
    ]);
    // The text whole, as the agent is handed it — a CRLF read as the line break it is.
    expect(card.body).toEqual({ label: '提示词', text: '# Brief\n\n1. read CI\n2. summarise', code: false });
  });

  it('gives a command whole and marked as code, with the settings only a command has', () => {
    const long = `rsync -a /srv/data/ /backup/ ${'--exclude x '.repeat(30)}`.trim();
    const task = built({
      cron: '0 3 * * *',
      bash: long,
      host: null,
      timeoutMs: 30 * 60_000,
      notify: 'nonzero',
      wake: true,
      wakeOn: 'nonzero',
      wakePrompt: 'look at the failure\nand fix it',
    });
    const card = taskCard(task, 'registered', NOW);
    expect(card.body).toEqual({ label: 'Command', text: long, code: true });
    expect(Object.fromEntries(card.rows.map((r) => [r.key, r.value]))).toMatchObject({
      timeout: '30m',
      notify: '`nonzero`',
      wakePrompt: 'look at the failure\nand fix it',
    });
    // Ten minutes is every task's timeout unless it says otherwise, and not worth a row.
    expect(taskCard(built({ cron: '0 3 * * *', bash: 'date' }), 'registered', NOW).rows.map((r) => r.key)).not.toContain('timeout');
  });

  it('says the state as a word, the glyph being the chat line\'s', () => {
    const task = { ...built({ cron: '0 8 * * *', prompt: 'x', session: 'new' }), state: 'paused' as const };
    expect(taskCard(task, 'paused', NOW).stateLabel).toBe('paused');
    expect(taskCardText(task, 'paused', NOW)).toContain('• State: ⏸ paused');
  });

  it('names a removal in both languages', () => {
    // op() used to pass "deleted", a verb the card did not know, and zh-CN printed it untranslated.
    const task = built({ cron: '0 8 * * *', prompt: 'x', session: 'new' });
    expect(taskCardText(task, 'removed', NOW)).toMatch(/^⏰ Scheduled task deleted — `#a1b2c3`/);
    expect(taskCardText(task, 'removed', NOW, 'zh-CN')).toMatch(/^⏰ 定时任务已删除 — `#a1b2c3`/);
  });
});

describe('cardText: the card as a chat message', () => {
  it('prints the facts a line each and quotes the prompt whole', () => {
    const task = built({ cron: '0 8 * * *', prompt: PROMPT, session: 'new', name: 'CI brief', tags: ['ops'], notifyChannels: ['tg:42'] }, TG);
    expect(cardText(taskCard(task, 'registered', NOW), 'en')).toBe(
      [
        '⏰ Scheduled task registered — `#a1b2c3` **CI brief**',
        '• When: `0 8 * * *` (Asia/Shanghai) · next 2026-10-01 08:00',
        '• Runs: cc · new session each run',
        '• Posts to: a new topic each run, opened from `web:main/t1`',
        '• Also notifies: `tg:42`',
        '• Prompt:',
        '> # Brief',
        '>',
        '> 1. read CI',
        '> 2. summarise',
        '• Tags: `ops`',
        '`/setting schedule` lists, pauses and deletes tasks.',
      ].join('\n')
    );
    expect(cardText(taskCard(task, 'registered', NOW, 'zh-CN'), 'zh-CN').split('\n').slice(0, 6)).toEqual([
      '⏰ 定时任务已注册 — `#a1b2c3` **CI brief**',
      '• 执行时间：`0 8 * * *` (Asia/Shanghai) · 下次执行 2026-10-01 08:00',
      '• 运行模式：cc · 每次新建会话',
      '• 发送至：每次运行新开一个话题（从 `web:main/t1` 开出）',
      '• 同步通知：`tg:42`',
      '• 提示词：',
    ]);
  });

  it('keeps a command to one line there, and leaves the page-only rows off', () => {
    const task = built({ cron: '0 3 * * *', bash: 'make\n  backup', host: null, timeoutMs: 30 * 60_000 });
    const text = taskCardText(task, 'registered', NOW);
    expect(text).toContain('\n• Command: make backup\n');
    expect(text).not.toContain('Timeout');
    expect(text).not.toContain('Directory');
  });
});

/** As ScheduleService.editContext hands it: the task's own values, no caller's directory. */
const edited = (task: ScheduleTask, input: EditTaskInput, c = ctx({ from: { key: 'web#main#t1', platform: 'web', agent: 'cc' } })): ScheduleTask => {
  const r = editTask(task, input, c);
  if (!r.ok) throw new Error(r.error);
  return r.task;
};

describe('taskChanges: what an edit changed', () => {
  const prompt = built({ cron: '0 8 * * *', prompt: 'brief', session: 'new', name: 'brief', tags: ['ci'] });
  const bash = built({ cron: '0 3 * * *', bash: 'make backup', host: null });

  it('names each field an edit can change, and nothing an edit cannot', () => {
    expect(taskChanges(prompt, edited(prompt, { prompt: 'longer brief' }))).toEqual(['body']);
    expect(taskChanges(prompt, edited(prompt, { cron: '30 7 * * *' }))).toEqual(['when']);
    expect(taskChanges(prompt, edited(prompt, { name: 'morning' }))).toEqual(['name']);
    expect(taskChanges(prompt, edited(prompt, { agent: 'oc', model: 'm1' }))).toEqual(['agent', 'model']);
    expect(taskChanges(prompt, edited(prompt, { session: 'daily' }))).toEqual(['session']);
    expect(taskChanges(prompt, edited(prompt, { tags: ['ci', 'ops'] }))).toEqual(['tags']);
    expect(taskChanges(prompt, edited(prompt, { cwd: '/srv' }))).toEqual(['cwd']);
    expect(taskChanges(prompt, edited(prompt, { notifyChannels: ['tg:42'] }, TG))).toEqual(['notifyChannels']);
    expect(
      taskChanges(prompt, edited(prompt, {}, ctx({ target: { platform: 'web', address: { channel: 'main', thread: 't9' } } })))
    ).toEqual(['postsTo']);
    expect(taskChanges(bash, edited(bash, { timeoutMs: 60_000, notify: 'nonzero' }))).toEqual(['timeout', 'notify']);
    expect(taskChanges(bash, edited(bash, { host: 'box' }))).toEqual(['host']);
    // Runs, history and the last run are the scheduler's, not the edit's.
    expect(taskChanges(prompt, { ...prompt, runs: 9, lastPlannedAt: NOW, history: [{ at: NOW, status: 'ok' }] })).toEqual([]);
  });

  it('counts a waking command\'s rule, cap and prompt as its wake setting', () => {
    const waking = built({ cron: '0 3 * * *', bash: 'make check', wake: true, wakeOn: 'nonzero', session: 'new', agent: 'cc' });
    expect(taskChanges(waking, edited(waking, { wakePrompt: 'fix it' }))).toEqual(['wake']);
    expect(taskChanges(waking, edited(waking, { wakeOn: 'any' }))).toEqual(['wake']);
  });

  it('says a prompt turned into a command changed its text and its type', () => {
    expect(taskChanges(prompt, edited(prompt, { bash: 'make backup', session: 'new' }))).toEqual(
      expect.arrayContaining(['body', 'kind', 'agent'])
    );
  });

  it('reads a line break written either way as the same prompt', () => {
    const crlf = built({ cron: '0 8 * * *', prompt: 'a\r\nb', session: 'new' });
    expect(taskChanges(crlf, { ...crlf, run: { ...crlf.run, prompt: 'a\nb' } as ScheduleTask['run'] })).toEqual([]);
  });
});

describe('lineDiff', () => {
  it('keeps two lines around a change and says the rest as a count', () => {
    const before = ['1', '2', '3', '4', '5', '6', '7', '8', '9'].join('\n');
    const after = ['1', '2', '3', '4', 'five', '6', '7', '8', '9'].join('\n');
    expect(lineDiff(before, after)).toEqual([
      { op: 'skip', count: 2 },
      { op: 'same', text: '3' },
      { op: 'same', text: '4' },
      { op: 'del', text: '5' },
      { op: 'add', text: 'five' },
      { op: 'same', text: '6' },
      { op: 'same', text: '7' },
      { op: 'skip', count: 2 },
    ]);
  });

  it('puts what was removed before what replaced it, for every changed run', () => {
    expect(lineDiff('a\nb\nc\nd', 'a\nB\nc\nD').filter((o) => o.op !== 'same')).toEqual([
      { op: 'del', text: 'b' },
      { op: 'add', text: 'B' },
      { op: 'del', text: 'd' },
      { op: 'add', text: 'D' },
    ]);
  });

  it('says lines added and removed at either end', () => {
    expect(lineDiff('b', 'a\nb\nc')).toEqual([
      { op: 'add', text: 'a' },
      { op: 'same', text: 'b' },
      { op: 'add', text: 'c' },
    ]);
    expect(lineDiff('a\nb', 'b')).toEqual([
      { op: 'del', text: 'a' },
      { op: 'same', text: 'b' },
    ]);
  });

  it('says a text too large to compare as removed, then added, rather than stalling', () => {
    const before = Array.from({ length: 600 }, (_, i) => `old ${i}`).join('\n');
    const after = Array.from({ length: 600 }, (_, i) => `new ${i}`).join('\n');
    const ops = lineDiff(before, after);
    expect(ops).toHaveLength(1200);
    expect(ops[599]).toEqual({ op: 'del', text: 'old 599' });
    expect(ops[600]).toEqual({ op: 'add', text: 'new 0' });
  });
});

describe('an update\'s card', () => {
  const LONG = ['# Brief', '', '1. read CI', '2. list failures', '3. list flaky tests', '', 'Keep it short.'].join('\n');
  const task = built({ cron: '0 8 * * *', prompt: LONG, session: 'new', name: 'CI brief', tags: ['ci', 'daily'] });

  it('names what changed, marks each row old → new, and leaves the rest unmarked as unchanged', () => {
    const after = edited(task, { cron: '30 7 * * 1-5', tags: ['ci', 'ops'] });
    const card = taskCard(after, 'updated', NOW, 'zh-CN', true, task);
    expect(card.changes).toEqual(['执行时间', '标签']);
    const rows = Object.fromEntries(card.rows.map((r) => [r.key, r]));
    // The old rule is said without a next run: that moves with the clock, and would read as a change.
    expect(rows.when).toMatchObject({ changed: true, was: '`0 8 * * *` (Asia/Shanghai)' });
    expect(rows.when?.value).toMatch(/^`30 7 \* \* 1-5` \(Asia\/Shanghai\) · 下次执行 /);
    expect(rows.tags).toMatchObject({ changed: true, was: '`ci`, `daily`', value: '`ci`, `ops`' });
    expect(rows.runs).toEqual({ key: 'runs', label: '运行模式', value: 'cc · 每次新建会话', changed: false });
    expect(card.body).toMatchObject({ changed: false });
    expect(card.body.diff).toBeUndefined();
  });

  it('shows a setting the edit added or took away against a dash, and a renamed task\'s old name', () => {
    const after = edited(task, { tags: [], cwd: '/srv', name: 'Morning CI' });
    const rows = Object.fromEntries(taskCard(after, 'updated', NOW, 'en', true, task).rows.map((r) => [r.key, r]));
    expect(rows.name).toMatchObject({ changed: true, was: 'CI brief', value: 'Morning CI' });
    expect(rows.tags).toMatchObject({ changed: true, was: '`ci`, `daily`', value: '—' });
    expect(rows.cwd).toMatchObject({ changed: true, was: '`/work`', value: '`/srv`' });
  });

  it('shows a timeout moved back to its default, which a card otherwise leaves out', () => {
    const bash = built({ cron: '0 3 * * *', bash: 'make backup', timeoutMs: 30 * 60_000, host: null });
    const back = taskCard(edited(bash, { timeoutMs: 10 * 60_000 }), 'updated', NOW, 'en', true, bash);
    expect(back.rows.find((r) => r.key === 'timeout')).toMatchObject({ changed: true, was: '30m', value: '10m' });
    const other = taskCard(edited(bash, { cron: '0 4 * * *' }), 'updated', NOW, 'en', true, bash);
    expect(other.rows.find((r) => r.key === 'timeout')).toMatchObject({ changed: false, value: '30m' });
  });

  it('diffs a changed prompt and keeps it whole beside the diff', () => {
    const text = LONG.replace('2. list failures', '2. list failures with the first error line').replace('Keep it short.', 'Keep it under 20 lines.');
    const card = taskCard(edited(task, { prompt: text }), 'updated', NOW, 'zh-CN', true, task);
    expect(card.changes).toEqual(['提示词']);
    expect(card.body).toMatchObject({ changed: true, text });
    expect(card.body.diff?.filter((d) => d.op === 'add' || d.op === 'del')).toEqual([
      { op: 'del', text: '2. list failures' },
      { op: 'add', text: '2. list failures with the first error line' },
      { op: 'del', text: 'Keep it short.' },
      { op: 'add', text: 'Keep it under 20 lines.' },
    ]);
    expect(taskCard(edited(task, { prompt: `${LONG}\n${'tail\n'.repeat(8)}x` }), 'updated', NOW, 'zh-CN', true, task).body.diff?.[0]).toEqual({
      op: 'skip',
      text: '⋯ 5 行未改动',
    });
  });

  it('does not diff a prompt against the command it became', () => {
    const card = taskCard(edited(task, { bash: 'make brief' }), 'updated', NOW, 'en', true, task);
    expect(card.body).toEqual({ label: 'Command', text: 'make brief', code: true, changed: true });
    expect(card.changes).toEqual(expect.arrayContaining(['Command', 'Task type']));
  });

  it('is told like a registration without the task before it', () => {
    const card = taskCard(edited(task, { cron: '30 7 * * *' }), 'updated', NOW);
    expect(card.changes).toBeUndefined();
    expect(card.rows.every((r) => r.changed === undefined)).toBe(true);
  });
});

describe('an update\'s card as a chat message', () => {
  const LONG = ['# Brief', '', '1. read CI', '2. list failures'].join('\n');
  const task = built({ cron: '0 8 * * *', prompt: LONG, session: 'new', name: 'CI brief' });

  it('names what changed under the header, and says an untouched prompt in one line', () => {
    const text = taskCardText(edited(task, { cron: '30 7 * * *' }), 'updated', NOW, 'zh-CN', true, task);
    expect(text.split('\n')).toEqual([
      '⏰ 定时任务已更新 — `#a1b2c3` **CI brief**',
      '**改动：**执行时间',
      '• 执行时间：`30 7 * * *` (Asia/Shanghai) · 下次执行 2026-10-01 07:30',
      '• 运行模式：cc · 每次新建会话',
      '• 发送至：每次运行新开一个话题（从 `web:main/t1` 开出）',
      '• 提示词：未改动',
      '可通过 `/setting schedule` 查看、暂停或删除任务。',
    ]);
  });

  it('quotes a changed prompt whole, as it always has', () => {
    const prompt = `${LONG}\n3. ${'z'.repeat(300)}`;
    const text = taskCardText(edited(task, { prompt, cron: '30 7 * * *' }), 'updated', NOW, 'en', true, task);
    expect(text).toContain('\n**Changed:** Prompt, When\n');
    expect(text).toContain(`• Prompt:\n> # Brief\n>\n> 1. read CI\n> 2. list failures\n> 3. ${'z'.repeat(300)}\n`);
  });

  it('says an untouched command in one line too', () => {
    const bash = built({ cron: '0 3 * * *', bash: 'make backup', host: null });
    expect(taskCardText(edited(bash, { tags: ['ops'] }), 'updated', NOW, 'en', true, bash)).toContain('\n• Command: unchanged\n• Tags: `ops`\n');
  });

  it('says only that, when an edit changed nothing', () => {
    expect(taskCardText(edited(task, { cron: '0 8 * * *' }), 'updated', NOW, 'zh-CN', true, task)).toBe(
      ['⏰ 定时任务已更新 — `#a1b2c3` **CI brief**', '无改动：任务与之前完全相同。', '可通过 `/setting schedule` 查看、暂停或删除任务。'].join('\n')
    );
  });

  it('keeps a pause, a resume and a removal short: which task and where, not its prompt', () => {
    const paused = { ...task, state: 'paused' as const };
    expect(taskCardText(paused, 'paused', NOW, 'zh-CN').split('\n')).toEqual([
      '⏰ 定时任务已暂停 — `#a1b2c3` **CI brief**',
      '• 执行时间：`0 8 * * *` (Asia/Shanghai)',
      '• 运行模式：cc · 每次新建会话',
      '• 发送至：每次运行新开一个话题（从 `web:main/t1` 开出）',
      '• 状态：⏸ 已暂停',
      '可通过 `/setting schedule` 查看、暂停或删除任务。',
    ]);
    for (const verb of ['resumed', 'removed'] as const) expect(taskCardText(task, verb, NOW)).not.toContain('Prompt');
    // A registration is where the reader first sees it: whole.
    expect(taskCardText(task, 'registered', NOW)).toContain('• Prompt:\n> # Brief\n');
  });
});

describe('the iteration a task sends its results to', () => {
  const plain = built({ cron: '0 8 * * *', prompt: 'x', session: 'new' });
  const linked: ScheduleTask = { ...plain, iterate: 'abc123' };
  const name = (id: string): string => (id === 'abc123' ? 'app' : id);

  it('is on the card, by name, and an update says that it changed', () => {
    const card = taskCard(linked, 'updated', NOW, 'zh-CN', true, plain, name);
    expect(card.changes).toEqual(['结果送到迭代']);
    expect(card.rows.find((r) => r.key === 'iterate')).toEqual({ key: 'iterate', label: '结果送到迭代', value: 'app', changed: true, was: '—' });
    expect(cardText(card, 'zh-CN')).toContain('结果送到迭代');
    expect(taskCardText(linked, 'registered', NOW)).toContain('abc123');
    expect(taskChanges(linked, plain)).toEqual(['iterate']);
    expect(taskCard(plain, 'registered', NOW).rows.some((r) => r.key === 'iterate')).toBe(false);
  });
});

describe('why a prompt runs in its conversation although it comes long after', () => {
  it('is on the card, in both languages, and an update says that it changed', () => {
    const longGap = { limitMs: 50 * 60_000, asker: 'agent' } as const;
    const task = built({ at: '+3h', prompt: 'look again', keepContext: 'it needs the numbers above' }, ctx({ longGap }));
    expect(taskCardText(task, 'registered', NOW)).toContain('\n• Why in this conversation: it needs the numbers above\n');
    expect(taskCard(task, 'registered', NOW, 'zh-CN').rows).toContainEqual({ key: 'keepContext', label: '为什么在这个对话里跑', value: 'it needs the numbers above' });
    const r = editTask(task, { keepContext: 'another' }, ctx({ longGap }));
    if (!r.ok) throw new Error(r.error);
    expect(taskChanges(task, r.task)).toEqual(['keepContext']);
    expect(taskCardText(built({ at: '+3h', prompt: 'x' }), 'registered', NOW)).not.toContain('Why in this');
    // The data has it line for line; a chat message gives a fact one line.
    const lines = built({ at: '+3h', prompt: 'look again', keepContext: 'first\n  second' }, ctx({ longGap }));
    expect(taskCard(lines, 'registered', NOW).rows).toContainEqual({ key: 'keepContext', label: 'Why in this conversation', value: 'first\n  second' });
    expect(taskCardText(lines, 'registered', NOW)).toContain('\n• Why in this conversation: first second\n');
  });
});
