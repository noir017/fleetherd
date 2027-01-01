import { describe, expect, it, vi } from 'vitest';
import { createActivityService, type HumanActivityKind } from './activity.js';

describe('ActivityService', () => {
  it('throttles real user interaction signals and ignores visibilitychange', () => {
    let now = 1_000;
    const sent: HumanActivityKind[] = [];
    const postActivity = vi.fn(async (kind: HumanActivityKind) => {
      sent.push(kind);
      return { ok: true };
    });
    const svc = createActivityService({
      postActivity,
      throttleMs: 10_000,
      now: () => now,
    });
    const doc = new EventTarget();
    const win = new EventTarget();
    svc.attachWindowEvents(doc, win);

    // visibilitychange must NEVER trigger human activity
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(sent).toEqual([]);

    // First real pointer interaction sends immediately
    doc.dispatchEvent(new Event('pointerdown'));
    expect(sent).toEqual(['pointer']);

    // Rapid follow-up within throttle window is suppressed
    now += 3_000;
    doc.dispatchEvent(new Event('keydown'));
    win.dispatchEvent(new Event('scroll'));
    expect(sent).toEqual(['pointer']);

    // After throttle window passes, next real interaction sends
    now += 7_000;
    doc.dispatchEvent(new Event('keydown'));
    expect(sent).toEqual(['pointer', 'keyboard']);

    svc.dispose();
    now += 20_000;
    doc.dispatchEvent(new Event('pointerdown'));
    expect(sent).toEqual(['pointer', 'keyboard']);
  });
});
