import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { findAgent, parseConfig, type Config } from '../../src/config/schema.js';
import type { AgentFactory, AgentSession, AgentStreamHandlers, RunTurnInput } from '../../src/daemon/agent.js';
import { ConversationRegistry } from '../../src/daemon/conversation.js';
import { ConversationStore, type ConversationRecord } from '../../src/daemon/conversation-store.js';
import { HumanPresenceTracker } from '../../src/daemon/human-presence.js';
import { PermissionHub } from '../../src/daemon/permission-hub.js';
import { PluginInstructionsStore } from '../../src/daemon/plugins/instructions.js';
import { MAX_FRAME_BYTES, PROTOCOL_ERROR_CODES } from '../../src/daemon/plugins/protocol.js';
import { createPluginRpcConnection, PluginRpcError } from '../../src/daemon/plugins/rpc.js';
import { PluginScopeGrantManager } from '../../src/daemon/plugins/scope-grants.js';
import { GatewayPluginSupervisor } from '../../src/daemon/plugins/supervisor.js';
import { PluginTopicManager, createSuperAgentWorkSessionAuthorizer } from '../../src/daemon/plugins/topics.js';
import { HistoryStore } from '../../src/history/store.js';
import type { PlatformAdapter } from '../../src/platform/adapter.js';
import type { ConversationId } from '../../src/types.js';
import { ensureSuperAgentPlugin } from './ensure-artifacts.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const BUNDLED_DIR = path.join(REPO_ROOT, 'dist', 'gateway-plugins');

beforeAll(() => {
  ensureSuperAgentPlugin();
}, 180_000);

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-super-agent-s11-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

