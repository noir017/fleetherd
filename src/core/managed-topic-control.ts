/**
 * Per-session and plugin-wide control state machine for plugin-managed topics (B17 / B18 / B28).
 *
 * Pure logic with zero IO: enforces explicit takeover (ordinary human messages never flip control
 * ownership), human-over-plugin precedence (a plugin cannot resume a human pause or bypass human
 * takeover), and terminal finality (terminated topics cannot be revived by retries, timers, or
 * restarts).
 */

export type ManagedTopicControlStatus = 'active' | 'paused' | 'taken_over' | 'terminated';

export type ManagedTopicControlAction = 'pause' | 'resume' | 'takeover' | 'handback' | 'terminate';

export type ManagedTopicControlActor = 'human' | 'plugin';

export interface ManagedTopicControlState {
  readonly status: ManagedTopicControlStatus;
  /** Set when status === 'paused' so a plugin cannot resume a pause set by a human. */
  readonly pausedBy?: ManagedTopicControlActor;
  readonly updatedAt: number;
  readonly updatedBy: ManagedTopicControlActor;
  readonly reason?: string;
}

export interface ManagedPluginPauseState {
  readonly paused: boolean;
  /** Set when paused === true so a plugin cannot lift a human-initiated pause-all. */
  readonly pausedBy?: ManagedTopicControlActor;
  readonly updatedAt: number;
  readonly updatedBy: ManagedTopicControlActor;
  readonly reason?: string;
}

export type ControlTransitionErrorCode = 'FORBIDDEN' | 'INVALID_TRANSITION' | 'TERMINATED';

export type ControlTransitionResult<T> =
  | { readonly ok: true; readonly state: T; readonly changed: boolean }
  | { readonly ok: false; readonly code: ControlTransitionErrorCode; readonly message: string };

export type ControlGateResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string };

export const MANAGED_TOPIC_CONTROL_STATUSES: readonly ManagedTopicControlStatus[] = [
  'active',
  'paused',
  'taken_over',
  'terminated',
];

export const MANAGED_TOPIC_CONTROL_ACTIONS: readonly ManagedTopicControlAction[] = [
  'pause',
  'resume',
  'takeover',
  'handback',
  'terminate',
];

export function isManagedTopicControlStatus(value: unknown): value is ManagedTopicControlStatus {
  return value === 'active' || value === 'paused' || value === 'taken_over' || value === 'terminated';
}

export function isManagedTopicControlAction(value: unknown): value is ManagedTopicControlAction {
  return (
    value === 'pause' ||
    value === 'resume' ||
    value === 'takeover' ||
    value === 'handback' ||
    value === 'terminate'
  );
}

export function isManagedTopicControlActor(value: unknown): value is ManagedTopicControlActor {
  return value === 'human' || value === 'plugin';
}

export function controlStatusOf(state: ManagedTopicControlState | undefined): ManagedTopicControlStatus {
  return state?.status ?? 'active';
}

function cleanReason(reason: string | undefined): { reason?: string } {
  const trimmed = reason?.trim();
  return trimmed ? { reason: trimmed } : {};
}

function applyPauseAction(
  current: ManagedTopicControlState | undefined,
  status: ManagedTopicControlStatus,
  actor: ManagedTopicControlActor,
  now: number,
  reason?: string
): ControlTransitionResult<ManagedTopicControlState> {
  if (status === 'taken_over') {
    return { ok: false, code: 'INVALID_TRANSITION', message: 'topic is taken over; hand back before pausing' };
  }
  if (status === 'paused') {
    if (actor === 'human' && current?.pausedBy !== 'human') {
      return {
        ok: true,
        state: {
          status: 'paused',
          pausedBy: 'human',
          updatedAt: now,
          updatedBy: 'human',
          ...cleanReason(reason ?? current?.reason),
        },
        changed: true,
      };
    }
    return {
      ok: true,
      state: current ?? { status: 'paused', pausedBy: actor, updatedAt: now, updatedBy: actor },
      changed: false,
    };
  }
  return {
    ok: true,
    state: { status: 'paused', pausedBy: actor, updatedAt: now, updatedBy: actor, ...cleanReason(reason) },
    changed: true,
  };
}

function applyResumeAction(
  current: ManagedTopicControlState | undefined,
  status: ManagedTopicControlStatus,
  actor: ManagedTopicControlActor,
  now: number,
  reason?: string
): ControlTransitionResult<ManagedTopicControlState> {
  if (status === 'taken_over') {
    return { ok: false, code: 'INVALID_TRANSITION', message: 'topic is taken over; use handback to return control' };
  }
  if (status === 'active') {
    return {
      ok: true,
      state: current ?? { status: 'active', updatedAt: now, updatedBy: actor },
      changed: false,
    };
  }
  if (actor === 'plugin' && current?.pausedBy === 'human') {
    return { ok: false, code: 'FORBIDDEN', message: 'plugin cannot resume a topic paused by a human' };
  }
  return {
    ok: true,
    state: { status: 'active', updatedAt: now, updatedBy: actor, ...cleanReason(reason) },
    changed: true,
  };
}

