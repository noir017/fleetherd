import type { PluginExitInfo } from './launcher.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';

export interface PluginRestartPolicy {
  readonly baseBackoffMs: number;
  readonly maxBackoffMs: number;
  readonly maxConsecutiveFailures: number;
  readonly stableRunMs: number;
  readonly pingIntervalMs: number;
  readonly pingTimeoutMs: number;
  readonly maxMissedPings: number;
}

export const DEFAULT_PLUGIN_RESTART_POLICY: PluginRestartPolicy = Object.freeze({
  baseBackoffMs: 1_000,
  maxBackoffMs: 60_000,
  maxConsecutiveFailures: 5,
  stableRunMs: 5 * 60 * 1_000,
  pingIntervalMs: 30_000,
  pingTimeoutMs: 10_000,
  maxMissedPings: 3,
});

export const NON_RETRYABLE_PROTOCOL_ERROR_CODES: ReadonlySet<number> = new Set([
  PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
  PROTOCOL_ERROR_CODES.UNSUPPORTED_API_VERSION,
  PROTOCOL_ERROR_CODES.IDENTITY_MISMATCH,
]);

export const NON_RETRYABLE_SPAWN_ERROR_CODES: ReadonlySet<string> = new Set([
  'ENOENT',
  'EACCES',
]);

export interface PluginRestartState {
  readonly consecutiveFailures: number;
  readonly readyAt?: number;
  readonly nextRetryAt?: number;
  readonly disabled: boolean;
  readonly disabledReason?: string;
  readonly lastFailureReason?: string;
}

export const INITIAL_PLUGIN_RESTART_STATE: PluginRestartState = Object.freeze({
  consecutiveFailures: 0,
  disabled: false,
});

export interface PluginExitEvaluationInput {
  readonly exitInfo: PluginExitInfo;
  readonly hung?: boolean;
  readonly reason?: string;
}

export type PluginRestartDecision =
  | {
      readonly action: 'none';
      readonly state: PluginRestartState;
    }
  | {
      readonly action: 'retry';
      readonly delayMs: number;
      readonly nextRetryAt: number;
      readonly state: PluginRestartState;
    }
  | {
      readonly action: 'disable';
      readonly reason: string;
      readonly failureCount: number;
      readonly nonRetryable: boolean;
      readonly state: PluginRestartState;
    };

const MAX_REASON_CHARS = 240;

export function computeBackoffMs(
  consecutiveFailures: number,
  policy: PluginRestartPolicy = DEFAULT_PLUGIN_RESTART_POLICY
): number {
  if (consecutiveFailures <= 0) return 0;
  const exponent = Math.min(consecutiveFailures - 1, 30);
  const delay = policy.baseBackoffMs * 2 ** exponent;
  return Math.min(delay, policy.maxBackoffMs);
}

export function isStableRun(
  readyAt: number | undefined,
  now: number,
  policy: PluginRestartPolicy = DEFAULT_PLUGIN_RESTART_POLICY
): boolean {
  return readyAt !== undefined && now - readyAt >= policy.stableRunMs;
}

export function isNonRetryableExit(exitInfo: PluginExitInfo): boolean {
  if (exitInfo.kind === 'spawn_failed') {
    return (
      exitInfo.spawnErrorCode !== undefined &&
      NON_RETRYABLE_SPAWN_ERROR_CODES.has(exitInfo.spawnErrorCode)
    );
  }
  if (exitInfo.kind === 'handshake_failed') {
    return (
      exitInfo.errorCode !== undefined &&
      NON_RETRYABLE_PROTOCOL_ERROR_CODES.has(exitInfo.errorCode)
    );
  }
  return false;
}

export function markPluginReady(state: PluginRestartState, now: number): PluginRestartState {
  return {
    consecutiveFailures: state.consecutiveFailures,
    readyAt: now,
    disabled: false,
    ...(state.lastFailureReason !== undefined ? { lastFailureReason: state.lastFailureReason } : {}),
  };
}

export function markPluginStable(state: PluginRestartState): PluginRestartState {
  if (state.consecutiveFailures === 0 && state.lastFailureReason === undefined) return state;
  return {
    consecutiveFailures: 0,
    ...(state.readyAt !== undefined ? { readyAt: state.readyAt } : {}),
    disabled: false,
  };
}

export function resetPluginRestartState(): PluginRestartState {
  return INITIAL_PLUGIN_RESTART_STATE;
}

export function evaluatePluginExit(
  state: PluginRestartState,
  input: PluginExitEvaluationInput,
  now: number,
  policy: PluginRestartPolicy = DEFAULT_PLUGIN_RESTART_POLICY
): PluginRestartDecision {
  const hung = input.hung === true;
  if (input.exitInfo.stoppedByGateway && !hung) {
    return {
      action: 'none',
      state: {
        consecutiveFailures: state.consecutiveFailures,
        disabled: state.disabled,
        ...(state.disabledReason !== undefined ? { disabledReason: state.disabledReason } : {}),
        ...(state.lastFailureReason !== undefined ? { lastFailureReason: state.lastFailureReason } : {}),
      },
    };
  }

  const reason = input.reason ?? input.exitInfo.reason;
  const priorFailures = isStableRun(state.readyAt, now, policy) ? 0 : state.consecutiveFailures;
  const nextFailures = priorFailures + 1;
  const nonRetryable = !hung && isNonRetryableExit(input.exitInfo);

  if (nonRetryable || nextFailures >= policy.maxConsecutiveFailures) {
    return {
      action: 'disable',
      reason,
      failureCount: nextFailures,
      nonRetryable,
      state: {
        consecutiveFailures: nextFailures,
        disabled: true,
        disabledReason: reason,
        lastFailureReason: reason,
      },
    };
  }

  const delayMs = computeBackoffMs(nextFailures, policy);
  const nextRetryAt = now + delayMs;
  return {
    action: 'retry',
    delayMs,
    nextRetryAt,
    state: {
      consecutiveFailures: nextFailures,
      nextRetryAt,
      disabled: false,
      lastFailureReason: reason,
    },
  };
}

export function evaluateValidationFailure(
  state: PluginRestartState,
  reason: string
): Extract<PluginRestartDecision, { action: 'disable' }> {
  const nextFailures = state.consecutiveFailures + 1;
  return {
    action: 'disable',
    reason,
    failureCount: nextFailures,
    nonRetryable: true,
    state: {
      consecutiveFailures: nextFailures,
      disabled: true,
      disabledReason: reason,
      lastFailureReason: reason,
    },
  };
}

function escapeControlChars(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (ch) => {
    if (ch === '\n') return '\\n';
    if (ch === '\r') return '\\r';
    if (ch === '\t') return '\\t';
    return `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`;
  });
}

export function sanitizePluginReason(
  raw: string,
  redact: (text: string) => string,
  maxChars = MAX_REASON_CHARS
): string {
  const redacted = redact(raw);
  const escaped = escapeControlChars(redacted);
  if (escaped.length <= maxChars) return escaped;
  return `${escaped.slice(0, maxChars)}...`;
}

export function formatPluginDisabledAlert(
  pluginId: string,
  failureCount: number,
  reason: string
): string {
  return `[plugin:${pluginId}] disabled after ${failureCount} failure(s): ${reason}. Run /reload or restart the gateway to retry.`;
}
