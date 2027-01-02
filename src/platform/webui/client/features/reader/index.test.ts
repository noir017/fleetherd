// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';

import type { CodeViewApi } from '../../../codeview/app.js';
import { createCodeViewLoader, createLightbox, createReader, formatByteSize } from './index.js';

describe('features/reader', () => {
  it('formats byte sizes in KB and MB', () => {
    expect(formatByteSize(10)).toBe('1 KB');
    expect(formatByteSize(2048)).toBe('2 KB');
    expect(formatByteSize(1048576 * 2.5)).toBe('2.5 MB');
  });

  it('loads code view from injected seam or dynamic import and warns once on failure', async () => {
    const fakeApi = { editor: vi.fn() } as unknown as CodeViewApi;
    const winWithSeam = { __fhCodeView: fakeApi } as unknown as Window;
    const fromSeam = createCodeViewLoader('assets/codeview.js', { win: winWithSeam });
    expect(await fromSeam()).toBe(fakeApi);

    const noBundle = createCodeViewLoader(null, { win: {} as Window });
    expect(await noBundle()).toBeNull();

    const warn = vi.fn();
    const importModule = vi.fn(async () => {
      throw new Error('boom');
    });
    const failing = createCodeViewLoader('assets/codeview.js', {
      win: {} as Window,
      importModule,
      warn,
    });
    expect(await failing()).toBeNull();
    expect(await failing()).toBeNull();
    expect(importModule).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('opens and closes lightbox while clearing image src on close', () => {
    const lightbox = document.createElement('div');
    lightbox.hidden = true;
    const lightboxImg = document.createElement('img');
    const lb = createLightbox({ lightbox, lightboxImg });

    lb.open({ src: 'https://example.test/a.png', alt: 'preview' });
    expect(lb.isOpen()).toBe(true);
    expect(lightboxImg.getAttribute('src')).toBe('https://example.test/a.png');
    expect(lightboxImg.alt).toBe('preview');

    lightbox.click();
    expect(lb.isOpen()).toBe(false);
    expect(lightboxImg.hasAttribute('src')).toBe(false);
    lb.dispose();
  });

  it('supports wheel zoom, double-click zoom, zoomed click behavior, keyboard shortcuts, drag, and reset on reopen', () => {
    vi.useFakeTimers();
    try {
      const lightbox = document.createElement('div');
      lightbox.hidden = true;
      const lightboxImg = document.createElement('img');
      const closeBtn = document.createElement('button');
      closeBtn.className = 'wb-lightbox-close';
      lightbox.append(lightboxImg, closeBtn);
      document.body.appendChild(lightbox);

      lightbox.getBoundingClientRect = () =>
        ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600, x: 0, y: 0, toJSON: () => ({}) });
      lightboxImg.getBoundingClientRect = () =>
        ({ left: 200, top: 150, right: 600, bottom: 450, width: 400, height: 300, x: 200, y: 150, toJSON: () => ({}) });
      Object.defineProperty(lightboxImg, 'offsetWidth', { value: 400, configurable: true });
      Object.defineProperty(lightboxImg, 'offsetHeight', { value: 300, configurable: true });
      Object.defineProperty(lightboxImg, 'naturalWidth', { value: 1600, configurable: true });
      Object.defineProperty(lightboxImg, 'naturalHeight', { value: 1200, configurable: true });

      const lb = createLightbox({ lightbox, lightboxImg });
      lb.open({ src: 'https://example.test/zoom.png', alt: 'zoomable' });

      // Wheel zoom in around cursor prevents default and scales image via transform.
      const wheelEv = new WheelEvent('wheel', {
        deltaY: -120,
        clientX: 450,
        clientY: 320,
        bubbles: true,
        cancelable: true,
      });
      lightbox.dispatchEvent(wheelEv);
      expect(wheelEv.defaultPrevented).toBe(true);
      expect(lightboxImg.style.transform).toContain('scale(');
      expect(lightbox.classList.contains('is-zoomed')).toBe(true);

      // Single click on zoomed image does NOT close.
      lightboxImg.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 400, clientY: 300 }));
      vi.advanceTimersByTime(400);
      expect(lb.isOpen()).toBe(true);

      // Keyboard 0 resets to fit-to-screen.
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '0', bubbles: true, cancelable: true }));
      expect(lightbox.classList.contains('is-zoomed')).toBe(false);
      expect(lightboxImg.style.transform).toBe('');

      // Double-click on unzoomed image zooms to 2.5x without closing on the first click.
      lightboxImg.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 420, clientY: 310 }));
      vi.advanceTimersByTime(100);
      expect(lb.isOpen()).toBe(true);
      lightboxImg.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 420, clientY: 310 }));
      vi.advanceTimersByTime(400);
      expect(lb.isOpen()).toBe(true);
      expect(lightboxImg.style.transform).toContain('scale(2.5)');

      // Keyboard + zooms further, - zooms back down.
      const beforePlus = lightboxImg.style.transform;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true, cancelable: true }));
      expect(lightboxImg.style.transform).not.toBe(beforePlus);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: '-', bubbles: true, cancelable: true }));
      expect(lightboxImg.style.transform).toContain('scale(2.5)');

      // Clicking outside the image (backdrop) while zoomed closes immediately.
      lightbox.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 10, clientY: 10 }));
      expect(lb.isOpen()).toBe(false);

      // Reopening starts at fit-to-screen (reset).
      lb.open({ src: 'https://example.test/zoom2.png', alt: 'fresh' });
      expect(lightbox.classList.contains('is-zoomed')).toBe(false);
      expect(lightboxImg.style.transform).toBe('');

      // Dragging while zoomed moves the image and releasing does not accidentally close.
      lightboxImg.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, clientX: 400, clientY: 300 }));
      expect(lightboxImg.style.transform).toContain('scale(2.5)');
      const beforeDrag = lightboxImg.style.transform;
      lightboxImg.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, clientX: 400, clientY: 300 }));
      window.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 480, clientY: 340 }));
      window.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, clientX: 480, clientY: 340 }));
      expect(lightboxImg.style.transform).not.toBe(beforeDrag);
      lightbox.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 480, clientY: 340 }));
      expect(lb.isOpen()).toBe(true);

      // Close button closes even when zoomed and immediately after a drag.
      closeBtn.click();
      expect(lb.isOpen()).toBe(false);

      // Reopen for unzoomed single-click close check.
      lb.open({ src: 'https://example.test/zoom3.png', alt: 'fresh3' });
      // Single click on unzoomed image closes after the double-click window.
      lightboxImg.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 400, clientY: 300 }));
      expect(lb.isOpen()).toBe(true);
      vi.advanceTimersByTime(350);
      expect(lb.isOpen()).toBe(false);

      lb.dispose();
      lightbox.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders markdown documents and mounts CodeMirror editor for text files with fallback', async () => {
    const reader = document.createElement('div');
    reader.hidden = true;
    const readerName = document.createElement('span');
    const readerGet = document.createElement('a');
    const readerBody = document.createElement('div');
    const readerClose = document.createElement('button');
    const codeBlocks = vi.fn();
    const destroy = vi.fn();
    const editorFn = vi.fn(() => ({
      getDoc: () => '',
      setDoc: () => {},
      focus: () => {},
      destroy,
    }));

    const fetchFn = vi.fn(
      async () =>
        ({
          ok: true,
          status: 200,
          json: async () => ({
            name: 'demo.ts',
            text: 'const x = 1;',
            html: '<pre>const x = 1;</pre>',
            shown: 1024,
            size: 2048,
          }),
        }) as Response,
    );

    const ctrl = createReader({
      reader,
      readerName,
      readerGet,
      readerBody,
      readerClose,
      codeView: async () => ({ editor: editorFn }) as unknown as CodeViewApi,
      codeBlocks,
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const link = document.createElement('a');
    link.textContent = 'demo.ts';
    link.setAttribute('href', 'files/demo.ts');
    link.setAttribute('data-view', 'api/read/1');

    ctrl.open(link);
    expect(ctrl.isOpen()).toBe(true);
    expect(readerName.textContent).toBe('demo.ts');
    expect(readerGet.getAttribute('href')).toBe('files/demo.ts');

    await vi.waitFor(() => {
      expect(editorFn).toHaveBeenCalledTimes(1);
    });
    expect(readerBody.classList.contains('cv')).toBe(true);
    expect(readerBody.querySelector('.reader-note')).not.toBeNull();

    readerClose.click();
    expect(ctrl.isOpen()).toBe(false);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(readerBody.textContent).toBe('');
    ctrl.dispose();
  });
});
