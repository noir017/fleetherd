import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WebuiConfigSchema } from '../../src/config/platform-schemas.js';
import { parseConfig, type Config } from '../../src/config/schema.js';
import { buildGatewayPluginsPanel, buildGatewayPluginViewsPanel } from '../../src/daemon/plugins/panel.js';
import {
  GatewayPluginSupervisor,
  type GatewayPluginSupervisorConfig,
} from '../../src/daemon/plugins/supervisor.js';
import { loadAssets } from '../../src/platform/webui/assets.js';
import { WebAuth } from '../../src/platform/webui/auth.js';
import { WebRoom, type WebuiInstance } from '../../src/platform/webui/room.js';
import { createWebServer, type WebServer } from '../../src/platform/webui/server.js';
import { TerminalSessions } from '../../src/platform/webui/terminal-sessions.js';
import { TopicStore } from '../../src/platform/webui/topics.js';
import { assertBuiltIterationPlugin, ITERATION_PLUGIN_DIR } from './iteration-test-helpers.js';

const runningServers: WebServer[] = [];
const activeSupervisors: GatewayPluginSupervisor[] = [];
const tmpDirs: string[] = [];

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('no port'));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function login(baseUrl: string, token: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  expect(res.status).toBe(200);
  const raw = res.headers.get('set-cookie');
  expect(raw).toBeTruthy();
  return raw!.split(';')[0]!;
}

