import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { PublicScopeGrant } from '../../src/daemon/plugins/scope-grants.js';
import {
  ITERATION_PLUGIN_BIN,
  assertBuiltIterationPlugin,
  type RecordedButtonCard,
  type ScriptedScenario,
  type ScriptedTraceEvent,
} from './iteration-test-helpers.js';
import { REPO_ROOT, findPluginPids, killPidsBestEffort, waitFor } from './plugin-test-helpers.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const GATEWAY_CHILD_SCRIPT = path.join(THIS_DIR, 'iteration-gateway-child.ts');

export interface SqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}

export interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  exec(sql: string): void;
  close(): void;
}

export function openSqlite(dbPath: string): SqliteDatabase {
  const mod = createRequire(import.meta.url)('node:sqlite') as {
    DatabaseSync?: new (file: string) => SqliteDatabase;
  };
  if (!mod.DatabaseSync) {
    throw new Error('node:sqlite DatabaseSync is unavailable');
  }
  const db = new mod.DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout = 5000');
  return db;
}

function resolveTsxLoaderUrl(): string {
  const req = createRequire(path.join(REPO_ROOT, 'package.json'));
  return pathToFileURL(req.resolve('tsx')).href;
}

function initMainGitRepo(workDir: string): void {
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, 'README.md'), '# T3 crash recovery workspace\n', 'utf8');
  const git = (args: string[]): void => {
    execFileSync('git', args, { cwd: workDir, stdio: 'ignore' });
  };
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', 'iter-t3']);
  git(['config', 'user.email', 'iter-t3@example.test']);
  git(['add', '-A']);
  git(['-c', 'user.name=iter-t3', '-c', 'user.email=iter-t3@example.test', 'commit', '-qm', 'init']);
}

function buildCleanChildEnv(homeDir: string, configPath: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (
      k.startsWith('FLEETHERD_') ||
      k.startsWith('TALKCODE_') ||
      k === 'CLAUDECODE' ||
      k === 'CLAUDE_CODE_ENTRYPOINT'
    ) {
      continue;
    }
    if (v !== undefined) env[k] = v;
  }
  env['HOME'] = homeDir;
  env['FLEETHERD_CONFIG_FILE'] = configPath;
  env['FLEETHERD_NO_SKILL_LINK'] = '1';
  env['FLEETHERD_NO_AGY_STATUSLINE'] = '1';
  return env;
}

function isConfirmationCard(card: RecordedButtonCard): boolean {
  return (
    card.kind === 'dispatch' ||
    card.buttons.some((b) => b.id.startsWith('ptp:') || b.id.startsWith('gsg:'))
  );
}

export interface CrashMetrics {
  readonly workSessionsOpened: number;
  readonly verificationSessionsOpened: number;
  readonly dispatchesPerTask: Readonly<Record<string, number>>;
  readonly landingsPerTask: Readonly<Record<string, number>>;
  readonly managerCalls: number;
  readonly confirmationCardsAfterStartup: number;
  readonly targetTreeHash: string;
  readonly firstParentCommitCount: number;
  readonly taskCommitSubjects: readonly string[];
}

export interface ThreeTaskSetupOptions {
  readonly iterationId: string;
  readonly title?: string;
  readonly maxConcurrency?: number;
  readonly checkCommands?: readonly string[];
  readonly postCommands?: readonly string[];
  readonly autoStart?: boolean;
}

