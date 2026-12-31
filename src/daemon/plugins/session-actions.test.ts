import { PassThrough } from 'node:stream';
import { Command } from 'commander';
import { describe, expect, it } from 'vitest';
import { registerReverseCommand } from '../../commands/reverse-cli.js';
import { renderResult } from '../../commands/reverse.js';
import { CliExitError, isBridgedCommand, REVERSE_COMMANDS } from '../../ipc/commands.js';
import { clientTimeoutFor } from '../../ipc/client.js';
import {
  parseIpcRequest,
  PLUGIN_CALL_DEFAULT_TIMEOUT_MS,
  PLUGIN_CALL_EXIT_CODES,
  PLUGIN_CALL_MAX_PARAMS_BYTES,
  type IpcAction,
  type PluginCallResult,
} from '../../ipc/protocol.js';
import { DaemonReverse, type ReverseDeps } from '../daemon-reverse.js';
import { createPluginCapabilityRegistry, type PluginCapabilityRegistry } from './capabilities.js';
import { EVENTS_METHODS, EVENTS_SUBSCRIBE_CAPABILITY, PluginEventBus, registerEventsSubscribeCapability } from './events.js';
import { GatewayPluginManifestSchema, MAX_SESSION_ACTION_PARAMS_TEXT } from './manifest.js';
import { PROTOCOL_ERROR_CODES, PROTOCOL_METHODS } from './protocol.js';
import { createPluginSession, type PluginSession } from './session.js';
import {
  CONVERSATIONS_EVENT_SOURCE,
  PluginSessionActions,
  SESSIONS_ACTIONS_CAPABILITY,
  SESSIONS_METHODS,
  registerSessionsActionsCapability,
} from './session-actions.js';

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
      } else if (msg.method === EVENTS_METHODS.deliver) {
        peer.send({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (onRequest) {
        onRequest(msg, peer);
      }
    }
  });

  await session.start();
  return peer;
}

function makeManifest(id: string, sessionActions: Array<{ id: string; title: string }> = []) {
  return GatewayPluginManifestSchema.parse({
    id,
    name: `Plugin ${id}`,
    version: '1.0.0',
    apiVersion: 1,
    entry: { runtime: 'node', path: 'plugin.js' },
    capabilities: { required: [SESSIONS_ACTIONS_CAPABILITY, EVENTS_SUBSCRIBE_CAPABILITY] },
    ...(sessionActions.length > 0 ? { contributes: { sessionActions } } : {}),
  });
}

describe('R06 manifest contributes.sessionActions', () => {
  it('accepts valid sessionActions and rejects duplicate or invalid ids', () => {
    const ok = GatewayPluginManifestSchema.safeParse({
      id: 'demo-plugin',
      name: 'Demo',
      version: '1.0.0',
      apiVersion: 1,
      entry: { runtime: 'node', path: 'index.js' },
      contributes: {
        sessionActions: [
          { id: 'open', title: 'Open URL' },
          { id: 'tab.close_all', title: 'Close tabs' },
        ],
      },
    });
    expect(ok.success).toBe(true);

    const dup = GatewayPluginManifestSchema.safeParse({
      id: 'demo-plugin',
      name: 'Demo',
      version: '1.0.0',
      apiVersion: 1,
      entry: { runtime: 'node', path: 'index.js' },
      contributes: {
        sessionActions: [
          { id: 'open', title: 'One' },
          { id: 'open', title: 'Two' },
        ],
      },
    });
    expect(dup.success).toBe(false);

    const badId = GatewayPluginManifestSchema.safeParse({
      id: 'demo-plugin',
      name: 'Demo',
      version: '1.0.0',
      apiVersion: 1,
      entry: { runtime: 'node', path: 'index.js' },
      contributes: {
        sessionActions: [{ id: 'Bad Action!', title: 'Invalid' }],
      },
    });
    expect(badId.success).toBe(false);
  });
});

