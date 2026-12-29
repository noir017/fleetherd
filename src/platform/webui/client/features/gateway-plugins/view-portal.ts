import { addDisposableListener } from '../../base/dom.js';
import { type Disposable, DisposableStore, toDisposable } from '../../base/lifecycle.js';
import type { OverlayManager } from '../../services/overlays.js';

export interface PortalAttachment extends Disposable {
  setSlot(slot: HTMLElement): void;
  setVisible(visible: boolean): void;
  setMobileFullscreen(active: boolean): void;
  sync(): void;
}

interface ManagedPortalItem {
  readonly itemEl: HTMLElement;
  readonly iframe: HTMLIFrameElement;
  slot: HTMLElement;
  visible: boolean;
  mobileFullscreen: boolean;
  lastWidth: number;
  lastHeight: number;
  resizeObserver: ResizeObserver | null;
}

const PORTAL_BY_DOC = new WeakMap<Document, PluginViewPortalLayer>();

const BLOCKING_OVERLAY_SELECTOR =
  '.fh-menu:not([hidden]), .fh-dialog:not([hidden]), .fh-sheet:not([hidden]), #row-menu:not([hidden]), #model-pop:not([hidden]), .wb-menu:not([hidden]), .wb-lightbox:not([hidden])';

export class PluginViewPortalLayer implements Disposable {
  readonly element: HTMLElement;
  private readonly _doc: Document;
  private readonly _win: Window;
  private readonly _items = new Set<ManagedPortalItem>();
  private readonly _disposables = new DisposableStore();
  private _overlays: OverlayManager | null = null;
  private _overlaySub: Disposable | null = null;
  private _sashDragging = false;
  private _rafId: number | null = null;
  private _disposed = false;

  constructor(doc: Document, win: Window) {
    this._doc = doc;
    this._win = win;
    this.element = doc.createElement('div');
    this.element.className = 'fh-gwp-view-portal-layer';
    this.element.dataset.gwpViewPortalLayer = 'true';
    this._mountLayer();
    this._wireGlobalListeners();
  }

  bindOverlays(overlays: OverlayManager | undefined): void {
    if (!overlays || this._overlays === overlays || this._disposed) return;
    this._overlaySub?.dispose();
    this._overlays = overlays;
    this._overlaySub = overlays.onDidChange(() => this._syncPassthru());
    this._syncPassthru();
  }