export interface CrashTestHarness {
  readonly rootDir: string;
  readonly configDir: string;
  readonly workDir: string;
  readonly scenarioFile: string;
  readonly traceFile: string;
  readonly stateFile: string;
  readonly iterationDbPath: string;
  gatewayPid(): number | undefined;
  pluginPid(): Promise<number | undefined>;
  cards(): readonly RecordedButtonCard[];
  confirmationCards(sinceIndex?: number): RecordedButtonCard[];
  setScenario(scenario: ScriptedScenario): void;
  readTrace(): ScriptedTraceEvent[];
  callIteration<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number
  ): Promise<T>;
  approveScopeGrantByClick(params: Record<string, unknown>): Promise<PublicScopeGrant>;
  setupThreeTaskIteration(opts: ThreeTaskSetupOptions): Promise<{
    readonly grant: PublicScopeGrant;
    readonly cardsIndexAfterStartup: number;
  }>;
  killPluginAndWaitRestart(): Promise<{ readonly oldPid: number; readonly newPid: number }>;
  killGatewayAndRestart(): Promise<{ readonly oldGatewayPid: number; readonly newGatewayPid: number }>;
  killBothAndRestart(): Promise<{
    readonly oldGatewayPid: number;
    readonly oldPluginPid: number;
    readonly newGatewayPid: number;
  }>;
  getTaskStatus(iterationId: string, taskId: string): string | undefined;
  getIterationStatus(iterationId: string): string | undefined;
  waitForAllAccepted(iterationId: string, taskIds?: readonly string[], timeoutMs?: number): Promise<void>;
  collectMetrics(iterationId: string, cardsIndexAfterStartup: number): CrashMetrics;
  recentLogs(): Promise<string[]>;
  stop(): Promise<void>;
}