describe('plugin-actions: what this conversation may call', () => {
  it('lists running plugins\' actions with their params, leaves out bound-only ones outside their sessions, and filters by plugin', async () => {
    const registry = createPluginCapabilityRegistry();
    registerSessionsActionsCapability(registry);
    const manager = new PluginSessionActions({
      getTopicBinding: (conversation) => (conversation === 'web:main/bound001' ? { pluginId: 'alpha', tools: ['submit'] } : undefined),
    });
    const alpha = GatewayPluginManifestSchema.parse({
      id: 'alpha',
      name: 'Alpha',
      version: '1.0.0',
      apiVersion: 1,
      entry: { runtime: 'node', path: 'index.js' },
      capabilities: { required: [SESSIONS_ACTIONS_CAPABILITY] },
      contributes: {
        sessionActions: [
          { id: 'manage.add', title: 'Add one', params: '{name, size?}' },
          { id: 'tool.submit', title: 'Submit from a bound session' },
        ],
        tools: [
          { name: 'submit', action: 'tool.submit', description: 'Submit', scope: 'bound', inputSchema: { type: 'object', properties: {} } },
        ],
      },
    });
    const peer = await createSessionPeer('alpha', [SESSIONS_ACTIONS_CAPABILITY], registry);
    manager.configure([
      { id: 'alpha', manifest: alpha },
      { id: 'idle', manifest: makeManifest('idle', [{ id: 'open', title: 'Open' }]) },
    ]);
    manager.attachSession('alpha', peer.session);
    try {
      const add = { id: 'manage.add', title: 'Add one', params: '{name, size?}' };
      expect(manager.listActions('web:main/plain001')).toEqual([{ plugin: 'alpha', actions: [add] }]);
      expect(manager.listActions('web:main/bound001')).toEqual([
        { plugin: 'alpha', actions: [add, { id: 'tool.submit', title: 'Submit from a bound session' }] },
      ]);
      expect(manager.listActions('web:main/plain001', 'idle')).toEqual([]);
      expect(manager.listActions('web:main/plain001', 'alpha')).toHaveLength(1);
    } finally {
      peer.close();
    }
  });

  it('takes params text on a session action up to its cap', () => {
    const withParams = (params: string) =>
      GatewayPluginManifestSchema.safeParse({
        id: 'demo-plugin',
        name: 'Demo',
        version: '1.0.0',
        apiVersion: 1,
        entry: { runtime: 'node', path: 'index.js' },
        contributes: { sessionActions: [{ id: 'open', title: 'Open', params }] },
      }).success;
    expect(withParams('{url}')).toBe(true);
    expect(withParams('x'.repeat(MAX_SESSION_ACTION_PARAMS_TEXT))).toBe(true);
    expect(withParams('x'.repeat(MAX_SESSION_ACTION_PARAMS_TEXT + 1))).toBe(false);
    expect(withParams('')).toBe(false);
  });

  it('parses the command, prints one row per action, and says so when there is nothing', () => {
    const spec = REVERSE_COMMANDS.find((c) => c.usage.startsWith('plugin-actions'))!;
    expect(spec.build([], {})).toEqual({ kind: 'plugin-actions' });
    expect(spec.build(['iteration'], {})).toEqual({ kind: 'plugin-actions', plugin: 'iteration' });
    expect(() => spec.build(['a', 'b'], {})).toThrow(/at most 1/);
    expect(isBridgedCommand(['plugin-actions'])).toBe(true);
    expect(parseIpcRequest({ token: 't', action: { kind: 'plugin-actions', plugin: 'x' } }).ok).toBe(true);
    const out = renderResult({ kind: 'plugin-actions' }, { plugins: [{ plugin: 'alpha', actions: [{ id: 'manage.add', title: 'Add one', params: '{name}' }] }] });
    expect(out.stdout).toContain('manage.add');
    expect(out.stdout).toContain('{name}');
    expect(out.stdout).toContain('plugin-call');
    expect(renderResult({ kind: 'plugin-actions', plugin: 'gone' }, { plugins: [] }).stdout).toMatch(/plugin gone is not enabled/);
  });
});

