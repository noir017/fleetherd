import { describe, expect, it } from 'vitest';
import type { PluginExitInfo } from './launcher.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import {
  DEFAULT_PLUGIN_RESTART_POLICY,
  INITIAL_PLUGIN_RESTART_STATE,
  computeBackoffMs,
  evaluatePluginExit,
  evaluateValidationFailure,
  formatPluginDisabledAlert,
  isNonRetryableExit,
  markPluginReady,
  markPluginStable,
  resetPluginRestartState,
  sanitizePluginReason,
} from './restart.js';

function makeExit(over: Partial<PluginExitInfo> = {}): PluginExitInfo {
  return {
    kind: 'exited',
    exitCode: 1,
    signal: null,
    stoppedByGateway: false,
    handshaked: true,
    reason: 'plugin demo exited unexpectedly (exit code 1)',
    ...over,
  };
}

describe('plugin restart policy (pure)', () => {
  it('computes exponential backoff 1, 2, 4, 8, 16, 32, 60, 60 seconds', () => {
    expect(computeBackoffMs(0)).toBe(0);
    expect(computeBackoffMs(1)).toBe(1_000);
    expect(computeBackoffMs(2)).toBe(2_000);
    expect(computeBackoffMs(3)).toBe(4_000);
    expect(computeBackoffMs(4)).toBe(8_000);
    expect(computeBackoffMs(5)).toBe(16_000);
    expect(computeBackoffMs(6)).toBe(32_000);
    expect(computeBackoffMs(7)).toBe(60_000);
    expect(computeBackoffMs(8)).toBe(60_000);
    expect(computeBackoffMs(50)).toBe(60_000);
  });

  it('retries at 1s, 2s, 4s, 8s and disables on the 5th consecutive failure', () => {
    let state = INITIAL_PLUGIN_RESTART_STATE;
    let now = 10_000;
    const delays: number[] = [];

    for (let i = 1; i <= 4; i++) {
      const dec = evaluatePluginExit(state, { exitInfo: makeExit() }, now);
      expect(dec.action).toBe('retry');
      if (dec.action === 'retry') {
        delays.push(dec.delayMs);
        expect(dec.nextRetryAt).toBe(now + dec.delayMs);
        expect(dec.state.consecutiveFailures).toBe(i);
        now = dec.nextRetryAt;
      }
      state = dec.state;
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000]);

    const fifth = evaluatePluginExit(state, { exitInfo: makeExit() }, now);
    expect(fifth.action).toBe('disable');
    if (fifth.action === 'disable') {
      expect(fifth.failureCount).toBe(5);
      expect(fifth.nonRetryable).toBe(false);
      expect(fifth.state.disabled).toBe(true);
      expect(fifth.state.disabledReason).toContain('exited unexpectedly');
    }
  });

  it('treats exit code 0 without gateway stop as unexpected failure, and gateway stop as planned', () => {
    const unexpectedZero = evaluatePluginExit(
      INITIAL_PLUGIN_RESTART_STATE,
      { exitInfo: makeExit({ exitCode: 0, stoppedByGateway: false }) },
      1_000
    );
    expect(unexpectedZero.action).toBe('retry');
    if (unexpectedZero.action === 'retry') {
      expect(unexpectedZero.delayMs).toBe(1_000);
      expect(unexpectedZero.state.consecutiveFailures).toBe(1);
    }

    const plannedStop = evaluatePluginExit(
      unexpectedZero.state,
      { exitInfo: makeExit({ kind: 'stopped', exitCode: 0, stoppedByGateway: true }) },
      2_000
    );
    expect(plannedStop.action).toBe('none');
  });

  it('treats hang-triggered gateway stop as a crash failure', () => {
    const dec = evaluatePluginExit(
      INITIAL_PLUGIN_RESTART_STATE,
      {
        exitInfo: makeExit({ kind: 'stopped', stoppedByGateway: true }),
        hung: true,
        reason: 'unresponsive (missed 3 consecutive protocol.ping checks)',
      },
      5_000
    );
    expect(dec.action).toBe('retry');
    if (dec.action === 'retry') {
      expect(dec.delayMs).toBe(1_000);
      expect(dec.state.consecutiveFailures).toBe(1);
      expect(dec.state.lastFailureReason).toContain('unresponsive');
    }
  });

  it('resets failure counter only after running stably for full 5 minutes, not 4m59s or 61s', () => {
    // Accumulate 3 failures first.
    let state = INITIAL_PLUGIN_RESTART_STATE;
    let now = 0;
    for (let i = 0; i < 3; i++) {
      const dec = evaluatePluginExit(state, { exitInfo: makeExit() }, now);
      state = dec.state;
      now += 10_000;
    }
    expect(state.consecutiveFailures).toBe(3);

    // Handshake succeeds, then crashes at 4m59s (299_000 ms): must NOT reset -> 4th failure (8s).
    const readyAt = now;
    const running = markPluginReady(state, readyAt);
    const earlyCrash = evaluatePluginExit(
      running,
      { exitInfo: makeExit() },
      readyAt + DEFAULT_PLUGIN_RESTART_POLICY.stableRunMs - 1_000
    );
    expect(earlyCrash.action).toBe('retry');
    if (earlyCrash.action === 'retry') {
      expect(earlyCrash.state.consecutiveFailures).toBe(4);
      expect(earlyCrash.delayMs).toBe(8_000);
    }

    // Handshake succeeds again, runs full 5 minutes (300_000 ms), then crashes: resets -> 1st failure (1s).
    const running2 = markPluginReady(earlyCrash.state, 500_000);
    const afterStableCrash = evaluatePluginExit(
      running2,
      { exitInfo: makeExit() },
      500_000 + DEFAULT_PLUGIN_RESTART_POLICY.stableRunMs
    );
    expect(afterStableCrash.action).toBe('retry');
    if (afterStableCrash.action === 'retry') {
      expect(afterStableCrash.state.consecutiveFailures).toBe(1);
      expect(afterStableCrash.delayMs).toBe(1_000);
    }

    // A plugin that handshakes and crashes every 61s is eventually disabled on the 5th crash.
    let loopState = INITIAL_PLUGIN_RESTART_STATE;
    let t = 0;
    for (let i = 1; i <= 4; i++) {
      loopState = markPluginReady(loopState, t);
      t += 61_000;
      const dec = evaluatePluginExit(loopState, { exitInfo: makeExit() }, t);
      expect(dec.action).toBe('retry');
      loopState = dec.state;
      if (dec.action === 'retry') t = dec.nextRetryAt;
    }
    loopState = markPluginReady(loopState, t);
    t += 61_000;
    const finalDec = evaluatePluginExit(loopState, { exitInfo: makeExit() }, t);
    expect(finalDec.action).toBe('disable');
    if (finalDec.action === 'disable') {
      expect(finalDec.failureCount).toBe(5);
    }
  });

  it('disables immediately on non-retryable spawn, handshake, and validation failures', () => {
    const nonRetryableCases: PluginExitInfo[] = [
      makeExit({ kind: 'spawn_failed', handshaked: false, spawnErrorCode: 'ENOENT' }),
      makeExit({ kind: 'spawn_failed', handshaked: false, spawnErrorCode: 'EACCES' }),
      makeExit({
        kind: 'handshake_failed',
        handshaked: false,
        errorCode: PROTOCOL_ERROR_CODES.IDENTITY_MISMATCH,
      }),
      makeExit({
        kind: 'handshake_failed',
        handshaked: false,
        errorCode: PROTOCOL_ERROR_CODES.UNSUPPORTED_API_VERSION,
      }),
      makeExit({
        kind: 'handshake_failed',
        handshaked: false,
        errorCode: PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE,
      }),
    ];

    for (const exitInfo of nonRetryableCases) {
      expect(isNonRetryableExit(exitInfo)).toBe(true);
      const dec = evaluatePluginExit(INITIAL_PLUGIN_RESTART_STATE, { exitInfo }, 1_000);
      expect(dec.action).toBe('disable');
      if (dec.action === 'disable') {
        expect(dec.nonRetryable).toBe(true);
        expect(dec.failureCount).toBe(1);
      }
    }

    // Transient handshake timeout or generic spawn error IS retryable.
    const transientTimeout = makeExit({
      kind: 'handshake_failed',
      handshaked: false,
      errorCode: PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT,
    });
    expect(isNonRetryableExit(transientTimeout)).toBe(false);
    expect(evaluatePluginExit(INITIAL_PLUGIN_RESTART_STATE, { exitInfo: transientTimeout }, 1_000).action).toBe(
      'retry'
    );

    const valFail = evaluateValidationFailure(INITIAL_PLUGIN_RESTART_STATE, 'manifest invalid');
    expect(valFail.action).toBe('disable');
    expect(valFail.nonRetryable).toBe(true);
    expect(valFail.state.disabled).toBe(true);
  });

  it('markPluginStable and resetPluginRestartState clear failure counts', () => {
    const ready = markPluginReady({ consecutiveFailures: 3, disabled: false, lastFailureReason: 'x' }, 100);
    const stable = markPluginStable(ready);
    expect(stable.consecutiveFailures).toBe(0);
    expect(stable.readyAt).toBe(100);
    expect(stable.lastFailureReason).toBeUndefined();

    const reset = resetPluginRestartState();
    expect(reset).toEqual(INITIAL_PLUGIN_RESTART_STATE);
  });

  it('sanitizes reason by redacting secrets first, escaping newlines/controls, and truncating', () => {
    const secret = 'tok_super_secret_987654321';
    const redact = (s: string): string => s.replaceAll(secret, '***');
    const raw = `line1\nline2\r\t\u0000\u001b[31m ${secret} ${'a'.repeat(300)}`;
    const sanitized = sanitizePluginReason(raw, redact, 80);

    expect(sanitized).not.toContain(secret);
    expect(sanitized).toContain('***');
    expect(sanitized).not.toMatch(/[\n\r\t\u0000-\u001f\u007f-\u009f]/);
    expect(sanitized).toContain('\\n');
    expect(sanitized).toContain('\\r');
    expect(sanitized).toContain('\\t');
    expect(sanitized).toContain('\\u0000');
    expect(sanitized.endsWith('...')).toBe(true);
    expect(sanitized.length).toBeLessThanOrEqual(83);

    // Even if a secret sits past the truncation boundary, redaction runs first so no prefix leaks.
    const boundaryRaw = `${'x'.repeat(70)}${secret}`;
    const boundarySanitized = sanitizePluginReason(boundaryRaw, redact, 75);
    expect(boundarySanitized).not.toContain('tok_super');
    expect(boundarySanitized).toContain('***');
  });

  it('formats disabled alert with plugin id, count, reason, and recovery instructions', () => {
    const alert = formatPluginDisabledAlert('demo', 5, 'crash boom');
    expect(alert).toContain('[plugin:demo]');
    expect(alert).toContain('5');
    expect(alert).toContain('crash boom');
    expect(alert).toContain('/reload');
  });
});
