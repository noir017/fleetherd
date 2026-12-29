import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';

import { MobileDrawerController } from './mobile-drawer.js';

function makeController(initialMobile: boolean) {
  const dom = new JSDOM('<!doctype html><html><body><div id="s"><div id="a"></div><div id="sb"></div><div id="b"></div></div></body></html>', {
    url: 'http://127.0.0.1:8080/?t=t1',
  });
  const doc = dom.window.document;
  const win = dom.window as unknown as Window;
  let mobile = initialMobile;
  const backSpy = vi.spyOn(win.history, 'back').mockImplementation(() => {});
  const replaceSpy = vi.spyOn(win.history, 'replaceState');
  const controller = new MobileDrawerController({
    doc,
    win,
    shellEl: doc.getElementById('s')!,
    activityBarEl: doc.getElementById('a')!,
    sidebarEl: doc.getElementById('sb')!,
    backdropEl: doc.getElementById('b')!,
    isMobile: () => mobile,
    isSidebarOpen: () => false,
    isSecondaryOpen: () => false,
    setSidebarOpen: () => {},
    closeAllDrawers: () => {},
  });
  return {
    win,
    controller,
    backSpy,
    replaceSpy,
    setMobile: (next: boolean) => {
      mobile = next;
    },
    cleanup: () => {
      controller.dispose();
      dom.window.close();
    },
  };
}

describe('MobileDrawerController.syncDrawerHistory', () => {
  it('clears wbDrawer with replaceState instead of history.back() when leaving mobile viewport', () => {
    const h = makeController(true);
    try {
      h.win.history.replaceState({ fhNav: { topic: 't1' } }, '');
      h.controller.syncDrawerHistory(true);
      expect(h.win.history.state).toEqual({ fhNav: { topic: 't1' }, wbDrawer: true });

      h.setMobile(false);
      h.replaceSpy.mockClear();
      h.controller.syncDrawerHistory(false);

      expect(h.backSpy).not.toHaveBeenCalled();
      expect(h.replaceSpy).toHaveBeenCalledTimes(1);
      expect(h.win.history.state).toEqual({ fhNav: { topic: 't1' } });
    } finally {
      h.cleanup();
    }
  });

  it('pops the sentinel entry with history.back() when closing the drawer while still on mobile', () => {
    const h = makeController(true);
    try {
      h.controller.syncDrawerHistory(true);
      expect((h.win.history.state as { wbDrawer?: boolean }).wbDrawer).toBe(true);

      h.controller.syncDrawerHistory(false);
      expect(h.backSpy).toHaveBeenCalledTimes(1);
    } finally {
      h.cleanup();
    }
  });
});
