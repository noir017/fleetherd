import { describe, expect, it } from 'vitest';
import { thoughtBlock } from '../../core/tool-renderer.js';
import { face, message, open, sync, tick, webMessageHtml, type Harness } from './page.dom.test-helpers.js';

const T = 'a1b2c3d4';
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('webui page: the goal banner over the status strip', () => {
  const banner = (h: Harness): HTMLElement => h.el('goal');
  const part = (h: Harness, cls: string): string => banner(h).querySelector(`.${cls}`)?.textContent ?? '';
  const status = (goal: Record<string, unknown> | undefined): Record<string, unknown> => ({
    t: 'status',
    status: { agent: 'cc', model: 'opus-5-5', ...(goal ? { goal } : {}) },
  });

  it('names the goal, says it is being pursued, and counts the time while the turn runs', async () => {
    const h = await open();
    await h.emit(sync(T, [message('m1', '<p>hi</p>')], [T]));
    expect(banner(h).hidden).toBe(true);

    await h.emit(status({ objective: 'every test passes', status: 'active', usedSeconds: 60, since: Date.now() - 5_000 }));
    expect(banner(h).hidden).toBe(false);
    expect(part(h, 'gl-k')).toBe('Pursuing goal');
    expect(part(h, 'gl-o')).toBe('every test passes');
    expect(part(h, 'gl-d')).toMatch(/^1m [56]s$/);
    expect(banner(h).querySelector('.gl-n')).toBeNull();
    expect(banner(h).querySelector('.ic-goal')).not.toBeNull();
    // Read-only: Claude's goal is the agent's, so there is no control to pause or clear it.
    expect(banner(h).querySelector('button')).toBeNull();

    const before = part(h, 'gl-d');
    await wait(1_100);
    expect(part(h, 'gl-d')).not.toBe(before);
  });

  it('between turns says the goal is set and keeps its time still', async () => {
    const h = await open();
    await h.emit(sync(T, [message('m1', '<p>hi</p>')], [T]));
    await h.emit(status({ objective: 'ship it', status: 'active', iterations: 3, usedSeconds: 3_725 }));
    expect(part(h, 'gl-k')).toBe('Goal set');
    expect(part(h, 'gl-d')).toBe('1h 2m');
    expect(part(h, 'gl-n')).toBe('3 checks');
    await h.emit(status({ objective: 'ship it', status: 'active', iterations: 1, usedSeconds: 3_725 }));
    expect(part(h, 'gl-n')).toBe('1 check');
    await wait(1_100);
    expect(part(h, 'gl-d')).toBe('1h 2m');
  });

  it('says how a goal stands that is not active, and goes away once it is complete or cleared', async () => {
    const h = await open();
    await h.emit(sync(T, [message('m1', '<p>hi</p>')], [T]));
    await h.emit(status({ objective: 'ship it', status: 'blocked', usedSeconds: 7 }));
    expect(part(h, 'gl-k')).toBe('Goal blocked');
    expect(banner(h).getAttribute('data-st')).toBe('blocked');
    await h.emit(status({ objective: 'ship it', status: 'complete', usedSeconds: 7 }));
    expect(banner(h).hidden).toBe(true);
    await h.emit(status({ objective: 'ship it', status: 'paused', usedSeconds: 7 }));
    expect(part(h, 'gl-k')).toBe('Goal paused');
    await h.emit(status(undefined));
    expect(banner(h).hidden).toBe(true);
  });

  it('opens on a tap to the whole objective and why the last check said not yet', async () => {
    const h = await open();
    await h.emit(sync(T, [message('m1', '<p>hi</p>')], [T]));
    await h.emit(status({ objective: 'every test passes', status: 'active', lastReason: 'lint is still red', usedSeconds: 0 }));
    expect(banner(h).classList.contains('open')).toBe(false);
    expect(banner(h).querySelector('.gl-why')?.textContent).toBe('lint is still red');
    const before = h.calls.length;
    banner(h).click();
    await tick();
    expect(banner(h).classList.contains('open')).toBe(true);
    expect(banner(h).getAttribute('aria-expanded')).toBe('true');
    // Answered in the page: nothing is sent for it.
    expect(h.calls.slice(before).filter((c) => c.path.startsWith('api/') && c.body !== undefined)).toEqual([]);
  });

  it('comes back with the status a sync carries, as after a reconnect', async () => {
    const h = await open();
    await h.emit(
      sync(T, [message('m1', '<p>hi</p>')], [T], {
        status: { agent: 'cc', goal: { objective: 'from the sync', status: 'active', usedSeconds: 42 } },
      })
    );
    expect(part(h, 'gl-o')).toBe('from the sync');
    expect(part(h, 'gl-d')).toBe('42s');
  });

  it('speaks the reader’s language', async () => {
    const h = await open({ storage: { fh_lang: 'zh-CN' } });
    await h.emit(sync(T, [message('m1', '<p>hi</p>')], [T]));
    await h.emit(status({ objective: '测试全绿', status: 'active', iterations: 2, usedSeconds: 0, since: Date.now() }));
    expect(part(h, 'gl-k')).toBe('正在推进目标');
    expect(part(h, 'gl-n')).toBe('已检查 2 次');
  });
});

describe('webui page: the agent’s thinking in a tool bubble', () => {
  function bubble(id: string, parts: string[]): Record<string, unknown> {
    return { ...message(id, webMessageHtml('tools', parts.join('\n'))), kind: 'tools' };
  }
  const rows = (h: Harness): HTMLElement[] => Array.from(h.doc.querySelectorAll<HTMLElement>('#log .tl'));
  const THINKING = 'The tests live in src/.\nRun them with vitest, not jest.';

  it('is a row of its own, folded like a tool, named in the reader’s language, that opens on a tap', async () => {
    const h = await open();
    await h.emit(sync(T, [bubble('m1', [thoughtBlock(THINKING), '💻 Bash: "npx vitest run" ✓ 1.2s'])], [T]));
    await h.click('#log [data-steps]');
    expect(rows(h)).toHaveLength(2);
    const row = rows(h)[0]!;
    expect(row.classList.contains('open')).toBe(false);
    expect(row.querySelector('.tl-th')).not.toBeNull();
    expect(row.querySelector('.tl-k')?.textContent).toBe('Thought');
    expect(face(row)).toBe('[bulb]Thought The tests live in src/.\nRun them with vitest, not jest.');
    // The tool under it is the same row it always was.
    expect(face(rows(h)[1])).toContain('[terminal] Bash');

    row.click();
    await tick();
    expect(rows(h)[0]!.classList.contains('open')).toBe(true);
  });

  it('grows in place as the bubble is edited, and stays open while it does', async () => {
    const h = await open();
    await h.emit(sync(T, [bubble('m1', [thoughtBlock('The tests')])], [T]));
    rows(h)[0]!.click();
    await tick();
    await h.emit({ t: 'msg', msg: bubble('m1', [thoughtBlock('The tests live in src/.')]) });
    expect(rows(h)).toHaveLength(1);
    expect(rows(h)[0]!.classList.contains('open')).toBe(true);
    expect(rows(h)[0]!.textContent).toContain('live in src/.');
  });

  it('is named in Chinese for a Chinese reader', async () => {
    const h = await open({ storage: { fh_lang: 'zh-CN' } });
    await h.emit(sync(T, [bubble('m1', [thoughtBlock(THINKING)])], [T]));
    expect(rows(h)[0]!.querySelector('.tl-k')?.textContent).toBe('思考');
  });
});
