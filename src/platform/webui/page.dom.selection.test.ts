import { describe, expect, it } from 'vitest';
import { message, open, sync, tick, within } from './page.dom.test-helpers.js';

const T = 'a1b2c3d4';

describe('webui page: selection bar', () => {
  it('offers Quote and Copy over text selected in a message, and leaves a long press to the native selection', async () => {
    const h = await open({ storage: { fh_lang: 'zh-CN' } });
    await h.emit(sync(T, [message('w1', '<p>第一段 alpha beta</p><p>第二段</p>'), message('w2', '<p>另一条</p>')], [T], { epoch: 100 }));

    const win = h.doc.defaultView!;
    const msgEl = h.doc.querySelector<HTMLElement>('[data-k="100:w1"]')!;
    const para = msgEl.querySelector('p')!.firstChild!;
    const range = h.doc.createRange();
    range.setStart(para, 4);
    range.setEnd(para, 9); // "alpha"
    win.getSelection()!.removeAllRanges();
    win.getSelection()!.addRange(range);
    h.doc.dispatchEvent(new win.Event('selectionchange'));

    const bubble = h.doc.querySelector<HTMLElement>('.wb-sel-bubble')!;
    await within('the selection bar shows', 1000, () => !bubble.hidden);
    const buttons = Array.from(bubble.querySelectorAll<HTMLButtonElement>('button'));
    expect(buttons.map((b) => b.textContent?.trim())).toEqual(['引用', '复制']);
    expect(bubble.getAttribute('aria-label')).toBe('选中文字操作');
    expect(bubble.querySelector('.ic-undo')).not.toBeNull();

    buttons[0]!.click();
    await tick();
    const input = h.doc.querySelector<HTMLTextAreaElement>('.wb-topic-editor textarea')!;
    expect(input.value).toBe('> alpha\n\n');

    // A long press no longer opens the bottom menu over the native selection handles.
    const ctx = new win.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 });
    Object.defineProperty(ctx, 'pointerType', { value: 'touch' });
    msgEl.querySelector('p')!.dispatchEvent(ctx);
    await tick();
    expect(ctx.defaultPrevented).toBe(false);
    expect(h.doc.querySelector('.fh-menu [data-menu-id="topic.message.copy"]')).toBeNull();
  });
});
