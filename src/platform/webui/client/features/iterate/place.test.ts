// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_ITERATE_SETTINGS, type IterateSettings } from '../../../../../core/iterate.js';
import type { IteratePanelDetail, IteratePanelNew } from '../../../../workbench.js';
import { sampleIteration } from '../../../iterate.test-helpers.js';
import { setLocale } from '../../i18n/index.js';
import { NOW, openSetting, rig, type Rig, settle, text } from './rig.test-helpers.js';

/** The page of an iteration whose jobs are done in the directory itself: no branch, and nothing about one. */

type Page = Awaited<ReturnType<Rig['page']>>;
let r: Rig;
const HERE: IterateSettings = { ...DEFAULT_ITERATE_SETTINGS, merge: 'all', verify: 'none', look: { when: 'never' } };

function inPlace(over: Parameters<typeof sampleIteration>[0] = {}): IteratePanelDetail {
  const d = sampleIteration({ settings: HERE, ...over });
  d.row.project = { dir: '/srv/book' };
  return d;
}
const start = async (d: IteratePanelDetail, tab?: string): Promise<Page> => {
  r = await rig();
  r.panel.put(d);
  return r.page({ id: 'abc123', ...(tab ? { tab } : {}) });
};
const rows = (p: Page): string[] => p.all('.fh-mgroup-section').flatMap((g) => [`# ${text(g.querySelector('.fh-mgroup-head'))}`, ...[...g.querySelectorAll('.it-set-row')].map((e) => `${text(e.querySelector('.fh-mgroup-label'))}: ${text(e.querySelector('.fh-mgroup-val'))}`)]);

beforeEach(() => setLocale('en'));
afterEach(async () => {
  r.stop();
  document.body.innerHTML = '';
  await settle();
});

const item = (n: number, state: 'waiting' | 'accepted' | 'blocked' | 'rework', note?: string): IteratePanelDetail['shelf'][number] =>
  ({ n, title: `Chapter ${n}`, what: `Chapter ${n}`, evidence: '', done: '', verify: '', state, commit: '', changed: [], files: [], reason: 'in the book', doneAt: NOW, unchecked: true, ...(note ? { note } : {}) }) as unknown as IteratePanelDetail['shelf'][number];

