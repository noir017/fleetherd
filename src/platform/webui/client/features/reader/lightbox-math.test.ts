import { describe, expect, it } from 'vitest';

import {
  clampDragPan,
  clampPan,
  computeMaxScale,
  DOUBLE_TAP_SCALE,
  IDENTITY_TRANSFORM,
  pinchTransform,
  stepZoom,
  toggleDoubleTapZoom,
  wheelZoomScale,
  zoomAtPoint,
} from './lightbox-math.js';

describe('lightbox-math', () => {
  const center = { x: 400, y: 300 };
  const viewport = { width: 800, height: 600 };
  const base = { width: 400, height: 300 };

  it('keeps the focal point stationary when zooming around an arbitrary point', () => {
    const focal = { x: 520, y: 210 };
    const start = { scale: 1.5, tx: 30, ty: -20 };
    const imageU = (focal.x - center.x - start.tx) / start.scale;
    const imageV = (focal.y - center.y - start.ty) / start.scale;

    const next = zoomAtPoint(start, 3.2, focal, center, 8);
    const screenX = center.x + next.tx + next.scale * imageU;
    const screenY = center.y + next.ty + next.scale * imageV;

    expect(next.scale).toBe(3.2);
    expect(screenX).toBeCloseTo(focal.x, 6);
    expect(screenY).toBeCloseTo(focal.y, 6);
  });

  it('enforces minimum fit-to-screen scale and maximum of 8x or 2x natural pixels', () => {
    expect(computeMaxScale({ width: 300, height: 200 }, { width: 300, height: 200 })).toBe(8);
    expect(computeMaxScale({ width: 350, height: 200 }, { width: 3500, height: 2000 })).toBe(20);
    expect(computeMaxScale({ width: 0, height: 0 }, { width: 1000, height: 1000 })).toBe(8);

    const belowMin = zoomAtPoint({ scale: 2, tx: 50, ty: -40 }, 0.4, { x: 450, y: 300 }, center, 8);
    expect(belowMin).toEqual(IDENTITY_TRANSFORM);

    const aboveMax = zoomAtPoint(IDENTITY_TRANSFORM, 25, { x: 450, y: 300 }, center, 12);
    expect(aboveMax.scale).toBe(12);
  });

  it('clamps pan to image edges and rebounds after overscroll drag without letting image leave screen', () => {
    // At 3x, 400x300 becomes 1200x900 inside 800x600 viewport -> max pan is (200, 150).
    const dragged = clampDragPan({ scale: 3, tx: 5000, ty: -5000 }, base, viewport);
    expect(dragged.tx).toBeGreaterThan(200);
    // Image left edge = center.x + tx - (1200 / 2) must remain <= viewport.width - 48
    expect(center.x + dragged.tx - 600).toBeLessThanOrEqual(viewport.width - 48);
    // Image bottom edge = center.y + ty + (900 / 2) must remain >= 48
    expect(center.y + dragged.ty + 450).toBeGreaterThanOrEqual(48);

    const rebounded = clampPan(dragged, base, viewport);
    expect(rebounded).toEqual({ scale: 3, tx: 200, ty: -150 });

    // When scaled image is smaller than viewport, pan clamps to 0.
    const small = clampPan({ scale: 1.5, tx: 90, ty: -90 }, base, viewport);
    expect(small).toEqual({ scale: 1.5, tx: 0, ty: 0 });
  });

  it('supports pinch zoom around midpoint with simultaneous pan', () => {
    const startMid = { x: 460, y: 340 };
    const curMid = { x: 480, y: 350 };
    const next = pinchTransform(IDENTITY_TRANSFORM, startMid, curMid, 2, center, 8);
    // The image point that started under startMid should now be under curMid.
    const imageU = startMid.x - center.x;
    const imageV = startMid.y - center.y;
    expect(center.x + next.tx + next.scale * imageU).toBeCloseTo(curMid.x, 6);
    expect(center.y + next.ty + next.scale * imageV).toBeCloseTo(curMid.y, 6);
  });

  it('toggles double-tap between fit-to-screen and 2.5x centered at tap point', () => {
    const focal = { x: 450, y: 320 };
    const zoomed = toggleDoubleTapZoom(IDENTITY_TRANSFORM, focal, center, base, viewport, 8);
    expect(zoomed.scale).toBe(DOUBLE_TAP_SCALE);
    const reset = toggleDoubleTapZoom(zoomed, focal, center, base, viewport, 8);
    expect(reset).toEqual(IDENTITY_TRANSFORM);
  });

  it('computes wheel and keyboard step zooms within bounds', () => {
    const inScale = wheelZoomScale(1, -120, 0, 8);
    expect(inScale).toBeGreaterThan(1);
    expect(wheelZoomScale(inScale, 120, 0, 8)).toBeCloseTo(1, 5);
    expect(wheelZoomScale(1, 500, 0, 8)).toBe(1);

    const stepped = stepZoom(IDENTITY_TRANSFORM, 1.25, center, base, viewport, 8);
    expect(stepped.scale).toBe(1.25);
    const back = stepZoom(stepped, 1 / 1.25, center, base, viewport, 8);
    expect(back).toEqual(IDENTITY_TRANSFORM);
  });
});
