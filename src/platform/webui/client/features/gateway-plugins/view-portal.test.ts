// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { OverlayManager } from '../../services/overlays.js';
import { PluginViewPortalLayer } from './view-portal.js';

function stubRect(el: HTMLElement, rect: { left: number; top: number; width: number; height: number }): void {
  el.getBoundingClientRect = () =>
    ({
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      x: rect.left,
      y: rect.top,
      toJSON: () => rect,
    }) as DOMRect;
}

describe('PluginViewPortalLayer (R02)', () => {
  it('keeps the same iframe DOM node mounted across slot moves and parks with visibility:hidden + inert (never display:none)', () => {
    const layer = new PluginViewPortalLayer(document, window);
    const iframe = document.createElement('iframe');
    const slotA = document.createElement('div');
    const slotB = document.createElement('div');
    document.body.append(slotA, slotB);
    stubRect(slotA, { left: 100, top: 50, width: 400, height: 300 });
    stubRect(slotB, { left: 0, top: 0, width: 800, height: 600 });

    const entry = layer.attach(slotA, iframe);
    const parentAfterMount = iframe.parentElement;
    expect(parentAfterMount).not.toBeNull();
    expect(parentAfterMount!.classList.contains('is-parked')).toBe(false);
    expect(parentAfterMount!.style.left).toBe('100px');
    expect(parentAfterMount!.style.width).toBe('400px');

    // Rebind to another slot (e.g. split move or fullscreen) — iframe node is never reparented
    entry.setSlot(slotB);
    expect(iframe.parentElement).toBe(parentAfterMount);
    expect(parentAfterMount!.style.left).toBe('0px');
    expect(parentAfterMount!.style.width).toBe('800px');

    // Park off-screen — visibility:hidden via .is-parked + inert, never display:none
    entry.setVisible(false);
    expect(parentAfterMount!.classList.contains('is-parked')).toBe(true);
    expect(parentAfterMount!.hasAttribute('inert')).toBe(true);
    expect(parentAfterMount!.style.display).not.toBe('none');
    expect(iframe.style.display).not.toBe('none');
    expect(iframe.parentElement).toBe(parentAfterMount);

    // Unpark back into slotA — same iframe node still alive
    entry.setSlot(slotA);
    entry.setVisible(true);
    expect(parentAfterMount!.classList.contains('is-parked')).toBe(false);
    expect(parentAfterMount!.hasAttribute('inert')).toBe(false);
    expect(iframe.parentElement).toBe(parentAfterMount);

    entry.dispose();
    layer.dispose();
    slotA.remove();
    slotB.remove();
  });

  it('toggles pointer-events passthru when overlays open or sash drag starts', () => {
    const overlays = new OverlayManager();
    const layer = new PluginViewPortalLayer(document, window);
    layer.bindOverlays(overlays);

    const iframe = document.createElement('iframe');
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    stubRect(slot, { left: 10, top: 10, width: 300, height: 200 });
    const entry = layer.attach(slot, iframe);

    const portalRoot = layer.element;
    expect(portalRoot.classList.contains('is-passthru')).toBe(false);

    // Overlay open enables passthru
    const ov = overlays.push({ close: vi.fn() });
    expect(portalRoot.classList.contains('is-passthru')).toBe(true);
    ov.dispose();
    expect(portalRoot.classList.contains('is-passthru')).toBe(false);

    // Sash pointerdown enables passthru until pointerup
    const sash = document.createElement('div');
    sash.className = 'wb-sash';
    document.body.appendChild(sash);
    sash.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(portalRoot.classList.contains('is-passthru')).toBe(true);
    window.dispatchEvent(new Event('pointerup'));
    expect(portalRoot.classList.contains('is-passthru')).toBe(false);

    entry.dispose();
    layer.dispose();
    sash.remove();
    slot.remove();
    overlays.dispose();
  });

  it('re-syncs and unparks when the same slot is detached and reconnected (topic switch restore)', () => {
    const layer = new PluginViewPortalLayer(document, window);
    const iframe = document.createElement('iframe');
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    stubRect(slot, { left: 798, top: 38, width: 482, height: 736 });

    const entry = layer.attach(slot, iframe);
    const itemEl = iframe.parentElement!;
    expect(itemEl.classList.contains('is-parked')).toBe(false);

    // Detach slot (simulating topic park) and mark invisible
    entry.setVisible(false);
    slot.remove();
    expect(itemEl.classList.contains('is-parked')).toBe(true);

    // Re-set visible before slot is reconnected (dock.openEditor runs init before DOM attach)
    entry.setSlot(slot);
    entry.setVisible(true);
    expect(itemEl.classList.contains('is-parked')).toBe(true);

    // Now slot is reconnected and re-synced via setSlot/sync — must unpark onto its rect
    document.body.appendChild(slot);
    entry.setSlot(slot);
    expect(itemEl.classList.contains('is-parked')).toBe(false);
    expect(itemEl.style.left).toBe('798px');
    expect(itemEl.style.width).toBe('482px');

    entry.dispose();
    layer.dispose();
    slot.remove();
  });
});