describe('an iteration whose jobs are done in place', () => {
  it('has the settings that say something there, how a job is done first of all and how one is checked apart from it', async () => {
    const p = await start(inPlace(), 'settings');
    expect(rows(p)).toEqual([
      '# How jobs are done', 'How to do a job: None', 'After each job: Go on by itself', 'What is checked: None', 'How to check one: None',
      '# Who does it', expect.stringContaining('Main agent: Default'), expect.stringContaining('Worker: Default'), 'Reviewer: Not needed',
      '# Pace', 'Looking for jobs: Never', 'Working hours: Around the clock',
      '# Other', 'Name: sample-app', expect.stringContaining('Daily summary: 09:00'), 'Stop when quota is down to: 30%', 'Daily token budget: Unlimited',
    ]);
    // It has a name of its own, and all else is as it is where nobody changed anything.
    expect(p.all('.it-set-row.is-own').map((e) => e.dataset.groupItem)).toEqual(['name']);
    expect(p.$('[data-group-item="check"] .fh-mgroup-note')).toBeNull();
    const how = await openSetting(p, 'how');
    how.type('workRule', 'By the skill for it.');
    await how.save();
    const check = await openSetting(p, 'how-check');
    check.type('checkRule', 'Read it as a reader.');
    await check.save();
    expect(r.panel.calls.map((c) => JSON.parse(c.slice(c.indexOf('{'))))).toEqual([
      { settings: { rules: { work: 'By the skill for it.' } } },
      { settings: { rules: { work: 'By the skill for it.', check: 'Read it as a reader.' } } },
    ]);
  });

  it('offers to go on, to send one back with a word on it, or to leave it out, and never speaks of a branch', async () => {
    const p = await start(inPlace({ shelf: [item(36, 'waiting'), item(37, 'blocked', 'the outline ends here')] }));
    const needs = p.$('[data-it-part="needs"]')!;
    const buttons = (n: number): string[] => p.all(`[data-it-item="${n}"] .it-acts button`).map(text);
    expect([buttons(36), buttons(37)]).toEqual([['Leave it out', 'Send back', 'Go on'], ['Leave it out', 'Send back', 'Leave it, go on']]);
    expect(text(needs)).toContain('Stuck, waiting for you');
    expect(text(needs)).toContain('the outline ends here');
    expect(text(document.body)).not.toMatch(/undefined|\{\w+\}|\bmain\b|merge/i);
    await p.tap('[data-it-item="37"] [data-it-act="send-back"]');
    expect(p.$<HTMLButtonElement>('[data-it-item="37"] [data-it-act="back"]')!.disabled).toBe(true);
    p.type('#it-abc123-why-37', ' They part at the river. ');
    await p.tap('[data-it-item="37"] [data-it-act="back"]');
    await p.tap('[data-it-item="36"] [data-it-act="accept"]');
    expect(r.panel.calls).toEqual(['back abc123 {"op":"back","item":37,"text":"They part at the river."}', 'accept abc123 {"op":"accept","items":[36]}']);
  });

  it('is started without a direction, from the list, where its jobs are added first', async () => {
    const d = inPlace({ row: { status: 'draft', wait: { why: 'draft' }, ready: true }, direction: { text: '', version: 1, at: NOW, by: 'person' } });
    const p = await start(d);
    expect(p.$('[data-it-part="next"]')).not.toBeNull();
    expect(text(document.body)).toContain('Add jobs, then start it');
    const button = p.$<HTMLButtonElement>('[data-it-act="start"]')!;
    expect(button.disabled).toBe(false);
    await p.tap('[data-it-act="start"]');
    expect(r.panel.calls).toEqual(['start abc123 {"op":"start"}']);
  });

  it('says of what is lined up behind one which that is', async () => {
    const d = inPlace({ shelf: [item(36, 'blocked', 'no outline')] });
    d.entries = [{ n: 37, title: 'Chapter 37', state: 'queued', source: 'person', at: NOW, crossable: true, check: { need: false, said: false }, wait: { why: 'entry', n: 36 } }] as unknown as IteratePanelDetail['entries'];
    const p = await start(d);
    expect(text(p.$('[data-it-waits]'))).toBe('waits for you to say what becomes of job 36');
  });

  it('takes a list of jobs, one a line, unless it is said to be one', async () => {
    const p = await start(inPlace());
    const add = (): string => text(p.$('[data-it-act="add"]'));
    p.type('#it-abc123-add', 'Chapter 36');
    expect([add(), p.$('[data-it-each]')]).toEqual(['Add a job', null]);
    p.type('#it-abc123-add', 'Chapter 36\n\nChapter 37\nChapter 38');
    expect(add()).toBe('Add 3 jobs');
    await p.tap('[data-it-each] button');
    expect(add()).toBe('Add a job');
    await p.tap('[data-it-each] button');
    await p.tap('[data-it-act="add"]');
    expect(r.panel.calls).toEqual(['add abc123 {"op":"add","text":"Chapter 36\\n\\nChapter 37\\nChapter 38","each":true}']);
    // The next one is asked about anew.
    expect(p.$('[data-it-each]')).toBeNull();
  });

  it('is chosen first in the form of a new one, and sends nothing that is about copies', async () => {
    r = await rig();
    const p = await r.page({});
    p.type('#it-new-dir', '/srv/book');
    expect(text(document.body)).toContain('Automatic merge');
    await p.tap('[data-it-kind] [data-seg-value="place"]');
    expect(rows(p).slice(0, 5)).toEqual(['# How jobs are done', 'How to do a job: None', 'After each job: Go on by itself', 'What is checked: None', 'How to check one: None']);
    expect(text(document.body)).not.toMatch(/Automatic merge|git repository/);
    const each = await openSetting(p, 'merge');
    await each.take('ask');
    await p.tap('[data-it-act="create"]');
    expect(r.panel.calls.map((c) => JSON.parse(c.slice('new - '.length)) as IteratePanelNew)).toEqual([
      { dir: '/srv/book', inPlace: true, roles: { main: { follow: true }, worker: { follow: true }, reviewer: { follow: true } }, settings: { merge: 'ask', verify: 'none', look: { when: 'never' }, quotaFloor: 30, cardAt: '09:00' } },
    ]);
  });

  it('goes back to what a code project has when that is chosen after all', async () => {
    r = await rig();
    const p = await r.page({});
    const before = rows(p);
    await p.tap('[data-it-kind] [data-seg-value="place"]');
    await p.tap('[data-it-kind] [data-seg-value="copies"]');
    expect(rows(p)).toEqual(before);
  });

  it('distinguishes undelivered blocked, manual bypass, waived delivery, and legacy records in the done list', async () => {
    const records = [
      { key: '1', at: NOW, outcome: 'waiting', title: 'Stuck chapter', delivery: 'none', verification: 'none', note: 'timed out' },
      { key: '2', at: NOW, outcome: 'landed', title: 'Bypassed chapter', delivery: 'none', verification: 'none', decision: 'bypassed', note: 'no outline' },
      { key: '3', at: NOW, outcome: 'landed', title: 'Waived chapter', commit: 'hand-in 3', delivery: 'delivered', verification: 'waived', unchecked: true },
      { key: '4', at: NOW, outcome: 'waiting', title: 'Legacy chapter' },
    ] as IteratePanelDetail['recent'];
    r = await rig();
    r.panel.put(inPlace());
    r.panel.older.set('abc123', records);
    const p = await r.page({ id: 'abc123', tab: 'records' });
    const badge = (k: string): string => text(p.$(`[data-it-rec="${k}"] .it-out`));
    expect(badge('1')).toBe('Not delivered, needs you');
    expect(badge('2')).toBe('Manually bypassed (not delivered)');
    expect(text(p.$('[data-it-rec="2"] .it-reason'))).toBe('no outline');
    expect(badge('3')).toBe('Done');
    expect(badge('4')).toBe('Historical result needs check');

    setLocale('zh-CN');
    r.stop();
    document.body.innerHTML = '';
    await settle();
    r = await rig();
    r.panel.put(inPlace());
    r.panel.older.set('abc123', records);
    const pZh = await r.page({ id: 'abc123', tab: 'records' });
    const badgeZh = (k: string): string => text(pZh.$(`[data-it-rec="${k}"] .it-out`));
    expect(badgeZh('1')).toBe('未交付，待处理');
    expect(badgeZh('2')).toBe('人工放行（未交付）');
    expect(badgeZh('4')).toBe('历史结果待核对');
  });

  it('uses the same delivery and bypass wording on a routine last-run line', async () => {
    const routines = [
      { id: 'r1', cron: '0 9 * * *', what: 'Daily digest', verify: 'read it', since: 0, last: { planned: NOW - 3_600_000, n: 1 } },
      { id: 'r2', cron: '0 10 * * *', what: 'Weekly table', verify: 'read it', since: 0, last: { planned: NOW - 3_600_000, n: 2 } },
    ];
    const recent = [
      { key: '1', at: NOW, outcome: 'waiting', title: 'Daily digest', delivery: 'none', verification: 'none', note: 'timed out' },
      { key: '2', at: NOW, outcome: 'landed', title: 'Weekly table', delivery: 'none', verification: 'none', decision: 'bypassed', note: 'no outline' },
    ] as IteratePanelDetail['recent'];
    const p = await start(inPlace({ routines, recent }));
    expect(text(p.$('[data-it-routine="r1"] [data-it-last]'))).toContain('Job 1 · Not delivered, needs you');
    expect(text(p.$('[data-it-routine="r2"] [data-it-last]'))).toContain('Job 2 · Manually bypassed (not delivered)');

    setLocale('zh-CN');
    r.stop();
    document.body.innerHTML = '';
    await settle();
    const pZh = await start(inPlace({ routines, recent }));
    expect(text(pZh.$('[data-it-routine="r1"] [data-it-last]'))).toContain('未交付，待处理');
    expect(text(pZh.$('[data-it-routine="r2"] [data-it-last]'))).toContain('人工放行（未交付）');
  });

  it('uses entry.item.state wording on a routine last-run line for blocked, accepted, rework, and waiting jobs', async () => {
    const states = ['blocked', 'accepted', 'rework', 'waiting'] as const;
    const routines = states.map((s, i) => ({
      id: `r-${s}`,
      cron: `0 ${9 + i} * * *`,
      what: `Routine ${s}`,
      verify: 'read it',
      since: 0,
      last: { planned: NOW - 3_600_000, n: i + 1 },
    }));
    const entries = states.map((s, i) => ({
      n: i + 1,
      title: `Routine ${s}`,
      state: 'waiting' as const,
      source: 'routine' as const,
      at: NOW,
      routine: `r-${s}`,
      check: { need: false, open: false },
      crossable: false,
      item: item(i + 1, s),
    }));
    const shelf = entries.map((e) => e.item);

    const reopen = async (locale: 'en' | 'zh-CN', detail: IteratePanelDetail): Promise<Page> => {
      r?.stop();
      document.body.innerHTML = '';
      await settle();
      setLocale(locale);
      return start(detail);
    };

    const pBranchEn = await start(sampleIteration({ routines, entries, shelf }));
    expect(text(pBranchEn.$('[data-it-routine="r-blocked"] [data-it-last]'))).toContain('Job 1 · Did not get into main');
    expect(text(pBranchEn.$('[data-it-routine="r-blocked"] [data-it-last]'))).not.toContain('waits for you');
    expect(text(pBranchEn.$('[data-it-routine="r-accepted"] [data-it-last]'))).toContain('Job 2 · Going into main');
    expect(text(pBranchEn.$('[data-it-routine="r-rework"] [data-it-last]'))).toContain('Job 3 · Being redone, newer code got in its way');
    expect(text(pBranchEn.$('[data-it-routine="r-waiting"] [data-it-last]'))).toContain('job 4 waits for you');

    const pBranchZh = await reopen('zh-CN', sampleIteration({ routines, entries, shelf }));
    expect(text(pBranchZh.$('[data-it-routine="r-blocked"] [data-it-last]'))).toContain('第 1 件 · 没能合进 main');
    expect(text(pBranchZh.$('[data-it-routine="r-blocked"] [data-it-last]'))).not.toContain('等你收');
    expect(text(pBranchZh.$('[data-it-routine="r-accepted"] [data-it-last]'))).toContain('第 2 件 · 正在合进 main');
    expect(text(pBranchZh.$('[data-it-routine="r-rework"] [data-it-last]'))).toContain('第 3 件 · 和新代码撞了，正在重做');
    expect(text(pBranchZh.$('[data-it-routine="r-waiting"] [data-it-last]'))).toContain('第 4 件等你收');

    const pHereEn = await reopen('en', inPlace({ routines, entries, shelf }));
    expect(text(pHereEn.$('[data-it-routine="r-blocked"] [data-it-last]'))).toContain('Job 1 · Stuck, waiting for you');
    expect(text(pHereEn.$('[data-it-routine="r-blocked"] [data-it-last]'))).not.toContain('waits for you');
    expect(text(pHereEn.$('[data-it-routine="r-accepted"] [data-it-last]'))).toContain('Job 2 · Done');
    expect(text(pHereEn.$('[data-it-routine="r-rework"] [data-it-last]'))).toContain('Job 3 · Goes back to its agent');
    expect(text(pHereEn.$('[data-it-routine="r-waiting"] [data-it-last]'))).toContain('job 4 waits for you');

    const pHereZh = await reopen('zh-CN', inPlace({ routines, entries, shelf }));
    expect(text(pHereZh.$('[data-it-routine="r-blocked"] [data-it-last]'))).toContain('第 1 件 · 卡住了，等你处理');
    expect(text(pHereZh.$('[data-it-routine="r-blocked"] [data-it-last]'))).not.toContain('等你收');
    expect(text(pHereZh.$('[data-it-routine="r-accepted"] [data-it-last]'))).toContain('第 2 件 · 做完了');
    expect(text(pHereZh.$('[data-it-routine="r-rework"] [data-it-last]'))).toContain('第 3 件 · 退回去再改');
    expect(text(pHereZh.$('[data-it-routine="r-waiting"] [data-it-last]'))).toContain('第 4 件等你收');
  });
});
