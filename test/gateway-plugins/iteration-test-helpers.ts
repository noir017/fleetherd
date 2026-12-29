import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseConfig, type Config } from '../../src/config/schema.js';
import { createAcpAgentFactory } from '../../src/daemon/agent-acp.js';
import { ConversationStore } from '../../src/daemon/conversation-store.js';
import { Daemon } from '../../src/daemon/daemon.js';
import type { PublicScopeGrant } from '../../src/daemon/plugins/scope-grants.js';
import type { PlatformAdapter, PlatformCapabilities, SendOptions } from '../../src/platform/adapter.js';
import type {
  ButtonInteraction,
  ButtonSpec,
  ConversationAddress,
  InboundMessage,
  MessageRef,
  SettingsScreen,
} from '../../src/types.js';
import {
  REPO_ROOT,
  findPluginPids,
  killPidsBestEffort,
  waitFor,
} from './plugin-test-helpers.js';
import { ensureIterationPlugin } from './ensure-artifacts.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const ITERATION_PLUGIN_DIR = path.join(REPO_ROOT, 'plugins', 'iteration');
export const ITERATION_PLUGIN_BIN = path.join(ITERATION_PLUGIN_DIR, 'bin', 'iteration');
export const SCRIPTED_ACP_AGENT_SCRIPT = path.join(THIS_DIR, 'scripted-acp-agent.mjs');

interface SqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}

