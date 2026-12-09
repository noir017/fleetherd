import { describe, expect, it } from 'vitest';
import { buildTask, type NewTaskInput } from '../../core/schedule.js';
import { taskCard, type TaskCardVerb } from '../../core/schedule-card.js';
import { renderWebScheduleCard } from '../web-markdown.js';
import { face, message, open, renderPage, saved, sync, tick, until, type Harness } from './page.dom.test-helpers.js';

/**
 * A scheduled task's card (kind `schedule`): drawn by the server from the card's data, folded and
 * opened here with the transcript's own `.tl` state, its toggle named in the reader's language.
 */
describe('webui page: a scheduled task\'s card', () => {
  const T = 'a1b2c3d4';
  const at = `http://localhost:8787/?t=${T}`;
  const NOW = Date.UTC(2026, 8, 30, 2, 0, 0);
  const LONG = ['# Brief', '', 'Read the overnight CI runs.', '1. failed jobs', '2. flaky tests', '3. blockers', '', 'Keep it short.'].join('\n');

  function card(id: string, input: NewTaskInput, verb: TaskCardVerb = 'registered'): Record<string, unknown> {
    const built = buildTask(input, {
      now: NOW,
      id: 'c4rd00',
      defaultTz: 'Asia/Shanghai',
      agents: ['cc'],
      from: { key: 'web#main#t1', platform: 'web', agent: 'cc' },
      target: { platform: 'web', address: { channel: 'main', thread: 't1' } },
      canOpenTopic: true,
    });
    if (!built.ok) throw new Error(built.error);
    return { ...message(id, renderWebScheduleCard(taskCard(built.task, verb, NOW))), kind: 'schedule' };
  }
  const prompt = (text: string): NewTaskInput => ({ cron: '0 8 * * *', prompt: text, session: 'new', name: 'CI brief' });

  const box = (h: Harness): HTMLElement | null => h.doc.querySelector<HTMLElement>('#log .sc-f');
  const toggle = (h: Harness): HTMLElement | null => h.doc.querySelector<HTMLElement>('#log .sc-f > .tl');
  const shown = (h: Harness): string => {
    const t = toggle(h);
    return t?.classList.contains('open') ? (t.querySelector('.sc-c')?.textContent ?? '') : (t?.querySelector('.sc-o')?.textContent ?? '');
  };

  it('draws the card — header, facts, text — with no "Show all" under it', async () => {
    const h = await open({ url: at });
    await h.emit(sync(T, [card('m1', prompt(LONG))], [T]));

    expect(face(h.doc.querySelector('#log .sc-h'))).toBe('[clock]Scheduled task registeredCI brief#c4rd00active');
    expect(Array.from(h.doc.querySelectorAll('#log .sc-k')).map((k) => k.textContent)).toEqual(['When', 'Runs', 'Posts to', 'Prompt']);
    expect(h.doc.querySelector('#log .sc-x')?.textContent).toBe(LONG);
    // It folds per text; the timestamp row's "Show all" is a tool bubble's.
    expect(h.doc.querySelector('#log [data-tl-all]')).toBeNull();
    expect(h.doc.querySelector('#log .sub-k')).toBeNull();
  });

  it('folds a long text, opens it on the toggle and folds it again, all in the page', async () => {
    const h = await open({ url: at });
    await h.emit(sync(T, [card('m1', prompt(LONG))], [T]));

    expect(toggle(h)?.classList.contains('open')).toBe(false);
    expect(shown(h)).toBe('Show full text');
    toggle(h)!.click();
    await tick();
    expect(toggle(h)?.classList.contains('open')).toBe(true);
    expect(shown(h)).toBe('Collapse');
    expect(h.calls.filter((c) => c.path === 'api/click')).toEqual([]);
    toggle(h)!.click();
    await tick();
    expect(toggle(h)?.classList.contains('open')).toBe(false);
  });

  it('leaves a short text unfolded, with nothing to open', async () => {
    const h = await open({ url: at });
    await h.emit(sync(T, [card('m1', prompt('check the queue'))], [T]));
    expect(box(h)).toBeNull();
    expect(h.doc.querySelector('#log .sc-x')?.textContent).toBe('check the queue');
  });

  it('names the toggle in the reader\'s language, whatever language the card was written in', async () => {
    const h = await open({ url: at, storage: { fh_lang: 'zh-CN' } });
    await h.emit(sync(T, [card('m1', prompt(LONG))], [T]));
    expect(shown(h)).toBe('展开全文');
    toggle(h)!.click();
    await tick();
    expect(shown(h)).toBe('收起');
  });

  it('draws the card again from the transcript cache after a reload', async () => {
    const first = await open({ url: at });
    await first.emit(sync(T, [card('m1', prompt(LONG))], [T]));
    await saved();
    first.window.close();

    const again = await open({ url: at, idb: first.idb });
    await until('the cached transcript is painted', () => again.painted() === 1);
    expect(again.doc.querySelectorAll('#log .sc')).toHaveLength(1);
    expect(toggle(again)?.querySelector('.sc-o')?.textContent).toBe('Show full text');
  });

  it('folds by the stylesheet: five lines of text, the open row reading as a link', () => {
    // Asserted as served text (see the README): jsdom has no layout, so nothing above can tell a
    // folded box from an unfolded one.
    const html = renderPage('Chat', false, true, false);
    expect(html).toContain('.sc-f:not(:has(>.tl.open))>.sc-x{max-height:7.5em;overflow:hidden;');
    expect(html).toContain('.sc-f>.tl:not(.open) .sc-c,.sc-f>.tl.open .sc-o{display:none}');
  });
});
