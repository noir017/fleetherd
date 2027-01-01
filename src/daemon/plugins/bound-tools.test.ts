import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlatformAdapter } from '../../platform/adapter.js';
import type { ConversationId } from '../../types.js';
import { nativeMcpToolOf } from '../agent-acp-translate.js';
import { createAcpAgentFactory } from '../agent-acp.js';
import { formatPluginToolName } from '../../ipc/plugin-tool-schema.js';
import { ConversationStore } from '../conversation-store.js';
import { DaemonReverse, type ReverseDeps } from '../daemon-reverse.js';
import { createPluginCapabilityRegistry, type PluginCapabilityRegistry } from './capabilities.js';
import { PluginEventBus } from './events.js';
import { GatewayPluginManifestSchema } from './manifest.js';
import { PluginOperationLedger } from './operations.js';
import { PROTOCOL_ERROR_CODES, PROTOCOL_METHODS } from './protocol.js';
import { createPluginSession, type PluginSession } from './session.js';
import {
  PluginSessionActions,
  SESSIONS_ACTIONS_CAPABILITY,
  SESSIONS_METHODS,
  registerSessionsActionsCapability,
} from './session-actions.js';
import {
  PluginTopicManager,
  TOPICS_MANAGE_CAPABILITY,
  TOPICS_METHODS,
  registerTopicsManageCapability,
} from './topics.js';

interface TestPluginPeer {
  readonly session: PluginSession;
  readonly received: Array<Record<string, unknown>>;
  send(msg: Record<string, unknown>): void;
  close(): void;
}

async function createSessionPeer(
  pluginId: string,
  capabilities: readonly string[],
  registry: PluginCapabilityRegistry,
  onRequest?: (msg: Record<string, unknown>, peer: TestPluginPeer) => void
): Promise<TestPluginPeer> {
  const gatewayOut = new PassThrough();
  const gatewayIn = new PassThrough();
  const received: Array<Record<string, unknown>> = [];

  const { availableCapabilities, methods } = registry.resolveForManifest({
    capabilities: { required: [...capabilities], optional: [] },
  });
  const session = createPluginSession({
    pluginId,
    gatewayVersion: '4.2.0',
    stdout: gatewayIn,
    stdin: gatewayOut,
    availableCapabilities,
    methods,
  });

  const peer: TestPluginPeer = {
    session,
    received,
    send(msg: Record<string, unknown>): void {
      gatewayIn.write(`${JSON.stringify(msg)}\n`);
    },
    close(): void {
      session.close();
      gatewayIn.end();
      gatewayOut.end();
    },
  };

  let buf = '';
  gatewayOut.setEncoding('utf8');
  gatewayOut.on('data', (chunk: string) => {
    buf += chunk;
    let idx: number;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line) as Record<string, unknown>;
      received.push(msg);
      if (msg.method === PROTOCOL_METHODS.initialize) {
        peer.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            apiVersion: 1,
            pluginId,
            pluginVersion: '1.0.0',
            capabilities: { required: [...capabilities], optional: [] },
          },
        });
      } else if (onRequest && typeof msg.method === 'string' && 'id' in msg) {
        onRequest(msg, peer);
      }
    }
  });

  await session.start();
  return peer;
}

function makeManifest(
  id: string,
  tools: Array<{ name: string; description: string; scope?: 'all' | 'bound' }>
) {
  return GatewayPluginManifestSchema.parse({
    id,
    name: `Plugin ${id}`,
    version: '1.0.0',
    apiVersion: 1,
    entry: { runtime: 'node', path: 'index.js' },
    capabilities: { required: [SESSIONS_ACTIONS_CAPABILITY, TOPICS_MANAGE_CAPABILITY] },
    contributes: {
      sessionActions: tools.map((t) => ({
        id: t.name,
        title: t.description,
      })),
      tools: tools.map((t) => ({
        name: t.name,
        action: t.name,
        description: t.description,
        ...(t.scope ? { scope: t.scope } : {}),
        inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
      })),
    },
  });
}

function makeFakeAdapter(): PlatformAdapter {
  let seq = 0;
  return {
    platform: 'web',
    platformType: 'webui',
    capabilities: { thread: true, buttons: true, editButtons: true },
    sendMessage: vi.fn(async (address) => ({ address, messageId: `m-${++seq}` })),
    sendButtons: vi.fn(async (address) => ({ address, messageId: `card-${++seq}` })),
    editButtons: vi.fn(async () => {}),
  } as unknown as PlatformAdapter;
}