interface SqliteDatabase {
  prepare(sql: string): SqliteStatement;
  exec(sql: string): void;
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

/** Ensure plugins/iteration/bin/iteration is built for the current host arch and up to date. */
export function assertBuiltIterationPlugin(): void {
  ensureIterationPlugin();
}

export interface ScriptedArtifactSpec {
  readonly kind: 'file' | 'directory' | 'git_commit' | 'link';
  readonly title?: string;
  readonly relPath?: string;
  readonly commitSha?: string;
  readonly linkUrl?: string;
}

export type ScriptedAction =
  | {
      readonly type: 'submit_result';
      readonly status?: 'succeeded' | 'failed';
      readonly summary: string;
      readonly artifacts?: readonly ScriptedArtifactSpec[];
      readonly artifactsJson?: string;
      readonly errorMessage?: string;
      readonly receiptId?: string;
      readonly writeFiles?: Readonly<Record<string, string>>;
      /** New file by the one it is a copy of, both from the working directory. */
      readonly copyFiles?: Readonly<Record<string, string>>;
      readonly gitCommitMessage?: string;
      readonly toolName?: string;
      readonly toolArgs?: Readonly<Record<string, unknown>>;
      readonly verifyToolsAfterSubmit?: boolean;
      readonly text?: string;
      readonly touchFile?: string;
    }
  | {
      readonly type: 'submit_verification';
      readonly verdict: 'pass' | 'reject';
      readonly summary: string;
      readonly evidence?: readonly Record<string, unknown>[];
      readonly evidenceJson?: string;
      readonly findings?: readonly string[];
      readonly findingsJson?: string;
      readonly requestHumanAccept?: boolean;
      readonly humanAcceptReason?: string;
      readonly verdictId?: string;
      readonly toolName?: string;
      readonly text?: string;
      readonly touchFile?: string;
    }
  | {
      readonly type: 'no_submit';
      readonly text?: string;
    }
  | {
      readonly type: 'error';
      readonly message?: string;
      readonly code?: number;
      readonly data?: Record<string, unknown>;
    }
  | {
      readonly type: 'quota_exhausted';
      readonly mode?: 'rpc_error' | 'message';
      readonly message?: string;
      readonly code?: number;
      readonly data?: Record<string, unknown>;
    }
  | {
      readonly type: 'slow';
      readonly delayMs?: number;
      readonly waitForFile?: string;
      readonly touchFile?: string;
      readonly partialText?: string;
      readonly then?: ScriptedAction;
    }
  | {
      readonly type: 'crash';
      readonly delayMs?: number;
      readonly exitCode?: number;
      readonly partialText?: string;
    }
  | {
      readonly type: 'request_permission';
      readonly toolCallId?: string;
      readonly title?: string;
      readonly kind?: string;
      readonly command?: string;
      readonly rawInput?: Record<string, unknown>;
      readonly onAllow?: ScriptedAction;
      readonly onDeny?: ScriptedAction;
    };

export interface ScriptedRule {
  readonly id?: string;
  readonly phase?: 'prompt' | 'session_new';
  readonly agentId?: string;
  readonly promptIncludes?: string;
  readonly promptRegex?: string;
  readonly cwdIncludes?: string;
  readonly turn?: number;
  readonly once?: boolean;
  readonly action: ScriptedAction;
}

export interface ScriptedScenario {
  readonly rules: readonly ScriptedRule[];
  readonly defaultAction?: ScriptedAction;
}

export interface ScriptedTraceEvent {
  readonly ts: number;
  readonly agentId: string;
  readonly pid: number;
  readonly event: string;
  readonly sessionId?: string;
  readonly turn?: number;
  readonly ruleId?: string;
  readonly actionType?: string;
  readonly prompt?: string;
  readonly toolNames?: readonly string[];
  readonly toolName?: string;
  readonly message?: string;
  readonly [key: string]: unknown;
}

export interface RecordedButtonCard {
  readonly index: number;
  readonly msgId: string;
  readonly address: ConversationAddress;
  readonly text: string;
  readonly buttons: readonly ButtonSpec[];
  readonly kind?: SendOptions['kind'];
  readonly editedText?: string;
}

export interface RecordingPlatform extends PlatformAdapter {
  readonly cards: RecordedButtonCard[];
  readonly sentMessages: Array<{ readonly address: ConversationAddress; readonly text: string }>;
  clickButton(buttonId: string, userId?: string, address?: ConversationAddress): void;
  /** Non-startup confirmation cards (e.g. `ptp:` work-session cards or any dispatch card after `sinceIndex`). */
  confirmationCards(sinceIndex?: number): RecordedButtonCard[];
}

const TEST_CAPABILITIES: PlatformCapabilities = {
  editMessage: true,
  deleteMessage: true,
  markdown: 'standard',
  maxMessageLength: 4000,
  reactions: true,
  typing: true,
  reply: true,
  thread: true,
  renameThread: true,
  buttons: true,
  editButtons: true,
  slashCommands: true,
  fileUpload: false,
};

export function createRecordingPlatform(platformId = 'web'): RecordingPlatform {
  let msgSeq = 0;
  let threadSeq = 0;
  const buttonHandlers: Array<(ev: ButtonInteraction) => void> = [];
  const cards: RecordedButtonCard[] = [];
  const sentMessages: Array<{ readonly address: ConversationAddress; readonly text: string }> = [];

  const nextMsgRef = (address: ConversationAddress): MessageRef => ({
    platform: platformId,
    address,
    messageId: `msg-${++msgSeq}`,
  });

  return {
    platform: platformId,
    platformType: 'webui',
    capabilities: TEST_CAPABILITIES,
    cards,
    sentMessages,

    async sendMessage(address: ConversationAddress, text: string): Promise<MessageRef> {
      sentMessages.push({ address, text });
      return nextMsgRef(address);
    },
    async editMessage(): Promise<void> {},
    measureRendered(text: string): number {
      return text.length;
    },
    async deleteMessage(): Promise<void> {},
    async sendFile(address: ConversationAddress): Promise<MessageRef> {
      return nextMsgRef(address);
    },
    async addReaction(): Promise<void> {},
    async removeReaction(): Promise<void> {},
    async startTyping(): Promise<void> {},
    async stopTyping(): Promise<void> {},
    async fetchHistory(): Promise<InboundMessage[]> {
      return [];
    },
    onMessage(): void {},
    async replyMessage(ref: MessageRef, text: string): Promise<MessageRef> {
      sentMessages.push({ address: ref.address, text });
      return nextMsgRef(ref.address);
    },
    async createThread(ref: MessageRef): Promise<{ address: ConversationAddress }> {
      return {
        address: {
          channel: ref.address.channel,
          thread: `topic-${process.pid}-${++threadSeq}`,
        },
      };
    },
    async renameThread(): Promise<void> {},
    async sendButtons(
      address: ConversationAddress,
      text: string,
      buttons: ButtonSpec[],
      _screen?: SettingsScreen,
      opts?: SendOptions
    ): Promise<MessageRef> {
      const ref = nextMsgRef(address);
      cards.push({
        index: cards.length,
        msgId: ref.messageId,
        address,
        text,
        buttons: [...buttons],
        ...(opts?.kind ? { kind: opts.kind } : {}),
      });
      return ref;
    },
    async editButtons(ref: MessageRef, text: string, buttons: ButtonSpec[]): Promise<void> {
      const idx = cards.findIndex((c) => c.msgId === ref.messageId);
      if (idx >= 0) {
        const prev = cards[idx]!;
        cards[idx] = { ...prev, buttons: [...buttons], editedText: text };
      }
    },
    async registerCommands(): Promise<void> {},
    onButton(handler: (ev: ButtonInteraction) => void): void {
      buttonHandlers.push(handler);
    },
    onCommand(): void {},
    async start(): Promise<void> {},
    async stop(): Promise<void> {},

    clickButton(buttonId: string, userId = 'owner-1', address?: ConversationAddress): void {
      const card = cards.find((c) => c.buttons.some((b) => b.id === buttonId));
      const targetAddr = address ?? card?.address ?? { channel: 'main' };
      const ev: ButtonInteraction = {
        platform: platformId,
        buttonId,
        conversation: {
          platform: platformId,
          channel: targetAddr.channel,
          ...(targetAddr.thread ? { thread: targetAddr.thread } : {}),
          user: userId,
        },
        messageId: card?.msgId ?? 'msg-click',
      };
      for (const h of buttonHandlers) {
        h(ev);
      }
    },

    confirmationCards(sinceIndex = 0): RecordedButtonCard[] {
      return cards
        .slice(sinceIndex)
        .filter(
          (c) =>
            c.kind === 'dispatch' ||
            c.buttons.some((b) => b.id.startsWith('ptp:') || b.id.startsWith('gsg:'))
        );
    },
  };
}

export interface SeedTaskInput {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly acceptanceCriteria?: string;
  readonly source?: 'manual' | 'decomposed' | 'explore' | 'scheduled' | 'external';
  readonly priority?: number;
  readonly status?: string;
  /** With `pending_accept`: its result was put to the person. Without it the plugin goes on to accept it by itself. */
  readonly awaitsPerson?: boolean;
}

export interface SeedEdgeInput {
  readonly taskId: string;
  readonly dependsOnTaskId: string;
}

export interface StartIterationHarnessOptions {
  readonly agents?: readonly string[];
  readonly initialScenario?: ScriptedScenario;
  readonly allowFrom?: readonly string[];
  readonly agentPermissions?: 'full' | 'edits' | 'ask' | 'plan';
}

export interface IterationTestHarness {
  readonly rootDir: string;
  readonly homeDir: string;
  readonly configDir: string;
  readonly configPath: string;
  readonly workDir: string;
  readonly socketPath: string;
  readonly scenarioFile: string;
  readonly traceFile: string;
  readonly stateFile: string;
  readonly iterationDbPath: string;
  daemon(): Daemon;
  platform(): RecordingPlatform;
  setScenario(scenario: ScriptedScenario): void;
  readTrace(): ScriptedTraceEvent[];
  callIteration<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>
  ): Promise<T>;
  approveScopeGrantByClick(params: {
    readonly scopeId?: string;
    readonly roots?: readonly string[];
    readonly agents?: readonly string[];
    readonly purposes?: readonly string[];
    readonly commands?: {
      readonly prepare?: readonly string[];
      readonly check?: readonly string[];
      readonly post?: readonly string[];
    };
    readonly git?: {
      readonly targetBranches?: readonly string[];
      readonly branchPrefixes?: readonly string[];
      readonly allowPush?: boolean;
      readonly pushRemotes?: readonly string[];
      readonly allowCheckoutFastForward?: boolean;
    };
    readonly userId?: string;
  }): Promise<PublicScopeGrant>;
  seedIterationAndTasks(input: {
    readonly iterationId: string;
    readonly title: string;
    readonly direction?: string;
    readonly status?: string;
    readonly maxConcurrency?: number;
    readonly tasks: readonly SeedTaskInput[];
    readonly edges?: readonly SeedEdgeInput[];
    readonly roleCandidates?: readonly { readonly role: string; readonly agentId: string }[];
  }): void;
  setTaskStatus(iterationId: string, taskId: string, status: string): void;
  /** What the plugin has on record about an iteration, for a failure message. */
  dumpIteration(iterationId: string): Record<string, unknown>;
  pluginPid(): number | undefined;
  restartPlugin(): Promise<{ readonly oldPid: number; readonly newPid: number }>;
  restartGateway(): Promise<void>;
  stop(): Promise<void>;
}

