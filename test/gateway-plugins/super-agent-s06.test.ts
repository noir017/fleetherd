import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { findAgent, parseConfig, type Config } from '../../src/config/schema.js';
import type { AgentFactory, AgentSession } from '../../src/daemon/agent.js';
import { ConversationRegistry } from '../../src/daemon/conversation.js';
import { ConversationStore } from '../../src/daemon/conversation-store.js';
import { HumanPresenceTracker } from '../../src/daemon/human-presence.js';
import { PermissionHub } from '../../src/daemon/permission-hub.js';
import { SCHEDULED_SENDER } from '../../src/daemon/turn-senders.js';
import { PluginScopeGrantManager } from '../../src/daemon/plugins/scope-grants.js';
import type { SessionActionContext } from '../../src/daemon/plugins/session-actions.js';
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-super-agent-s06-'));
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

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 15_000, label?: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`timed out waiting for condition${label ? `: ${label()}` : ''}`);
}

let globalThreadSeq = 0;

function makeFakeWebAdapter(): PlatformAdapter {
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
        globalThreadSeq++;
        return { channel: 'main', thread: `th-${globalThreadSeq}` };
      },
      rename: async () => {},
      close: async () => {},
    },
    async createThread() {
      globalThreadSeq++;
      return { address: { channel: 'main', thread: `th-${globalThreadSeq}` } };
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

interface HoldableStubFactory {
  readonly factory: AgentFactory;
  setHold(hold: boolean): void;
  releaseAll(): void;
}

function makeStubFactory(): HoldableStubFactory {
  const sessions = new Map<string, AgentSession>();
  let hold = false;
  const waiters: Array<() => void> = [];
  const factory = {
    getOrCreate(id: string): AgentSession {
      let s = sessions.get(id);
      if (!s) {
        s = {
          conversationId: id,
          runTurn: async (_prompt: string, cb?: { onText?: (t: string) => void }) => {
            if (hold) {
              await new Promise<void>((resolve) => {
                waiters.push(resolve);
              });
            }
            cb?.onText?.('ok');
          },
          abort: () => {},
          setFollowUpSink: () => {},
          dispose: () => {},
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
    dispose: (id: string) => {
      sessions.delete(id);
    },
  } as unknown as AgentFactory;
  return {
    factory,
    setHold(v: boolean) {
      hold = v;
    },
    releaseAll() {
      hold = false;
      while (waiters.length > 0) waiters.shift()?.();
    },
  };
}

describe('Super Agent S06: offline proxy approval, presence merging, immediate revocation, and single handover', () => {
  it('replays §1 timeline (09:00 activity → 09:10 card → 09:30 offline → 09:31 cross-device return) and chat-only full flow', async () => {
    const dir = makeTempDir();
    const projectDir = path.join(dir, 'project');
    fs.mkdirSync(projectDir, { recursive: true });
    let now = Date.UTC(2027, 0, 1, 9, 0, 0);

    const cfg: Config = parseConfig({
      agents: [
        { id: 'main-butler', harness: 'claude', cwd: projectDir },
        { id: 'worker-a', harness: 'codex', cwd: projectDir },
        { id: 'secretbot', harness: 'gemini', cwd: projectDir, private: true },
      ],
      routing: { default: 'worker-a' },
      delegation: { confirm: false },
      platforms: {
        web: { type: 'webui', host: '127.0.0.1', port: 18096, token: 'test-token-s06' },
      },
      inbound: { mergeWindowMs: 1, maxMergeWindowMs: 1 },
    });

    const adapter = makeFakeWebAdapter();
    const platforms = new Map<string, PlatformAdapter>([['web', adapter]]);
    const convStore = new ConversationStore(path.join(dir, 'conversations.json'));
    const history = new HistoryStore(path.join(dir, 'history.db'));
    const stubFactory = makeStubFactory();
    const fakeClock = {
      now: () => now,
      schedule: (fn: () => void, ms: number) => {
        const timer = setTimeout(fn, ms);
        return () => clearTimeout(timer);
      },
    };
    const registry = new ConversationRegistry(
      cfg,
      platforms,
      stubFactory.factory,
      fakeClock,
      undefined,
      convStore,
      undefined,
      undefined,
      history
    );
    const isPrivateAgent = (agentId: string): boolean => findAgent(cfg, agentId)?.private === true;
    const presence = new HumanPresenceTracker({ clock: { now: () => now } });
    const hub = new PermissionHub({
      clock: { now: () => now },
      presence,
      isPrivateAgent,
    });

    const deliveredMessages: Array<{ topicId: string; text: string; source: string }> = [];
    const dutyPrompts: Array<{ topicId: string; text: string }> = [];
    let closed = false;
    let turnSeq = 0;

    const supervisor = new GatewayPluginSupervisor({
      configDir: dir,
      bundledDir: BUNDLED_DIR,
      clock: {
        now: () => now,
        setTimeout: globalThis.setTimeout.bind(globalThis),
        clearTimeout: globalThis.clearTimeout.bind(globalThis),
        setInterval: globalThis.setInterval.bind(globalThis),
        clearInterval: globalThis.clearInterval.bind(globalThis),
      },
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
          sendManagedMessage: async (opts) => {
            const managed = convStore.managedOf(opts.key);
            tm.onTurnStarted(opts.key);
            if (managed?.pluginId === 'super-agent' && managed.key.startsWith('duty:')) {
              dutyPrompts.push({ topicId: opts.key, text: opts.text });
              setTimeout(() => {
                if (closed) return;
                tm.onTurnEnded(opts.key, { kind: 'done', text: 'Duty batch queued.' });
              }, 10);
              return 'started';
            }
            setTimeout(() => {
              if (closed) return;
              tm.onTurnEnded(opts.key, { kind: 'done', text: 'ok' });
            }, 10);
            return 'started';
          },
          closeManagedSession: () => {},
          replaceManagedSession: async (opts) => ({
            agentId: opts.agentId ?? 'main-butler',
            generation: ++turnSeq,
            sessionId: `sess-${turnSeq}`,
          }),
          isBusy: () => false,
          hasActiveWork: () => false,
          createOrdinaryTopic: (opts) => registry.createOrdinaryTopic(opts),
          resolveTopicTarget: (ref) => registry.resolveTopicTarget(ref),
          readTopicHistory: (key, opts) =>
            history.read(key, { ...(opts.since !== undefined ? { since: opts.since } : {}), limit: opts.limit }),
          deliverToTopic: async ({ key, text, source }) => {
            deliveredMessages.push({ topicId: key, text, source });
            return 'started';
          },
          humanPresence: presence,
          permissionHub: hub,
          askedByPerson: (key) => registry.askedByPerson(key),
          canObserveOrdinaryTopics: (pluginId) => pluginId === 'super-agent',
          consumeSessionCallToken,
          clock: fakeClock,
        });
        return tm;
      },
    });

    try {
      supervisor.configure({
        agents: cfg.agents,
        platforms: cfg.platforms,
        plugins: [{ id: 'super-agent', enabled: true }],
      });
      await waitForRunning(supervisor, 'super-agent');

      // Enable offline proxy with work_sessions scope and 30m threshold via settings API.
      const view = supervisor.viewSettings('super-agent');
      if (!view) throw new Error('super-agent settings view unavailable');
      const setRes = await supervisor.updateSettings('super-agent', {
        revision: view.revision,
        set: {
          'roles.main.agent': 'main-butler',
          'roles.duty.agent': 'worker-a',
          'proxy.enabled': true,
          'proxy.scope': 'work_sessions',
          'runtime.offline_threshold_minutes': 30,
        },
      });
      expect(setRes.ok).toBe(true);

      await waitUntil(() =>
        convStore.listManaged('super-agent').some((r) => r.record.managed?.role === 'primary')
      );
      const primaryRec = convStore
        .listManaged('super-agent')
        .find((r) => r.record.managed?.role === 'primary')!;
      const primaryTopicId = primaryRec.conversationId as ConversationId;
      const primaryCtx: SessionActionContext = {
        conversation: primaryTopicId,
        platform: 'web',
        topic: primaryTopicId,
        agent: 'main-butler',
        cwd: projectDir,
      };

      const call = async (action: string, params: Record<string, unknown> = {}) => {
        const res = await supervisor.callSessionAction({
          pluginId: 'super-agent',
          action,
          params,
          context: primaryCtx,
        });
        expect(res.ok, `${action}: ${res.error ?? ''}`).toBe(true);
        return res.result as Record<string, unknown>;
      };

      // 1. Post-restart unknown presence fails closed: known=false, offline=false.
      const initPresence = (await call('presence.status')) as { presence: { known: boolean; offline: boolean } };
      expect(initPresence.presence.known).toBe(false);
      expect(initPresence.presence.offline).toBe(false);

      // 2. 09:00 — Real human activity on WebUI arms the automatic offline-threshold trigger.
      presence.recordHumanActivity({ source: 'webui:pointer', platform: 'web', actorId: 'user-1' });
      await waitUntil(() =>
        supervisor.triggers().listTriggers('super-agent').some((t) => t.key === 'super-agent:offline-proxy')
      );

      // Create an owned work session and a focus-watched ordinary topic.
      const workTopicId = 'web:t:main:th-work-s06' as ConversationId;
      convStore.setManaged(
        workTopicId,
        'worker-a',
        { pluginId: 'super-agent', key: 'work:s06', role: 'work', createdAt: now },
        { platform: 'web', channel: 'main', thread: 'th-work-s06' }
      );
      const ordCreated = await registry.createOrdinaryTopic({
        platform: 'web',
        channel: 'main',
        agentId: 'worker-a',
        title: 'Ordinary S06',
      });
      const ordinaryTopicId = ordCreated.key as ConversationId;
      await call('watch.add', { topicId: ordinaryTopicId, level: 'focus', note: 'focus watch must not expand proxy' });

      // 3. 09:10 — Pending permission cards appear on both workTopic and focus-watched ordinaryTopic (1h deadline).
      now += 10 * 60_000;
      const workSettled: Array<string | null> = [];
      const workReqId = hub.register({
        requestId: 'req-work-1',
        topicId: workTopicId,
        agentId: 'worker-a',
        request: {
          title: 'Run vitest on auth module',
          options: [
            { optionId: 'allow-once', label: 'Allow once', allows: true, always: false },
            { optionId: 'allow-always', label: 'Always allow', allows: true, always: true },
            { optionId: 'deny-once', label: 'Reject', allows: false, always: false },
          ],
        },
        timeoutMs: 3_600_000,
        isWorkSession: true,
        ownerPluginId: 'super-agent',
        settleExternal: (opt) => {
          workSettled.push(opt);
          return true;
        },
      });
      const ordReqId = hub.register({
        requestId: 'req-ord-focus',
        topicId: ordinaryTopicId,
        agentId: 'worker-a',
        request: {
          title: 'Edit README in ordinary topic',
          options: [{ optionId: 'allow-once', label: 'Allow once', allows: true, always: false }],
        },
        timeoutMs: 3_600_000,
        isWorkSession: false,
        settleExternal: () => true,
      });

      // Focus follow-up must NOT expand proxy eligibility under work_sessions scope.
      const listedOnline = (await call('permission.list')) as {
        permissions: Array<{ requestId: string; proxyEligible: boolean; expiresAt: number }>;
      };
      const workView = listedOnline.permissions.find((p) => p.requestId === workReqId)!;
      const ordView = listedOnline.permissions.find((p) => p.requestId === ordReqId)!;
      expect(workView.proxyEligible).toBe(true);
      expect(ordView.proxyEligible).toBe(false);
      const originalDeadline = workView.expiresAt;

      // 4. 09:30 — 30 min idle reached → automatic offline-proxy trigger fires (no manual handover.check!),
      //    enters offline state & dispatches workReqId to duty without extending deadline.
      now += 20 * 60_000;
      supervisor.triggers().reconcile();
      await waitUntil(async () => {
        const st = (await call('presence.status')) as { state: { offline: boolean } };
        return st.state.offline === true;
      });
      // Wait for duty session to be created/woken by the automatic offline trigger.
      await waitUntil(() =>
        convStore.listManaged('super-agent').some((r) => r.record.managed?.key.startsWith('duty:'))
      );
      const dutyRec = convStore
        .listManaged('super-agent')
        .find((r) => r.record.managed?.key.startsWith('duty:'))!;
      const dutyCtx: SessionActionContext = {
        conversation: dutyRec.conversationId as ConversationId,
        platform: 'web',
        topic: dutyRec.conversationId as ConversationId,
        agent: 'worker-a',
        cwd: projectDir,
      };

      // Counterexample: duty session attempting to spoof chat_user must be rejected (plugin or gateway layer).
      const dutySpoof = await supervisor.callSessionAction({
        pluginId: 'super-agent',
        action: 'permission.decide',
        params: {
          requestId: workReqId,
          mode: 'chat_user',
          decision: 'select',
          optionId: 'allow-once',
          reason: 'duty spoof chat_user',
        },
        context: dutyCtx,
      });
      const spoofRejected =
        !dutySpoof.ok ||
        (dutySpoof.result as { ok?: boolean; code?: string } | undefined)?.ok === false;
      expect(spoofRejected).toBe(true);
      expect(workSettled).toHaveLength(0);

      const listedOffline = (await call('permission.list')) as {
        permissions: Array<{ requestId: string; expiresAt: number }>;
      };
      expect(listedOffline.permissions.find((p) => p.requestId === workReqId)?.expiresAt).toBe(originalDeadline);

      // 5. 09:31 — Cross-device return on IM (Telegram) immediately revokes unused proxy eligibility & emits 1 handover report.
      now += 60_000;
      presence.recordHumanActivity({ source: 'im:message', platform: 'telegram', actorId: 'user-1' });
      await waitUntil(() => deliveredMessages.some((m) => m.source === 'super-agent:handover'));

      // Late duty_proxy decision after user returned must fail closed with human_online.
      const lateDuty = (await call('permission.decide', {
        requestId: workReqId,
        mode: 'duty_proxy',
        decision: 'select',
        optionId: 'allow-once',
        reason: 'late duty decision after user returned',
      })) as { ok: boolean; code?: string };
      expect(lateDuty.ok).toBe(false);
      expect(lateDuty.code).toBe('human_online');
      expect(workSettled).toHaveLength(0);

      // Second return event from another device (WebUI) must NOT emit a duplicate handover report.
      now += 1000;
      presence.recordHumanActivity({ source: 'webui:keyboard', platform: 'web', actorId: 'user-1' });
      await new Promise((r) => setTimeout(r, 150));
      expect(deliveredMessages.filter((m) => m.source === 'super-agent:handover')).toHaveLength(1);

      // 6. Chat-only permanent option attempt must fail closed; single-use chat_user settles once.
      // 6a. Without an active human-prompted turn (idle), chat_user MUST fail closed with not_human_turn
      //     on both the primary topic and an ordinary topic (real registry.askedByPerson === false).
      expect(registry.askedByPerson(primaryTopicId)).toBe(false);
      expect(registry.askedByPerson(ordinaryTopicId)).toBe(false);
      const idlePrimary = (await call('permission.decide', {
        requestId: workReqId,
        mode: 'chat_user',
        decision: 'select',
        optionId: 'allow-once',
        reason: 'idle primary topic without human prompt',
      })) as { ok: boolean; code?: string };
      expect(idlePrimary.ok).toBe(false);
      expect(idlePrimary.code).toBe('not_human_turn');

      const ordinaryCtx: SessionActionContext = {
        conversation: ordinaryTopicId,
        platform: 'web',
        topic: ordinaryTopicId,
        agent: 'worker-a',
        cwd: projectDir,
      };
      const idleOrdRes = await supervisor.callSessionAction({
        pluginId: 'super-agent',
        action: 'permission.decide',
        params: {
          requestId: workReqId,
          mode: 'chat_user',
          decision: 'select',
          optionId: 'allow-once',
          reason: 'idle ordinary topic without human prompt',
        },
        context: ordinaryCtx,
      });
      expect(idleOrdRes.ok).toBe(true);
      expect((idleOrdRes.result as { ok: boolean; code?: string }).ok).toBe(false);
      expect((idleOrdRes.result as { ok: boolean; code?: string }).code).toBe('not_human_turn');
      expect(workSettled).toHaveLength(0);

      // 6a-2. Real non-human scheduled turn in primaryTopicId MUST still fail closed (registry.askedByPerson === false).
      const primaryThread = primaryRec.record.address?.thread ?? 'th-1';
      stubFactory.setHold(true);
      void registry.runScheduledPrompt({
        key: primaryTopicId,
        platform: 'web',
        address: { channel: 'main', thread: primaryThread },
        agentId: 'main-butler',
        prompt: 'scheduled check',
        user: SCHEDULED_SENDER,
      });
      await waitUntil(() => registry.isBusy(primaryTopicId) === true);
      expect(registry.askedByPerson(primaryTopicId)).toBe(false);
      const scheduledPrimary = (await call('permission.decide', {
        requestId: workReqId,
        mode: 'chat_user',
        decision: 'select',
        optionId: 'allow-once',
        reason: 'scheduled turn must not settle chat_user',
      })) as { ok: boolean; code?: string };
      expect(scheduledPrimary.ok).toBe(false);
      expect(scheduledPrimary.code).toBe('not_human_turn');
      expect(workSettled).toHaveLength(0);
      stubFactory.releaseAll();
      await waitUntil(() => registry.isBusy(primaryTopicId) === false);

      // 6b. Start a real human-prompted turn in primaryTopicId so registry.askedByPerson(primaryTopicId) === true.
      //     Permanent option still fails closed; single-use chat_user settles once; duplicate fails closed.
      stubFactory.setHold(true);
      expect(
        registry.dispatchTo(primaryTopicId, {
          conversation: {
            platform: 'web',
            channel: 'main',
            thread: primaryThread,
            kind: 'thread',
            user: 'user-1',
          },
          messageId: 'human-msg-1',
          content: 'Approve req-work-1 once',
          timestamp: now,
          mentionedSelf: true,
        })
      ).toBe(true);
      await waitUntil(() => registry.askedByPerson(primaryTopicId) === true);

      const alwaysDeny = (await call('permission.decide', {
        requestId: workReqId,
        mode: 'chat_user',
        decision: 'select',
        optionId: 'allow-always',
        reason: 'try permanent',
      })) as { ok: boolean; code?: string };
      expect(alwaysDeny.ok).toBe(false);
      expect(alwaysDeny.code).toBe('permanent_option_forbidden');

      const chatApprove = (await call('permission.decide', {
        requestId: workReqId,
        mode: 'chat_user',
        decision: 'select',
        optionId: 'allow-once',
        reason: 'approved by user in chat',
      })) as { ok: boolean; outcome?: string };
      expect(chatApprove.ok).toBe(true);
      expect(chatApprove.outcome).toBe('settled');
      expect(workSettled).toEqual(['allow-once']);

      // Duplicate decision fails closed.
      const dup = (await call('permission.decide', {
        requestId: workReqId,
        mode: 'chat_user',
        decision: 'select',
        optionId: 'deny-once',
        reason: 'duplicate',
      })) as { ok: boolean; code?: string };
      expect(dup.ok).toBe(false);
      expect(dup.code).toBe('not_found');
      stubFactory.releaseAll();
      await waitUntil(() => registry.askedByPerson(primaryTopicId) === false);

      // 7. Fake ACP replay: user answers first, ACP withdrawal (AbortController), and ACP expiry (late duty).
      //    Start from IM-only activity (headless, no WebUI page) and cross offline threshold again.
      const acpFirstSettled: Array<string | null> = [];
      const reqFirst = hub.register({
        requestId: 'req-acp-user-first',
        topicId: workTopicId,
        agentId: 'worker-a',
        request: {
          title: 'ACP user-answers-first op',
          options: [{ optionId: 'allow-once', label: 'Allow once', allows: true, always: false }],
        },
        timeoutMs: 3_600_000,
        isWorkSession: true,
        ownerPluginId: 'super-agent',
        settleExternal: (opt) => {
          acpFirstSettled.push(opt);
          return true;
        },
      });
      const withdrawAc = new AbortController();
      const reqWithdrawn = hub.register({
        requestId: 'req-acp-withdrawn',
        topicId: workTopicId,
        agentId: 'worker-a',
        request: {
          title: 'ACP withdrawn op',
          options: [{ optionId: 'allow-once', label: 'Allow once', allows: true, always: false }],
        },
        timeoutMs: 3_600_000,
        withdrawn: withdrawAc.signal,
        isWorkSession: true,
        ownerPluginId: 'super-agent',
        settleExternal: () => true,
      });
      const reqExpired = hub.register({
        requestId: 'req-acp-expired',
        topicId: workTopicId,
        agentId: 'worker-a',
        request: {
          title: 'ACP short-timeout op',
          options: [{ optionId: 'allow-once', label: 'Allow once', allows: true, always: false }],
        },
        timeoutMs: 5 * 60_000,
        isWorkSession: true,
        ownerPluginId: 'super-agent',
        settleExternal: () => true,
      });
      const reqProxyLive = hub.register({
        requestId: 'req-acp-proxy-live',
        topicId: workTopicId,
        agentId: 'worker-a',
        request: {
          title: 'ACP offline duty settle op',
          options: [{ optionId: 'allow-once', label: 'Allow once', allows: true, always: false }],
        },
        timeoutMs: 3_600_000,
        isWorkSession: true,
        ownerPluginId: 'super-agent',
        settleExternal: () => true,
      });

      // 7a. User answers req-acp-user-first in an ordinary topic during a real human-prompted turn.
      const ordThread = ordCreated.address.thread!;
      stubFactory.setHold(true);
      expect(
        registry.dispatchTo(ordinaryTopicId, {
          conversation: {
            platform: 'web',
            channel: 'main',
            thread: ordThread,
            kind: 'thread',
            user: 'user-1',
          },
          messageId: 'human-msg-ord-1',
          content: 'Approve req-acp-user-first once',
          timestamp: now,
          mentionedSelf: true,
        })
      ).toBe(true);
      await waitUntil(() => registry.askedByPerson(ordinaryTopicId) === true);
      const userFirstRes = await supervisor.callSessionAction({
        pluginId: 'super-agent',
        action: 'permission.decide',
        params: {
          requestId: reqFirst,
          mode: 'chat_user',
          decision: 'select',
          optionId: 'allow-once',
          reason: 'user answered first in ordinary topic chat',
        },
        context: ordinaryCtx,
      });
      expect(userFirstRes.ok).toBe(true);
      expect((userFirstRes.result as { ok: boolean; outcome?: string }).ok).toBe(true);
      expect(acpFirstSettled).toEqual(['allow-once']);
      stubFactory.releaseAll();
      await waitUntil(() => registry.askedByPerson(ordinaryTopicId) === false);

      // 7b. ACP withdraws req-acp-withdrawn.
      withdrawAc.abort();

      // 7c. Advance 31m offline -> req-acp-expired is now expired, req-acp-proxy-live is still valid.
      now += 31 * 60_000;
      supervisor.triggers().reconcile();
      await waitUntil(async () => {
        const st = (await call('presence.status')) as { state: { offline: boolean } };
        return st.state.offline === true;
      });

      const dutyCall = async (params: Record<string, unknown>) => {
        const res = await supervisor.callSessionAction({
          pluginId: 'super-agent',
          action: 'permission.decide',
          params,
          context: dutyCtx,
        });
        expect(res.ok, `duty permission.decide: ${res.error ?? ''}`).toBe(true);
        return res.result as { ok: boolean; code?: string; outcome?: string };
      };

      const lateFirst = await dutyCall({
        requestId: reqFirst,
        decision: 'select',
        optionId: 'allow-once',
        reason: 'duty late after user answered first',
      });
      expect(lateFirst.ok).toBe(false);
      expect(lateFirst.code).toBe('not_found');

      const lateWithdrawn = await dutyCall({
        requestId: reqWithdrawn,
        decision: 'select',
        optionId: 'allow-once',
        reason: 'duty after ACP withdrawal',
      });
      expect(lateWithdrawn.ok).toBe(false);
      expect(lateWithdrawn.code).toBe('withdrawn');

      const lateExpired = await dutyCall({
        requestId: reqExpired,
        decision: 'select',
        optionId: 'allow-once',
        reason: 'duty after ACP expiry',
      });
      expect(lateExpired.ok).toBe(false);
      expect(lateExpired.code).toBe('expired');

      // 7d. Valid offline duty proxy settles req-acp-proxy-live once, then IM return emits handover #2 with audit.
      const dutySettled = await dutyCall({
        requestId: reqProxyLive,
        decision: 'select',
        optionId: 'allow-once',
        reason: 'safe test run in work session',
      });
      expect(dutySettled.ok).toBe(true);
      expect(dutySettled.outcome).toBe('settled');

      now += 60_000;
      presence.recordHumanActivity({ source: 'im:message', platform: 'telegram', actorId: 'user-1' });
      await waitUntil(() => deliveredMessages.filter((m) => m.source === 'super-agent:handover').length === 2);
      const handover2 = deliveredMessages.filter((m) => m.source === 'super-agent:handover')[1]!;
      expect(handover2.text).toContain('safe test run in work session');
      expect(handover2.text).not.toContain(reqProxyLive);
      expect(handover2.text).not.toContain('settled');

      // 8. Disable proxy via settings -> verify duty_proxy fails closed with proxy_disabled;
      //    then disable super-agent cleanly and verify ordinary topic permission & non-super-agent boundaries remain intact.
      const reqAfterDisable = hub.register({
        requestId: 'req-after-proxy-disable',
        topicId: workTopicId,
        agentId: 'worker-a',
        request: {
          title: 'Work op after proxy disabled',
          options: [{ optionId: 'allow-once', label: 'Allow once', allows: true, always: false }],
        },
        timeoutMs: 3_600_000,
        isWorkSession: true,
        ownerPluginId: 'super-agent',
        settleExternal: () => true,
      });
      const ordReqActive = hub.register({
        requestId: 'req-ord-active',
        topicId: ordinaryTopicId,
        agentId: 'worker-a',
        request: {
          title: 'Ordinary op stays untouched when super-agent disabled',
          options: [{ optionId: 'allow-once', label: 'Allow once', allows: true, always: false }],
        },
        timeoutMs: 3_600_000,
        isWorkSession: false,
        settleExternal: () => true,
      });

      const view2 = supervisor.viewSettings('super-agent')!;
      const disableProxyRes = await supervisor.updateSettings('super-agent', {
        revision: view2.revision,
        set: { 'proxy.enabled': false },
      });
      expect(disableProxyRes.ok).toBe(true);
      now += 31 * 60_000;
      const afterProxyOff = await dutyCall({
        requestId: reqAfterDisable,
        decision: 'select',
        optionId: 'allow-once',
        reason: 'try after proxy disabled',
      });
      expect(afterProxyOff.ok).toBe(false);
      expect(afterProxyOff.code).toBe('proxy_disabled');

      // Non-super-agent plugin cannot decide ordinary agent permissions.
      const otherPluginAttempt = supervisor.topics()!.decidePermission('other-plugin', {
        requestId: ordReqActive,
        mode: 'duty_proxy',
        decision: 'select',
        optionId: 'allow-once',
        reason: 'ordinary plugin boundary check',
      });
      expect(otherPluginAttempt.ok).toBe(false);
      if (!otherPluginAttempt.ok) expect(otherPluginAttempt.code).toBe('plugin_forbidden');

      supervisor.configure({
        agents: cfg.agents,
        platforms: cfg.platforms,
        plugins: [{ id: 'super-agent', enabled: false }],
      });
      expect(hub.listPending().map((p) => p.requestId)).toContain(ordReqActive);
    } finally {
      closed = true;
      stubFactory.releaseAll();
      await supervisor.stop();
      history.close();
    }
  }, 60_000);
});
