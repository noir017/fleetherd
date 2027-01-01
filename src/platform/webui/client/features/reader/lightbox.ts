import { addDisposableListener } from '../../base/dom.js';
import { type Disposable, DisposableStore } from '../../base/lifecycle.js';
import {
  clampDragPan,
  clampPan,
  computeMaxScale,
  formatTransform,
  IDENTITY_TRANSFORM,
  isZoomed,
  KEY_ZOOM_STEP,
  pinchTransform,
  type Point,
  type Size,
  stepZoom,
  toggleDoubleTapZoom,
  touchDistance,
  touchMidpoint,
  type TransformState,
  wheelZoomScale,
  zoomAtPoint,
} from './lightbox-math.js';

export interface LightboxDeps {
  readonly lightbox: HTMLElement;
  readonly lightboxImg: HTMLImageElement;
  readonly onClose?: () => void;
  readonly win?: Window;
  readonly doc?: Document;
}

export interface LightboxController extends Disposable {
  open(img: Pick<HTMLImageElement, 'src' | 'alt'>): void;
  close(): void;
  isOpen(): boolean;
}

const DOUBLE_TAP_MS = 280;
const DOUBLE_TAP_DIST_PX = 36;
const DRAG_THRESHOLD_PX = 5;
const TOUCH_TAP_SLOP_PX = 10;
const SUPPRESS_CLICK_MS = 400;

interface LightboxGeometry {
  readonly viewport: Size;
  readonly center: Point;
  readonly base: Size;
  readonly maxScale: number;
}

interface TapRecord {
  readonly x: number;
  readonly y: number;
  readonly time: number;
}

interface LightboxRuntime {
  readonly lightbox: HTMLElement;
  readonly img: HTMLImageElement;
  readonly win: Window;
  readonly doc: Document;
  state: TransformState;
  lastTap: TapRecord | null;
  lastDoubleTapTime: number;
  suppressClickUntil: number;
  pendingCloseTimer: ReturnType<typeof setTimeout> | null;
  isOpen: () => boolean;
  close: () => void;
  apply: (next: TransformState, animate: boolean) => void;
  settleBounds: () => void;
  geometry: () => LightboxGeometry;
  clearPendingClose: () => void;
  handleTap: (target: EventTarget | null, pt: Point) => void;
}

function isCloseButtonTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('.wb-lightbox-close') !== null;
}

function measureGeometry(
  lightbox: HTMLElement,
  img: HTMLImageElement,
  scale: number,
  win: Window,
): LightboxGeometry {
  const rect = lightbox.getBoundingClientRect();
  const width = rect.width > 0 ? rect.width : lightbox.clientWidth || win.innerWidth || 800;
  const height = rect.height > 0 ? rect.height : lightbox.clientHeight || win.innerHeight || 600;
  const left = rect.width > 0 ? rect.left : 0;
  const top = rect.height > 0 ? rect.top : 0;
  const viewport: Size = { width, height };
  const center: Point = { x: left + width / 2, y: top + height / 2 };

  let base: Size;
  if (img.offsetWidth > 0 && img.offsetHeight > 0) {
    base = { width: img.offsetWidth, height: img.offsetHeight };
  } else {
    const imgRect = img.getBoundingClientRect();
    base =
      imgRect.width > 0 && imgRect.height > 0
        ? { width: imgRect.width / scale, height: imgRect.height / scale }
        : viewport;
  }

  const natural: Size = { width: img.naturalWidth || 0, height: img.naturalHeight || 0 };
  return { viewport, center, base, maxScale: computeMaxScale(base, natural) };
}

function touchPoint(touch: Touch): Point {
  return { x: touch.clientX, y: touch.clientY };
}