describe('R06 PluginSessionActions core behavior', () => {
  it('delivers gateway-minted context without allowing params spoofing, enforces declarations, redacts errors, and propagates timeout cancel', async () => {
    const registry = createPluginCapabilityRegistry();
    const eventBus = new PluginEventBus();
    registerEventsSubscribeCapability(registry, eventBus);
    registerSessionsActionsCapability(registry);

    const redact = (s: string) => s.replaceAll('SUPER_SECRET_TOKEN', '[REDACTED]');
    const manager = new PluginSessionActions({ eventBus, redact });

    const cancelledIds: unknown[] = [];
    const peer = await createSessionPeer(
      'demo-plugin',
      [SESSIONS_ACTIONS_CAPABILITY, EVENTS_SUBSCRIBE_CAPABILITY],
      registry,
      (msg, p) => {
        if (msg.method === PROTOCOL_METHODS.cancel) {
          cancelledIds.push((msg.params as { id?: unknown } | undefined)?.id);
          return;
        }
        if (msg.method !== SESSIONS_METHODS.call) return;
        const payload = msg.params as { action: string; params: Record<string, unknown>; context: Record<string, unknown> };
        if (payload.action === 'echo') {
          p.send({ jsonrpc: '2.0', id: msg.id, result: { gotParams: payload.params, gotContext: payload.context } });
        } else if (payload.action === 'reject') {
          p.send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: PROTOCOL_ERROR_CODES.PERMISSION_DENIED, message: 'denied for SUPER_SECRET_TOKEN' },
          });
        }
        // 'hang' intentionally never responds so timeout + protocol.cancel triggers.
      }
    );

    const manifest = makeManifest('demo-plugin', [
      { id: 'echo', title: 'Echo' },
      { id: 'reject', title: 'Reject' },
      { id: 'hang', title: 'Hang' },
    ]);
    manager.configure([{ id: 'demo-plugin', manifest }]);
    manager.attachSession('demo-plugin', peer.session);

    // 1. Spoofing context keys inside params never alters gateway context.
    const ok = await manager.call({
      pluginId: 'demo-plugin',
      action: 'echo',
      params: {
        url: 'https://example.com',
        conversation: 'spoofed-conv',
        topic: 'spoofed-topic',
        agent: 'spoofed-agent',
        host: 'spoofed-host',
        cwd: '/spoofed',
      },
      context: {
        conversation: 'web:main/real1234',
        platform: 'web',
        topic: 'real1234',
        agent: 'real-agent',
        host: 'pod-1',
        cwd: '/real/dir',
      },
    });
    expect(ok).toEqual({
      ok: true,
      result: {
        gotParams: {
          url: 'https://example.com',
          conversation: 'spoofed-conv',
          topic: 'spoofed-topic',
          agent: 'spoofed-agent',
          host: 'spoofed-host',
          cwd: '/spoofed',
        },
        gotContext: {
          conversation: 'web:main/real1234',
          platform: 'web',
          topic: 'real1234',
          agent: 'real-agent',
          host: 'pod-1',
          cwd: '/real/dir',
          callToken: expect.any(String),
        },
      },
    });

    // 2. Undeclared action refused.
    const undeclared = await manager.call({
      pluginId: 'demo-plugin',
      action: 'undeclared',
      context: { conversation: 'web:main/real1234', platform: 'web', agent: 'real-agent' },
    });
    expect(undeclared).toMatchObject({ ok: false, code: 'action_not_found' });

    // 3. Unknown / disabled plugin refused.
    const missing = await manager.call({
      pluginId: 'not-running',
      action: 'echo',
      context: { conversation: 'web:main/real1234', platform: 'web', agent: 'real-agent' },
    });
    expect(missing).toMatchObject({ ok: false, code: 'plugin_unavailable' });

    // 4. Plugin rejection is mapped and redacted.
    const rejected = await manager.call({
      pluginId: 'demo-plugin',
      action: 'reject',
      context: { conversation: 'web:main/real1234', platform: 'web', agent: 'real-agent' },
    });
    expect(rejected).toMatchObject({
      ok: false,
      code: 'plugin_rejected',
      rpcCode: PROTOCOL_ERROR_CODES.PERMISSION_DENIED,
    });
    if (!rejected.ok) {
      expect(rejected.error).toContain('[REDACTED]');
      expect(rejected.error).not.toContain('SUPER_SECRET_TOKEN');
    }

    // 5. Oversized params (> 64 KiB) rejected before calling plugin.
    const oversized = await manager.call({
      pluginId: 'demo-plugin',
      action: 'echo',
      params: { blob: 'x'.repeat(PLUGIN_CALL_MAX_PARAMS_BYTES + 100) },
      context: { conversation: 'web:main/real1234', platform: 'web', agent: 'real-agent' },
    });
    expect(oversized).toMatchObject({ ok: false, code: 'invalid_params' });

    // 6. Timeout propagates protocol.cancel and returns promptly.
    const t0 = Date.now();
    const timedOut = await manager.call({
      pluginId: 'demo-plugin',
      action: 'hang',
      timeoutMs: 120,
      context: { conversation: 'web:main/real1234', platform: 'web', agent: 'real-agent' },
    });
    expect(timedOut).toMatchObject({ ok: false, code: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(1_000);
    await new Promise((r) => setTimeout(r, 30));
    expect(cancelledIds.length).toBeGreaterThanOrEqual(1);

    peer.close();
  });

  it('mints a callToken per call that names its conversation once, only while that call has not returned, and only to its plugin', async () => {
    const registry = createPluginCapabilityRegistry();
    registerSessionsActionsCapability(registry);
    const manager = new PluginSessionActions();
    const seen: string[] = [];
    const inCall: Array<ReturnType<PluginSessionActions['consumeCallToken']>> = [];
    const peer = await createSessionPeer('demo-plugin', [SESSIONS_ACTIONS_CAPABILITY], registry, (msg, p) => {
      if (msg.method !== SESSIONS_METHODS.call) return;
      const token = (msg.params as { context: { callToken: string } }).context.callToken;
      seen.push(token);
      inCall.push(manager.consumeCallToken('other-plugin', token));
      inCall.push(manager.consumeCallToken('demo-plugin', token));
      inCall.push(manager.consumeCallToken('demo-plugin', token));
      p.send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    });
    manager.configure([{ id: 'demo-plugin', manifest: makeManifest('demo-plugin', [{ id: 'go', title: 'Go' }]) }]);
    manager.attachSession('demo-plugin', peer.session);

    const context = { conversation: 'web:main/conv-1', platform: 'web', agent: 'a1' };
    expect(await manager.call({ pluginId: 'demo-plugin', action: 'go', context })).toEqual({ ok: true, result: { ok: true } });
    expect(inCall).toEqual([undefined, context, undefined]);

    // Kept until the call returns, then gone even unused.
    inCall.length = 0;
    const pending = new Map<string, () => void>();
    const peer2 = await createSessionPeer('late-plugin', [SESSIONS_ACTIONS_CAPABILITY], registry, (msg, p) => {
      if (msg.method !== SESSIONS_METHODS.call) return;
      const token = (msg.params as { context: { callToken: string } }).context.callToken;
      seen.push(token);
      pending.set(token, () => p.send({ jsonrpc: '2.0', id: msg.id, result: {} }));
    });
    manager.configure([
      { id: 'demo-plugin', manifest: makeManifest('demo-plugin', [{ id: 'go', title: 'Go' }]) },
      { id: 'late-plugin', manifest: makeManifest('late-plugin', [{ id: 'go', title: 'Go' }]) },
    ]);
    manager.attachSession('late-plugin', peer2.session);
    const call = manager.call({ pluginId: 'late-plugin', action: 'go', context });
    await new Promise((r) => setTimeout(r, 30));
    const [token, answer] = [...pending.entries()][0]!;
    answer();
    await call;
    expect(manager.consumeCallToken('late-plugin', token)).toBeUndefined();
    expect(new Set(seen).size).toBe(seen.length);

    peer.close();
    peer2.close();
  });

  it('delivers gateway.conversations end/delete events ONLY to plugins declaring sessionActions that interacted with that conversation', async () => {
    const registry = createPluginCapabilityRegistry();
    const eventBus = new PluginEventBus();
    registerEventsSubscribeCapability(registry, eventBus);
    registerSessionsActionsCapability(registry);
    const manager = new PluginSessionActions({ eventBus });

    const makeEchoPeer = (id: string) =>
      createSessionPeer(id, [SESSIONS_ACTIONS_CAPABILITY, EVENTS_SUBSCRIBE_CAPABILITY], registry, (msg, p) => {
        if (msg.method === SESSIONS_METHODS.call) {
          p.send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
        }
      });

    const pInteracted = await makeEchoPeer('plugin-a');
    const pIdle = await makeEchoPeer('plugin-b');
    const pNoActions = await makeEchoPeer('plugin-c');

    manager.configure([
      { id: 'plugin-a', manifest: makeManifest('plugin-a', [{ id: 'ping', title: 'Ping' }]) },
      { id: 'plugin-b', manifest: makeManifest('plugin-b', [{ id: 'ping', title: 'Ping' }]) },
      { id: 'plugin-c', manifest: makeManifest('plugin-c', []) },
    ]);
    manager.attachSession('plugin-a', pInteracted.session);
    manager.attachSession('plugin-b', pIdle.session);
    manager.attachSession('plugin-c', pNoActions.session);

    // Subscribe all three plugins to gateway.conversations.
    await Promise.all(
      [pInteracted, pIdle, pNoActions].map((peer, idx) => {
        peer.send({
          jsonrpc: '2.0',
          id: `sub-${idx}`,
          method: EVENTS_METHODS.subscribe,
          params: { source: CONVERSATIONS_EVENT_SOURCE },
        });
        return new Promise((r) => setTimeout(r, 30));
      })
    );

    // Only plugin-a interacts with conv-1.
    const res = await manager.call({
      pluginId: 'plugin-a',
      action: 'ping',
      context: { conversation: 'web:main/conv-1', platform: 'web', agent: 'a1' },
    });
    expect(res).toEqual({ ok: true, result: { ok: true } });

    manager.notifyConversationEnded('web:main/conv-1', 'deleted');
    await new Promise((r) => setTimeout(r, 60));

    const deliveriesOf = (peer: TestPluginPeer) =>
      peer.received
        .filter((m) => m.method === EVENTS_METHODS.deliver)
        .flatMap((m) => ((m.params as { events?: Array<Record<string, unknown>> })?.events ?? []));

    expect(deliveriesOf(pInteracted)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          object: 'web:main/conv-1',
          type: 'conversation.deleted',
          data: { conversation: 'web:main/conv-1', reason: 'deleted' },
        }),
      ])
    );
    expect(deliveriesOf(pIdle)).toEqual([]);
    expect(deliveriesOf(pNoActions)).toEqual([]);

    pInteracted.close();
    pIdle.close();
    pNoActions.close();
  });
});