export function transitionManagedTopicControl(
  current: ManagedTopicControlState | undefined,
  action: ManagedTopicControlAction,
  actor: ManagedTopicControlActor,
  now: number,
  reason?: string
): ControlTransitionResult<ManagedTopicControlState> {
  const status = controlStatusOf(current);

  if (status === 'terminated') {
    if (action === 'terminate') {
      const preserved: ManagedTopicControlState = current ?? {
        status: 'terminated',
        updatedAt: now,
        updatedBy: actor,
      };
      return { ok: true, state: preserved, changed: false };
    }
    return {
      ok: false,
      code: 'TERMINATED',
      message: `topic is terminated and cannot accept "${action}"`,
    };
  }

  if (actor === 'plugin' && (action === 'takeover' || action === 'handback')) {
    return {
      ok: false,
      code: 'FORBIDDEN',
      message: `only a human can perform "${action}" on a managed topic`,
    };
  }

  if (actor === 'plugin' && status === 'taken_over') {
    return {
      ok: false,
      code: 'FORBIDDEN',
      message: `topic is taken over by a human; plugin cannot perform "${action}"`,
    };
  }

  switch (action) {
    case 'pause':
      return applyPauseAction(current, status, actor, now, reason);
    case 'resume':
      return applyResumeAction(current, status, actor, now, reason);
    case 'takeover': {
      if (status === 'taken_over') {
        return {
          ok: true,
          state: current ?? { status: 'taken_over', updatedAt: now, updatedBy: actor },
          changed: false,
        };
      }
      return {
        ok: true,
        state: { status: 'taken_over', updatedAt: now, updatedBy: actor, ...cleanReason(reason) },
        changed: true,
      };
    }
    case 'handback': {
      if (status !== 'taken_over') {
        return {
          ok: false,
          code: 'INVALID_TRANSITION',
          message: `topic is "${status}", not taken over`,
        };
      }
      return {
        ok: true,
        state: { status: 'active', updatedAt: now, updatedBy: actor, ...cleanReason(reason) },
        changed: true,
      };
    }
    case 'terminate':
      return {
        ok: true,
        state: { status: 'terminated', updatedAt: now, updatedBy: actor, ...cleanReason(reason) },
        changed: true,
      };
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}

export function transitionPluginPauseAll(
  current: ManagedPluginPauseState | undefined,
  action: 'pause' | 'resume',
  actor: ManagedTopicControlActor,
  now: number,
  reason?: string
): ControlTransitionResult<ManagedPluginPauseState> {
  const paused = current?.paused === true;

  switch (action) {
    case 'pause': {
      if (paused) {
        if (actor === 'human' && current?.pausedBy !== 'human') {
          return {
            ok: true,
            state: {
              paused: true,
              pausedBy: 'human',
              updatedAt: now,
              updatedBy: 'human',
              ...cleanReason(reason ?? current?.reason),
            },
            changed: true,
          };
        }
        return {
          ok: true,
          state: current ?? { paused: true, pausedBy: actor, updatedAt: now, updatedBy: actor },
          changed: false,
        };
      }
      return {
        ok: true,
        state: {
          paused: true,
          pausedBy: actor,
          updatedAt: now,
          updatedBy: actor,
          ...cleanReason(reason),
        },
        changed: true,
      };
    }

    case 'resume': {
      if (!paused) {
        return {
          ok: true,
          state: current ?? { paused: false, updatedAt: now, updatedBy: actor },
          changed: false,
        };
      }
      if (actor === 'plugin' && current?.pausedBy === 'human') {
        return {
          ok: false,
          code: 'FORBIDDEN',
          message: 'plugin cannot resume a pause-all set by a human',
        };
      }
      return {
        ok: true,
        state: {
          paused: false,
          updatedAt: now,
          updatedBy: actor,
          ...cleanReason(reason),
        },
        changed: true,
      };
    }

    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}

/** Whether automated plugin scheduling/dispatch may run on this topic. */
export function canPluginSchedule(
  topicState: ManagedTopicControlState | undefined,
  pluginPause: ManagedPluginPauseState | undefined
): ControlGateResult {
  const status = controlStatusOf(topicState);
  if (status === 'terminated') return { allowed: false, reason: 'topic is terminated' };
  if (status === 'taken_over') return { allowed: false, reason: 'topic is taken over by a human' };
  if (status === 'paused') return { allowed: false, reason: 'topic is paused' };
  if (pluginPause?.paused) return { allowed: false, reason: 'plugin automation is paused' };
  return { allowed: true };
}

/** Whether a human may still write messages to the topic directly. */
export function canHumanWrite(topicState: ManagedTopicControlState | undefined): boolean {
  return controlStatusOf(topicState) !== 'terminated';
}

/** Whether a primary topic's inbound messages should be intercepted for plugin routing. */
export function interceptsForPlugin(
  topicState: ManagedTopicControlState | undefined,
  pluginPause: ManagedPluginPauseState | undefined
): boolean {
  return canPluginSchedule(topicState, pluginPause).allowed;
}

/** Whether automatic idle session reclaim must stay off (taken-over sessions stay under human control). */
export function blocksIdleReclaim(topicState: ManagedTopicControlState | undefined): boolean {
  return controlStatusOf(topicState) === 'taken_over';
}

/** Whether late turn/inbound events must be ignored so the topic cannot be revived. */
export function ignoresLateEvents(topicState: ManagedTopicControlState | undefined): boolean {
  return controlStatusOf(topicState) === 'terminated';
}

/** Whether a turn-boundary underlying session replacement (B28) is allowed by control state. */
export function canResetManagedSession(
  topicState: ManagedTopicControlState | undefined,
  pluginPause: ManagedPluginPauseState | undefined
): ControlGateResult {
  return canPluginSchedule(topicState, pluginPause);
}