function attachMouseGestures(rt: LightboxRuntime, disposables: DisposableStore): void {
  let dragging = false;
  let dragMoved = false;
  let dragStart: Point = { x: 0, y: 0 };
  let dragOrigin: Point = { x: 0, y: 0 };

  disposables.add(
    addDisposableListener(rt.img, 'dragstart', (ev) => {
      ev.preventDefault();
    }),
  );

  disposables.add(
    addDisposableListener(
      rt.lightbox,
      'wheel',
      (ev) => {
        if (!rt.isOpen()) return;
        ev.preventDefault();
        rt.clearPendingClose();
        const g = rt.geometry();
        const nextScale = wheelZoomScale(rt.state.scale, ev.deltaY, ev.deltaMode, g.maxScale);
        const zoomed = zoomAtPoint(rt.state, nextScale, { x: ev.clientX, y: ev.clientY }, g.center, g.maxScale);
        rt.apply(clampPan(zoomed, g.base, g.viewport), false);
      },
      { passive: false },
    ),
  );

  disposables.add(
    addDisposableListener(rt.img, 'mousedown', (ev) => {
      if (!rt.isOpen() || ev.button !== 0 || !isZoomed(rt.state)) return;
      ev.preventDefault();
      dragging = true;
      dragMoved = false;
      dragStart = { x: ev.clientX, y: ev.clientY };
      dragOrigin = { x: rt.state.tx, y: rt.state.ty };
    }),
  );

  disposables.add(
    addDisposableListener(rt.win, 'mousemove', (ev) => {
      if (!dragging) return;
      const dx = ev.clientX - dragStart.x;
      const dy = ev.clientY - dragStart.y;
      if (!dragMoved && Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
        dragMoved = true;
        rt.lightbox.classList.add('is-dragging');
      }
      if (!dragMoved) return;
      const g = rt.geometry();
      rt.apply(clampDragPan({ scale: rt.state.scale, tx: dragOrigin.x + dx, ty: dragOrigin.y + dy }, g.base, g.viewport), false);
    }),
  );

  disposables.add(
    addDisposableListener(rt.win, 'mouseup', () => {
      if (!dragging) return;
      dragging = false;
      rt.lightbox.classList.remove('is-dragging');
      if (dragMoved) {
        rt.suppressClickUntil = Date.now() + SUPPRESS_CLICK_MS;
        rt.settleBounds();
      }
    }),
  );

  disposables.add(
    addDisposableListener(rt.lightbox, 'click', (ev) => {
      if (!rt.isOpen()) return;
      if (isCloseButtonTarget(ev.target)) {
        rt.close();
        return;
      }
      if (Date.now() < rt.suppressClickUntil) return;
      rt.handleTap(ev.target, { x: ev.clientX, y: ev.clientY });
    }),
  );

  disposables.add(
    addDisposableListener(rt.img, 'dblclick', (ev) => {
      if (!rt.isOpen()) return;
      if (Date.now() - rt.lastDoubleTapTime < SUPPRESS_CLICK_MS) return;
      rt.clearPendingClose();
      rt.lastTap = null;
      rt.lastDoubleTapTime = Date.now();
      const g = rt.geometry();
      rt.apply(toggleDoubleTapZoom(rt.state, { x: ev.clientX, y: ev.clientY }, g.center, g.base, g.viewport, g.maxScale), true);
    }),
  );
}