async function waitForRunning(supervisor: GatewayPluginSupervisor, pluginId: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = supervisor.list().find((s) => s.id === pluginId || s.configId === pluginId);
    if (snap?.state === 'running') return;
    if (snap?.state === 'failed' || snap?.state === 'rejected') {
      throw new Error(`plugin ${pluginId} entered ${snap.state}: ${snap.reason ?? ''}`);
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`timed out waiting for plugin ${pluginId} to reach running`);
}

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 30_000, label?: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for condition${label ? `: ${label()}` : ''}`);
}

function makeFakeWebAdapter(): PlatformAdapter {
  let threadSeq = 0;
  let msgSeq = 0;
  return {
    platform: 'web',
    platformType: 'webui',
    capabilities: {
      editMessage: true,
      deleteMessage: false,
      thread: true,
      buttons: true,
      fileUpload: false,
      reactions: false,
      maxMessageLength: 16_000,
    },
    async start() {},
    async stop() {},
    onMessage() {},
    measureRendered: (text: string) => text.length,
    async deleteMessage() {},
    async sendFile() {
      return { messageId: 'f-1' };
    },
    async addReaction() {},
    async sendButtons() {
      return { messageId: 'b-1' };
    },
    async editButtons() {},
    async startTyping() {},
    async stopTyping() {},
    topics: {
      defaultAddress: () => ({ channel: 'main' }),
      create: async () => {
        threadSeq++;
        return { channel: 'main', thread: `th-s11-${threadSeq}` };
      },
      rename: async () => {},
      close: async () => {},
    },
    async createThread() {
      threadSeq++;
      return { address: { channel: 'main', thread: `th-s11-${threadSeq}` } };
    },
    async sendMessage() {
      msgSeq++;
      return { messageId: `m-${msgSeq}` };
    },
    async editMessage() {},
    async sendUrgentPush() {
      return true;
    },
  } as unknown as PlatformAdapter;
}

function readPluginDbState(dbPath: string): {
  baseline?: string;
  cursorCount: number;
  pendingDutyCount: number;
} {
  if (!fs.existsSync(dbPath)) {
    return { cursorCount: 0, pendingDutyCount: 0 };
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const metaRow = db.prepare(`SELECT value FROM meta WHERE key = 'patrol_baseline_state'`).get() as
      | { value?: string }
      | undefined;
    const curRow = db.prepare(`SELECT COUNT(*) AS cnt FROM cursors WHERE name LIKE 'patrol:msg:%'`).get() as
      | { cnt: number }
      | undefined;
    const qRow = db.prepare(`SELECT COUNT(*) AS cnt FROM duty_queue WHERE status = 'pending'`).get() as
      | { cnt: number }
      | undefined;
    return {
      ...(metaRow?.value !== undefined ? { baseline: metaRow.value } : {}),
      cursorCount: Number(curRow?.cnt ?? 0),
      pendingDutyCount: Number(qRow?.cnt ?? 0),
    };
  } catch {
    return { cursorCount: 0, pendingDutyCount: 0 };
  } finally {
    db.close();
  }
}

describe('Super Agent S11: paginated topics.list at 1000 topics and explicit oversized frame errors', () => {
  it(
    'seeds patrol baseline across 1000 realistic topics without frame_too_large and detects only a subsequent new message',
    async () => {
      const TOPIC_COUNT = 1000;
      const dir = makeTempDir();
      const projectDir = path.join(dir, 'project');
      fs.mkdirSync(projectDir, { recursive: true });

      // Seed 1000 ordinary topics whose combined unpaginated topics.list payload exceeds MAX_FRAME_BYTES (1 MiB).
      const convMap: Record<string, ConversationRecord> = {};
      const history = new HistoryStore(path.join(dir, 'history.db'));
      const baseTs = 1_700_000_000_000;
      const longTitlePrefix =
        '线上项目排查与持续交付进展跟踪记录——包含多模块联调、构建日志核查、环境依赖梳理及回归验证结论摘要信息补充说明文字';

      for (let i = 1; i <= TOPIC_COUNT; i++) {
        const tag = String(i).padStart(4, '0');
        const thread = `ord-${tag}`;
        const key = `web:t:main:${thread}` as ConversationId;
        const title = `${longTitlePrefix} #${tag} (${'背景描述与任务上下文说明'.repeat(14)})`;
        const cwd = projectDir;
        convMap[key] = {
          agent: 'worker-a',
          agentSessions: {},
          title,
          cwd,
          model: 'codex-default-model-v1',
          effort: 'high',
          lane: { platform: 'web', channel: 'main', thread },
        };
        const sid = history.session({
          key,
          platform: 'web',
          title,
          agent: 'worker-a',
          host: '',
          cwd,
          kind: 'normal',
          at: baseTs + i,
        });
        if (sid !== undefined) {
          history.message(sid, {
            ts: baseTs + i,
            role: 'user',
            kind: 'normal',
            text: `old-history-message-${tag}`,
          });
        }
      }
      fs.writeFileSync(path.join(dir, 'conversations.json'), JSON.stringify(convMap) + '\n', 'utf8');

      const cfg: Config = parseConfig({
        agents: [
          { id: 'main-butler', harness: 'claude', cwd: projectDir },
          { id: 'worker-a', harness: 'codex', cwd: projectDir },
        ],
        routing: { default: 'main-butler' },
        delegation: { confirm: false },
        platforms: {
          web: { type: 'webui', host: '127.0.0.1', port: 18111, token: 'test-token-s11' },
        },
        inbound: { mergeWindowMs: 1, maxMergeWindowMs: 1 },
      });

      const adapter = makeFakeWebAdapter();
      const platforms = new Map<string, PlatformAdapter>([['web', adapter]]);
      const convStore = new ConversationStore(path.join(dir, 'conversations.json'));
      const presence = new HumanPresenceTracker({});
      const hub = new PermissionHub({});
      const instructionsStore = new PluginInstructionsStore({ baseDir: dir });

      const turns: Array<{ conversationId: string; prompt: string }> = [];
      let topicsRef: PluginTopicManager | undefined;
      let turnSeq = 0;

      const sessions = new Map<string, AgentSession>();
      const agentFactory = {
        getOrCreate(id: string): AgentSession {
          let s = sessions.get(id);
          if (!s) {
            s = {
              conversationId: id,
              runTurn: async (input: RunTurnInput, handlers: AgentStreamHandlers) => {
                turns.push({ conversationId: id, prompt: input.prompt });
                handlers.onText?.('已记录。');
              },
              abort: () => {},
              setFollowUpSink: () => {},
              dispose: () => {
                sessions.delete(id);
              },
              reclaimState: () => 'resumable',
              ensureSession: async () => {},
              backgroundTasks: () => ({ tasks: [], settled: [] }),
              stopBackground: () => false,
            } as unknown as AgentSession;
            sessions.set(id, s);
          }
          return s;
        },
        peek: (id: string) => sessions.get(id),
        get: (id: string) => sessions.get(id),
        dispose: (id: string) => {
          sessions.delete(id);
        },
        disposeAll: () => {
          sessions.clear();
        },
      } as unknown as AgentFactory;

      const realClock = {
        now: () => Date.now(),
        schedule: (fn: () => void, ms: number) => {
          const timer = setTimeout(fn, ms);
          return () => clearTimeout(timer);
        },
      };
      const registry = new ConversationRegistry(
        cfg,
        platforms,
        agentFactory,
        realClock,
        {
          onTurnStarted: (key) => topicsRef?.onTurnStarted(key),
          onTurnEnded: (key, end) => topicsRef?.onTurnEnded(key, end),
          refusesAutomatedTurn: (key) => topicsRef?.refusesAutomatedTurn(key),
          onConversationEnded: (key) => supervisor.notifyConversationEnded(key, 'ended'),
          interceptPluginInbound: (msg) => topicsRef?.interceptInbound(msg) ?? false,
        },
        convStore,
        undefined,
        undefined,
        history
      );

      const isPrivateAgent = (agentId: string): boolean => findAgent(cfg, agentId)?.private === true;
      const gatewayLogs: string[] = [];

      const supervisor = new GatewayPluginSupervisor({
        configDir: dir,
        bundledDir: BUNDLED_DIR,
        gatewayVersion: '4.19.2',
        instructionsStore,
        onLog: (msg) => gatewayLogs.push(msg),
        agentsHealth: {
          listAgents: () => [
            { agentId: 'main-butler', harness: 'claude', host: '' },
            { agentId: 'worker-a', harness: 'codex', host: '' },
          ],
          getQuota: () => ({}),
          isHostOffline: () => false,
          isCoolingDown: () => false,
          getCooldownUntil: () => undefined,
        },
        getTopicBinding: (conversationId) => {
          const managed = convStore.managedOf(conversationId);
          return managed ? { pluginId: managed.pluginId, tools: managed.tools ?? [] } : undefined;
        },
        createScopeGrants: ({ workspace, eventBus, consumeViewApprovalToken, consumeSessionCallToken }) =>
          new PluginScopeGrantManager({
            workspace,
            eventBus,
            platforms,
            store: convStore,
            isUserAllowed: () => true,
            defaultPlatform: () => ({ platform: 'web', address: { channel: 'main' } }),
            consumeViewApprovalToken,
            consumeSessionCallToken,
            sessionGrants: {
              where: () => ({ platform: 'web', address: { channel: 'main' } }),
              startsAtOnce: () => true,
              confirmed: () => true,
            },
          }),
        createTopics: ({ eventBus, isPluginReady, scopeGrants, validateTools, consumeSessionCallToken }) => {
          const authorizer = createSuperAgentWorkSessionAuthorizer({
            isPluginReady,
            isPrivateAgent,
            fallback: scopeGrants.createWorkSessionAuthorizer(),
          });
          const tm = new PluginTopicManager({
            store: convStore,
            eventBus,
            isPluginReady,
            validateTools,
            isPrivateAgent,
            platforms,
            isUserAllowed: () => true,
            defaultPlatform: () => ({ platform: 'web', channel: 'main' }),
            authorizer,
            conversationKeyForMessage: (msg) => registry.conversationKeyForMessage(msg),
            openManagedTopic: (opts) => registry.openManagedTopic(opts),
            sendManagedMessage: (opts) => registry.sendManagedMessage(opts),
            closeManagedSession: (key) => registry.closeManagedSession(key),
            replaceManagedSession: async (opts) => {
              registry.closeManagedSession(opts.key);
              return {
                agentId: opts.agentId ?? 'main-butler',
                generation: ++turnSeq,
                sessionId: `sess-${turnSeq}`,
              };
            },
            isBusy: (key) => registry.isBusy(key),
            hasActiveWork: () => false,
            createOrdinaryTopic: (opts) => registry.createOrdinaryTopic(opts),
            resolveTopicTarget: (ref) => registry.resolveTopicTarget(ref),
            readTopicHistory: (key, opts) =>
              history.read(key, { ...(opts.since !== undefined ? { since: opts.since } : {}), limit: opts.limit }),
            deliverToTopic: (opts) => registry.deliverToTopic(opts),
            humanPresence: presence,
            permissionHub: hub,
            askedByPerson: (key) => registry.askedByPerson(key),
            canObserveOrdinaryTopics: (pluginId) => pluginId === 'super-agent',
            consumeSessionCallToken,
          });
          topicsRef = tm;
          return tm;
        },
      });

      try {
        // Prove the unpaginated response really exceeds MAX_FRAME_BYTES (1 MiB) before enabling the plugin.
        const unpaginated = topicsRef!.listTopics('super-agent', { includeOrdinary: true });
        expect(unpaginated).toHaveLength(TOPIC_COUNT);
        const unpaginatedBytes = Buffer.byteLength(
          JSON.stringify({ jsonrpc: '2.0', id: 1, result: { topics: unpaginated } }),
          'utf8'
        );
        expect(unpaginatedBytes).toBeGreaterThan(MAX_FRAME_BYTES);

        supervisor.configure({
          platforms: cfg.platforms,
          agents: cfg.agents,
          plugins: [{ id: 'super-agent', enabled: true }],
        });
        await waitForRunning(supervisor, 'super-agent', 20_000);

        const dbPath = path.join(dir, 'plugin-data', 'super-agent', 'files', 'super-agent.db');
        await waitUntil(
          () => {
            const state = readPluginDbState(dbPath);
            return state.baseline === 'seeded' && state.cursorCount === TOPIC_COUNT;
          },
          30_000,
          () => `${JSON.stringify(readPluginDbState(dbPath))} logs=${JSON.stringify(gatewayLogs.slice(-10))}`
        );

        const seededState = readPluginDbState(dbPath);
        expect(seededState.baseline).toBe('seeded');
        expect(seededState.cursorCount).toBe(TOPIC_COUNT);
        expect(seededState.pendingDutyCount).toBe(0);
        expect(gatewayLogs.some((l) => l.includes('frame_too_large'))).toBe(false);
        expect(turns).toHaveLength(0);

        const primaryEntry = convStore
          .listManaged('super-agent')
          .find((r) => r.record.managed?.role === 'primary');
        expect(primaryEntry).toBeDefined();
        const primaryTopicId = primaryEntry!.conversationId as ConversationId;

        // Append a new message to exactly one of the 1000 topics.
        const targetTopicId = 'web:t:main:ord-0777' as ConversationId;
        const targetRec = convStore.recordOf(targetTopicId)!;
        const sid = history.session({
          key: targetTopicId,
          platform: 'web',
          title: targetRec.title ?? targetTopicId,
          agent: targetRec.agent,
          host: '',
          cwd: targetRec.cwd ?? projectDir,
          kind: 'normal',
          at: Date.now(),
        });
        expect(sid).toBeDefined();
        history.message(sid!, {
          ts: Date.now(),
          role: 'user',
          kind: 'normal',
          text: 'fresh-signal-on-topic-0777',
        });

        const patrolRes = await supervisor.callSessionAction({
          pluginId: 'super-agent',
          action: 'duty.patrol',
          params: {},
          context: {
            conversation: primaryTopicId,
            topic: primaryTopicId,
            agent: 'main-butler',
            platform: 'web',
            cwd: projectDir,
          },
        });
        expect(patrolRes.ok).toBe(true);
        const result = (patrolRes.ok ? patrolRes.result : {}) as {
          scanned: number;
          changed: number;
          queued: number;
          woke: boolean;
          topics?: string[];
        };
        expect(result.scanned).toBe(TOPIC_COUNT);
        expect(result.changed).toBe(1);
        expect(result.queued).toBe(1);
        expect(result.topics).toEqual([targetTopicId]);

        await waitUntil(() => turns.length >= 1, 10_000);
        expect(turns[0]!.prompt).toContain('fresh-signal-on-topic-0777');
        expect(turns[0]!.prompt).not.toContain('old-history-message-');
      } finally {
        await supervisor.stop();
        history.close();
      }
    },
    60_000
  );

  it('immediately returns an explicit frame_too_large error for oversized responses and keeps the RPC connection usable', async () => {
    const gwToPlugin = new PassThrough();
    const pluginToGw = new PassThrough();
    const gwLogs: string[] = [];

    const gatewayRpc = createPluginRpcConnection({
      stdin: gwToPlugin,
      stdout: pluginToGw,
      onLog: (msg) => gwLogs.push(msg),
      onRequest: (req) => {
        if (req.method === 'topics.list') {
          return { topics: [{ topicId: 'big', title: 'x'.repeat(MAX_FRAME_BYTES) }] };
        }
        if (req.method === 'protocol.ping') {
          return { ok: true, alive: true };
        }
        return { method: req.method };
      },
    });

    const pluginRpc = createPluginRpcConnection({
      stdin: pluginToGw,
      stdout: gwToPlugin,
    });

    try {
      const startedAt = Date.now();
      const err = await pluginRpc
        .request('topics.list', { includeOrdinary: true }, { timeoutMs: 15_000 })
        .catch((e: unknown) => e);
      const elapsedMs = Date.now() - startedAt;

      expect(elapsedMs).toBeLessThan(2_000);
      expect(err).toBeInstanceOf(PluginRpcError);
      const rpcErr = err as PluginRpcError;
      expect(rpcErr.code).toBe(PROTOCOL_ERROR_CODES.INTERNAL_ERROR);
      expect(rpcErr.message).toMatch(/exceeded maximum frame size/i);
      expect(rpcErr.data).toEqual({ reason: 'frame_too_large', method: 'topics.list' });
      expect(gwLogs.some((l) => l.includes('failed to send response for topics.list') && l.includes('frame_too_large'))).toBe(
        true
      );

      // Connection must stay open and serve subsequent requests normally.
      expect(gatewayRpc.closed).toBe(false);
      expect(pluginRpc.closed).toBe(false);
      const pong = await pluginRpc.request('protocol.ping', {}, { timeoutMs: 5_000 });
      expect(pong).toEqual({ ok: true, alive: true });
    } finally {
      pluginRpc.close('test-done');
      gatewayRpc.close('test-done');
    }
  });
});
