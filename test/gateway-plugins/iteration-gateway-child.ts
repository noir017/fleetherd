import { parseConfig, type Config } from '../../src/config/schema.js';
import { createAcpAgentFactory } from '../../src/daemon/agent-acp.js';
import { ConversationStore } from '../../src/daemon/conversation-store.js';
import { Daemon } from '../../src/daemon/daemon.js';
import type { PlatformAdapter } from '../../src/platform/adapter.js';
import {
  ITERATION_PLUGIN_BIN,
  ITERATION_PLUGIN_DIR,
  SCRIPTED_ACP_AGENT_SCRIPT,
  createRecordingPlatform,
  getFreePort,
  type RecordedButtonCard,
  type RecordingPlatform,
} from './iteration-test-helpers.js';
import { REPO_ROOT, findPluginPids, waitFor } from './plugin-test-helpers.js';

interface BootConfig {
  readonly workDir: string;
  readonly attachmentsDir: string;
  readonly socketPath: string;
  readonly conversationsPath: string;
  readonly scenarioFile: string;
  readonly traceFile: string;
  readonly stateFile: string;
  readonly agents: readonly string[];
  readonly agentPermissions?: 'full' | 'edits' | 'ask' | 'plan';
  readonly allowFrom: readonly string[];
}

interface ChildCommand {
  readonly id: number;
  readonly cmd: 'boot' | 'callIteration' | 'approveScopeGrantByClick' | 'pluginPid' | 'recentLogs' | 'stop';
  readonly payload?: Record<string, unknown>;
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

function sendIpc(msg: Record<string, unknown>): void {
  if (typeof process.send === 'function') {
    process.send(msg);
  }
}

function buildConfig(boot: BootConfig, port: number): Config {
  const agentDefs = boot.agents.map((id) => ({
    id,
    harness: 'custom' as const,
    command: process.execPath,
    args: [SCRIPTED_ACP_AGENT_SCRIPT],
    cwd: boot.workDir,
    ...(boot.agentPermissions ? { permissions: boot.agentPermissions } : {}),
    env: {
      SCRIPTED_AGENT_ID: id,
      SCRIPTED_SCENARIO_FILE: boot.scenarioFile,
      SCRIPTED_TRACE_FILE: boot.traceFile,
      SCRIPTED_STATE_FILE: boot.stateFile,
      SCRIPTED_REPO_ROOT: REPO_ROOT,
    },
  }));
  return parseConfig({
    version: 1,
    access: {
      allowFrom: [...boot.allowFrom],
    },
    platforms: {
      web: {
        type: 'webui',
        token: 'iter-crash-test-token',
        host: '127.0.0.1',
        port,
      },
    },
    agents: agentDefs,
    routing: {
      default: boot.agents[0] ?? 'worker-a',
    },
    attachments: {
      cacheDir: boot.attachmentsDir,
    },
    session: {
      idleTimeoutMs: 3_600_000,
    },
    plugins: [{ path: ITERATION_PLUGIN_DIR, enabled: true }],
  });
}

let currentDaemon: Daemon | undefined;
let currentPlatform: RecordingPlatform | undefined;

function wrapPlatformWithCardForwarding(base: RecordingPlatform): RecordingPlatform {
  const origSendButtons = base.sendButtons.bind(base);
  return {
    ...base,
    async sendButtons(address, text, buttons, screen, opts) {
      const ref = await origSendButtons(address, text, buttons, screen, opts);
      const card: RecordedButtonCard | undefined = base.cards[base.cards.length - 1];
      if (card) {
        sendIpc({ type: 'card', card });
      }
      return ref;
    },
  };
}

async function handleBoot(boot: BootConfig): Promise<Record<string, unknown>> {
  const port = await getFreePort();
  const cfg = buildConfig(boot, port);
  const store = new ConversationStore(boot.conversationsPath);
  const factory = createAcpAgentFactory(cfg, boot.socketPath, store, { provisions: [] });
  const basePlatform = createRecordingPlatform('web');
  currentPlatform = wrapPlatformWithCardForwarding(basePlatform);
  currentDaemon = new Daemon(
    cfg,
    new Map<string, PlatformAdapter>([['web', currentPlatform]]),
    factory,
    boot.socketPath,
    store
  );
  await currentDaemon.run();
  await waitFor(
    async () => {
      if (!currentDaemon) return false;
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
      timeoutMs: 20_000,
      intervalMs: 50,
      label: 'child iteration plugin ready',
      diagnose: () =>
        JSON.stringify({
          plugins: currentDaemon?.gatewayPlugins().list(),
          logs: currentDaemon?.gatewayPlugins().recentLogs('iteration', 50),
        }),
    }
  );
  const pluginPid = findPluginPids(process.pid, ITERATION_PLUGIN_BIN)[0];
  return { gatewayPid: process.pid, pluginPid };
}

async function handleApproveGrant(payload: Record<string, unknown>): Promise<unknown> {
  if (!currentDaemon || !currentPlatform) {
    throw new Error('daemon not booted');
  }
  const beforeCount = currentPlatform.cards.length;
  const scopeGrants = currentDaemon.gatewayPlugins().scopeGrants();
  const userId = typeof payload['userId'] === 'string' ? payload['userId'] : 'owner-1';
  const reqParams = { ...payload };
  delete reqParams['userId'];
  const requestPromise = scopeGrants.requestScopeGrant(
    'iteration',
    reqParams as Parameters<typeof scopeGrants.requestScopeGrant>[1]
  );

  const approveBtn = await waitFor(
    () => {
      for (const card of currentPlatform!.cards.slice(beforeCount)) {
        const btn = card.buttons.find((b) => b.id.startsWith('gsg:') && b.id.endsWith(':approve'));
        if (btn) return btn;
      }
      return false;
    },
    {
      timeoutMs: 5_000,
      intervalMs: 25,
      label: 'child startup scope grant approval card',
    }
  );

  await new Promise((resolve) => setTimeout(resolve, 25));
  currentPlatform.clickButton(approveBtn.id, userId);
  const { grant } = await requestPromise;
  return grant;
}

async function dispatchCommand(msg: ChildCommand): Promise<unknown> {
  const payload = msg.payload ?? {};
  switch (msg.cmd) {
    case 'boot':
      return await handleBoot(payload as unknown as BootConfig);
    case 'callIteration': {
      if (!currentDaemon) throw new Error('daemon not booted');
      const sess = getIterationSession(currentDaemon);
      if (!sess) throw new Error('iteration plugin session is not ready');
      const method = String(payload['method'] ?? '');
      const params = (payload['params'] as Record<string, unknown> | undefined) ?? {};
      const timeoutMs = typeof payload['timeoutMs'] === 'number' ? payload['timeoutMs'] : 15_000;
      return await sess.request(method, params, { timeoutMs });
    }
    case 'approveScopeGrantByClick':
      return await handleApproveGrant(payload);
    case 'pluginPid':
      return { pluginPid: findPluginPids(process.pid, ITERATION_PLUGIN_BIN)[0] ?? null };
    case 'recentLogs':
      return {
        logs: currentDaemon?.gatewayPlugins().recentLogs('iteration', 80) ?? [],
      };
    case 'stop': {
      if (currentDaemon) {
        await currentDaemon.stop();
        currentDaemon = undefined;
      }
      setImmediate(() => process.exit(0));
      return { stopped: true };
    }
  }
}

process.on('message', (raw: unknown) => {
  const msg = raw as ChildCommand;
  if (!msg || typeof msg.id !== 'number' || typeof msg.cmd !== 'string') return;
  void dispatchCommand(msg)
    .then((result) => sendIpc({ type: 'reply', id: msg.id, ok: true, result }))
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      sendIpc({ type: 'reply', id: msg.id, ok: false, error: message });
    });
});

sendIpc({ type: 'hello', pid: process.pid });