interface PendingRpc {
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface StartCrashHarnessOptions {
  readonly agents?: readonly string[];
  readonly initialScenario?: ScriptedScenario;
  readonly agentPermissions?: 'full' | 'edits' | 'ask' | 'plan';
}

export function buildStandardThreeTaskScenario(overrides?: {
  readonly extraRules?: readonly Record<string, unknown>[];
}): ScriptedScenario {
  const baseRules: Record<string, unknown>[] = [
    ...(overrides?.extraRules ?? []),
    {
      id: 'worker-A',
      agentId: 'worker-a',
      cwdIncludes: '-A-a',
      action: {
        type: 'submit_result',
        status: 'succeeded',
        summary: 'Implemented task A',
        writeFiles: { 'a.txt': 'task A output\n' },
        gitCommitMessage: 'feat(A): add a.txt',
        artifacts: [{ kind: 'file', title: 'a.txt', relPath: 'a.txt' }],
      },
    },
    {
      id: 'worker-B',
      agentId: 'worker-a',
      cwdIncludes: '-B-a',
      action: {
        type: 'submit_result',
        status: 'succeeded',
        summary: 'Implemented task B',
        writeFiles: { 'b.txt': 'task B output\n' },
        gitCommitMessage: 'feat(B): add b.txt',
        artifacts: [{ kind: 'file', title: 'b.txt', relPath: 'b.txt' }],
      },
    },
    {
      id: 'worker-C',
      agentId: 'worker-a',
      cwdIncludes: '-C-a',
      action: {
        type: 'submit_result',
        status: 'succeeded',
        summary: 'Implemented task C',
        writeFiles: { 'c.txt': 'task C output\n' },
        gitCommitMessage: 'feat(C): add c.txt',
        artifacts: [{ kind: 'file', title: 'c.txt', relPath: 'c.txt' }],
      },
    },
    {
      id: 'reviewer-pass',
      agentId: 'reviewer-a',
      action: {
        type: 'submit_verification',
        verdict: 'pass',
        summary: 'Verified artifacts and git commit',
        evidence: [
          {
            kind: 'command',
            command: 'git status --short',
            exitCode: 0,
            summary: 'Clean worktree with committed output',
          },
        ],
      },
    },
  ];
  return { rules: baseRules as unknown as ScriptedScenario['rules'] };
}

export async function startCrashHarness(
  opts: StartCrashHarnessOptions = {}
): Promise<CrashTestHarness> {
  assertBuiltIterationPlugin();

  const agents = opts.agents && opts.agents.length > 0 ? [...opts.agents] : ['worker-a', 'reviewer-a'];
  const allowFrom = ['web:owner-1'];

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-t3-crash-'));
  const homeDir = path.join(rootDir, 'home');
  const configDir = path.join(rootDir, 'config');
  const configPath = path.join(configDir, 'config.yaml');
  const workDir = path.join(rootDir, 'workspace');
  const attachmentsDir = path.join(rootDir, 'attachments');
  const socketPath = path.join(configDir, 'daemon.sock');
  const conversationsPath = path.join(configDir, 'conversations.json');
  const scenarioFile = path.join(rootDir, 'scenario.json');
  const traceFile = path.join(rootDir, 'trace.jsonl');
  const stateFile = path.join(rootDir, 'scripted-state.json');
  const iterationDbPath = path.join(
    configDir,
    'plugin-data',
    'iteration',
    'files',
    'store',
    'iteration.db'
  );

  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(attachmentsDir, { recursive: true });
  initMainGitRepo(workDir);

  fs.writeFileSync(
    scenarioFile,
    JSON.stringify(opts.initialScenario ?? buildStandardThreeTaskScenario(), null, 2),
    'utf8'
  );
  fs.writeFileSync(traceFile, '', 'utf8');

  const allCards: RecordedButtonCard[] = [];
  const tsxLoaderUrl = resolveTsxLoaderUrl();
  const childEnv = buildCleanChildEnv(homeDir, configPath);

  let child: ChildProcess | undefined;
  let nextCmdId = 1;
  let pending = new Map<number, PendingRpc>();
  let childStderr = '';
  let stopped = false;

  const rejectAllPending = (reason: string): void => {
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(reason));
    }
    pending.clear();
  };

  const sendCmd = <T = Record<string, unknown>>(
    cmd: string,
    payload: Record<string, unknown> = {},
    timeoutMs = 20_000
  ): Promise<T> =>
    new Promise((resolve, reject) => {
      if (!child || child.exitCode !== null || !child.connected) {
        reject(new Error(`gateway child is not running for cmd ${cmd}`));
        return;
      }
      const id = nextCmdId++;
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`gateway child cmd ${cmd} timed out after ${timeoutMs}ms; stderr=${childStderr.slice(-600)}`));
        }
      }, timeoutMs);
      pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      child.send({ id, cmd, payload });
    });

  const spawnGateway = async (): Promise<void> => {
    childStderr = '';
    pending = new Map();
    const proc = spawn(process.execPath, ['--import', tsxLoaderUrl, GATEWAY_CHILD_SCRIPT], {
      cwd: REPO_ROOT,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    });
    child = proc;

    proc.stderr?.on('data', (chunk: Buffer) => {
      childStderr += chunk.toString('utf8');
      if (childStderr.length > 16_000) {
        childStderr = childStderr.slice(-8_000);
      }
    });

    let helloResolve: (() => void) | undefined;
    const helloPromise = new Promise<void>((resolve, reject) => {
      helloResolve = resolve;
      proc.once('exit', (code, sig) => {
        rejectAllPending(`gateway child exited (code=${String(code)}, signal=${String(sig)})`);
        reject(new Error(`gateway child exited before hello (code=${String(code)}, sig=${String(sig)}): ${childStderr}`));
      });
    });

    proc.on('message', (raw: unknown) => {
      const msg = raw as Record<string, unknown>;
      if (!msg || typeof msg !== 'object') return;
      if (msg['type'] === 'hello') {
        helloResolve?.();
        return;
      }
      if (msg['type'] === 'card' && msg['card']) {
        allCards.push(msg['card'] as RecordedButtonCard);
        return;
      }
      if (msg['type'] === 'reply' && typeof msg['id'] === 'number') {
        const waiter = pending.get(msg['id']);
        if (!waiter) return;
        pending.delete(msg['id']);
        clearTimeout(waiter.timer);
        if (msg['ok']) {
          waiter.resolve(msg['result']);
        } else {
          waiter.reject(new Error(String(msg['error'] ?? 'gateway child error')));
        }
      }
    });

    await helloPromise;
    await sendCmd(
      'boot',
      {
        workDir,
        attachmentsDir,
        socketPath,
        conversationsPath,
        scenarioFile,
        traceFile,
        stateFile,
        agents,
        agentPermissions: opts.agentPermissions,
        allowFrom,
      },
      25_000
    );
  };

  try {
    await spawnGateway();
  } catch (err) {
    fs.rmSync(rootDir, { recursive: true, force: true });
    throw err;
  }

  const waitChildExit = (proc: ChildProcess): Promise<void> =>
    new Promise((resolve) => {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        resolve();
        return;
      }
      proc.once('exit', () => resolve());
    });

  const getPluginPid = async (): Promise<number | undefined> => {
    const res = await sendCmd<{ pluginPid: number | null }>('pluginPid', {}, 5_000);
    return res.pluginPid ?? undefined;
  };

  const callIteration = async <T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15_000
  ): Promise<T> => sendCmd<T>('callIteration', { method, params, timeoutMs }, timeoutMs + 5_000);

  const approveScopeGrantByClick = async (
    params: Record<string, unknown>
  ): Promise<PublicScopeGrant> =>
    sendCmd<PublicScopeGrant>('approveScopeGrantByClick', params, 15_000);

  const seedThreeTasks = (optsInput: ThreeTaskSetupOptions): void => {
    const db = openSqlite(iterationDbPath);
    const now = Date.now();
    try {
      db.prepare(
        `INSERT INTO iterations (
          id, title, direction, status, version, max_concurrency, verification_mode,
          active_planner_session_id, planner_lease_token, planner_lease_expires_at,
          plan_fingerprint, last_planned_fingerprint, last_planned_at,
          manager_daily_token_limit, worker_daily_token_limit, created_at, updated_at
        ) VALUES (?, ?, 'T3 crash recovery', 'draft', 1, ?, 'all', '', '', 0, '', '', 0, 0, 0, ?, ?)`
      ).run(
        optsInput.iterationId,
        optsInput.title ?? `T3 ${optsInput.iterationId}`,
        optsInput.maxConcurrency ?? 2,
        now,
        now
      );

      const insRole = db.prepare(
        `INSERT INTO iteration_roles (iteration_id, role, ordinal, agent_id, model, thinking)
         VALUES (?, ?, ?, ?, '', '')`
      );
      insRole.run(optsInput.iterationId, 'worker', 1, 'worker-a');
      insRole.run(optsInput.iterationId, 'reviewer', 1, 'reviewer-a');

      const insTask = db.prepare(
        `INSERT INTO tasks (
          iteration_id, id, title, description, acceptance_criteria, kind,
          source, raw_request, originator, dedup_key, priority, seq, status,
          wait_reason, version, current_attempt, needs_recheck, recheck_reason,
          recheck_source_task_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'complete', 'manual', '', 'owner-1', NULL, ?, ?, 'queued', '', 1, 0, 0, '', '', ?, ?)`
      );
      insTask.run(optsInput.iterationId, 'A', 'Task A (upstream)', 'Create a.txt', 'a.txt committed', 30, 1, now, now);
      insTask.run(optsInput.iterationId, 'B', 'Task B (depends on A)', 'Create b.txt', 'b.txt committed', 20, 2, now, now);
      insTask.run(optsInput.iterationId, 'C', 'Task C (independent)', 'Create c.txt', 'c.txt committed', 10, 3, now, now);

      db.prepare(
        `INSERT INTO task_dependencies (iteration_id, task_id, depends_on_task_id, created_at)
         VALUES (?, 'B', 'A', ?)`
      ).run(optsInput.iterationId, now);
    } finally {
      db.close();
    }
  };

  return {
    rootDir,
    configDir,
    workDir,
    scenarioFile,
    traceFile,
    stateFile,
    iterationDbPath,

    gatewayPid: () => child?.pid,
    pluginPid: getPluginPid,
    cards: () => allCards,
    confirmationCards: (sinceIndex = 0) => allCards.slice(sinceIndex).filter(isConfirmationCard),

    setScenario(scenario: ScriptedScenario): void {
      fs.writeFileSync(scenarioFile, JSON.stringify(scenario, null, 2), 'utf8');
    },

    readTrace(): ScriptedTraceEvent[] {
      if (!fs.existsSync(traceFile)) return [];
      return fs
        .readFileSync(traceFile, 'utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line) as ScriptedTraceEvent);
    },

    callIteration,
    approveScopeGrantByClick,

    async setupThreeTaskIteration(setupOpts: ThreeTaskSetupOptions) {
      const iterId = setupOpts.iterationId;
      seedThreeTasks(setupOpts);

      const proposed = await callIteration<{ version: { versionNo: number }; requiresHuman: boolean }>(
        'iteration.plan.propose',
        { iterationId: iterId, createdBy: 'owner-1', eventId: `evt-propose-${iterId}` }
      );
      if (proposed.requiresHuman) {
        await callIteration('iteration.plan.approve', {
          iterationId: iterId,
          versionNo: proposed.version.versionNo,
          humanActor: 'owner-1',
          eventId: `evt-approve-${iterId}`,
        });
      }

      const grant = await approveScopeGrantByClick({
        scopeId: iterId,
        host: 'local',
        roots: [workDir],
        agents: ['worker-a', 'reviewer-a'],
        purposes: ['work', 'review'],
        ...(setupOpts.checkCommands || setupOpts.postCommands
          ? {
              commands: {
                ...(setupOpts.checkCommands ? { check: [...setupOpts.checkCommands] } : {}),
                ...(setupOpts.postCommands ? { post: [...setupOpts.postCommands] } : {}),
              },
            }
          : {}),
        git: {
          targetBranches: ['main'],
          branchPrefixes: ['iter/'],
          allowPush: false,
          allowCheckoutFastForward: true,
        },
      });

      const cardsIndexAfterStartup = allCards.length;

      await callIteration('iteration.acceptance.policy.set', {
        iterationId: iterId,
        mode: 'auto',
        actor: 'human:owner-1',
      });
      await callIteration('iteration.scheduler.config.set', {
        iterationId: iterId,
        platform: 'web',
        channel: 'main',
        host: 'local',
        cwd: workDir,
        repoRoot: workDir,
        baseRef: 'main',
        useWorktree: true,
        grantId: grant.grantId,
        scopeId: iterId,
        purpose: 'work',
        approvedAgents: ['worker-a', 'reviewer-a'],
      });
      await callIteration('iteration.landing.config.set', {
        iterationId: iterId,
        host: 'local',
        repoRoot: workDir,
        targetRef: 'main',
        grantId: grant.grantId,
        ...(setupOpts.checkCommands ? { checkCommands: [...setupOpts.checkCommands] } : {}),
        ...(setupOpts.postCommands ? { postCommands: [...setupOpts.postCommands] } : {}),
      });
      await callIteration('iteration.profile.apply-preset', {
        iterationId: iterId,
        presetId: 'checklist',
      });

      if (setupOpts.autoStart !== false) {
        await callIteration('iteration.profile.start', {
          iterationId: iterId,
          actor: 'human:owner-1',
        });
      }

      return { grant, cardsIndexAfterStartup };
    },

    async killPluginAndWaitRestart() {
      const oldPid = await getPluginPid();
      if (!oldPid) throw new Error('No running iteration plugin PID found');
      process.kill(oldPid, 'SIGKILL');
      const newPid = await waitFor(
        async () => {
          const pid = await getPluginPid().catch(() => undefined);
          if (!pid || pid === oldPid) return false;
          try {
            const info = await callIteration<{ storageReady?: boolean }>('iteration.info', {}, 2_000);
            return info.storageReady ? pid : false;
          } catch {
            return false;
          }
        },
        {
          timeoutMs: 20_000,
          intervalMs: 100,
          label: 'iteration plugin auto-restart after SIGKILL',
        }
      );
      return { oldPid, newPid };
    },

    async killGatewayAndRestart() {
      const proc = child;
      const oldGatewayPid = proc?.pid;
      if (!proc || !oldGatewayPid) throw new Error('No running gateway child');
      const oldPluginPids = findPluginPids(oldGatewayPid, ITERATION_PLUGIN_BIN);
      process.kill(oldGatewayPid, 'SIGKILL');
      await waitChildExit(proc);
      // Give the old plugin a moment to observe EOF and exit; force-clean only if orphaned.
      await new Promise((r) => setTimeout(r, 150));
      killPidsBestEffort(oldPluginPids);
      await spawnGateway();
      return { oldGatewayPid, newGatewayPid: child!.pid! };
    },

    async killBothAndRestart() {
      const proc = child;
      const oldGatewayPid = proc?.pid;
      if (!proc || !oldGatewayPid) throw new Error('No running gateway child');
      const oldPluginPid = await getPluginPid();
      if (!oldPluginPid) throw new Error('No running iteration plugin PID found');
      process.kill(oldPluginPid, 'SIGKILL');
      process.kill(oldGatewayPid, 'SIGKILL');
      await waitChildExit(proc);
      await spawnGateway();
      return { oldGatewayPid, oldPluginPid, newGatewayPid: child!.pid! };
    },

    getTaskStatus(iterationId: string, taskId: string): string | undefined {
      const db = openSqlite(iterationDbPath);
      try {
        const row = db
          .prepare(`SELECT status FROM tasks WHERE iteration_id = ? AND id = ?`)
          .get(iterationId, taskId);
        return typeof row?.['status'] === 'string' ? row['status'] : undefined;
      } finally {
        db.close();
      }
    },

    getIterationStatus(iterationId: string): string | undefined {
      const db = openSqlite(iterationDbPath);
      try {
        const row = db.prepare(`SELECT status FROM iterations WHERE id = ?`).get(iterationId);
        return typeof row?.['status'] === 'string' ? row['status'] : undefined;
      } finally {
        db.close();
      }
    },

    async waitForAllAccepted(
      iterationId: string,
      taskIds: readonly string[] = ['A', 'B', 'C'],
      timeoutMs = 45_000
    ): Promise<void> {
      await waitFor(
        () => {
          const db = openSqlite(iterationDbPath);
          try {
            const rows = db
              .prepare(`SELECT id, status FROM tasks WHERE iteration_id = ?`)
              .all(iterationId);
            const map = new Map<string, string>();
            for (const r of rows) {
              map.set(String(r['id']), String(r['status']));
            }
            return taskIds.every((id) => map.get(id) === 'accepted');
          } finally {
            db.close();
          }
        },
        {
          timeoutMs,
          intervalMs: 120,
          label: `all tasks accepted (${taskIds.join(',')})`,
          diagnose: () => {
            const db = openSqlite(iterationDbPath);
            try {
              const tasks = db.prepare(`SELECT id, status, wait_reason, current_attempt FROM tasks WHERE iteration_id = ?`).all(iterationId);
              const attempts = db.prepare(`SELECT task_id, attempt_no, state, outcome_reason, topic_id FROM attempt_sessions WHERE iteration_id = ?`).all(iterationId);
              const verifications = db.prepare(`SELECT task_id, attempt_no, verification_no, outcome, outcome_reason FROM verification_runs WHERE iteration_id = ?`).all(iterationId);
              const landings = db.prepare(`SELECT task_id, attempt_no, state, failure_reason FROM landing_runs WHERE iteration_id = ?`).all(iterationId);
              const recovery = db.prepare(`SELECT * FROM task_recovery_states WHERE iteration_id = ?`).all(iterationId);
              const recoveryLog = db.prepare(`SELECT task_id, attempt_no, action, from_agent_id, to_agent_id, detail_json, created_at FROM recovery_audit_log WHERE iteration_id = ? ORDER BY created_at`).all(iterationId);
              const traceLines = fs.existsSync(traceFile)
                ? fs.readFileSync(traceFile, 'utf8').trim().split('\n').slice(-10)
                : [];
              return JSON.stringify({ tasks, attempts, verifications, landings, recovery, recoveryLog, traceTail: traceLines });
            } finally {
              db.close();
            }
          },
        }
      );
    },

    collectMetrics(iterationId: string, cardsIndexAfterStartup: number): CrashMetrics {
      const db = openSqlite(iterationDbPath);
      try {
        const attemptRows = db
          .prepare(`SELECT task_id, topic_id FROM attempt_sessions WHERE iteration_id = ?`)
          .all(iterationId);
        const dispatchesPerTask: Record<string, number> = { A: 0, B: 0, C: 0 };
        const workTopics = new Set<string>();
        for (const r of attemptRows) {
          const tid = String(r['task_id']);
          dispatchesPerTask[tid] = (dispatchesPerTask[tid] ?? 0) + 1;
          const topic = String(r['topic_id'] ?? '');
          if (topic) workTopics.add(topic);
        }

        const verifyRows = db
          .prepare(`SELECT topic_id FROM verification_runs WHERE iteration_id = ? AND topic_id != ''`)
          .all(iterationId);
        const verifyTopics = new Set<string>(verifyRows.map((r) => String(r['topic_id'])));

        const landingRows = db
          .prepare(`SELECT task_id FROM landing_runs WHERE iteration_id = ? AND state = 'landed'`)
          .all(iterationId);
        const landingsPerTask: Record<string, number> = { A: 0, B: 0, C: 0 };
        for (const r of landingRows) {
          const tid = String(r['task_id']);
          landingsPerTask[tid] = (landingsPerTask[tid] ?? 0) + 1;
        }

        const mgrRow = db
          .prepare(
            `SELECT COUNT(*) AS sessions, COALESCE(SUM(turn_count), 0) AS turns FROM manager_sessions WHERE iteration_id = ?`
          )
          .get(iterationId);
        const managerCalls = Number(mgrRow?.['sessions'] ?? 0) + Number(mgrRow?.['turns'] ?? 0);

        const targetTreeHash = execFileSync('git', ['rev-parse', 'main^{tree}'], {
          cwd: workDir,
          encoding: 'utf8',
        }).trim();
        const firstParentCommitCount = Number(
          execFileSync('git', ['rev-list', '--first-parent', '--count', 'main'], {
            cwd: workDir,
            encoding: 'utf8',
          }).trim()
        );
        const rawSubjects = execFileSync('git', ['log', '--no-merges', '--format=%s', 'main'], {
          cwd: workDir,
          encoding: 'utf8',
        })
          .split('\n')
          .map((s) => s.trim())
          .filter((s) => s && s !== 'init')
          .sort();

        return {
          workSessionsOpened: workTopics.size,
          verificationSessionsOpened: verifyTopics.size,
          dispatchesPerTask,
          landingsPerTask,
          managerCalls,
          confirmationCardsAfterStartup: allCards.slice(cardsIndexAfterStartup).filter(isConfirmationCard).length,
          targetTreeHash,
          firstParentCommitCount,
          taskCommitSubjects: rawSubjects,
        };
      } finally {
        db.close();
      }
    },

    async recentLogs(): Promise<string[]> {
      try {
        const res = await sendCmd<{ logs: string[] }>('recentLogs', {}, 5_000);
        return res.logs;
      } catch {
        return [];
      }
    },

    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      const gwPid = child?.pid;
      const pluginPids = gwPid ? findPluginPids(gwPid, ITERATION_PLUGIN_BIN) : [];
      try {
        if (child && child.exitCode === null) {
          await sendCmd('stop', {}, 5_000).catch(() => undefined);
          await Promise.race([
            waitChildExit(child),
            new Promise((r) => setTimeout(r, 2_000)),
          ]);
          if (child.exitCode === null) {
            process.kill(child.pid!, 'SIGKILL');
          }
        }
      } finally {
        killPidsBestEffort(pluginPids);
        fs.rmSync(rootDir, { recursive: true, force: true });
      }
    },
  };
}
