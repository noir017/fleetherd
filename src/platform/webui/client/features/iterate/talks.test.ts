// @vitest-environment jsdom
import { render } from 'lit-html';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IterateRecord } from '../../../../../core/iterate.js';
import type { IteratePanelDetail } from '../../../../workbench.js';
import { sampleItem, sampleIteration } from '../../../iterate.test-helpers.js';
import { setLocale } from '../../i18n/index.js';
import { NOW, rig, type Rig, settle, text } from './rig.test-helpers.js';
import { renderTalks, type JobTalks } from './talks.js';

let r: Rig | undefined;

beforeEach(() => setLocale('en'));
afterEach(async () => {
  r?.stop();
  r = undefined;
  document.body.innerHTML = '';
  await settle();
});

describe('renderTalks priorTopics', () => {
  it('renders deduplicated prior and current talk links in EN and zh-CN and opens them on click', () => {
    const open = vi.fn();
    const talks: JobTalks = {
      where: (id) => (id === 'w2' ? 'topic' : id === 'w1' || id === 'w0' ? 'history' : undefined),
      open,
    };
    const job = { n: 7, title: 'Fix rework' };
    const prior = [
      { role: 'worker' as const, id: 'w0', at: NOW - 30_000 },
      { role: 'worker' as const, id: 'w1', at: NOW - 20_000 },
      { role: 'worker' as const, id: 'w2', at: NOW - 10_000 }, // duplicate of current topic, must be filtered out
      { role: 'worker' as const, id: 'w-missing', at: NOW - 5_000 }, // unavailable, must be omitted
    ];

    const host = document.createElement('div');
    render(renderTalks(talks, { worker: 'w2' }, job, prior), host);
    const buttons = [...host.querySelectorAll<HTMLButtonElement>('button.it-talk')];
    expect(buttons.map((b) => b.dataset.itTalk)).toEqual(['prior-worker', 'prior-worker', 'worker']);
    expect(buttons.map((b) => text(b))).toEqual(['Previous Work chat 1', 'Previous Work chat 2', 'Work chat']);

    buttons[0]!.click();
    buttons[2]!.click();
    expect(open).toHaveBeenNthCalledWith(1, 'w0', 'Job 7 Fix rework · Previous Work chat 1');
    expect(open).toHaveBeenNthCalledWith(2, 'w2', 'Job 7 Fix rework · Work chat');

    setLocale('zh-CN');
    render(renderTalks(talks, { worker: 'w2' }, job, [{ role: 'worker', id: 'w1', at: NOW - 20_000 }]), host);
    const zhButtons = [...host.querySelectorAll<HTMLButtonElement>('button.it-talk')];
    expect(zhButtons.map((b) => text(b))).toEqual(['之前的干活的对话', '干活的对话']);
    zhButtons[0]!.click();
    expect(open).toHaveBeenNthCalledWith(3, 'w1', '第 7 件 Fix rework · 之前的干活的对话');
  });
});

describe('iterate page priorTopics across doing, needs, and done', () => {
  const start = async (
    d: IteratePanelDetail,
    priorOnLine: NonNullable<IteratePanelDetail['row']['lines'][number]['priorTopics']>,
    records: IterateRecord[],
    liveTopicIds: string[] = [],
  ) => {
    r = await rig({ recorded: true });
    r.panel.put(d);
    r.panel.all.get(d.row.id)!.row.lines[0]!.priorTopics = priorOnLine;
    r.panel.older.set(d.row.id, records);
    r.setTopics(
      liveTopicIds.map((id) => ({
        id,
        title: id,
        active: false,
        busy: false,
        unread: 0,
        pinned: false,
        archived: false,
        lastAt: NOW,
      })),
    );
    return r.page({ id: d.row.id });
  };

  it('renders and opens prior worker conversations in doing, needs, and done sections', async () => {
    const doneRec: IterateRecord = {
      key: '3',
      title: 'Finished rework job',
      at: NOW - 10_000,
      outcome: 'landed',
      commit: 'c3',
      landed: 'm3',
      topics: { worker: 'done-w2', reviewer: 'done-r1' },
      priorTopics: [{ role: 'worker', id: 'done-w1', at: NOW - 60_000 }],
    };
    const detail = sampleIteration({
      row: {
        phase: 'work',
        item: { n: 1, title: 'Active rework job', since: NOW - 30_000, sentBack: 1 },
        topics: { worker: 'doing-w2' },
      },
      shelf: [
        sampleItem(2, {
          title: 'Blocked rework job',
          state: 'blocked',
          note: 'Needs attention',
          commit: 'c2',
          doneAt: NOW - 20_000,
          topics: { worker: 'needs-w2' },
          priorTopics: [{ role: 'worker', id: 'needs-w1', at: NOW - 40_000 }],
        }),
      ],
    });

    const p = await start(detail, [{ role: 'worker', id: 'doing-w1', at: NOW - 50_000 }], [doneRec], ['doing-w2', 'needs-w2']);

    // Doing: expand active line, then prior worker link shows history tooltip and current shows live tooltip; both open via talks.open.
    await p.tap('[data-it-line="1"] .it-item-title');
    const doingPrior = p.$('[data-it-line="1"] [data-it-talk="prior-worker"]');
    const doingCurr = p.$('[data-it-line="1"] [data-it-talk="worker"]');
    expect(text(doingPrior)).toBe('Previous Work chat');
    expect(text(doingCurr)).toBe('Work chat');
    expect(doingPrior?.title).toContain('history');
    expect(doingCurr?.title).toBe('Work chat');
    doingPrior!.click();
    doingCurr!.click();
    await settle();
    expect(r!.openTalk).toHaveBeenCalledWith('doing-w1', expect.stringContaining('Previous Work chat'));
    expect(r!.openTalk).toHaveBeenCalledWith('doing-w2', expect.stringContaining('Work chat'));

    // Needs you: expand shelved item if needed, then prior worker link and current worker link both render and open.
    if (!p.$('[data-it-item="2"] [data-it-talk="prior-worker"]')) await p.tap('[data-it-item="2"] .it-item-title');
    const needsPrior = p.$('[data-it-item="2"] [data-it-talk="prior-worker"]');
    const needsCurr = p.$('[data-it-item="2"] [data-it-talk="worker"]');
    expect(text(needsPrior)).toBe('Previous Work chat');
    expect(text(needsCurr)).toBe('Work chat');
    expect(needsPrior?.title).toContain('history');
    expect(needsCurr?.title).toBe('Work chat');
    needsPrior!.click();
    needsCurr!.click();
    await settle();
    expect(r!.openTalk).toHaveBeenCalledWith('needs-w1', expect.stringContaining('Previous Work chat'));
    expect(r!.openTalk).toHaveBeenCalledWith('needs-w2', expect.stringContaining('Work chat'));

    // Done: prior worker link renders and opens history.
    const donePrior = p.$('[data-it-rec="3"] [data-it-talk="prior-worker"]');
    const doneCurr = p.$('[data-it-rec="3"] [data-it-talk="worker"]');
    expect(text(donePrior)).toBe('Previous Work chat');
    expect(text(doneCurr)).toBe('Work chat');
    expect(donePrior?.title).toContain('history');
    donePrior!.click();
    await settle();
    expect(r!.openTalk).toHaveBeenCalledWith('done-w1', expect.stringContaining('Previous Work chat'));
  });
});