function attachTouchGestures(rt: LightboxRuntime, disposables: DisposableStore): void {
  let mode: 'idle' | 'tap' | 'pan' | 'pinch' = 'idle';
  let moved = false;
  let startPt: Point = { x: 0, y: 0 };
  let startTarget: EventTarget | null = null;
  let panOrigin: Point = { x: 0, y: 0 };
  let pinchStartState: TransformState = IDENTITY_TRANSFORM;
  let pinchStartDist = 1;
  let pinchStartMid: Point = { x: 0, y: 0 };

  const beginPinch = (t0: Touch, t1: Touch): void => {
    const p0 = touchPoint(t0);
    const p1 = touchPoint(t1);
    rt.clearPendingClose();
    mode = 'pinch';
    moved = true;
    pinchStartState = rt.state;
    pinchStartDist = Math.max(1, touchDistance(p0, p1));
    pinchStartMid = touchMidpoint(p0, p1);
  };

  disposables.add(
    addDisposableListener(
      rt.lightbox,
      'touchstart',
      (ev) => {
        if (!rt.isOpen() || isCloseButtonTarget(ev.target)) return;
        ev.preventDefault();
        if (ev.touches.length >= 2) {
          const t0 = ev.touches[0];
          const t1 = ev.touches[1];
          if (t0 && t1) beginPinch(t0, t1);
          return;
        }
        const t0 = ev.touches[0];
        if (!t0) return;
        startPt = touchPoint(t0);
        startTarget = ev.target;
        panOrigin = { x: rt.state.tx, y: rt.state.ty };
        moved = false;
        mode = isZoomed(rt.state) ? 'pan' : 'tap';
      },
      { passive: false },
    ),
  );

  disposables.add(
    addDisposableListener(
      rt.lightbox,
      'touchmove',
      (ev) => {
        if (!rt.isOpen() || mode === 'idle') return;
        ev.preventDefault();
        if (mode === 'pinch' && ev.touches.length >= 2) {
          const t0 = ev.touches[0];
          const t1 = ev.touches[1];
          if (!t0 || !t1) return;
          const p0 = touchPoint(t0);
          const p1 = touchPoint(t1);
          const g = rt.geometry();
          const ratio = touchDistance(p0, p1) / pinchStartDist;
          const next = pinchTransform(pinchStartState, pinchStartMid, touchMidpoint(p0, p1), ratio, g.center, g.maxScale);
          rt.apply(clampDragPan(next, g.base, g.viewport), false);
          return;
        }
        const t0 = ev.touches[0];
        if (!t0) return;
        const dx = t0.clientX - startPt.x;
        const dy = t0.clientY - startPt.y;
        const slop = mode === 'pan' ? DRAG_THRESHOLD_PX : TOUCH_TAP_SLOP_PX;
        if (!moved && Math.hypot(dx, dy) > slop) moved = true;
        if (mode === 'pan' && moved) {
          const g = rt.geometry();
          rt.apply(clampDragPan({ scale: rt.state.scale, tx: panOrigin.x + dx, ty: panOrigin.y + dy }, g.base, g.viewport), false);
        }
      },
      { passive: false },
    ),
  );

  const onTouchFinish = (ev: TouchEvent): void => {
    if (!rt.isOpen() || mode === 'idle') return;
    if (!isCloseButtonTarget(ev.target)) ev.preventDefault();
    rt.suppressClickUntil = Date.now() + SUPPRESS_CLICK_MS;

    if (ev.touches.length === 1 && mode === 'pinch') {
      const remaining = ev.touches[0];
      if (remaining) {
        startPt = touchPoint(remaining);
        panOrigin = { x: rt.state.tx, y: rt.state.ty };
        mode = isZoomed(rt.state) ? 'pan' : 'idle';
        moved = true;
      }
      return;
    }
    if (ev.touches.length > 0) return;

    const wasGesture = mode === 'pinch' || moved;
    mode = 'idle';
    if (wasGesture) {
      rt.settleBounds();
      return;
    }
    rt.handleTap(startTarget, startPt);
  };

  disposables.add(addDisposableListener(rt.lightbox, 'touchend', onTouchFinish, { passive: false }));
  disposables.add(addDisposableListener(rt.lightbox, 'touchcancel', onTouchFinish, { passive: false }));

  // Prevent Safari's non-standard gesture events from zooming the background page.
  const preventGesture = (ev: Event): void => {
    if (rt.isOpen()) ev.preventDefault();
  };
  disposables.add(addDisposableListener(rt.lightbox, 'gesturestart', preventGesture, { passive: false }));
  disposables.add(addDisposableListener(rt.lightbox, 'gesturechange', preventGesture, { passive: false }));
}

