import { describe, expect, it, vi } from 'vitest';
import { HumanPresenceTracker, isAuthorizedHumanActivity, isHumanActivitySource } from './human-presence.js';

describe('HumanPresenceTracker', () => {
  it('starts unknown and not offline after restart (fail-closed to human approval)', () => {
    let now = 1_700_000_000_000;
    const tracker = new HumanPresenceTracker({ clock: { now: () => now } });

    const snap = tracker.snapshot(30 * 60_000);
    expect(snap).toEqual({
      known: false,
      offline: false,
      serverNow: now,
    });

    // Even hours later with no human activity ever observed, it remains unknown (not confirmed offline).
    now += 4 * 60 * 60_000;
    expect(tracker.snapshot(30 * 60_000).offline).toBe(false);
    expect(tracker.snapshot(30 * 60_000).known).toBe(false);
  });

  it('merges multi-device WebUI and IM real activity and enters offline only after threshold', () => {
    let now = 1_700_000_000_000;
    const tracker = new HumanPresenceTracker({ clock: { now: () => now } });
    const events: Array<{ source: string; platform?: string; at: number }> = [];
    tracker.onActivity((ev) => events.push(ev));

    // 09:00 WebUI pointer activity
    tracker.recordHumanActivity({ source: 'webui:pointer', platform: 'web' });
    expect(tracker.snapshot(30 * 60_000)).toMatchObject({
      known: true,
      offline: false,
      idleMs: 0,
      lastSource: 'webui:pointer',
      lastPlatform: 'web',
    });

    // 09:20 IM message resets timer across devices
    now += 20 * 60_000;
    tracker.recordHumanActivity({ source: 'im:message', platform: 'telegram', actorId: 'u-1' });
    expect(tracker.snapshot(30 * 60_000)).toMatchObject({
      known: true,
      offline: false,
      idleMs: 0,
      lastSource: 'im:message',
      lastPlatform: 'telegram',
    });

    // 09:49 (29 min idle) — still online
    now += 29 * 60_000;
    expect(tracker.snapshot(30 * 60_000).offline).toBe(false);

    // 09:50 (30 min idle) — now offline
    now += 1 * 60_000;
    expect(tracker.snapshot(30 * 60_000)).toMatchObject({
      known: true,
      offline: true,
      idleMs: 30 * 60_000,
    });

    // 09:51 WebUI keyboard activity immediately brings user back online
    now += 60_000;
    tracker.recordHumanActivity({ source: 'webui:keyboard', platform: 'web' });
    expect(tracker.snapshot(30 * 60_000).offline).toBe(false);
    expect(events).toHaveLength(3);
  });

  it('isolates listener errors and validates activity sources', () => {
    const tracker = new HumanPresenceTracker({ clock: { now: () => 10_000 } });
    const bad = vi.fn(() => {
      throw new Error('boom');
    });
    const good = vi.fn();
    tracker.onActivity(bad);
    tracker.onActivity(good);

    tracker.recordHumanActivity({ source: 'im:button', platform: 'slack' });
    expect(bad).toHaveBeenCalledOnce();
    expect(good).toHaveBeenCalledOnce();

    expect(isHumanActivitySource('webui:pointer')).toBe(true);
    expect(isHumanActivitySource('im:message')).toBe(true);
    expect(isHumanActivitySource('sse:heartbeat')).toBe(false);
    expect(isHumanActivitySource('visibilitychange')).toBe(false);
  });

  it('rejects unauthorized IM users blocked by access.allowFrom from refreshing presence', () => {
    const allowFrom = ['telegram:owner-1', 'slack:owner-2'];
    // Unauthorized IM user must NOT refresh presence or revoke offline proxy.
    expect(isAuthorizedHumanActivity(allowFrom, 'telegram', 'intruder-99')).toBe(false);
    expect(isAuthorizedHumanActivity(allowFrom, 'telegram', undefined)).toBe(false);
    expect(isAuthorizedHumanActivity(allowFrom, 'discord', 'owner-1')).toBe(false);
    // Allowlisted IM user is permitted.
    expect(isAuthorizedHumanActivity(allowFrom, 'telegram', 'owner-1')).toBe(true);
    // WebUI is authenticated by WebUI login session.
    expect(isAuthorizedHumanActivity(allowFrom, 'web', 'owner')).toBe(true);
    // Empty allowFrom admits all users.
    expect(isAuthorizedHumanActivity([], 'telegram', 'anyone')).toBe(true);
  });
});
