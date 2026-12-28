import { describe, expect, it } from 'vitest';
import { clientTimeoutFor } from './client.js';
import { ASK_CLIENT_TIMEOUT_MARGIN_MS, DEFAULT_ASK_TIMEOUT_MS } from './protocol.js';

/**
 * The client's default wait is 10 s; some commands block longer than that on the daemon side. The
 * distinction matters because giving up early is worse than waiting: `ask` leaves a question on
 * screen nobody is listening to, and `schedule add`, `task-new` and `pod-add` go through anyway, so
 * an agent that retries leaves a duplicate behind.
 */
describe('clientTimeoutFor', () => {
  it('waits as long for a tap as the daemon does', () => {
    for (const kind of ['iterate-start', 'iterate-resume'] as const) expect(clientTimeoutFor({ kind })).toBeGreaterThan(3_600_000);
    expect(clientTimeoutFor({ kind: 'iterate-set', typed: { lines: '2' } })).toBeGreaterThan(3_600_000);
    expect(clientTimeoutFor({ kind: 'iterate-new', dir: '/srv/app', typed: {} })).toBeGreaterThan(3_600_000);
    expect(clientTimeoutFor({ kind: 'iterate-hand-in', words: ['add'], text: 'fix it', id: 'a1b2c3' })).toBeGreaterThan(3_600_000);
  });

  it('gives schedule add enough time to read a model list', () => {
    expect(clientTimeoutFor({ kind: 'schedule-add', cron: '0 8 * * *', prompt: 'x', model: 'fast-model' })).toBe(60_000);
  });

  it('gives task-new, reload and pod-add the same, since each can outlast 10 s on a cold host', () => {
    expect(clientTimeoutFor({ kind: 'task-new', text: 'check it', agent: 'oc@laptop', model: 'newapi/x' })).toBe(60_000);
    expect(clientTimeoutFor({ kind: 'reload-config' })).toBe(60_000);
    expect(clientTimeoutFor({ kind: 'pod-add', name: 'laptop', ssh: 'user@192.0.2.9:10022', hostKey: 'ssh-ed25519 AAAA' })).toBe(60_000);
  });

  it('gives task-agents <id> the same, since it starts that agent to ask; the list stays on the default', () => {
    expect(clientTimeoutFor({ kind: 'task-agents', agent: 'gt' })).toBe(60_000);
    expect(clientTimeoutFor({ kind: 'task-agents' })).toBeUndefined();
  });

  it('gives an iteration hand-in time to copy a verdict\'s evidence off the machine', () => {
    expect(clientTimeoutFor({ kind: 'iterate-hand-in', words: ['verdict', 'pass'], text: 'fine' })).toBe(60_000);
    expect(clientTimeoutFor({ kind: 'iterate-page-write', text: 'x' })).toBe(60_000);
    expect(clientTimeoutFor({ kind: 'iterate-list' })).toBeUndefined();
  });

  it('gives a skills write the repository round trip, and leaves its reads on the default', () => {
    // The write answers only after the skills repository has been pulled and the commit pushed;
    // 19 of 55 writes in a week timed out at 10 s after the write had already landed.
    for (const action of ['create', 'patch', 'write-file', 'remove-file', 'archive', 'restore', 'revert', 'pin', 'unpin'] as const) {
      expect(clientTimeoutFor({ kind: 'skills', action, name: 'x' }), action).toBe(60_000);
    }
    for (const action of ['list', 'search', 'show', 'categories', 'history'] as const) {
      expect(clientTimeoutFor({ kind: 'skills', action }), action).toBeUndefined();
    }
  });

  it('keeps the ask wait tied to its own timeout plus the margin', () => {
    expect(clientTimeoutFor({ kind: 'ask', prompt: 'ok?', options: ['yes', 'no'] })).toBe(
      DEFAULT_ASK_TIMEOUT_MS + ASK_CLIENT_TIMEOUT_MARGIN_MS
    );
    expect(clientTimeoutFor({ kind: 'ask', prompt: 'ok?', options: ['yes'], timeoutMs: 5_000 })).toBe(
      5_000 + ASK_CLIENT_TIMEOUT_MARGIN_MS
    );
  });

  it('outlasts a schedule run it was asked to wait for, and only that run', () => {
    // The daemon answers when the run ends, so the client's wait has to cover the wait it asked
    // for — otherwise `--wait 30m` would report an IPC timeout at 60 s and the agent would retry
    // into a second run.
    expect(clientTimeoutFor({ kind: 'schedule-op', id: 'a1b2c3', op: 'run', waitMs: 600_000 })).toBe(660_000);
    expect(clientTimeoutFor({ kind: 'schedule-op', id: 'a1b2c3', op: 'run' })).toBeUndefined();
    expect(clientTimeoutFor({ kind: 'schedule-op', id: 'a1b2c3', op: 'pause' })).toBeUndefined();
  });

  it('leaves every other command on the default', () => {
    expect(clientTimeoutFor({ kind: 'schedule-list' })).toBeUndefined();
    expect(clientTimeoutFor({ kind: 'send-message', text: 'hi' })).toBeUndefined();
    expect(clientTimeoutFor({ kind: 'pod-list' })).toBeUndefined();
  });
});
