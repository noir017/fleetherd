import { describe, expect, it } from 'vitest';
import {
  blocksIdleReclaim,
  canHumanWrite,
  canPluginSchedule,
  canResetManagedSession,
  controlStatusOf,
  ignoresLateEvents,
  interceptsForPlugin,
  transitionManagedTopicControl,
  transitionPluginPauseAll,
} from './managed-topic-control.js';

describe('managed-topic-control state machine (B17 / B18)', () => {
  it('defaults to active and allows plugin scheduling and human writing', () => {
    expect(controlStatusOf(undefined)).toBe('active');
    expect(canPluginSchedule(undefined, undefined)).toEqual({ allowed: true });
    expect(canHumanWrite(undefined)).toBe(true);
    expect(interceptsForPlugin(undefined, undefined)).toBe(true);
    expect(blocksIdleReclaim(undefined)).toBe(false);
    expect(ignoresLateEvents(undefined)).toBe(false);
  });

  it('enforces pause/resume and prevents plugin from resuming a human pause', () => {
    const paused = transitionManagedTopicControl(undefined, 'pause', 'human', 100, 'checking diff');
    expect(paused.ok).toBe(true);
    if (!paused.ok) return;
    expect(paused.changed).toBe(true);
    expect(paused.state).toEqual({
      status: 'paused',
      pausedBy: 'human',
      updatedAt: 100,
      updatedBy: 'human',
      reason: 'checking diff',
    });
    expect(canPluginSchedule(paused.state, undefined).allowed).toBe(false);
    expect(canHumanWrite(paused.state)).toBe(true);

    const pluginResume = transitionManagedTopicControl(paused.state, 'resume', 'plugin', 200);
    expect(pluginResume).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    const humanResume = transitionManagedTopicControl(paused.state, 'resume', 'human', 300);
    expect(humanResume.ok).toBe(true);
    if (!humanResume.ok) return;
    expect(humanResume.state.status).toBe('active');
    expect(canPluginSchedule(humanResume.state, undefined)).toEqual({ allowed: true });
  });

  it('allows plugin to pause and resume its own pause, and upgrades pausedBy when human pauses', () => {
    const pluginPaused = transitionManagedTopicControl(undefined, 'pause', 'plugin', 100);
    expect(pluginPaused.ok).toBe(true);
    if (!pluginPaused.ok) return;
    expect(pluginPaused.state.pausedBy).toBe('plugin');

    const pluginResumed = transitionManagedTopicControl(pluginPaused.state, 'resume', 'plugin', 150);
    expect(pluginResumed.ok).toBe(true);
    if (!pluginResumed.ok) return;
    expect(pluginResumed.state.status).toBe('active');

    const humanUpgrade = transitionManagedTopicControl(pluginPaused.state, 'pause', 'human', 200);
    expect(humanUpgrade.ok).toBe(true);
    if (!humanUpgrade.ok) return;
    expect(humanUpgrade.changed).toBe(true);
    expect(humanUpgrade.state.pausedBy).toBe('human');

    const blocked = transitionManagedTopicControl(humanUpgrade.state, 'resume', 'plugin', 250);
    expect(blocked).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  });

  it('supports human and plugin takeover/handback, cross-actor transitions, and blocks non-handback plugin mutations & idle reclaim', () => {
    const taken = transitionManagedTopicControl(undefined, 'takeover', 'human', 100);
    expect(taken.ok).toBe(true);
    if (!taken.ok) return;
    expect(taken.state.status).toBe('taken_over');
    expect(canPluginSchedule(taken.state, undefined).allowed).toBe(false);
    expect(canResetManagedSession(taken.state, undefined).allowed).toBe(false);
    expect(canHumanWrite(taken.state)).toBe(true);
    expect(interceptsForPlugin(taken.state, undefined)).toBe(false);
    expect(blocksIdleReclaim(taken.state)).toBe(true);

    for (const action of ['pause', 'resume', 'terminate'] as const) {
      expect(transitionManagedTopicControl(taken.state, action, 'plugin', 150)).toMatchObject({
        ok: false,
        code: 'FORBIDDEN',
      });
    }

    // Idempotent plugin takeover on already taken-over topic.
    expect(transitionManagedTopicControl(taken.state, 'takeover', 'plugin', 155)).toMatchObject({
      ok: true,
      changed: false,
    });

    expect(transitionManagedTopicControl(taken.state, 'resume', 'human', 160)).toMatchObject({
      ok: false,
      code: 'INVALID_TRANSITION',
    });

    // Cross-actor: plugin hands back a human-taken-over topic.
    const handed = transitionManagedTopicControl(taken.state, 'handback', 'plugin', 200);
    expect(handed.ok).toBe(true);
    if (!handed.ok) return;
    expect(handed.state.status).toBe('active');
    expect(handed.state.updatedBy).toBe('plugin');
    expect(blocksIdleReclaim(handed.state)).toBe(false);
    expect(canPluginSchedule(handed.state, undefined)).toEqual({ allowed: true });

    // Cross-actor: plugin takes over, human hands back.
    const pluginTaken = transitionManagedTopicControl(handed.state, 'takeover', 'plugin', 250, 'agent takeover');
    expect(pluginTaken.ok).toBe(true);
    if (!pluginTaken.ok) return;
    expect(pluginTaken.state.status).toBe('taken_over');
    expect(pluginTaken.state.updatedBy).toBe('plugin');
    expect(canPluginSchedule(pluginTaken.state, undefined).allowed).toBe(false);
    expect(canHumanWrite(pluginTaken.state)).toBe(true);
    expect(blocksIdleReclaim(pluginTaken.state)).toBe(true);

    const humanHanded = transitionManagedTopicControl(pluginTaken.state, 'handback', 'human', 300);
    expect(humanHanded.ok).toBe(true);
    if (!humanHanded.ok) return;
    expect(humanHanded.state.status).toBe('active');
    expect(humanHanded.state.updatedBy).toBe('human');
  });

  it('makes terminate irreversible and ignores late events', () => {
    const term = transitionManagedTopicControl(undefined, 'terminate', 'human', 100, 'done');
    expect(term.ok).toBe(true);
    if (!term.ok) return;
    expect(term.state.status).toBe('terminated');
    expect(ignoresLateEvents(term.state)).toBe(true);
    expect(canPluginSchedule(term.state, undefined).allowed).toBe(false);
    expect(canHumanWrite(term.state)).toBe(false);

    for (const action of ['pause', 'resume', 'takeover', 'handback'] as const) {
      expect(transitionManagedTopicControl(term.state, action, 'human', 200)).toMatchObject({
        ok: false,
        code: 'TERMINATED',
      });
      expect(transitionManagedTopicControl(term.state, action, 'plugin', 200)).toMatchObject({
        ok: false,
        code: 'TERMINATED',
      });
    }

    const idempotent = transitionManagedTopicControl(term.state, 'terminate', 'plugin', 300);
    expect(idempotent).toMatchObject({ ok: true, changed: false });
  });

  it('enforces plugin-wide pauseAll / resumeAll while preserving individual topic states', () => {
    const pauseAll = transitionPluginPauseAll(undefined, 'pause', 'human', 100);
    expect(pauseAll.ok).toBe(true);
    if (!pauseAll.ok) return;
    expect(pauseAll.state.paused).toBe(true);
    expect(canPluginSchedule(undefined, pauseAll.state).allowed).toBe(false);

    const pluginResumeAll = transitionPluginPauseAll(pauseAll.state, 'resume', 'plugin', 150);
    expect(pluginResumeAll).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    const humanResumeAll = transitionPluginPauseAll(pauseAll.state, 'resume', 'human', 200);
    expect(humanResumeAll.ok).toBe(true);
    if (!humanResumeAll.ok) return;
    expect(humanResumeAll.state.paused).toBe(false);

    const individuallyPaused = transitionManagedTopicControl(undefined, 'pause', 'human', 50);
    const takenOver = transitionManagedTopicControl(undefined, 'takeover', 'human', 60);
    const terminated = transitionManagedTopicControl(undefined, 'terminate', 'human', 70);
    if (!individuallyPaused.ok || !takenOver.ok || !terminated.ok) return;

    expect(canPluginSchedule(undefined, humanResumeAll.state).allowed).toBe(true);
    expect(canPluginSchedule(individuallyPaused.state, humanResumeAll.state).allowed).toBe(false);
    expect(canPluginSchedule(takenOver.state, humanResumeAll.state).allowed).toBe(false);
    expect(canPluginSchedule(terminated.state, humanResumeAll.state).allowed).toBe(false);
  });
});
