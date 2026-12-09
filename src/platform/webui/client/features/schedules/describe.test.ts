import { afterEach, describe, expect, it } from 'vitest';
import type { SchedulePanelTask } from '../../../../workbench.js';
import { setLocale } from '../../i18n/index.js';
import {
  browserTimeZone,
  describeRunner,
  describeSchedule,
  describeSession,
  describeWake,
  formatDayLabel,
  formatDuration,
  formatStamp,
  formatTimeLeft,
  parseQuickPreset,
  taskStateWord,
} from './describe.js';

// 2026-12-09 16:00 in Asia/Shanghai, a Wednesday.
const NOW = Date.parse('2026-12-09T16:00:00+08:00');
const SH = 'Asia/Shanghai';
const at = (iso: string): number => Date.parse(`${iso}+08:00`);

function task(overrides: Partial<SchedulePanelTask> = {}): SchedulePanelTask {
  return {
    id: 't1',
    name: 'n',
    tags: [],
    createdAt: NOW,
    state: 'active',
    when: '0 8 * * * (Asia/Shanghai)',
    run: 'cc · new session each run',
    target: 'web:main/x',
    runs: 0,
    running: false,
    detail: 'p',
    kind: 'agent',
    agent: 'cc',
    tz: browserTimeZone(),
    ...overrides,
  };
}

