import { describe, expect, it } from 'vitest';
import { message, open, sync, tick, within } from './page.dom.test-helpers.js';

const T = 'a1b2c3d4';
type Win = Window & typeof globalThis;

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

describe('webui page: the links in a message', () => {
  const press = (win: Win, type: string, pointerType: string): MouseEvent => {
    const ev = new win.MouseEvent(type, { bubbles: true, cancelable: true, clientX: 10, clientY: 10 });
    Object.defineProperty(ev, 'pointerType', { value: pointerType });
    Object.defineProperty(ev, 'pointerId', { value: 1 });
    return ev;
  };
  const list = [
    message('u1', '<div class="raw">看 https://e.com/v，总结</div>', true),
    message('w1', '<p>见 <a href="https://e.com/a" target="_blank">文档</a></p>'),
    { ...message('w2', ''), file: { name: 'plan.md', url: 'f/aa', view: 'view/aa' } },
    { ...message('w3', ''), file: { name: 'app.apk', url: 'f/bb' } },
  ];

  it('opens a sheet on a long press of any of them, which copies its whole address or opens it', async () => {
    const h = await open({ storage: { fh_lang: 'zh-CN' }, width: 390 });
    await h.emit(sync(T, list, [T], { epoch: 100 }));
    const win = h.doc.defaultView!;
    const hold = async (link: Element): Promise<HTMLElement> => {
      link.dispatchEvent(press(win, 'pointerdown', 'touch'));
      const native = press(win, 'contextmenu', 'touch');
      link.dispatchEvent(native);
      expect(native.defaultPrevented).toBe(true);
      link.dispatchEvent(press(win, 'pointerup', 'touch'));
      await tick();
      return h.doc.querySelector<HTMLElement>('.fh-sheet')!;
    };
    const pick = async (sheet: HTMLElement, label: string): Promise<void> => {
      const option = Array.from(sheet.querySelectorAll<HTMLElement>('.fh-sheet-option')).find((o) => o.textContent?.trim() === label)!;
      option.dispatchEvent(press(win, 'pointerdown', 'touch'));
      option.click();
      await tick();
    };
    const labels = (sheet: HTMLElement): (string | undefined)[] =>
      Array.from(sheet.querySelectorAll('.fh-sheet-option')).map((o) => o.textContent?.trim());
    const linkOf = (id: string): HTMLAnchorElement => h.doc.querySelector<HTMLAnchorElement>(`[data-k="100:${id}"] a`)!;

    for (const id of ['u1', 'w1', 'w2', 'w3']) await pick(await hold(linkOf(id)), '复制链接');
    const at = (path: string): string => new URL(path, h.doc.baseURI).href;
    expect(h.clipboard).toEqual(['https://e.com/v', 'https://e.com/a', at('f/aa'), at('f/bb')]);
    expect(h.doc.querySelector('.wb-toast')?.textContent).toBe('已复制');

    // A file with nothing to show is saved, not opened.
    expect(labels(await hold(linkOf('w3')))).toEqual(['复制链接', '下载']);
    // The reply is repainted under the open sheet: the choice still acts on the link it was opened on.
    const sheet = await hold(linkOf('w2'));
    expect(labels(sheet)).toEqual(['复制链接', '打开']);
    const row = h.doc.querySelector<HTMLElement>('[data-k="100:w2"]')!;
    row.innerHTML = String(row.innerHTML);
    await pick(sheet, '打开');
    await within('the reader opens', 1000, () => h.doc.querySelector('.wb-reader-editor') !== null);
  });

  it('puts Copy link first in the message menu on a right click, and only on a link', async () => {
    const h = await open({ storage: { fh_lang: 'zh-CN' } });
    await h.emit(sync(T, list, [T], { epoch: 100 }));
    const win = h.doc.defaultView!;
    const items = (): (string | null)[] =>
      Array.from(h.doc.querySelectorAll('.wb-topic-message-menu [data-menu-id]')).map((b) => b.getAttribute('data-menu-id'));
    const reply = h.doc.querySelector<HTMLElement>('[data-k="100:w1"]')!;
    reply.querySelector('a')!.dispatchEvent(press(win, 'contextmenu', 'mouse'));
    expect(items().slice(0, 2)).toEqual(['topic.message.copyLink', 'topic.message.copy']);
    h.doc.querySelector<HTMLButtonElement>('[data-menu-id="topic.message.copyLink"]')!.click();
    await tick();
    expect(h.clipboard).toEqual(['https://e.com/a']);
    reply.querySelector('p')!.dispatchEvent(press(win, 'contextmenu', 'mouse'));
    expect(items()[0]).toBe('topic.message.copy');
  });
});