function attachKeyboardAndResize(rt: LightboxRuntime, disposables: DisposableStore): void {
  disposables.add(
    addDisposableListener(rt.doc, 'keydown', (ev) => {
      if (!rt.isOpen() || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      if (ev.key === '+' || ev.key === '=') {
        ev.preventDefault();
        const g = rt.geometry();
        rt.apply(stepZoom(rt.state, KEY_ZOOM_STEP, g.center, g.base, g.viewport, g.maxScale), true);
      } else if (ev.key === '-' || ev.key === '_') {
        ev.preventDefault();
        const g = rt.geometry();
        rt.apply(stepZoom(rt.state, 1 / KEY_ZOOM_STEP, g.center, g.base, g.viewport, g.maxScale), true);
      } else if (ev.key === '0') {
        ev.preventDefault();
        rt.apply(IDENTITY_TRANSFORM, true);
      }
    }),
  );

  disposables.add(
    addDisposableListener(rt.win, 'resize', () => {
      if (!rt.isOpen() || !isZoomed(rt.state)) return;
      const g = rt.geometry();
      rt.apply(clampPan(rt.state, g.base, g.viewport), false);
    }),
  );
}

export function createLightbox(deps: LightboxDeps): LightboxController {
  const disposables = new DisposableStore();
  const doc = deps.doc ?? deps.lightbox.ownerDocument ?? document;
  const win = deps.win ?? doc.defaultView ?? window;

  const rt: LightboxRuntime = {
    lightbox: deps.lightbox,
    img: deps.lightboxImg,
    win,
    doc,
    state: IDENTITY_TRANSFORM,
    lastTap: null,
    lastDoubleTapTime: 0,
    suppressClickUntil: 0,
    pendingCloseTimer: null,
    isOpen: () => !deps.lightbox.hidden,
    clearPendingClose: () => {
      if (rt.pendingCloseTimer !== null) {
        clearTimeout(rt.pendingCloseTimer);
        rt.pendingCloseTimer = null;
      }
    },
    apply: (next: TransformState, animate: boolean) => {
      const normalized = !isZoomed(next) && Math.abs(next.tx) < 0.5 && Math.abs(next.ty) < 0.5 ? IDENTITY_TRANSFORM : next;
      rt.state = normalized;
      deps.lightbox.classList.toggle('is-animating', animate);
      deps.lightbox.classList.toggle('is-zoomed', isZoomed(normalized));
      deps.lightboxImg.style.transform = formatTransform(normalized);
    },
    settleBounds: () => {
      const g = rt.geometry();
      const clamped = clampPan(rt.state, g.base, g.viewport);
      const changed =
        Math.abs(clamped.scale - rt.state.scale) > 0.001 ||
        Math.abs(clamped.tx - rt.state.tx) > 0.5 ||
        Math.abs(clamped.ty - rt.state.ty) > 0.5;
      rt.apply(clamped, changed);
    },
    geometry: () => measureGeometry(deps.lightbox, deps.lightboxImg, rt.state.scale, win),
    close: () => {
      rt.clearPendingClose();
      rt.lastTap = null;
      if (deps.lightbox.hidden) return;
      deps.lightbox.hidden = true;
      deps.lightbox.classList.remove('is-zoomed', 'is-dragging', 'is-animating');
      rt.state = IDENTITY_TRANSFORM;
      deps.lightboxImg.style.transform = '';
      deps.lightboxImg.removeAttribute('src');
      deps.onClose?.();
    },
    handleTap: (target: EventTarget | null, pt: Point) => {
      if (target !== deps.lightboxImg) {
        rt.close();
        return;
      }
      const now = Date.now();
      const prev = rt.lastTap;
      if (prev && now - prev.time <= DOUBLE_TAP_MS && Math.hypot(pt.x - prev.x, pt.y - prev.y) <= DOUBLE_TAP_DIST_PX) {
        rt.clearPendingClose();
        rt.lastTap = null;
        rt.lastDoubleTapTime = now;
        const g = rt.geometry();
        rt.apply(toggleDoubleTapZoom(rt.state, pt, g.center, g.base, g.viewport, g.maxScale), true);
        return;
      }
      rt.lastTap = { x: pt.x, y: pt.y, time: now };
      if (!isZoomed(rt.state)) {
        rt.clearPendingClose();
        rt.pendingCloseTimer = setTimeout(() => {
          rt.pendingCloseTimer = null;
          rt.lastTap = null;
          rt.close();
        }, DOUBLE_TAP_MS);
      }
    },
  };

  const open = (img: Pick<HTMLImageElement, 'src' | 'alt'>): void => {
    rt.clearPendingClose();
    rt.lastTap = null;
    rt.suppressClickUntil = 0;
    deps.lightbox.classList.remove('is-zoomed', 'is-dragging', 'is-animating');
    rt.state = IDENTITY_TRANSFORM;
    deps.lightboxImg.style.transform = '';
    deps.lightboxImg.src = img.src;
    deps.lightboxImg.alt = img.alt;
    deps.lightbox.hidden = false;
  };

  attachMouseGestures(rt, disposables);
  attachTouchGestures(rt, disposables);
  attachKeyboardAndResize(rt, disposables);

  return {
    open,
    close: rt.close,
    isOpen: rt.isOpen,
    dispose: () => {
      rt.clearPendingClose();
      disposables.dispose();
    },
  };
}