  attach(
    slot: HTMLElement,
    iframe: HTMLIFrameElement,
    opts?: { readonly visible?: boolean; readonly mobileFullscreen?: boolean },
  ): PortalAttachment {
    if (this._disposed) {
      throw new Error('PluginViewPortalLayer is disposed');
    }
    this._mountLayer();
    const itemEl = this._doc.createElement('div');
    itemEl.className = 'fh-gwp-view-portal-item is-parked';
    itemEl.appendChild(iframe);
    this.element.appendChild(itemEl);

    const managed: ManagedPortalItem = {
      itemEl,
      iframe,
      slot,
      visible: opts?.visible ?? true,
      mobileFullscreen: opts?.mobileFullscreen ?? false,
      lastWidth: 0,
      lastHeight: 0,
      resizeObserver: null,
    };
    this._observeSlot(managed);
    this._items.add(managed);
    this._syncItem(managed);
    this._syncLayerState();

    let disposed = false;
    return {
      setSlot: (nextSlot: HTMLElement) => {
        if (disposed || managed.slot === nextSlot) return;
        managed.resizeObserver?.disconnect();
        managed.resizeObserver = null;
        managed.slot = nextSlot;
        this._observeSlot(managed);
        this._syncItem(managed);
      },
      setVisible: (visible: boolean) => {
        if (disposed || managed.visible === visible) return;
        managed.visible = visible;
        this._syncItem(managed);
        this._syncLayerState();
      },
      setMobileFullscreen: (active: boolean) => {
        if (disposed || managed.mobileFullscreen === active) return;
        managed.mobileFullscreen = active;
        this._syncItem(managed);
        this._syncLayerState();
      },
      sync: () => {
        if (disposed) return;
        this._syncItem(managed);
        this._syncPassthru();
      },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        managed.resizeObserver?.disconnect();
        managed.resizeObserver = null;
        this._items.delete(managed);
        iframe.remove();
        itemEl.remove();
        this._syncLayerState();
      },
    };
  }

  scheduleSync(): void {
    if (this._disposed) return;
    if (typeof this._win.requestAnimationFrame !== 'function') {
      this.syncAll();
      return;
    }
    if (this._rafId !== null) return;
    this._rafId = this._win.requestAnimationFrame(() => {
      this._rafId = null;
      this.syncAll();
    });
  }

  syncAll(): void {
    if (this._disposed) return;
    this._mountLayer();
    for (const item of this._items) {
      this._syncItem(item);
    }
    this._syncLayerState();
    this._syncPassthru();
  }

  isPassthru(): boolean {
    return this.element.classList.contains('is-passthru');
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    if (this._rafId !== null && typeof this._win.cancelAnimationFrame === 'function') {
      this._win.cancelAnimationFrame(this._rafId);
      this._rafId = null;
    }
    this._overlaySub?.dispose();
    this._overlaySub = null;
    for (const item of [...this._items]) {
      item.resizeObserver?.disconnect();
      item.iframe.remove();
      item.itemEl.remove();
    }
    this._items.clear();
    this._disposables.dispose();
    this.element.remove();
    if (PORTAL_BY_DOC.get(this._doc) === this) {
      PORTAL_BY_DOC.delete(this._doc);
    }
  }

  private _mountLayer(): void {
    if (this.element.isConnected) return;
    const host = this._doc.getElementById('workbench-root') ?? this._doc.body;
    if (host) host.appendChild(this.element);
  }

  private _observeSlot(managed: ManagedPortalItem): void {
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => this.scheduleSync());
    ro.observe(managed.slot);
    managed.resizeObserver = ro;
  }

  private _wireGlobalListeners(): void {
    this._disposables.add(addDisposableListener(this._win, 'resize', () => this.scheduleSync()));
    this._disposables.add(
      addDisposableListener(this._win, 'scroll', () => this.scheduleSync(), { capture: true, passive: true }),
    );
    this._disposables.add(
      addDisposableListener(
        this._doc,
        'pointerdown',
        (ev) => {
          const target = ev.target;
          if (target instanceof Element && target.closest('.wb-sash, .wb-tab')) {
            this._sashDragging = true;
            this._syncPassthru();
          }
        },
        { capture: true },
      ),
    );
    const endDrag = (): void => {
      if (!this._sashDragging) return;
      this._sashDragging = false;
      this._syncPassthru();
      this.scheduleSync();
    };
    this._disposables.add(addDisposableListener(this._win, 'pointerup', endDrag, { capture: true }));
    this._disposables.add(addDisposableListener(this._win, 'pointercancel', endDrag, { capture: true }));
    if (typeof MutationObserver !== 'undefined' && this._doc.body) {
      const mo = new MutationObserver(() => this._syncPassthru());
      mo.observe(this._doc.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'hidden'],
      });
      this._disposables.add(toDisposable(() => mo.disconnect()));
    }
  }

  private _syncLayerState(): void {
    let anyMobileFullscreen = false;
    for (const item of this._items) {
      if (item.visible && item.mobileFullscreen) {
        anyMobileFullscreen = true;
        break;
      }
    }
    this.element.classList.toggle('is-mobile-fullscreen', anyMobileFullscreen);
  }

  private _syncPassthru(): void {
    if (this._disposed) return;
    const hasOverlay =
      this._sashDragging ||
      (this._overlays !== null && this._overlays.size > 0) ||
      Boolean(this._doc.querySelector('.is-resizing, .wb-is-dragging')) ||
      Boolean(this._doc.querySelector(BLOCKING_OVERLAY_SELECTOR));
    this.element.classList.toggle('is-passthru', hasOverlay);
  }

  private _syncItem(managed: ManagedPortalItem): void {
    const { itemEl, slot, visible } = managed;
    itemEl.classList.toggle('is-mobile-fullscreen', managed.mobileFullscreen);
    if (!visible || !slot.isConnected) {
      this._parkItem(managed);
      return;
    }
    const rect = slot.getBoundingClientRect();
    const width = Math.round(rect.width);
    const height = Math.round(rect.height);
    if (width <= 0 || height <= 0) {
      this._parkItem(managed);
      return;
    }
    managed.lastWidth = width;
    managed.lastHeight = height;
    itemEl.classList.remove('is-parked');
    itemEl.inert = false;
    itemEl.removeAttribute('inert');
    itemEl.style.left = `${Math.round(rect.left)}px`;
    itemEl.style.top = `${Math.round(rect.top)}px`;
    itemEl.style.width = `${width}px`;
    itemEl.style.height = `${height}px`;
  }

  private _parkItem(managed: ManagedPortalItem): void {
    const { itemEl } = managed;
    itemEl.classList.add('is-parked');
    itemEl.inert = true;
    itemEl.setAttribute('inert', '');
    // Keep last non-zero box size while parked off-screen (never display:none) so browsers keep the iframe alive.
    if (managed.lastWidth > 0 && managed.lastHeight > 0) {
      itemEl.style.width = `${managed.lastWidth}px`;
      itemEl.style.height = `${managed.lastHeight}px`;
    }
    itemEl.style.left = '';
    itemEl.style.top = '';
  }
}

export function getPluginViewPortalLayer(doc: Document, win: Window, overlays?: OverlayManager): PluginViewPortalLayer {
  let layer = PORTAL_BY_DOC.get(doc);
  if (!layer) {
    layer = new PluginViewPortalLayer(doc, win);
    PORTAL_BY_DOC.set(doc, layer);
  }
  if (overlays) layer.bindOverlays(overlays);
  return layer;
}
