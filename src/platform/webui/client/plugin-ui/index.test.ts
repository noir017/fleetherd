// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPluginUiRuntime, PLUGIN_UI_VERSION } from './index.js';

function resetDom(lang = 'en'): { win: Window & typeof globalThis; doc: Document } {
  document.documentElement.lang = lang;
  document.body.innerHTML = '';
  return { win: window, doc: document };
}

describe('plugin-ui runtime', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('exposes version 1, icons from icons.ts, dropdown custom elements, and locale sync', () => {
    const { win, doc } = resetDom('en');
    const ui = createPluginUiRuntime(win, doc);

    expect(ui.version).toBe(PLUGIN_UI_VERSION);
    expect(ui.icon('check')).toContain('<svg');
    expect(ui.icon('check')).toContain('ic-check');
    expect(ui.icon('does-not-exist')).toBe('');
    expect(ui.iconNames.length).toBeGreaterThan(20);
    expect(win.customElements.get(ui.DROPDOWN_TAG)).toBeDefined();
    expect(win.customElements.get(ui.COMBOBOX_TAG)).toBeDefined();

    expect(ui.setLocale('zh-CN')).toBe('zh-CN');
    expect(ui.getLocale()).toBe('zh-CN');
    expect(ui.setLocale('en-US')).toBe('en');
    expect(ui.getLocale()).toBe('en');
    ui.overlays.dispose();
  });

  it('auto-wires OverlayManager so Escape closes dialogs and menus without caller boilerplate', () => {
    const { win, doc } = resetDom('zh-CN');
    const ui = createPluginUiRuntime(win, doc);

    const dlg = ui.openDialog({
      title: 'Test Dialog',
      body: ui.html`<p>Hello</p>`,
    });
    expect(ui.isDialogOpen()).toBe(true);
    expect(doc.querySelector('.fh-dialog-close')?.getAttribute('aria-label')).toBe('关闭');

    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(ui.isDialogOpen()).toBe(false);
    dlg.dispose();
    ui.overlays.dispose();
  });

  it('defaults createFilterBar storage to null so sandboxed iframes without localStorage never throw', () => {
    const { win, doc } = resetDom('en');
    const prevDesc = Object.getOwnPropertyDescriptor(win, 'localStorage');
    Object.defineProperty(win, 'localStorage', {
      get() {
        throw new Error('SecurityError: localStorage is disabled in sandbox');
      },
      configurable: true,
    });
    try {
      const ui = createPluginUiRuntime(win, doc);
      const fb = ui.createFilterBar({
        key: 'plugin_demo_fb',
        placeholder: 'Search items',
        groups: [
          {
            id: 'status',
            label: 'Status',
            options: [
              { value: 'open', label: 'Open' },
              { value: 'done', label: 'Done' },
            ],
          },
        ],
      });
      doc.body.appendChild(fb.el);
      const input = fb.el.querySelector('input') as HTMLInputElement | null;
      expect(input).not.toBeNull();
      input!.value = 'alpha';
      input!.dispatchEvent(new win.Event('input', { bubbles: true }));
      expect(fb.state().q).toBe('alpha');
      fb.dispose();
      ui.overlays.dispose();
    } finally {
      if (prevDesc) Object.defineProperty(win, 'localStorage', prevDesc);
    }
  });

  it('renders and auto-dismisses showToast notifications', () => {
    vi.useFakeTimers();
    const { win, doc } = resetDom('en');
    const ui = createPluginUiRuntime(win, doc);

    const toast = ui.showToast('Saved changes', { tone: 'ok', durationMs: 1200 });
    expect(doc.querySelector('.fh-toast.fh-toast--ok')?.textContent).toBe('Saved changes');
    vi.advanceTimersByTime(1200);
    expect(doc.querySelector('.fh-toast')).toBeNull();
    toast.dispose();
    ui.overlays.dispose();
  });
});