function initGitRepo(workDir: string): void {
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, 'README.md'), '# Iteration integration workspace\n', 'utf8');
  const git = (args: string[]): void => {
    execFileSync('git', args, { cwd: workDir, stdio: 'ignore' });
  };
  git(['init', '-q', '-b', 'main']);
  git(['add', '-A']);
  git(['-c', 'user.name=iter-it', '-c', 'user.email=iter-it@example.test', 'commit', '-qm', 'init']);
}

export async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else if (port > 0) resolve(port);
        else reject(new Error('Failed to allocate ephemeral TCP port'));
      });
    });
  });
}

function stripAndPinEnv(
  homeDir: string,
  configPath: string
): () => void {
  const saved: Array<[string, string | undefined]> = [];
  for (const key of Object.keys(process.env)) {
    if (
      key.startsWith('FLEETHERD_') ||
      key.startsWith('TALKCODE_') ||
      key === 'CLAUDECODE' ||
      key === 'CLAUDE_CODE_ENTRYPOINT'
    ) {
      saved.push([key, process.env[key]]);
      delete process.env[key];
    }
  }
  saved.push(['HOME', process.env.HOME]);
  saved.push(['FLEETHERD_CONFIG_FILE', process.env.FLEETHERD_CONFIG_FILE]);
  saved.push(['FLEETHERD_NO_SKILL_LINK', process.env.FLEETHERD_NO_SKILL_LINK]);
  saved.push(['FLEETHERD_NO_AGY_STATUSLINE', process.env.FLEETHERD_NO_AGY_STATUSLINE]);

  process.env.HOME = homeDir;
  process.env.FLEETHERD_CONFIG_FILE = configPath;
  process.env.FLEETHERD_NO_SKILL_LINK = '1';
  process.env.FLEETHERD_NO_AGY_STATUSLINE = '1';

  return () => {
    delete process.env.FLEETHERD_CONFIG_FILE;
    delete process.env.FLEETHERD_NO_SKILL_LINK;
    delete process.env.FLEETHERD_NO_AGY_STATUSLINE;
    for (const [key, val] of saved) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  };
}