describe('features/schedules describe', () => {
  afterEach(() => setLocale('en'));

  it('writes one stamp shape, with the near days by name and the year only when it differs', () => {
    setLocale('zh-CN');
    expect(formatStamp(at('2026-12-09T08:00:00'), NOW, SH)).toBe('今天 08:00');
    expect(formatStamp(at('2026-12-10T08:00:00'), NOW, SH)).toBe('明天 08:00');
    expect(formatStamp(at('2026-12-08T23:59:00'), NOW, SH)).toBe('昨天 23:59');
    expect(formatStamp(at('2026-12-11T10:30:00'), NOW, SH)).toBe('12-11 周五 10:30');
    expect(formatStamp(at('2027-01-05T09:00:00'), NOW, SH)).toBe('2027-01-05 周二 09:00');
    setLocale('en');
    expect(formatStamp(at('2026-12-11T10:30:00'), NOW, SH)).toBe('Fri Dec 11, 10:30');
    expect(formatStamp(at('2027-01-05T09:00:00'), NOW, SH)).toBe('Tue Jan 5 2027, 09:00');
    expect(formatStamp(at('2026-12-10T08:00:00'), NOW, SH)).toBe('Tomorrow 08:00');
  });

  it('reads a stamp in the zone it is given, the task’s own', () => {
    setLocale('zh-CN');
    // 2026-12-10 00:30 in Shanghai is still the 9th, 11:30, in New York.
    expect(formatStamp(at('2026-12-10T00:30:00'), NOW, SH)).toBe('明天 00:30');
    expect(formatStamp(at('2026-12-10T00:30:00'), NOW, 'America/New_York')).toBe('今天 11:30');
  });

  it('labels a day of the session list', () => {
    setLocale('zh-CN');
    expect(formatDayLabel(at('2026-12-09T08:00:00'), NOW, SH)).toBe('今天');
    expect(formatDayLabel(at('2026-12-08T08:00:00'), NOW, SH)).toBe('昨天');
    expect(formatDayLabel(at('2026-12-07T08:00:00'), NOW, SH)).toBe('12-07 周一');
    setLocale('en');
    expect(formatDayLabel(at('2026-12-07T08:00:00'), NOW, SH)).toBe('Mon Dec 7');
  });

  it('counts down in two units at most, in the page’s language', () => {
    const MIN = 60_000;
    setLocale('zh-CN');
    expect(formatTimeLeft((42 * 60 + 3 * 60 + 2) * MIN)).toBe('1天21小时');
    expect(formatTimeLeft((3 * 60 + 20) * MIN + 20_000)).toBe('3小时20分');
    expect(formatTimeLeft(45 * MIN)).toBe('45分钟');
    expect(formatTimeLeft(2 * 86_400_000)).toBe('2天');
    expect(formatTimeLeft(30_000)).toBe('30秒');
    setLocale('en');
    expect(formatTimeLeft((42 * 60) * MIN)).toBe('1d 18h');
    expect(formatTimeLeft(45 * MIN + 29_000)).toBe('45m');
  });

  it('says how long a run took, to the second under ten minutes', () => {
    setLocale('zh-CN');
    expect(formatDuration(820)).toBe('820ms');
    expect(formatDuration(41_000)).toBe('41秒');
    expect(formatDuration(128_000)).toBe('2分8秒');
    expect(formatDuration(25 * 60_000 + 7_000)).toBe('25分钟');
    expect(formatDuration(3_900_000)).toBe('1小时5分');
    setLocale('en');
    expect(formatDuration(128_000)).toBe('2m 8s');
  });

  it('puts a cron in words where it has a plainer form, and keeps it raw where it has none', () => {
    setLocale('zh-CN');
    const say = (cron: string) => describeSchedule(task({ cron }), NOW);
    expect(say('0 10 * * *')).toBe('每天 10:00');
    expect(say('0 9 * * 1')).toBe('每周一 09:00');
    expect(say('30 9 * * 1-5')).toBe('工作日 09:30');
    expect(say('*/30 * * * *')).toBe('每 30 分钟');
    expect(say('0 */2 * * *')).toBe('每 2 小时');
    expect(say('0 * * * *')).toBe('每小时');
    expect(say('17 * * * *')).toBe('每小时第 17 分');
    expect(say('0 9 1 * *')).toBe('0 9 1 * *');
    setLocale('en');
    expect(describeSchedule(task({ cron: '0 9 * * 1' }), NOW)).toBe('Every Mon at 09:00');
    expect(describeSchedule(task({ cron: '*/1 * * * *' }), NOW)).toBe('Every minute');
  });

  it('says a one-shot task’s time as a stamp, and names a zone only when it is not the browser’s', () => {
    setLocale('zh-CN');
    expect(describeSchedule(task({ at: at('2026-12-11T10:30:00'), tz: SH }), NOW)).toMatch(/^单次 12-11 周五 10:30/);
    const other = browserTimeZone() === 'America/New_York' ? 'Europe/Berlin' : 'America/New_York';
    expect(describeSchedule(task({ cron: '0 9 * * 1', tz: other }), NOW)).toBe(`每周一 09:00（${other}）`);
    expect(describeSchedule(task({ cron: '0 9 * * 1' }), NOW)).toBe('每周一 09:00');
  });

  it('falls back to the daemon’s sentence when the raw schedule is missing', () => {
    expect(describeSchedule(task({ tz: undefined }), NOW)).toBe('0 8 * * * (Asia/Shanghai)');
  });

  it('names the session, the runner and the wake rule', () => {
    setLocale('zh-CN');
    expect(describeSession(task({ session: 'new' }))).toBe('每次新建会话');
    expect(describeSession(task({ session: 'daily' }))).toBe('每天一个会话');
    expect(describeSession(task({ session: 'fixed' }))).toBe('在发送目标的话题里');
    expect(describeSession(task({ kind: 'bash' }))).toBe('输出直接发到目标');
    expect(describeRunner(task({ agent: 'oc', model: 'deepseek-v4' }))).toBe('oc · deepseek-v4');
    expect(describeRunner(task({ kind: 'bash', host: 'box', timeoutMs: 120_000 }))).toBe('Bash · box · 超时 2分钟');
    expect(describeRunner(task({ kind: 'bash', timeoutMs: 600_000 }))).toBe('Bash · 网关所在机器 · 超时 10分钟');
    expect(describeWake(task({ kind: 'bash', wakeOn: 'nonzero', wakeMax: 3, wakes: 1 }))).toBe('nonzero 时唤醒 Agent（1/3）');
    expect(describeWake(task())).toBe('');
  });

  it('says the state as a word, never the raw enum', () => {
    setLocale('zh-CN');
    expect(taskStateWord({ state: 'active', running: true })).toBe('运行中');
    expect(taskStateWord({ state: 'active', running: false })).toBe('启用');
    expect(taskStateWord({ state: 'paused', running: false })).toBe('已暂停');
    expect(taskStateWord({ state: 'expired', running: false })).toBe('已过期');
    expect(taskStateWord({ state: 'done', running: false })).toBe('已完成');
    setLocale('en');
    expect(taskStateWord({ state: 'done', running: false })).toBe('Done');
  });

  it('keeps the form’s quick presets as they were', () => {
    expect(parseQuickPreset('5 7 * * *')).toMatchObject({ kind: 'daily', time: '07:05' });
    expect(parseQuickPreset('0 9 * * 1-5').kind).toBe('cron');
    expect(parseQuickPreset('0 */3 * * *')).toMatchObject({ kind: 'interval', every: 3, unit: 'h' });
  });
});
