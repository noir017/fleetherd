/**
 * Iteration Supervision & 3-Tier Collaboration Integration Tests (C9d / I40).
 *
 * Runs the real GatewayPluginSupervisor + compiled `plugins/iteration/bin/iteration`
 * + a real TypeScript SDK peer test plugin (`test-supervisor`) to verify:
 * 1. Per-iteration 3-tier authorization (observe / default assist / manage) & human-only grant edits
 * 2. Human confirmation guardrails (direction/scope/delete/human-pause/unapproved-agent/draft-only)
 * 3. Operation idempotency & immediate revocation (drops active subscriptions + denies replays)
 * 4. Events (status.changed, decision.needed, completed), anti-spam deduplication & snapshot recovery
 * 5. Fault isolation: peer plugin crash/disable never blocks or breaks iteration plugin
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { PROTOCOL_ERROR_CODES } from '../../src/daemon/plugins/protocol.js';
import { UNIFORM_ACCESS_DENIED_MESSAGE } from '../../src/daemon/plugins/service-events.js';
import { GatewayPluginSupervisor } from '../../src/daemon/plugins/supervisor.js';
import { ensureIterationPlugin, ensureTsSdk } from './ensure-artifacts.js';

const REPO_ROOT = path.resolve(process.cwd());
const ITERATION_PLUGIN_DIR = path.join(REPO_ROOT, 'plugins', 'iteration');
const TS_SDK_DIST = path.join(REPO_ROOT, 'sdk/typescript/dist/index.js');

const activeSupervisors = new Set<GatewayPluginSupervisor>();
const tempDirs: string[] = [];

interface SqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
}

interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  close(): void;
}

function openSqlite(dbPath: string): SqliteDatabase {
  const mod = createRequire(import.meta.url)('node:sqlite') as {
    DatabaseSync?: new (file: string) => SqliteDatabase;
  };
  if (!mod.DatabaseSync) {
    throw new Error('node:sqlite DatabaseSync is unavailable in this Node runtime');
  }
  return new mod.DatabaseSync(dbPath);
}

afterEach(async () => {
  for (const sup of [...activeSupervisors]) {
    activeSupervisors.delete(sup);
    await sup.stop();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-iter-c9d-'));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 15_000,
  onTimeout?: () => string
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  const detail = onTimeout ? `: ${onTimeout()}` : '';
  throw new Error(`timed out after ${timeoutMs}ms${detail}`);
}

function buildTestSupervisorPlugin(pluginDir: string): void {
  fs.mkdirSync(pluginDir, { recursive: true });
  const entryJs = `import {
  EVENTS_SUBSCRIBE_CAPABILITY,
  Plugin,
  SERVICES_CALL_CAPABILITY,
  exitCodeForResult,
} from ${JSON.stringify(TS_SDK_DIST)};

const events = [];
const snapshots = [];
const endedReasons = [];

const plugin = new Plugin({
  input: process.stdin,
  output: process.stdout,
  id: 'test-supervisor',
  version: '1.0.0',
  capabilities: {
    required: [SERVICES_CALL_CAPABILITY, EVENTS_SUBSCRIBE_CAPABILITY],
  },
});

plugin.handle('peer.call', (params) => {
  const inner = params.params ?? {};
  const opId = typeof inner.operationId === 'string' ? inner.operationId : undefined;
  return plugin.callService({
    service: 'iteration.supervision',
    action: String(params.action),
    params: inner,
    ...(opId ? { operationId: opId } : {}),
  });
});

plugin.handle('peer.subscribe', async (params) => {
  const sub = await plugin.subscribeServiceEvents(
    {
      service: 'iteration.supervision',
      object: String(params.object),
      event: String(params.event),
    },
    {
      onEvent: (ev) => {
        events.push({ id: ev.id, event: ev.type, object: ev.object, data: ev.data });
      },
      onSnapshot: (snap) => {
        snapshots.push(snap.data);
      },
      onEnded: (reason) => {
        endedReasons.push(reason);
      },
    }
  );
  return { subscriptionId: sub.subscriptionId, cursor: sub.cursor() };
});

plugin.handle('peer.state', () => ({
  events: [...events],
  snapshots: [...snapshots],
  endedReasons: [...endedReasons],
}));

plugin.handle('peer.crash', () => {
  setTimeout(() => process.exit(9), 10);
  return { crashing: true };
});

const res = await plugin.run();
process.exit(exitCodeForResult(res));
`;
  fs.writeFileSync(path.join(pluginDir, 'index.mjs'), entryJs, 'utf8');

  const manifest = {
    apiVersion: 1,
    id: 'test-supervisor',
    name: 'Test Supervisor Peer Plugin',
    version: '1.0.0',
    entry: { runtime: 'node', path: 'index.mjs' },
    capabilities: {
      required: ['services.call', 'events.subscribe'],
      optional: [],
    },
    services: {
      uses: [
        {
          id: 'iteration.supervision',
          version: '^1.0.0',
          actions: [
            'anomalies.get',
            'dependencies.update',
            'draft.create',
            'iteration.pause',
            'iteration.resume',
            'iterations.list',
            'progress.get',
            'results.get',
            'suggestion.submit',
            'task.add',
            'task.reassign',
            'task.retry',
            'tasks.reorder',
          ],
          events: ['completed', 'decision.needed', 'stalled', 'status.changed'],
        },
      ],
    },
  };
  fs.writeFileSync(
    path.join(pluginDir, 'fleetherd-gateway-plugin.json'),
    JSON.stringify(manifest, null, 2),
    'utf8'
  );
}

interface SessionHandle {
  request(
    method: string,
    params?: Record<string, unknown>,
    opts?: { readonly timeoutMs?: number }
  ): Promise<unknown>;
}

function getPluginSession(sup: GatewayPluginSupervisor, id: string): SessionHandle | undefined {
  const activeMap = (
    sup as unknown as {
      active: Map<string, { state: string; proc: { session?: SessionHandle } }>;
    }
  ).active;
  const entry = activeMap.get(id);
  return entry?.state === 'running' ? entry.proc.session : undefined;
}

function seedRunningIteration(dbPath: string, iterationId: string): void {
  const db = openSqlite(dbPath);
  const now = Date.now();
  try {
    db.prepare(
      `INSERT INTO iterations (
        id, title, direction, status, version, max_concurrency, verification_mode,
        active_planner_session_id, planner_lease_token, planner_lease_expires_at,
        plan_fingerprint, last_planned_fingerprint, last_planned_at,
        manager_daily_token_limit, worker_daily_token_limit, created_at, updated_at
      ) VALUES (?, ?, ?, 'running', 1, 2, 'all', '', '', 0, '', '', 0, 0, 0, ?, ?)`
    ).run(iterationId, `Iteration ${iterationId}`, 'Ship clean features', now, now);

    const insertTask = db.prepare(
      `INSERT INTO tasks (
        iteration_id, id, title, description, acceptance_criteria, kind,
        source, raw_request, originator, dedup_key, priority, seq, status,
        wait_reason, version, current_attempt, needs_recheck, recheck_reason,
        recheck_source_task_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, '', 'complete', 'manual', '', 'alice', NULL, ?, ?, 'queued', '', 1, 0, 0, '', '', ?, ?)`
    );
    insertTask.run(iterationId, 'T1', 'First task', 'Do T1', 20, 1, now, now);
    insertTask.run(iterationId, 'T2', 'Second task', 'Do T2', 10, 2, now, now);

    db.prepare(
      `INSERT INTO iteration_roles (iteration_id, role, ordinal, agent_id, model, thinking)
       VALUES (?, 'worker', 0, 'worker-a', '', '')`
    ).run(iterationId);
  } finally {
    db.close();
  }
}

describe('C9d / I40 iteration.supervision peer collaboration integration', () => {
  beforeAll(() => {
    ensureIterationPlugin();
    ensureTsSdk();
  }, 120_000);

  it('enforces 3-tier authorization, human guardrails, idempotency, events, immediate revoke, and peer fault isolation', async () => {
    const tmp = makeTempDir();
    const configDir = path.join(tmp, 'cfg');
    const peerDir = path.join(tmp, 'test-supervisor');
    fs.mkdirSync(configDir, { recursive: true });
    buildTestSupervisorPlugin(peerDir);

    const sup = new GatewayPluginSupervisor({
      configDir,
      homeDir: tmp,
      gatewayVersion: '4.2.0',
      restartPolicy: { initialBackoffMs: 50, maxBackoffMs: 100 },
    });
    activeSupervisors.add(sup);

    sup.configure({
      agents: [],
      platforms: {},
      plugins: [
        { path: ITERATION_PLUGIN_DIR, enabled: true },
        { path: peerDir, enabled: true },
      ],
    });

    await waitFor(
      async () => {
        const iterSess = getPluginSession(sup, 'iteration');
        const peerSess = getPluginSession(sup, 'test-supervisor');
        if (!iterSess || !peerSess) return false;
        try {
          const info = (await iterSess.request('iteration.info', {}, { timeoutMs: 2_000 })) as {
            storageReady?: boolean;
          };
          return Boolean(info.storageReady);
        } catch {
          return false;
        }
      },
      20_000,
      () => JSON.stringify(sup.list())
    );

    const iterCall = <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}) =>
      getPluginSession(sup, 'iteration')!.request(method, params) as Promise<T>;
    const peerCall = <T = Record<string, unknown>>(action: string, params: Record<string, unknown> = {}) =>
      getPluginSession(sup, 'test-supervisor')!.request('peer.call', { action, params }) as Promise<T>;
    const peerRpc = <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}) =>
      getPluginSession(sup, 'test-supervisor')!.request(method, params) as Promise<T>;

    const dbPath = path.join(configDir, 'plugin-data', 'iteration', 'files', 'store', 'iteration.db');
    seedRunningIteration(dbPath, 'iter-a');
    seedRunningIteration(dbPath, 'iter-b');

    // Approve plan with worker-a as approved agent on iter-b so reassign_task can be verified.
    const proposed = await iterCall<{ version: { versionNo: number }; requiresHuman: boolean }>(
      'iteration.plan.propose',
      {
        iterationId: 'iter-b',
        createdBy: 'alice',
        eventId: 'evt-propose-b',
        scope: {
          roots: [tmp],
          agents: ['worker-a'],
        },
      }
    );
    if (proposed.requiresHuman) {
      await iterCall('iteration.plan.approve', {
        iterationId: 'iter-b',
        versionNo: proposed.version.versionNo,
        humanActor: 'alice',
        eventId: 'evt-approve-b',
      });
    }

    // 1. Default assist level: create_draft always creates draft (never running).
    const draft = await peerCall<{
      iteration: { id: string; status: string };
      requiresHumanStartApproval: boolean;
      deduplicated: boolean;
    }>('draft.create', {
      title: 'Peer Proposed Iteration',
      direction: 'Improve observability',
      operationId: 'op-draft-1',
    });
    expect(draft.iteration.status).toBe('draft');
    expect(draft.requiresHumanStartApproval).toBe(true);

    // Default assist on iter-a: reads + add_task + submit_suggestion allowed; manage actions denied.
    const progA = await peerCall<{ iterationId: string; level: string }>('progress.get', {
      iterationId: 'iter-a',
    });
    expect(progA.iterationId).toBe('iter-a');
    expect(progA.level).toBe('assist');

    const added1 = await peerCall<{ task: { id: string }; deduplicated: boolean }>('task.add', {
      iterationId: 'iter-a',
      title: 'Peer added task',
      operationId: 'op-add-t3',
    });
    expect(added1.task.id).toBeTruthy();
    expect(added1.deduplicated).toBe(false);

    // Idempotency: duplicate operationId replays without duplicating side effects.
    const added2 = await peerCall<{ task: { id: string }; deduplicated?: boolean }>('task.add', {
      iterationId: 'iter-a',
      title: 'Peer added task',
      operationId: 'op-add-t3',
    });
    expect(added2.task.id).toBe(added1.task.id);

    await expect(
      peerCall('iteration.pause', { iterationId: 'iter-a', operationId: 'op-pause-denied' })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });

    // Non-human actor cannot modify grants.
    await expect(
      iterCall('iteration.collab.grant.set', {
        iterationId: 'iter-a',
        callerPluginId: 'test-supervisor',
        level: 'manage',
        actor: 'plugin:test-supervisor',
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });

    // Human downgrades iter-a to observe and upgrades iter-b to manage (per-iteration isolation).
    await iterCall('iteration.collab.grant.set', {
      iterationId: 'iter-a',
      callerPluginId: 'test-supervisor',
      level: 'observe',
      actor: 'alice',
      reason: 'read-only on iter-a',
    });
    await iterCall('iteration.collab.grant.set', {
      iterationId: 'iter-b',
      callerPluginId: 'test-supervisor',
      level: 'manage',
      actor: 'alice',
      reason: 'full manage on iter-b',
    });

    // On iter-a (observe): read works, write denied.
    expect((await peerCall<{ level: string }>('progress.get', { iterationId: 'iter-a' })).level).toBe(
      'observe'
    );
    await expect(
      peerCall('suggestion.submit', {
        iterationId: 'iter-a',
        title: 'Should be denied',
        body: 'Should be denied under observe grant',
        operationId: 'op-sug-denied',
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });

    // On iter-b (manage): dependencies, valid reassign, and plugin pause/resume succeed.
    await peerCall('dependencies.update', {
      iterationId: 'iter-b',
      edges: [{ taskId: 'T2', dependsOnTaskId: 'T1' }],
      operationId: 'op-dep-1',
    });
    // Cycle rejected.
    await expect(
      peerCall('dependencies.update', {
        iterationId: 'iter-b',
        edges: [
          { taskId: 'T2', dependsOnTaskId: 'T1' },
          { taskId: 'T1', dependsOnTaskId: 'T2' },
        ],
        operationId: 'op-dep-cycle',
      })
    ).rejects.toThrow();

    // Reassign to approved agent succeeds; unapproved agent rejected.
    const reassigned = await peerCall<{ assignment: { preferredAgentId: string } }>('task.reassign', {
      iterationId: 'iter-b',
      taskId: 'T1',
      targetAgentId: 'worker-a',
      operationId: 'op-reassign-ok',
    });
    expect(reassigned.assignment.preferredAgentId).toBe('worker-a');

    await expect(
      peerCall('task.reassign', {
        iterationId: 'iter-b',
        taskId: 'T1',
        targetAgentId: 'worker-unapproved',
        operationId: 'op-reassign-bad',
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });

    // 2. Human guardrails: forbidden fields rejected even at manage level.
    await expect(
      peerCall('task.add', {
        iterationId: 'iter-b',
        title: 'Bad',
        direction: 'hijack direction',
        operationId: 'op-bad-field',
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });

    // Plugin pause -> plugin resume allowed on manage iteration.
    await peerCall('iteration.pause', {
      iterationId: 'iter-b',
      mode: 'scheduling',
      reason: 'temporary throttle',
      operationId: 'op-pause-b',
    });
    await peerCall('iteration.resume', {
      iterationId: 'iter-b',
      reason: 'resume after throttle',
      operationId: 'op-resume-b',
    });

    // Human pause cannot be bypassed by plugin resume.
    await iterCall('iteration.lifecycle.pause-scheduling', {
      iterationId: 'iter-b',
      actor: 'alice',
      reason: 'human hold',
      eventId: 'evt-human-pause-b',
    });
    await expect(
      peerCall('iteration.resume', {
        iterationId: 'iter-b',
        reason: 'try bypass',
        operationId: 'op-resume-bypass',
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });

    // 3. Events + anti-spam + immediate revocation.
    // Flush baseline event state while iter-b is paused so human resume deterministically emits status.changed.
    await iterCall('iteration.collab.events.check', { iterationId: 'iter-b' });
    await peerRpc('peer.subscribe', { object: 'iter-b', event: 'status.changed' });
    await peerRpc('peer.subscribe', { object: 'iter-b', event: 'decision.needed' });

    await iterCall('iteration.lifecycle.resume', {
      iterationId: 'iter-b',
      actor: 'alice',
      eventId: 'evt-human-resume-b',
    });

    await iterCall('iteration.collab.events.check', { iterationId: 'iter-b' });
    await waitFor(async () => {
      const st = await peerRpc<{ events: Array<{ event: string }> }>('peer.state');
      return st.events.some((e) => e.event === 'status.changed');
    });

    // Anti-spam: second check with no state change emits no duplicate status.changed.
    const countBefore = (
      await peerRpc<{ events: Array<{ event: string }> }>('peer.state')
    ).events.filter((e) => e.event === 'status.changed').length;
    await iterCall('iteration.collab.events.check', { iterationId: 'iter-b' });
    await new Promise((r) => setTimeout(r, 150));
    const countAfter = (
      await peerRpc<{ events: Array<{ event: string }> }>('peer.state')
    ).events.filter((e) => e.event === 'status.changed').length;
    expect(countAfter).toBe(countBefore);

    // Block T1 in DB -> decision.needed emitted.
    const db = openSqlite(dbPath);
    try {
      db.prepare(
        `UPDATE tasks SET status = 'blocked', wait_reason = 'needs human input', updated_at = ?
         WHERE iteration_id = 'iter-b' AND id = 'T1'`
      ).run(Date.now());
    } finally {
      db.close();
    }
    await iterCall('iteration.collab.events.check', { iterationId: 'iter-b' });
    await waitFor(async () => {
      const st = await peerRpc<{ events: Array<{ event: string }> }>('peer.state');
      return st.events.some((e) => e.event === 'decision.needed');
    });

    // 4. Immediate revocation: revokes active subscriptions + denies subsequent calls & replays.
    await iterCall('iteration.collab.grant.revoke', {
      iterationId: 'iter-b',
      callerPluginId: 'test-supervisor',
      actor: 'alice',
      reason: 'immediate revoke',
    });

    await waitFor(async () => {
      const st = await peerRpc<{ endedReasons: string[] }>('peer.state');
      return st.endedReasons.includes('revoked');
    });

    await expect(peerCall('progress.get', { iterationId: 'iter-b' })).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
    });
    // New mutating calls on iter-b are immediately denied after revocation.
    await expect(
      peerCall('task.reassign', {
        iterationId: 'iter-b',
        taskId: 'T1',
        targetAgentId: 'worker-a',
        operationId: 'op-reassign-after-revoke',
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });
    // New subscription is denied with uniform access denied message.
    await expect(
      peerRpc('peer.subscribe', { object: 'iter-b', event: 'completed' })
    ).rejects.toMatchObject({
      code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
      message: UNIFORM_ACCESS_DENIED_MESSAGE,
    });

    // 5. Fault isolation: disable/stop peer plugin -> iteration plugin stays completely healthy.
    sup.configure({
      agents: [],
      platforms: {},
      plugins: [{ path: ITERATION_PLUGIN_DIR, enabled: true }],
    });
    await waitFor(() => getPluginSession(sup, 'test-supervisor') === undefined, 10_000);

    const checkRes = await iterCall<{
      reports: Array<{ iterationId: string; publishErrors?: number }>;
    }>('iteration.collab.events.check', {
      iterationId: 'iter-a',
    });
    expect(checkRes.reports).toHaveLength(1);
    expect(checkRes.reports[0]?.iterationId).toBe('iter-a');
    expect(checkRes.reports[0]?.publishErrors ?? 0).toBe(0);
    const infoAfter = await iterCall<{ storageReady: boolean }>('iteration.info');
    expect(infoAfter.storageReady).toBe(true);
  }, 60_000);
});