function buildDaemonConfig(opts: {
  readonly workDir: string;
  readonly attachmentsDir: string;
  readonly agents: readonly string[];
  readonly allowFrom: readonly string[];
  readonly scenarioFile: string;
  readonly traceFile: string;
  readonly stateFile: string;
  readonly port: number;
  readonly agentPermissions?: 'full' | 'edits' | 'ask' | 'plan';
}): Config {
  const agentDefs = opts.agents.map((id) => ({
    id,
    harness: 'custom',
    command: process.execPath,
    args: [SCRIPTED_ACP_AGENT_SCRIPT],
    cwd: opts.workDir,
    ...(opts.agentPermissions ? { permissions: opts.agentPermissions } : {}),
    env: {
      SCRIPTED_AGENT_ID: id,
      SCRIPTED_SCENARIO_FILE: opts.scenarioFile,
      SCRIPTED_TRACE_FILE: opts.traceFile,
      SCRIPTED_STATE_FILE: opts.stateFile,
      SCRIPTED_REPO_ROOT: REPO_ROOT,
    },
  }));
  return parseConfig({
    version: 1,
    access: {
      allowFrom: [...opts.allowFrom],
    },
    platforms: {
      web: {
        type: 'webui',
        token: 'iter-integration-test-token',
        host: '127.0.0.1',
        port: opts.port,
      },
    },
    agents: agentDefs,
    routing: {
      default: opts.agents[0] ?? 'worker-a',
    },
    attachments: {
      cacheDir: opts.attachmentsDir,
    },
    session: {
      idleTimeoutMs: 3_600_000,
    },
    plugins: [{ path: ITERATION_PLUGIN_DIR, enabled: true }],
  });
}

