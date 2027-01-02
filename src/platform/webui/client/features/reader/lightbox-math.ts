export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Size {
  readonly width: number;
  readonly height: number;
}

export interface TransformState {
  readonly scale: number;
  readonly tx: number;
  readonly ty: number;
}

export const MIN_SCALE = 1;
export const DEFAULT_MAX_SCALE = 8;
export const NATURAL_SCALE_MULTIPLIER = 2;
export const DOUBLE_TAP_SCALE = 2.5;
export const KEY_ZOOM_STEP = 1.25;
export const ZOOMED_EPSILON = 1.001;

export const IDENTITY_TRANSFORM: TransformState = { scale: 1, tx: 0, ty: 0 };

const WHEEL_LINE_PX = 16;
const WHEEL_PAGE_PX = 400;
const WHEEL_ZOOM_RATE = 0.0025;
const DRAG_RESISTANCE = 0.35;
const MIN_VISIBLE_PX = 48;

export function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function isZoomed(state: TransformState): boolean {
  return state.scale > ZOOMED_EPSILON;
}

export function computeMaxScale(
  base: Size,
  natural: Size,
  floor = DEFAULT_MAX_SCALE,
  naturalMultiplier = NATURAL_SCALE_MULTIPLIER,
): number {
  let fromNatural = 0;
  if (base.width > 0 && natural.width > 0) {
    fromNatural = Math.max(fromNatural, (natural.width / base.width) * naturalMultiplier);
  }
  if (base.height > 0 && natural.height > 0) {
    fromNatural = Math.max(fromNatural, (natural.height / base.height) * naturalMultiplier);
  }
  return Math.max(floor, fromNatural);
}

/**
 * Scales the image around `focal` so the image pixel under `focal` stays at the same screen
 * coordinates. `center` is the unscaled image's center in the same coordinate space as `focal`.
 */
export function zoomAtPoint(
  state: TransformState,
  targetScale: number,
  focal: Point,
  center: Point,
  maxScale: number,
): TransformState {
  const nextScale = clamp(targetScale, MIN_SCALE, Math.max(MIN_SCALE, maxScale));
  if (nextScale <= MIN_SCALE) return IDENTITY_TRANSFORM;
  const ratio = nextScale / state.scale;
  const dx = focal.x - center.x;
  const dy = focal.y - center.y;
  return {
    scale: nextScale,
    tx: dx - ratio * (dx - state.tx),
    ty: dy - ratio * (dy - state.ty),
  };
}

export function maxPanOffset(base: Size, viewport: Size, scale: number): Point {
  return {
    x: Math.max(0, (base.width * scale - viewport.width) / 2),
    y: Math.max(0, (base.height * scale - viewport.height) / 2),
  };
}

/** Clamps translation into the settled bounds so no empty margin is pulled past the viewport edges. */
export function clampPan(state: TransformState, base: Size, viewport: Size): TransformState {
  if (state.scale <= ZOOMED_EPSILON) return IDENTITY_TRANSFORM;
  const lim = maxPanOffset(base, viewport, state.scale);
  return {
    scale: state.scale,
    tx: clamp(state.tx, -lim.x, lim.x) + 0,
    ty: clamp(state.ty, -lim.y, lim.y) + 0,
  };
}

function rubberBandAxis(value: number, limit: number, scaledSize: number, viewSize: number): number {
  const keepVisible = Math.min(MIN_VISIBLE_PX, scaledSize / 2, viewSize / 2);
  const hardLimit = Math.max(limit, (scaledSize + viewSize) / 2 - keepVisible);
  if (Math.abs(value) <= limit) return value;
  const sign = value < 0 ? -1 : 1;
  const damped = limit + (Math.abs(value) - limit) * DRAG_RESISTANCE;
  return sign * Math.min(damped, hardLimit);
}

/**
 * Applies soft resistance past the settled bounds during active dragging while guaranteeing the
 * image can never be dragged completely off-screen.
 */
export function clampDragPan(state: TransformState, base: Size, viewport: Size): TransformState {
  const lim = maxPanOffset(base, viewport, state.scale);
  return {
    scale: state.scale,
    tx: rubberBandAxis(state.tx, lim.x, base.width * state.scale, viewport.width),
    ty: rubberBandAxis(state.ty, lim.y, base.height * state.scale, viewport.height),
  };
}

export function pinchTransform(
  start: TransformState,
  startMid: Point,
  curMid: Point,
  scaleRatio: number,
  center: Point,
  maxScale: number,
): TransformState {
  const safeRatio = Number.isFinite(scaleRatio) && scaleRatio > 0 ? scaleRatio : 1;
  const zoomed = zoomAtPoint(start, start.scale * safeRatio, startMid, center, maxScale);
  return {
    scale: zoomed.scale,
    tx: zoomed.tx + (curMid.x - startMid.x),
    ty: zoomed.ty + (curMid.y - startMid.y),
  };
}

export function wheelZoomScale(
  currentScale: number,
  deltaY: number,
  deltaMode: number,
  maxScale: number,
): number {
  const unit = deltaMode === 1 ? WHEEL_LINE_PX : deltaMode === 2 ? WHEEL_PAGE_PX : 1;
  const pixels = deltaY * unit;
  const factor = Math.exp(-pixels * WHEEL_ZOOM_RATE);
  return clamp(currentScale * factor, MIN_SCALE, Math.max(MIN_SCALE, maxScale));
}

export function toggleDoubleTapZoom(
  state: TransformState,
  focal: Point,
  center: Point,
  base: Size,
  viewport: Size,
  maxScale: number,
): TransformState {
  if (isZoomed(state)) return IDENTITY_TRANSFORM;
  const zoomed = zoomAtPoint(state, Math.min(DOUBLE_TAP_SCALE, maxScale), focal, center, maxScale);
  return clampPan(zoomed, base, viewport);
}

export function stepZoom(
  state: TransformState,
  factor: number,
  center: Point,
  base: Size,
  viewport: Size,
  maxScale: number,
): TransformState {
  const nextScale = clamp(state.scale * factor, MIN_SCALE, Math.max(MIN_SCALE, maxScale));
  if (nextScale <= ZOOMED_EPSILON) return IDENTITY_TRANSFORM;
  const zoomed = zoomAtPoint(state, nextScale, center, center, maxScale);
  return clampPan(zoomed, base, viewport);
}

export function touchDistance(a: Point, b: Point): number {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

export function touchMidpoint(a: Point, b: Point): Point {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

export function formatTransform(state: TransformState): string {
  if (!isZoomed(state) && Math.abs(state.tx) < 0.5 && Math.abs(state.ty) < 0.5) return '';
  const tx = Math.round(state.tx * 100) / 100;
  const ty = Math.round(state.ty * 100) / 100;
  const scale = Math.round(state.scale * 10000) / 10000;
  return `translate3d(${tx}px, ${ty}px, 0) scale(${scale})`;
}
