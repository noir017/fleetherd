import { describe, expect, it } from 'vitest';
import { buildTask, type NewTaskContext, type ScheduleTask } from './schedule.js';
import { cardText, taskCard, taskCardText } from './schedule-card.js';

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
  notifyTargets: [{ platform: 'tg', address: { channel: '42' } }],
  canOpenTopic: true,
  ...over,
});

const built = (input: Parameters<typeof buildTask>[0], c = ctx()): ScheduleTask => {
  const r = buildTask(input, c);
  if (!r.ok) throw new Error(r.error);
  return r.task;
};

const PROMPT = '# Brief\n\n1. read CI\r\n2. summarise';

describe('taskCard: the card as data', () => {
  it('holds the header, the facts as rows and the whole text, in the gateway\'s language', () => {
    const task = built({ cron: '0 8 * * *', prompt: PROMPT, session: 'new', name: 'CI brief', tags: ['ops'], notifyChannels: ['tg:42'] });
    const card = taskCard(task, 'registered', NOW, 'zh-CN');

    expect(card).toMatchObject({ verb: 'registered', title: '定时任务已注册', id: 'a1b2c3', name: 'CI brief', state: 'active', stateLabel: '运行中' });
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
    const task = built({ cron: '0 8 * * *', prompt: PROMPT, session: 'new', name: 'CI brief', tags: ['ops'], notifyChannels: ['tg:42'] });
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