interface SupervisorSessionHandle {
  request(
    method: string,
    params?: Record<string, unknown>,
    opts?: { readonly timeoutMs?: number }
  ): Promise<unknown>;
}

function getIterationSession(daemon: Daemon): SupervisorSessionHandle | undefined {
  const sup = daemon.gatewayPlugins() as unknown as {
    active?: Map<string, { proc?: { session?: SupervisorSessionHandle } }>;
  };
  return sup.active?.get('iteration')?.proc?.session;
}

export async function startIterationHarness(
  opts: StartIterationHarnessOptions = {}
): Promise<IterationTestHarness> {
  assertBuiltIterationPlugin();

  const agents = opts.agents && opts.agents.length > 0 ? opts.agents : ['worker-a'];
  const allowFrom = opts.allowFrom ?? ['web:owner-1'];

  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-iter-it-'));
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
  initGitRepo(workDir);

  fs.writeFileSync(
    scenarioFile,
    JSON.stringify(opts.initialScenario ?? { rules: [] }, null, 2),
    'utf8'
  );
  fs.writeFileSync(traceFile, '', 'utf8');

  const restoreEnv = stripAndPinEnv(homeDir, configPath);

  let currentPlatform = createRecordingPlatform('web');
  let currentDaemon: Daemon;
  let stopped = false;

  const bootDaemon = async (): Promise<void> => {
    const port = await getFreePort();
    const cfg = buildDaemonConfig({
      workDir,
      attachmentsDir,
      agents,
      allowFrom,
      scenarioFile,
      traceFile,
      stateFile,
      port,
      ...(opts.agentPermissions ? { agentPermissions: opts.agentPermissions } : {}),
    });
    const store = new ConversationStore(conversationsPath);
    const factory = createAcpAgentFactory(cfg, socketPath, store, { provisions: [] });
    currentPlatform = createRecordingPlatform('web');
    currentDaemon = new Daemon(
      cfg,
      new Map<string, PlatformAdapter>([['web', currentPlatform]]),
      factory,
      socketPath,
      store
    );
    await currentDaemon.run();
    await waitFor(
      async () => {
        const sup = currentDaemon.gatewayPlugins();
        if (!sup.isPluginReady('iteration')) return false;
        const sess = getIterationSession(currentDaemon);
        if (!sess) return false;
        try {
          const info = (await sess.request('iteration.info', {}, { timeoutMs: 2_000 })) as {
            storageReady?: boolean;
          };
          return Boolean(info.storageReady);
        } catch {
          return false;
        }
      },
      {
        timeoutMs: 15_000,
        intervalMs: 50,
        label: 'iteration plugin ready',
        diagnose: () =>
          JSON.stringify({
            plugins: currentDaemon.gatewayPlugins().list(),
            logs: currentDaemon.gatewayPlugins().recentLogs('iteration', 50),
          }),
      }
    );
  };

  try {
    await bootDaemon();
  } catch (err) {
    restoreEnv();
    fs.rmSync(rootDir, { recursive: true, force: true });
    throw err;
  }

  const callIteration = async <T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15_000
  ): Promise<T> => {
    const sess = getIterationSession(currentDaemon);
    if (!sess) {
      throw new Error(`iteration plugin session is not ready for method ${method}`);
    }
    return (await sess.request(method, params, { timeoutMs })) as T;
  };

  const pluginPid = (): number | undefined => {
    const pids = findPluginPids(process.pid, ITERATION_PLUGIN_BIN);
    return pids[0];
  };

  return {
    rootDir,
    homeDir,
    configDir,
    configPath,
    workDir,
    socketPath,
    scenarioFile,
    traceFile,
    stateFile,
    iterationDbPath,

    daemon: () => currentDaemon,
    platform: () => currentPlatform,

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

    async approveScopeGrantByClick(params): Promise<PublicScopeGrant> {
      const beforeCount = currentPlatform.cards.length;
      const scopeGrants = currentDaemon.gatewayPlugins().scopeGrants();
      const requestPromise = scopeGrants.requestScopeGrant('iteration', {
        ...(params.scopeId ? { scopeId: params.scopeId } : {}),
        host: 'local',
        ...(params.roots ? { roots: [...params.roots] } : {}),
        ...(params.agents ? { agents: [...params.agents] } : {}),
        ...(params.purposes ? { purposes: [...params.purposes] } : {}),
        ...(params.commands
          ? {
              commands: {
                ...(params.commands.prepare ? { prepare: [...params.commands.prepare] } : {}),
                ...(params.commands.check ? { check: [...params.commands.check] } : {}),
                ...(params.commands.post ? { post: [...params.commands.post] } : {}),
              },
            }
          : {}),
        ...(params.git
          ? {
              git: {
                ...(params.git.targetBranches ? { targetBranches: [...params.git.targetBranches] } : {}),
                ...(params.git.branchPrefixes ? { branchPrefixes: [...params.git.branchPrefixes] } : {}),
                ...(params.git.allowPush !== undefined ? { allowPush: params.git.allowPush } : {}),
                ...(params.git.pushRemotes ? { pushRemotes: [...params.git.pushRemotes] } : {}),
                ...(params.git.allowCheckoutFastForward !== undefined
                  ? { allowCheckoutFastForward: params.git.allowCheckoutFastForward }
                  : {}),
              },
            }
          : {}),
      });

      const approveBtn = await waitFor(
        () => {
          for (const card of currentPlatform.cards.slice(beforeCount)) {
            const btn = card.buttons.find(
              (b) => b.id.startsWith('gsg:') && b.id.endsWith(':approve')
            );
            if (btn) return btn;
          }
          return false;
        },
        {
          timeoutMs: 5_000,
          intervalMs: 25,
          label: 'startup scope grant approval card',
        }
      );

      // Yield a tick so requestScopeGrant finishes awaiting sendButtons and registers pending[confirmId].
      await new Promise((resolve) => setTimeout(resolve, 25));
      currentPlatform.clickButton(approveBtn.id, params.userId ?? 'owner-1');
      const { grant } = await requestPromise;
      return grant;
    },

    seedIterationAndTasks(input): void {
      const db = openSqlite(iterationDbPath);
      const now = Date.now();
      try {
        db.prepare(
          `INSERT INTO iterations (
            id, title, direction, status, version, max_concurrency, verification_mode,
            active_planner_session_id, planner_lease_token, planner_lease_expires_at,
            plan_fingerprint, last_planned_fingerprint, last_planned_at,
            manager_daily_token_limit, worker_daily_token_limit, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 1, ?, 'all', '', '', 0, '', '', 0, 0, 0, ?, ?)`
        ).run(
          input.iterationId,
          input.title,
          input.direction ?? '',
          input.status ?? 'running',
          input.maxConcurrency ?? 1,
          now,
          now
        );

        const insertTask = db.prepare(
          `INSERT INTO tasks (
            iteration_id, id, title, description, acceptance_criteria, kind,
            source, raw_request, originator, dedup_key, priority, seq, status,
            wait_reason, version, current_attempt, needs_recheck, recheck_reason,
            recheck_source_task_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'complete', ?, '', 'owner-1', NULL, ?, ?, ?, '', 1, 0, 0, '', '', ?, ?)`
        );
        input.tasks.forEach((t, idx) => {
          insertTask.run(
            input.iterationId,
            t.id,
            t.title,
            t.description ?? '',
            t.acceptanceCriteria ?? '',
            t.source ?? 'manual',
            t.priority ?? 0,
            idx + 1,
            t.status ?? 'queued',
            now,
            now
          );
          if (t.awaitsPerson) {
            db.prepare(
              `INSERT INTO acceptance_records (iteration_id, task_id, acceptance_no, policy_mode, status, decision_source, created_at, updated_at)
               VALUES (?, ?, 1, 'all_confirm', 'waiting_human', 'policy', ?, ?)`
            ).run(input.iterationId, t.id, now, now);
          }
        });

        if (input.edges && input.edges.length > 0) {
          const insertEdge = db.prepare(
            `INSERT INTO task_dependencies (iteration_id, task_id, depends_on_task_id, created_at)
             VALUES (?, ?, ?, ?)`
          );
          for (const edge of input.edges) {
            insertEdge.run(input.iterationId, edge.taskId, edge.dependsOnTaskId, now);
          }
        }
        if (input.roleCandidates && input.roleCandidates.length > 0) {
          const insertRole = db.prepare(
            `INSERT INTO iteration_roles (iteration_id, role, ordinal, agent_id, model, thinking)
             VALUES (?, ?, ?, ?, '', '')`
          );
          input.roleCandidates.forEach((rc, idx) => {
            insertRole.run(input.iterationId, rc.role, idx, rc.agentId);
          });
        }
      } finally {
        db.close();
      }
    },

    setTaskStatus(iterationId: string, taskId: string, status: string): void {
      const db = openSqlite(iterationDbPath);
      try {
        db.prepare(
          `UPDATE tasks SET status = ?, updated_at = ? WHERE iteration_id = ? AND id = ?`
        ).run(status, Date.now(), iterationId, taskId);
      } finally {
        db.close();
      }
    },

    dumpIteration(iterationId: string): Record<string, unknown> {
      const db = openSqlite(iterationDbPath);
      const rows = (sql: string): unknown => db.prepare(sql).all(iterationId);
      try {
        const logFile = path.join(path.dirname(iterationDbPath), '../../log/plugin.log');
        return {
          log: fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\n').slice(-12) : [],
          tasks: rows('SELECT id, status, wait_reason, current_attempt FROM tasks WHERE iteration_id = ?'),
          sessions: rows(
            'SELECT task_id, attempt_no, state, topic_id, outcome_reason FROM attempt_sessions WHERE iteration_id = ?'
          ),
          recovery: rows('SELECT * FROM task_recovery_states WHERE iteration_id = ?'),
          recoveryLog: rows(
            'SELECT task_id, attempt_no, action, from_agent_id, to_agent_id, detail_json, created_at FROM recovery_audit_log WHERE iteration_id = ? ORDER BY created_at'
          ),
          claims: rows('SELECT * FROM dispatch_claims WHERE iteration_id = ?'),
          landings: rows('SELECT task_id, state, failed_command, failure_output FROM landing_runs WHERE iteration_id = ?'),
          events: rows('SELECT kind, task_id, payload_json, created_at FROM events WHERE iteration_id = ? ORDER BY seq DESC LIMIT 25'),
        };
      } finally {
        db.close();
      }
    },

    pluginPid,

    async restartPlugin(): Promise<{ readonly oldPid: number; readonly newPid: number }> {
      const oldPid = pluginPid();
      if (!oldPid) {
        throw new Error('Could not find running iteration plugin PID to restart');
      }
      process.kill(oldPid, 'SIGKILL');
      const newPid = await waitFor(
        async () => {
          const pid = pluginPid();
          if (!pid || pid === oldPid) return false;
          if (!currentDaemon.gatewayPlugins().isPluginReady('iteration')) return false;
          try {
            const info = await callIteration<{ storageReady?: boolean }>('iteration.info', {});
            return info.storageReady ? pid : false;
          } catch {
            return false;
          }
        },
        {
          timeoutMs: 15_000,
          intervalMs: 100,
          label: 'iteration plugin auto-restart after kill',
          diagnose: () =>
            JSON.stringify({
              oldPid,
              plugins: currentDaemon.gatewayPlugins().list(),
              logs: currentDaemon.gatewayPlugins().recentLogs('iteration', 50),
            }),
        }
      );
      return { oldPid, newPid };
    },

    async restartGateway(): Promise<void> {
      await currentDaemon.stop();
      await bootDaemon();
    },

    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      const lingeringPids = findPluginPids(process.pid, ITERATION_PLUGIN_BIN);
      try {
        await currentDaemon.stop();
      } finally {
        killPidsBestEffort(lingeringPids);
        restoreEnv();
        fs.rmSync(rootDir, { recursive: true, force: true });
      }
    },
  };
}