describe('R06 CLI, IPC, exit codes, remote bridge, and external MCP isolation', () => {
  const pluginCallSpec = REVERSE_COMMANDS.find((c) => c.usage.startsWith('plugin-call '))!;

  it('parses plugin-call args and stdin with 64 KiB cap and CliExitError(2) on bad input', async () => {
    expect(pluginCallSpec).toBeDefined();
    expect(pluginCallSpec.topic).toBe('plugins');
    expect(isBridgedCommand(['plugin-call', 'demo', 'open'])).toBe(true);
    expect(isBridgedCommand(['start'])).toBe(false);

    const parseCli = async (argv: string[], stdinText?: string): Promise<IpcAction> => {
      let captured: IpcAction | undefined;
      const program = new Command().exitOverride();
      registerReverseCommand(
        program,
        pluginCallSpec,
        (a) => {
          captured = a;
        },
        stdinText !== undefined ? { isTTY: false, read: async () => stdinText } : undefined
      );
      await program.parseAsync(['node', 'fleetherd', ...argv]);
      return captured!;
    };

    expect(await parseCli(['plugin-call', 'demo', 'open'])).toEqual({
      kind: 'plugin-call',
      plugin: 'demo',
      action: 'open',
    });
    expect(await parseCli(['plugin-call', 'demo', 'open', '{"url":"https://example.com"}'])).toEqual({
      kind: 'plugin-call',
      plugin: 'demo',
      action: 'open',
      params: { url: 'https://example.com' },
    });
    expect(await parseCli(['plugin-call', 'demo', 'open', '-'], '{"k":"v"}')).toEqual({
      kind: 'plugin-call',
      plugin: 'demo',
      action: 'open',
      params: { k: 'v' },
    });

    await expect(parseCli(['plugin-call', 'demo', 'open', '{bad json'])).rejects.toMatchObject({
      exitCode: PLUGIN_CALL_EXIT_CODES.invalid_params,
    });
    await expect(parseCli(['plugin-call', 'demo', 'open', '[1,2,3]'])).rejects.toMatchObject({
      exitCode: PLUGIN_CALL_EXIT_CODES.invalid_params,
    });
    await expect(
      parseCli(['plugin-call', 'demo', 'open', '-'], JSON.stringify({ x: 'a'.repeat(PLUGIN_CALL_MAX_PARAMS_BYTES + 10) }))
    ).rejects.toBeInstanceOf(CliExitError);
    await expect(parseCli(['plugin-call', 'demo', 'open', '--channel', 'web:main'])).rejects.toMatchObject({
      exitCode: PLUGIN_CALL_EXIT_CODES.invalid_params,
    });
  });

  it('maps PluginCallResult to verbatim stdout and distinct exit codes and respects 6s client deadline', () => {
    const action: IpcAction = { kind: 'plugin-call', plugin: 'demo', action: 'open' };
    expect(clientTimeoutFor(action)).toBe(PLUGIN_CALL_DEFAULT_TIMEOUT_MS + 800);
    expect(clientTimeoutFor(action)!).toBeLessThan(6_000);

    expect(renderResult(action, { ok: true, result: 'plain text' } satisfies PluginCallResult)).toEqual({
      stdout: 'plain text',
    });
    expect(renderResult(action, { ok: true, result: { a: 1 } } satisfies PluginCallResult)).toEqual({
      stdout: '{"a":1}',
    });

    for (const [code, exitCode] of Object.entries(PLUGIN_CALL_EXIT_CODES)) {
      const out = renderResult(action, {
        ok: false,
        code: code as keyof typeof PLUGIN_CALL_EXIT_CODES,
        error: `failed: ${code}`,
      } satisfies PluginCallResult);
      expect(out.failed).toBe(true);
      expect(out.exitCode).toBe(exitCode);
    }

    expect(parseIpcRequest({ token: 'tok', action }).ok).toBe(true);
    expect(parseIpcRequest({ token: 'tok', action: { kind: 'plugin-call', plugin: 'demo', action: 'open', extra: 1 } }).ok).toBe(
      false
    );
  });

  it('allows hosted external MCP callers with full SessionActionContext + callToken, and refuses non-hosted callers', async () => {
    const registry = createPluginCapabilityRegistry();
    registerSessionsActionsCapability(registry);
    const actions = new PluginSessionActions();
    const manifest = makeManifest('demo', [{ id: 'open', title: 'Open item' }]);
    const peer = await createSessionPeer('demo', [SESSIONS_ACTIONS_CAPABILITY], registry, (msg) => {
      if (msg.method === SESSIONS_METHODS.call && msg.id !== undefined) {
        const params = msg.params as { action: string; context: Record<string, unknown> };
        const consumed = actions.consumeCallToken('demo', String(params.context.callToken));
        peer.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { context: params.context, consumedConversation: consumed?.conversation },
        });
      }
    });
    actions.configure([{ id: 'demo', manifest }]);
    actions.attachSession('demo', peer.session);
    const reverse = new DaemonReverse({
      config: { routing: { default: 'cc' }, agents: [{ id: 'cc', harness: 'claude' }] },
      platforms: new Map([['web', { platformType: 'webui' }]]),
      registry: {
        platformFor: () => 'web',
        touch: () => {},
        boundAgentOf: () => 'cc',
        workdirOf: () => '/srv/work',
      },
      plugins: {
        callSessionAction: (input: Parameters<PluginSessionActions['call']>[0]) => actions.call(input),
        listMcpTools: () => [],
      },
    } as unknown as ReverseDeps);

    // Non-hosted (and hosted without conversationId) are refused.
    await expect(
      reverse.handleExternalReverse(
        { kind: 'plugin-call', plugin: 'demo', action: 'open' },
        { conversationId: 'web:main/t1', platformId: 'web', address: { channel: 'main', thread: 't1' }, hosted: false }
      )
    ).rejects.toThrow(/active gateway agent session/);
    await expect(
      reverse.handleExternalReverse(
        { kind: 'plugin-call', plugin: 'demo', action: 'open' },
        { platformId: 'web', address: { channel: 'main', thread: 't1' }, hosted: true }
      )
    ).rejects.toThrow(/active gateway agent session/);

    // Hosted call runs as that topic's agent with agent, host, cwd, topic, and a consumable callToken.
    const res = (await reverse.handleExternalReverse(
      { kind: 'plugin-call', plugin: 'demo', action: 'open', params: { ok: true } },
      { conversationId: 'web:main/t1', platformId: 'web', address: { channel: 'main', thread: 't1' }, hosted: true }
    )) as PluginCallResult;
    expect(res.ok).toBe(true);
    if (res.ok) {
      const out = res.result as { context: Record<string, unknown>; consumedConversation: string };
      expect(out.context).toMatchObject({
        conversation: 'web:main/t1',
        platform: 'web',
        agent: 'cc',
        cwd: '/srv/work',
        topic: 't1',
      });
      expect(typeof out.context.callToken).toBe('string');
      expect(out.consumedConversation).toBe('web:main/t1');
    }
    peer.close();
  });
});