describe('B14: bound session tools on plugin-managed topics', () => {
  const dirs: string[] = [];
  const peers: TestPluginPeer[] = [];

  afterEach(() => {
    for (const p of peers.splice(0)) p.close();
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  function setupEnvironment(opts?: {
    storeFile?: string;
    onSessionCall?: (
      pluginId: string,
      params: Record<string, unknown>
    ) => unknown;
  }) {
    const dir = opts?.storeFile
      ? path.dirname(opts.storeFile)
      : fs.mkdtempSync(path.join(os.tmpdir(), 'b14-bound-tools-'));
    if (!opts?.storeFile) dirs.push(dir);
    const storeFile = opts?.storeFile ?? path.join(dir, 'conversations.json');
    const store = new ConversationStore(storeFile);
    const eventBus = new PluginEventBus();
    const operations = new PluginOperationLedger({ baseDir: dir });
    const registry = createPluginCapabilityRegistry({ operations });
    registerSessionsActionsCapability(registry);

    const sessionActions = new PluginSessionActions({
      eventBus,
      getTopicBinding: (conversationId) => {
        const managed = store.managedOf(conversationId);
        return managed?.tools?.length ? { pluginId: managed.pluginId, tools: managed.tools } : undefined;
      },
    });

    const readyPlugins = new Set<string>(['alpha', 'beta']);
    let threadSeq = 0;
    const topicManager = new PluginTopicManager({
      store,
      eventBus,
      isPluginReady: (id) => readyPlugins.has(id),
      platforms: new Map([['web', makeFakeAdapter()]]),
      isUserAllowed: () => true,
      defaultPlatform: () => ({ platform: 'web', channel: 'main' }),
      conversationKeyForMessage: (msg) =>
        `web:t:${msg.conversation.channel}:${msg.conversation.thread ?? 'root'}`,
      openManagedTopic: async (openOpts) => {
        const thread = `th-${++threadSeq}`;
        const key = `web:t:${openOpts.channel}:${thread}`;
        const address = { channel: openOpts.channel, thread };
        const title = `[${openOpts.agentId}] ${openOpts.title ?? openOpts.managed.key}`;
        const ok = store.setManaged(key, openOpts.agentId, openOpts.managed, {
          platform: openOpts.platform,
          channel: openOpts.channel,
          thread,
        });
        if (!ok) throw new Error('already owned');
        return { key, platform: openOpts.platform, address, title };
      },
      sendManagedMessage: async () => 'started',
      closeManagedSession: () => {},
      authorizer: () => ({ decision: 'allow' }),
      validateTools: (pluginId, tools) => sessionActions.validateDeclaredTools(pluginId, tools),
    });
    registerTopicsManageCapability(registry, topicManager);

    async function callTopicRpc(pluginId: string, method: string, params: Record<string, unknown>) {
      const resolved = registry.resolveForManifest({
        capabilities: { required: [TOPICS_MANAGE_CAPABILITY] },
      });
      const entry = resolved.methods[method];
      if (!entry) throw new Error(`missing method ${method}`);
      return await entry.handler(params, {
        pluginId,
        grantedCapabilities: new Set([TOPICS_MANAGE_CAPABILITY]),
        signal: new AbortController().signal,
      });
    }

    const configuredPlugins: Array<{ id: string; manifest: ReturnType<typeof makeManifest> }> = [];

    async function attachPlugin(
      pluginId: string,
      tools: Array<{ name: string; description: string; scope?: 'all' | 'bound' }>
    ) {
      const calls: Array<Record<string, unknown>> = [];
      const peer = await createSessionPeer(
        pluginId,
        [SESSIONS_ACTIONS_CAPABILITY, TOPICS_MANAGE_CAPABILITY],
        registry,
        (msg, p) => {
          if (msg.method === SESSIONS_METHODS.call) {
            const callParams = msg.params as Record<string, unknown>;
            calls.push(callParams);
            const result = opts?.onSessionCall
              ? opts.onSessionCall(pluginId, callParams)
              : { ok: true, pluginId, action: callParams.action, context: callParams.context };
            p.send({ jsonrpc: '2.0', id: msg.id, result });
          }
        }
      );
      peers.push(peer);
      const manifest = makeManifest(pluginId, tools);
      const idx = configuredPlugins.findIndex((p) => p.id === pluginId);
      if (idx >= 0) configuredPlugins[idx] = { id: pluginId, manifest };
      else configuredPlugins.push({ id: pluginId, manifest });
      sessionActions.configure(configuredPlugins);
      sessionActions.attachSession(pluginId, peer.session);
      return { peer, manifest, calls };
    }

    return { dir, storeFile, store, registry, sessionActions, topicManager, callTopicRpc, attachPlugin };
  }

  it('binds distinct tool subsets to different managed topics, keeps ordinary sessions unchanged, and revokes immediately via set-tools & close', async () => {
    const env = setupEnvironment();
    await env.attachPlugin('alpha', [
      { name: 'global_ping', description: 'Available everywhere' },
      { name: 'submit_result', description: 'Submit job result', scope: 'bound' },
      { name: 'report_progress', description: 'Report job progress', scope: 'bound' },
      { name: 'send_file', description: 'Collides with built-in native tool', scope: 'bound' },
    ]);

    // Ordinary session sees only global_ping (scope: 'all'), never bound-only tools.
    const ordinaryId = 'web:main/ordinary-1';
    expect(env.sessionActions.listMcpTools(ordinaryId).map((t) => t.name)).toEqual(['alpha_global_ping']);
    expect(env.sessionActions.listMcpTools().map((t) => t.name)).toEqual(['alpha_global_ping']);

    // Ensure primary topic with submit_result only.
    const primary = (await env.callTopicRpc('alpha', TOPICS_METHODS.ensure, {
      operationId: 'op-ensure-1',
      key: 'main',
      agentId: 'worker-a',
      tools: ['submit_result'],
    })) as { topic: { topicId: string; tools?: string[] } };
    expect(primary.topic.tools).toEqual(['submit_result']);

    // Open work session with report_progress only (same plugin, different tool set).
    const work = (await env.callTopicRpc('alpha', TOPICS_METHODS.open, {
      operationId: 'op-open-1',
      key: 'job-1',
      agentId: 'worker-a',
      parentTopicId: primary.topic.topicId,
      tools: ['report_progress'],
    })) as { topic: { topicId: string; tools?: string[] } };
    expect(work.topic.tools).toEqual(['report_progress']);

    // Each session sees only its own bound tools + global tools.
    expect(env.sessionActions.listMcpTools(primary.topic.topicId).map((t) => t.name)).toEqual([
      'alpha_global_ping',
      'alpha_submit_result',
    ]);
    expect(env.sessionActions.listMcpTools(work.topic.topicId).map((t) => t.name)).toEqual([
      'alpha_global_ping',
      'alpha_report_progress',
    ]);
    // Ordinary session remains completely unaffected.
    expect(env.sessionActions.listMcpTools(ordinaryId).map((t) => t.name)).toEqual(['alpha_global_ping']);

    // Cross-session call rejected: primary cannot call report_progress; ordinary cannot call submit_result.
    const crossPrimary = await env.sessionActions.call({
      pluginId: 'alpha',
      action: 'report_progress',
      params: {},
      context: { conversation: primary.topic.topicId, platform: 'web', agent: 'worker-a' },
    });
    expect(crossPrimary.ok).toBe(false);
    if (!crossPrimary.ok) expect(crossPrimary.code).toBe('action_not_found');

    const crossOrdinary = await env.sessionActions.call({
      pluginId: 'alpha',
      action: 'submit_result',
      params: {},
      context: { conversation: ordinaryId, platform: 'web', agent: 'worker-a' },
    });
    expect(crossOrdinary.ok).toBe(false);
    if (!crossOrdinary.ok) expect(crossOrdinary.code).toBe('action_not_found');

    // Bound tool call succeeds on the owning topic.
    const okWork = await env.sessionActions.call({
      pluginId: 'alpha',
      action: 'report_progress',
      params: { value: '50%' },
      context: { conversation: work.topic.topicId, platform: 'web', agent: 'worker-a', session: 'acp-1', turn: 1 },
    });
    expect(okWork.ok).toBe(true);

    // Immediate revocation via topics.set-tools ([] revokes all bound tools on work).
    const setRes = (await env.callTopicRpc('alpha', TOPICS_METHODS.setTools, {
      operationId: 'op-set-1',
      topicId: work.topic.topicId,
      tools: [],
    })) as { topicId: string; tools: string[] };
    expect(setRes).toEqual({ topicId: work.topic.topicId, tools: [] });
    expect(env.sessionActions.listMcpTools(work.topic.topicId).map((t) => t.name)).toEqual(['alpha_global_ping']);

    // Subsequent call in the same running session fails immediately.
    const afterRevoke = await env.sessionActions.call({
      pluginId: 'alpha',
      action: 'report_progress',
      params: {},
      context: { conversation: work.topic.topicId, platform: 'web', agent: 'worker-a' },
    });
    expect(afterRevoke.ok).toBe(false);
    if (!afterRevoke.ok) expect(afterRevoke.code).toBe('action_not_found');

    // Re-binding works immediately, and topics.close revokes it again.
    await env.callTopicRpc('alpha', TOPICS_METHODS.setTools, {
      operationId: 'op-set-2',
      topicId: work.topic.topicId,
      tools: ['submit_result'],
    });
    expect(env.sessionActions.listMcpTools(work.topic.topicId).map((t) => t.name)).toEqual([
      'alpha_global_ping',
      'alpha_submit_result',
    ]);
    await env.callTopicRpc('alpha', TOPICS_METHODS.close, {
      operationId: 'op-close-1',
      topicId: work.topic.topicId,
    });
    expect(env.sessionActions.listMcpTools(work.topic.topicId).map((t) => t.name)).toEqual(['alpha_global_ping']);
    const afterClose = await env.sessionActions.call({
      pluginId: 'alpha',
      action: 'submit_result',
      params: {},
      context: { conversation: work.topic.topicId, platform: 'web', agent: 'worker-a' },
    });
    expect(afterClose.ok).toBe(false);
  });

  it('rejects undeclared tools, cross-plugin mutations, and built-in tool name collisions', async () => {
    const env = setupEnvironment();
    await env.attachPlugin('alpha', [
      { name: 'submit_result', description: 'Submit job result', scope: 'bound' },
      { name: 'send_file', description: 'Built-in collision', scope: 'bound' },
    ]);
    await env.attachPlugin('beta', [
      { name: 'beta_tool', description: 'Beta bound tool', scope: 'bound' },
    ]);

    // Undeclared tool rejected with INVALID_PARAMS.
    await expect(
      env.callTopicRpc('alpha', TOPICS_METHODS.open, {
        operationId: 'op-bad-tool',
        key: 'job-bad',
        agentId: 'worker-a',
        tools: ['nonexistent_tool'],
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.INVALID_PARAMS });

    // Plugin tool names are namespaced (`<pluginId>_<tool>`) so they never override built-in native tools (`send_file`).
    const opened = (await env.callTopicRpc('alpha', TOPICS_METHODS.open, {
      operationId: 'op-ok-1',
      key: 'job-ok',
      agentId: 'worker-a',
      tools: ['submit_result', 'send_file'],
    })) as { topic: { topicId: string } };
    expect(env.sessionActions.listMcpTools(opened.topic.topicId).map((t) => t.name)).toEqual([
      'alpha_submit_result',
      'alpha_send_file',
    ]);
    expect(env.sessionActions.listMcpTools(opened.topic.topicId).map((t) => t.name)).not.toContain('send_file');

    // Cross-plugin set-tools is rejected (beta cannot touch alpha's topic).
    await expect(
      env.callTopicRpc('beta', TOPICS_METHODS.setTools, {
        operationId: 'op-cross-plugin',
        topicId: opened.topic.topicId,
        tools: ['beta_tool'],
      })
    ).rejects.toMatchObject({ code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED });
  });

  it('persists bound tools across ConversationStore reload and plugin restart', async () => {
    const env1 = setupEnvironment();
    await env1.attachPlugin('alpha', [
      { name: 'submit_result', description: 'Submit job result', scope: 'bound' },
    ]);

    const opened = (await env1.callTopicRpc('alpha', TOPICS_METHODS.open, {
      operationId: 'op-persist-1',
      key: 'job-persist',
      agentId: 'worker-a',
      tools: ['submit_result'],
    })) as { topic: { topicId: string } };
    const topicId = opened.topic.topicId;

    // Simulate gateway + plugin restart by reloading ConversationStore from the same file and attaching a fresh plugin peer.
    const env2 = setupEnvironment({ storeFile: env1.storeFile });
    expect(env2.store.managedOf(topicId)?.tools).toEqual(['submit_result']);

    // Before plugin reconnects, listMcpTools is empty (plugin not yet registered).
    expect(env2.sessionActions.listMcpTools(topicId)).toEqual([]);

    // After plugin restarts and re-registers, binding is immediately active again.
    await env2.attachPlugin('alpha', [
      { name: 'submit_result', description: 'Submit job result', scope: 'bound' },
    ]);
    expect(env2.sessionActions.listMcpTools(topicId).map((t) => t.name)).toEqual(['alpha_submit_result']);

    const callRes = await env2.sessionActions.call({
      pluginId: 'alpha',
      action: 'submit_result',
      params: { value: 'after-restart' },
      context: { conversation: topicId, platform: 'web', agent: 'worker-a', session: 'acp-restarted', turn: 3 },
    });
    expect(callRes.ok).toBe(true);
  });

  it('populates gateway-verified topic/session/turn via DaemonReverse, ignores spoofed params, and blocks external MCP callers', async () => {
    const env = setupEnvironment();
    const alpha = await env.attachPlugin('alpha', [
      { name: 'submit_result', description: 'Submit job result', scope: 'bound' },
    ]);

    const opened = (await env.callTopicRpc('alpha', TOPICS_METHODS.open, {
      operationId: 'op-rev-1',
      key: 'job-rev',
      agentId: 'worker-a',
      tools: ['submit_result'],
    })) as { topic: { topicId: string } };
    const topicId = opened.topic.topicId as ConversationId;
    env.store.setAgentSession(topicId, 'worker-a', 'acp-sess-verified-99');

    const reverse = new DaemonReverse({
      config: {
        agents: [{ id: 'worker-a', harness: 'claude', cwd: '/tmp/work' }],
        platforms: {},
      } as unknown as ReverseDeps['config'],
      platforms: new Map([['web', makeFakeAdapter()]]),
      store: env.store,
      registry: {
        platformFor: () => 'web',
        boundAgentOf: () => 'worker-a',
        workdirOf: () => '/tmp/work',
        touch: () => {},
        currentTurnNumber: (id: ConversationId) => (id === topicId ? 4 : undefined),
      } as unknown as ReverseDeps['registry'],
      plugins: {
        listMcpTools: (conv?: string) => env.sessionActions.listMcpTools(conv),
        callSessionAction: (input: Parameters<typeof env.sessionActions.call>[0]) =>
          env.sessionActions.call(input),
      },
    } as unknown as ReverseDeps);

    // 1. plugin-tools lists bound tool for managed topic, not for ordinary topic.
    const managedAddr = { channel: 'main', thread: 'th-1' };
    reverse.setResolved(topicId, 'web');
    const managedTools = (await reverse.handleReverse(
      { kind: 'plugin-tools' },
      managedAddr
    )) as { tools: Array<{ name: string }> };
    expect(managedTools.tools.map((t) => t.name)).toEqual(['alpha_submit_result']);

    reverse.setResolved('web:main/ordinary', 'web');
    const ordinaryTools = (await reverse.handleReverse(
      { kind: 'plugin-tools' },
      { channel: 'main', thread: 'ordinary' }
    )) as { tools: Array<{ name: string }> };
    expect(ordinaryTools.tools).toEqual([]);

    // 2. plugin-call passes gateway-verified conversation, topic, session, and turn even when agent params try to spoof them.
    reverse.setResolved(topicId, 'web');
    const callResult = (await reverse.handleReverse(
      {
        kind: 'plugin-call',
        plugin: 'alpha',
        action: 'submit_result',
        params: {
          conversation: 'spoofed-conv',
          topic: 'spoofed-topic',
          session: 'spoofed-session',
          turn: 999,
          value: 'real-arg',
        },
      },
      managedAddr
    )) as { ok: boolean };
    expect(callResult.ok).toBe(true);
    expect(alpha.calls).toHaveLength(1);
    const delivered = alpha.calls[0] as {
      action: string;
      params: Record<string, unknown>;
      context: Record<string, unknown>;
    };
    expect(delivered.action).toBe('submit_result');
    expect(delivered.context).toMatchObject({
      conversation: topicId,
      platform: 'web',
      topic: 'th-1',
      agent: 'worker-a',
      session: 'acp-sess-verified-99',
      turn: 4,
    });
    expect(delivered.params.value).toBe('real-arg');

    // 3. Non-hosted external MCP caller cannot call plugin-tools or plugin-call; hosted caller can.
    await expect(
      reverse.handleExternalReverse(
        {
          kind: 'plugin-call',
          plugin: 'alpha',
          action: 'submit_result',
          params: {},
        },
        { conversationId: topicId, platformId: 'web', address: managedAddr }
      )
    ).rejects.toThrow(/active gateway agent session/);
    await expect(
      reverse.handleExternalReverse(
        { kind: 'plugin-tools' },
        { conversationId: topicId, platformId: 'web', address: managedAddr }
      )
    ).rejects.toThrow(/active gateway agent session/);
    const hostedTools = (await reverse.handleExternalReverse(
      { kind: 'plugin-tools' },
      { conversationId: topicId, platformId: 'web', address: managedAddr, hosted: true }
    )) as { tools: Array<{ name: string }> };
    expect(hostedTools.tools.map((t) => t.name)).toContain('alpha_submit_result');
  });

  it('extracts native MCP tool names across Claude/CodeBuddy/Codex/Agy permission shapes and rejects Bash or foreign MCP servers', () => {
    const mkReq = (toolCall: RequestPermissionRequest['toolCall']): RequestPermissionRequest => ({
      sessionId: 's-1',
      toolCall,
      options: [
        { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'deny', name: 'Reject', kind: 'reject_once' },
      ],
    });

    // Claude / OpenCode title shape
    expect(nativeMcpToolOf(mkReq({ toolCallId: '1', kind: 'other', title: 'mcp__fh__submit_result' }))).toBe(
      'submit_result'
    );
    // CodeBuddy _meta toolName shape (even when >40 chars)
    expect(
      nativeMcpToolOf(
        mkReq({
          toolCallId: '2',
          kind: 'other',
          title: 'fallback',
          _meta: { 'codebuddy.ai/toolName': 'mcp__fh__very_long_bound_plugin_tool_name_for_testing' },
        })
      )
    ).toBe('very_long_bound_plugin_tool_name_for_testing');
    // Codex MCP shape
    expect(
      nativeMcpToolOf(
        mkReq({
          toolCallId: '3',
          kind: 'other',
          title: 'fh: submit_result',
          rawInput: { server: 'fh', tool: 'submit_result', arguments: {} },
        })
      )
    ).toBe('submit_result');
    // Agy MCP shape
    expect(
      nativeMcpToolOf(
        mkReq({
          toolCallId: '4',
          kind: 'other',
          title: 'MCP call',
          rawInput: { ServerName: 'fh', ToolName: 'submit_result', Arguments: '{}' },
        })
      )
    ).toBe('submit_result');

    // Foreign MCP servers must NOT match.
    expect(nativeMcpToolOf(mkReq({ toolCallId: '5', kind: 'other', title: 'mcp__other__submit_result' }))).toBeUndefined();
    expect(nativeMcpToolOf(mkReq({ toolCallId: '5b', kind: 'other', title: 'mcp__legacy__submit_result' }))).toBeUndefined();
    expect(
      nativeMcpToolOf(
        mkReq({
          toolCallId: '6',
          kind: 'other',
          title: 'other: submit_result',
          rawInput: { server: 'other', tool: 'submit_result' },
        })
      )
    ).toBeUndefined();
    expect(
      nativeMcpToolOf(
        mkReq({
          toolCallId: '7',
          kind: 'other',
          rawInput: { ServerName: 'other', ToolName: 'submit_result' },
        })
      )
    ).toBeUndefined();

    // Shell executions (kind: 'execute') must NEVER be treated as MCP tools even with crafted title.
    expect(
      nativeMcpToolOf(mkReq({ toolCallId: '8', kind: 'execute', title: 'mcp__fh__submit_result' }))
    ).toBeUndefined();
    // Non-MCP edit/read must NOT match.
    expect(
      nativeMcpToolOf(mkReq({ toolCallId: '9', kind: 'edit', title: 'mcp__fh__submit_result' }))
    ).toBeUndefined();

    // Bound tool matching uses namespaced MCP tool name (`<pluginId>_<tool>`), never matching bare native tool names.
    expect(formatPluginToolName('alpha', 'submit_result')).toBe('alpha_submit_result');
    expect(formatPluginToolName('alpha', 'send_file')).toBe('alpha_send_file');
  });

  it('auto-allows bound plugin tools in AcpSession under permissions: ask while still asking human for unbound, revoked, native, and Bash tools', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b14-acp-perm-'));
    dirs.push(dir);
    const store = new ConversationStore(path.join(dir, 'conversations.json'));
    const topicId = 'web:t:main:th-perm-1';
    store.setManaged(
      topicId,
      'worker-a',
      { pluginId: 'alpha', key: 'job-perm', role: 'work', createdAt: 1_700_000_000_000, tools: ['submit_result'] },
      { platform: 'web', channel: 'main', thread: 'th-perm-1' }
    );

    const factory = createAcpAgentFactory(
      {
        agents: [{ id: 'worker-a', harness: 'claude', cwd: dir, permissions: 'ask' }],
        platforms: {},
        routing: { default: 'worker-a' },
        session: { turnTimeoutMs: 60_000 },
      } as unknown as Parameters<typeof createAcpAgentFactory>[0],
      path.join(dir, 'reverse.sock'),
      store,
      { provisions: [] }
    );
    const managedSession = factory.getOrCreate(topicId, 'worker-a') as unknown as {
      answerPermission: (req: RequestPermissionRequest, signal: AbortSignal) => Promise<{ outcome: { outcome: string; optionId?: string } }>;
    };
    const ordinarySession = factory.getOrCreate('web:main/ordinary', 'worker-a') as unknown as {
      answerPermission: (req: RequestPermissionRequest, signal: AbortSignal) => Promise<{ outcome: { outcome: string; optionId?: string } }>;
    };

    const mkReq = (toolCall: RequestPermissionRequest['toolCall']): RequestPermissionRequest => ({
      sessionId: 's-1',
      toolCall,
      options: [
        { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'deny-1', name: 'Reject', kind: 'reject_once' },
      ],
    });
    const sig = new AbortController().signal;

    // 1. Bound plugin tool on managed topic -> auto-allowed (no human prompt needed, even with no active chat handler).
    const boundResp = await managedSession.answerPermission(
      mkReq({ toolCallId: 't1', kind: 'other', title: 'mcp__fh__alpha_submit_result' }),
      sig
    );
    expect(boundResp.outcome).toEqual({ outcome: 'selected', optionId: 'allow-1' });

    // 2. Unbound plugin tool on managed topic -> NOT auto-allowed (falls through to ask -> unavailable/declined).
    await expect(
      managedSession.answerPermission(
        mkReq({ toolCallId: 't2', kind: 'other', title: 'mcp__fh__alpha_other_tool' }),
        sig
      )
    ).rejects.toThrow();

    // 3. Built-in native tool (`send_file`) and Bash (`kind: 'execute'`) -> NOT auto-allowed.
    await expect(
      managedSession.answerPermission(
        mkReq({ toolCallId: 't3', kind: 'other', title: 'mcp__fh__send_file' }),
        sig
      )
    ).rejects.toThrow();
    await expect(
      managedSession.answerPermission(
        mkReq({ toolCallId: 't4', kind: 'execute', title: 'mcp__fh__alpha_submit_result' }),
        sig
      )
    ).rejects.toThrow();

    // 4. Ordinary unmanaged conversation -> NOT auto-allowed.
    await expect(
      ordinarySession.answerPermission(
        mkReq({ toolCallId: 't5', kind: 'other', title: 'mcp__fh__alpha_submit_result' }),
        sig
      )
    ).rejects.toThrow();

    // 5. After revoking via ConversationStore.setManagedTools(topicId, 'alpha', []) -> immediately stops auto-allowing.
    store.setManagedTools(topicId, 'alpha', []);
    await expect(
      managedSession.answerPermission(
        mkReq({ toolCallId: 't6', kind: 'other', title: 'mcp__fh__alpha_submit_result' }),
        sig
      )
    ).rejects.toThrow();
  });
});
