import { describe, expect, it } from 'vitest';
import { buildTask, editTask, type EditTaskInput, type NewTaskInput, type ScheduleTask } from '../../core/schedule.js';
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

  const CTX = {
    now: NOW,
    id: 'c4rd00',
    defaultTz: 'Asia/Shanghai',
    agents: ['cc'],
    from: { key: 'web#main#t1', platform: 'web', agent: 'cc' },
    target: { platform: 'web', address: { channel: 'main', thread: 't1' } },
    canOpenTopic: true,
  };
  function task(input: NewTaskInput): ScheduleTask {
    const built = buildTask(input, CTX);
    if (!built.ok) throw new Error(built.error);
    return built.task;
  }
  function card(id: string, input: NewTaskInput, verb: TaskCardVerb = 'registered'): Record<string, unknown> {
    return { ...message(id, renderWebScheduleCard(taskCard(task(input), verb, NOW))), kind: 'schedule' };
  }
  /** The card an edit of `input` by `change` posts, told against the task before it. */
  function update(id: string, input: NewTaskInput, change: EditTaskInput): Record<string, unknown> {
    const before = task(input);
    const after = editTask(before, change, CTX);
    if (!after.ok) throw new Error(after.error);
    return { ...message(id, renderWebScheduleCard(taskCard(after.task, 'updated', NOW, 'en', true, before))), kind: 'schedule' };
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
    await saved(first, T);
    first.window.close();

    const again = await open({ url: at, idb: first.idb });
    await until('the cached transcript is painted', () => again.painted() === 1);
    expect(again.doc.querySelectorAll('#log .sc')).toHaveLength(1);
    expect(toggle(again)?.querySelector('.sc-o')?.textContent).toBe('Show full text');
  });

  it('says what an update changed, and keeps the prompt it left alone shut until asked', async () => {
    const h = await open({ url: at });
    await h.emit(sync(T, [update('m1', prompt(LONG), { cron: '30 7 * * *', tags: ['ops'] })], [T]));

    expect(Array.from(h.doc.querySelectorAll('#log .sc-chg .sc-c')).map((c) => c.textContent)).toEqual(['When', 'Tags']);
    expect(face(h.doc.querySelector('#log .sc-r.chg[data-f="when"] .sc-v'))).toMatch(/^`?0 8 \* \* \*`? \(Asia\/Shanghai\)\[arrowRight\]30 7 \* \* \* \(Asia\/Shanghai\) · next /);
    expect(h.doc.querySelector('#log .sc-r.same[data-f="runs"]')).not.toBeNull();
    expect(h.doc.querySelector('#log .sc-b.same .sc-un')?.textContent).toBe('unchanged');
    expect(h.doc.querySelector('#log .sc-f')?.classList.contains('sc-shut')).toBe(true);
    expect(shown(h)).toBe('Show full text');
    toggle(h)!.click();
    await tick();
    expect(toggle(h)?.classList.contains('open')).toBe(true);
  });

  it('shows a changed prompt as a diff and the new text, each folding on its own', async () => {
    const h = await open({ url: at });
    const lines = Array.from({ length: 14 }, (_, i) => `step ${i + 1}`);
    const changed = lines.map((l, i) => (i % 2 ? `${l}, carefully` : l));
    await h.emit(sync(T, [update('m1', prompt(lines.join('\n')), { prompt: changed.join('\n') })], [T]));

    expect(h.doc.querySelectorAll('#log .sc-diff .d-add')).toHaveLength(7);
    expect(h.doc.querySelector('#log .sc-diff .d-del')?.textContent).toBe('step 2');
    expect(h.doc.querySelector('#log .sc-k2')?.textContent).toBe('New text');
    const rows = Array.from(h.doc.querySelectorAll<HTMLElement>('#log .sc-f > .tl'));
    expect(rows.map((r) => r.closest('.sc-f')?.classList.contains('sc-d'))).toEqual([true, false]);
    rows[1]!.click();
    await tick();
    const after = Array.from(h.doc.querySelectorAll<HTMLElement>('#log .sc-f > .tl'));
    expect(after.map((r) => r.classList.contains('open'))).toEqual([false, true]);
  });

  it('says an update that changed nothing, and draws nothing else', async () => {
    const h = await open({ url: at });
    await h.emit(sync(T, [update('m1', prompt(LONG), { cron: '0 8 * * *' })], [T]));
    expect(h.doc.querySelector('#log .sc-none')?.textContent).toBe('Nothing changed — the task is as it was.');
    expect(h.doc.querySelector('#log .sc-kv')).toBeNull();
  });

  it('folds by the stylesheet: five lines of text, the open row reading as a link', () => {
    // Asserted as served text (see the README): jsdom has no layout, so nothing above can tell a
    // folded box from an unfolded one.
    const html = renderPage('Chat', false, true, false);
    expect(html).toContain('.sc-f:not(:has(>.tl.open))>.sc-x{max-height:7.5em;overflow:hidden;');
    expect(html).toContain('.sc-f>.tl:not(.open) .sc-c,.sc-f>.tl.open .sc-o{display:none}');
  });
});