afterEach(async () => {
  await Promise.all(runningServers.splice(0).map((s) => s.stop()));
  while (activeSupervisors.length > 0) {
    await activeSupervisors.pop()!.stop();
  }
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe('iteration D1d views integration (I43)', () => {
  beforeAll(() => {
    assertBuiltIterationPlugin();
  });

  it('serves DAG and plan review views, rejects cycles and stale approvals, and persists edits', async () => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-iter-d1d-'));
    tmpDirs.push(configDir);

    const token = 'test-secret-token-for-iteration-d1d';
    const cfg = parseConfig({
      agents: [{ id: 'main', harness: 'claude', cwd: path.join(configDir, 'agent-main') }],
      platforms: { web: { type: 'webui', port: 8787, token } },
      routing: { default: 'main' },
      plugins: [{ path: ITERATION_PLUGIN_DIR, enabled: true }],
    }) as Config;
    const supCfg: GatewayPluginSupervisorConfig = {
      agents: cfg.agents,
      platforms: cfg.platforms,
      plugins: cfg.plugins,
    };

    const supervisor = new GatewayPluginSupervisor({
      gatewayVersion: '4.2.0',
      configDir,
      getViewUiAssets: (v) => (v === 1 ? { js: '/* test-ui */', css: '' } : null),
    });
    activeSupervisors.push(supervisor);
    supervisor.configure(supCfg);

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (supervisor.list().find((p) => p.id === 'iteration')?.state === 'running') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const snap = supervisor.list().find((p) => p.id === 'iteration');
    expect(snap?.state).toBe('running');
    expect(snap?.capabilities, JSON.stringify(snap)).toContain('ui.views');

    const callIterationRpc = async (method: string, params: Record<string, unknown>) => {
      const sup = supervisor as unknown as {
        active?: Map<string, { proc?: { session?: { request(m: string, p?: Record<string, unknown>): Promise<unknown> } } }>;
      };
      const sess = sup.active?.get('iteration')?.proc?.session;
      if (!sess) throw new Error('iteration plugin session unavailable');
      return await sess.request(method, params);
    };

    // Wait for storageReady, then seed iteration/tasks/edge in SQLite and propose v1 via RPC
    const infoDeadline = Date.now() + 8000;
    while (Date.now() < infoDeadline) {
      const info = (await callIterationRpc('iteration.info', {})) as { storageReady?: boolean };
      if (info.storageReady) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const dbPath = path.join(configDir, 'plugin-data', 'iteration', 'files', 'store', 'iteration.db');
    expect(fs.existsSync(dbPath)).toBe(true);

    const sqliteMod = createRequire(import.meta.url)('node:sqlite') as {
      DatabaseSync: new (file: string) => {
        exec(sql: string): void;
        prepare(sql: string): { run(...args: unknown[]): unknown };
        close(): void;
      };
    };
    const db = new sqliteMod.DatabaseSync(dbPath);
    try {
      db.exec('PRAGMA busy_timeout = 5000;');
      const now = Date.now();
      db.prepare(
        `INSERT INTO iterations (id, title, direction, status, version, max_concurrency, verification_mode, plan_fingerprint, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, 2, 'all', 'fp-init', ?, ?)`,
      ).run('iter-d1d', 'D1d E2E', 'Deliver DAG and plan review UI', 'running', now, now);

      const insTask = db.prepare(
        `INSERT INTO tasks (iteration_id, id, title, description, acceptance_criteria, kind, source, priority, seq, status, version, current_attempt, needs_recheck, created_at, updated_at)
         VALUES (?, ?, ?, '', ?, 'complete', ?, ?, ?, 'queued', 1, 0, 0, ?, ?)`,
      );
      insTask.run('iter-d1d', 'T1', 'Prepare database', 'Migration clean', 'manual', 10, 1, now, now);
      insTask.run('iter-d1d', 'T2', 'Build API', 'Unit tests pass', 'goal', 8, 2, now, now);
      insTask.run('iter-d1d', 'T3', 'Build UI', 'No overflow', 'goal', 5, 3, now, now);

      db.prepare(
        `INSERT INTO task_dependencies (iteration_id, task_id, depends_on_task_id, created_at) VALUES (?, ?, ?, ?)`,
      ).run('iter-d1d', 'T2', 'T1', now);
    } finally {
      db.close();
    }

    await callIterationRpc('iteration.plan.propose', {
      iterationId: 'iter-d1d',
      createdBy: 'agent:manager',
    });

    const port = await freePort();
    const webCfg = WebuiConfigSchema.parse({ type: 'webui', port, token });
    const instance: WebuiInstance = { ...webCfg, id: 'webui', host: '127.0.0.1', port };
    const topics = new TopicStore(path.join(configDir, 'topics.json'));
    const room = new WebRoom(instance, topics);
    room.useGatewayPlugins(buildGatewayPluginsPanel(supervisor, { locale: () => room.currentLocale() }));
    room.useGatewayPluginViews(buildGatewayPluginViewsPanel(supervisor));
    const server = createWebServer(
      room,
      new WebAuth({ token: instance.token }),
      instance,
      { enabled: false, socket: '/nonexistent.sock', sessions: new TerminalSessions(undefined) },
      undefined,
      undefined,
      loadAssets(path.join(configDir, 'no-assets')),
    );
    await server.start();
    runningServers.push(server);

    const baseUrl = `http://127.0.0.1:${port}`;
    const cookie = await login(baseUrl, token);

    // Open view
    const openRes = await fetch(`${baseUrl}/api/gateway-plugins/views/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ plugin: 'iteration', view: 'iterations' }),
    });
    expect(openRes.status, await openRes.clone().text()).toBe(200);
    const opened = (await openRes.json()) as { ok: boolean; instance: string; url: string };
    expect(opened.ok).toBe(true);

    const viewCall = async (method: string, params: Record<string, unknown>) => {
      const res = await fetch(`${baseUrl}/api/gateway-plugins/views/call`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ instance: opened.instance, method, params }),
      });
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };

    // 1. DAG get + add valid edge + reject cycle
    const dag1 = await viewCall('ui.iteration.dag.get', { iterationId: 'iter-d1d' });
    expect(dag1.status).toBe(200);
    const dag1Result = dag1.body.result as { summary: { totalTasks: number; totalEdges: number } };
    expect(dag1Result.summary.totalTasks).toBe(3);
    expect(dag1Result.summary.totalEdges).toBe(1);

    const dagAdd = await viewCall('ui.iteration.dag.update', {
      iterationId: 'iter-d1d',
      add: [{ taskId: 'T3', dependsOnTaskId: 'T2' }],
    });
    expect(dagAdd.status).toBe(200);
    expect((dagAdd.body.result as { summary: { totalEdges: number; layerCount: number } }).summary).toMatchObject({
      totalEdges: 2,
      layerCount: 3,
    });

    const dagCycle = await viewCall('ui.iteration.dag.update', {
      iterationId: 'iter-d1d',
      add: [{ taskId: 'T1', dependsOnTaskId: 'T3' }],
    });
    expect(dagCycle.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(dagCycle.body)).toContain('dag_cycle');

    // 2. Plan review: firstReviewPromise, stale fingerprint rejected, valid approve succeeds
    const plan1 = await viewCall('ui.iteration.plan.get', { iterationId: 'iter-d1d' });
    expect(plan1.status).toBe(200);
    const plan1Res = plan1.body.result as {
      firstReviewPromise: boolean;
      pendingVersionNo: number;
      selected: { summary: { planFingerprint: string } };
    };
    expect(plan1Res.firstReviewPromise).toBe(true);
    expect(plan1Res.pendingVersionNo).toBe(1);

    const staleApprove = await viewCall('ui.iteration.plan.approve', {
      iterationId: 'iter-d1d',
      versionNo: 1,
      expectedFingerprint: 'wrong-fingerprint',
    });
    expect(staleApprove.status).toBeGreaterThanOrEqual(400);

    const okApprove = await viewCall('ui.iteration.plan.approve', {
      iterationId: 'iter-d1d',
      versionNo: 1,
      expectedFingerprint: plan1Res.selected.summary.planFingerprint,
    });
    expect(okApprove.status).toBe(200);
    const okApproveRes = okApprove.body.result as { activeVersionNo: number; firstReviewPromise: boolean };
    expect(okApproveRes.activeVersionNo).toBe(1);
    expect(okApproveRes.firstReviewPromise).toBe(false);

    // 3. Propose v2 with direction change -> old plan keeps running; edit & approve -> v3 active
    await callIterationRpc('iteration.plan.propose', {
      iterationId: 'iter-d1d',
      createdBy: 'agent:manager',
      snapshot: {
        direction: 'Deliver DAG, plan review, and mobile polish',
        tasks: [
          { id: 'T1', title: 'Prepare database', acceptanceCriteria: 'Migration + rollback clean', source: 'manual', priority: 10 },
          { id: 'T2', title: 'Build API', acceptanceCriteria: 'Unit tests pass', source: 'goal', priority: 8 },
          { id: 'T3', title: 'Build UI', acceptanceCriteria: 'No overflow', source: 'goal', priority: 5 },
        ],
        edges: [
          { taskId: 'T2', dependsOnTaskId: 'T1' },
          { taskId: 'T3', dependsOnTaskId: 'T2' },
        ],
      },
    });

    const plan2 = await viewCall('ui.iteration.plan.get', { iterationId: 'iter-d1d' });
    expect(plan2.status).toBe(200);
    const plan2Res = plan2.body.result as {
      oldPlanRunning: boolean;
      activeVersionNo: number;
      pendingVersionNo: number;
      selected: {
        summary: { planFingerprint: string };
        diff: { directionChanged: boolean; criteriaChangedCount: number };
        editableSnapshot: { direction: string; tasks: { id: string; title: string; acceptanceCriteria?: string }[]; edges: { taskId: string; dependsOnTaskId: string }[] };
      };
    };
    expect(plan2Res.oldPlanRunning).toBe(true);
    expect(plan2Res.activeVersionNo).toBe(1);
    expect(plan2Res.pendingVersionNo).toBe(2);
    expect(plan2Res.selected.diff.directionChanged).toBe(true);
    expect(plan2Res.selected.diff.criteriaChangedCount).toBe(1);

    const editedSnap = {
      ...plan2Res.selected.editableSnapshot,
      direction: 'Deliver DAG, plan review, and verified mobile polish',
    };
    const editApprove = await viewCall('ui.iteration.plan.edit_approve', {
      iterationId: 'iter-d1d',
      versionNo: 2,
      expectedFingerprint: plan2Res.selected.summary.planFingerprint,
      snapshot: editedSnap,
      note: 'Adjusted direction wording',
    });
    expect(editApprove.status).toBe(200);
    const editRes = editApprove.body.result as { activeVersionNo: number; pendingVersionNo: number };
    expect(editRes.activeVersionNo).toBe(3);
    expect(editRes.pendingVersionNo).toBe(0);

    // Reload consistency check
    const planReload = await viewCall('ui.iteration.plan.get', { iterationId: 'iter-d1d' });
    expect((planReload.body.result as { activeVersionNo: number }).activeVersionNo).toBe(3);
  });
});
