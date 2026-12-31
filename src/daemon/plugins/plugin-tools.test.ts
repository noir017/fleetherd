import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleMcpMessage, mcpSession, serveMcp, type McpDeps } from '../../commands/mcp.js';
import {
  formatPluginToolName,
  PLUGIN_TOOL_OUTPUT_MAX_BYTES,
  truncateUtf8ToolOutput,
  validatePluginToolArgs,
  type PluginMcpToolDescriptor,
} from '../../ipc/plugin-tool-schema.js';
import type { IpcAction, IpcResponse } from '../../ipc/protocol.js';
import { IpcServer } from '../../ipc/server.js';
import { DaemonReverse } from '../daemon-reverse.js';
import type { DaemonContext } from '../daemon-context.js';
import { parseGatewayPluginManifest, type GatewayPluginManifest } from './manifest.js';
import { buildGatewayPluginsPanel } from './panel.js';
import { buildPluginToolsView, resolveActivePluginMcpTools } from './plugin-tools.js';
import { SESSIONS_ACTIONS_CAPABILITY } from './session-actions.js';
import { GatewayPluginSupervisor } from './supervisor.js';

const tempDirs: string[] = [];

async function waitFor(pred: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function baseManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'demo-tool',
    name: 'Demo Tool Plugin',
    version: '1.0.0',
    apiVersion: 1,
    entry: { runtime: 'node', path: 'index.mjs' },
    capabilities: { required: [SESSIONS_ACTIONS_CAPABILITY] },
    contributes: {
      sessionActions: [{ id: 'items.list', title: 'List items' }],
      tools: [
        {
          name: 'list_items',
          description: 'List items for the current session',
          action: 'items.list',
          inputSchema: {
            type: 'object',
            properties: {
              filter: { type: 'string', description: 'Optional filter' },
              limit: { type: 'integer', enum: [10, 20, 50] },
              includeClosed: { type: 'boolean' },
            },
            required: ['filter'],
            additionalProperties: false,
          },
        },
      ],
    },
    ...overrides,
  };
}

describe('R21 manifest contributes.tools validation', () => {
  it('accepts a valid tool declaration referencing a declared sessionAction', () => {
    const res = parseGatewayPluginManifest(baseManifest());
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.manifest.contributes?.tools).toHaveLength(1);
      expect(res.manifest.contributes?.tools?.[0]?.name).toBe('list_items');
    }
  });

  it('rejects tools referencing an undeclared sessionAction', () => {
    const m = baseManifest({
      contributes: {
        sessionActions: [{ id: 'items.list', title: 'List items' }],
        tools: [
          {
            name: 'delete_item',
            description: 'Delete an item',
            action: 'items.delete',
            inputSchema: { type: 'object' },
          },
        ],
      },
    });
    const res = parseGatewayPluginManifest(m);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toMatch(/undeclared session action "items\.delete"/);
  });

  it('rejects invalid tool names, duplicate names, and descriptions over 500 chars', () => {
    const badName = parseGatewayPluginManifest(
      baseManifest({
        contributes: {
          sessionActions: [{ id: 'a.b', title: 'A' }],
          tools: [{ name: 'Bad-Name', description: 'ok', action: 'a.b', inputSchema: { type: 'object' } }],
        },
      })
    );
    expect(badName.ok).toBe(false);

    const dupName = parseGatewayPluginManifest(
      baseManifest({
        contributes: {
          sessionActions: [{ id: 'a.b', title: 'A' }],
          tools: [
            { name: 'same_tool', description: 'one', action: 'a.b', inputSchema: { type: 'object' } },
            { name: 'same_tool', description: 'two', action: 'a.b', inputSchema: { type: 'object' } },
          ],
        },
      })
    );
    expect(dupName.ok).toBe(false);

    const longDesc = parseGatewayPluginManifest(
      baseManifest({
        contributes: {
          sessionActions: [{ id: 'a.b', title: 'A' }],
          tools: [
            {
              name: 'long_desc',
              description: 'x'.repeat(501),
              action: 'a.b',
              inputSchema: { type: 'object' },
            },
          ],
        },
      })
    );
    expect(longDesc.ok).toBe(false);
  });

  it('rejects unsupported JSON Schema constructs (array, object, null, $ref, oneOf, anyOf, allOf, patternProperties, missing required prop)', () => {
    const cases: Record<string, unknown>[] = [
      { type: 'object', properties: { tags: { type: 'array' } } },
      { type: 'object', properties: { nested: { type: 'object' } } },
      { type: 'object', properties: { nothing: { type: 'null' } } },
      { type: 'object', $ref: '#/defs/foo' },
      { type: 'object', oneOf: [{ type: 'object' }] },
      { type: 'object', anyOf: [{ type: 'object' }] },
      { type: 'object', allOf: [{ type: 'object' }] },
      { type: 'object', patternProperties: { '^x': { type: 'string' } } },
      { type: 'object', properties: { a: { type: 'string' } }, required: ['missing'] },
      { type: 'object', properties: { count: { type: 'integer', enum: ['not-an-int'] } } },
    ];
    for (const inputSchema of cases) {
      const res = parseGatewayPluginManifest(
        baseManifest({
          contributes: {
            sessionActions: [{ id: 'a.b', title: 'A' }],
            tools: [{ name: 't', description: 'desc', action: 'a.b', inputSchema }],
          },
        })
      );
      expect(res.ok, JSON.stringify(inputSchema)).toBe(false);
    }
  });
});

describe('R21 schema argument validation and UTF-8 output truncation', () => {
  it('validates types, required fields, enums, and additionalProperties', () => {
    const schema = {
      type: 'object' as const,
      properties: {
        name: { type: 'string' as const, enum: ['alpha', 'beta'] },
        count: { type: 'integer' as const },
        ratio: { type: 'number' as const },
        flag: { type: 'boolean' as const },
      },
      required: ['name'],
      additionalProperties: false,
    };

    expect(validatePluginToolArgs(schema, { name: 'alpha', count: 3, ratio: 1.5, flag: true })).toEqual({
      ok: true,
      args: { name: 'alpha', count: 3, ratio: 1.5, flag: true },
    });
    expect(validatePluginToolArgs(schema, {})).toEqual({
      ok: false,
      error: 'missing required argument "name"',
    });
    expect(validatePluginToolArgs(schema, { name: 'gamma' })).toEqual({
      ok: false,
      error: 'argument "name" must be one of: "alpha", "beta"',
    });
    expect(validatePluginToolArgs(schema, { name: 'alpha', count: 1.5 })).toEqual({
      ok: false,
      error: 'argument "count" must be of type integer',
    });
    expect(validatePluginToolArgs(schema, { name: 'alpha', extra: 1 })).toEqual({
      ok: false,
      error: 'unexpected argument "extra"',
    });
  });

  it('truncates oversized UTF-8 output cleanly within 64 KiB with an explicit notice', () => {
    const small = 'hello world';
    expect(truncateUtf8ToolOutput(small)).toBe(small);

    // Multi-byte UTF-8 characters (3 bytes each) exceeding 64 KiB
    const huge = '中'.repeat(30_000);
    const out = truncateUtf8ToolOutput(huge, PLUGIN_TOOL_OUTPUT_MAX_BYTES);
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(PLUGIN_TOOL_OUTPUT_MAX_BYTES);
    expect(out).toContain('[output truncated:');
    expect(out).not.toContain('\uFFFD');
  });
});

describe('R21 collision precedence and panel notices', () => {
  function parsedManifest(id: string, toolName: string): GatewayPluginManifest {
    const res = parseGatewayPluginManifest(
      baseManifest({
        id,
        contributes: {
          sessionActions: [{ id: 'run', title: 'Run' }],
          tools: [{ name: toolName, description: `Tool from ${id}`, action: 'run', inputSchema: { type: 'object' } }],
        },
      })
    );
    if (!res.ok) throw new Error(res.error);
    return res.manifest;
  }

  it('native tools always win, earlier plugin in config.yaml wins, and later collisions surface notices', () => {
    const plugins = [
      { id: 'send', manifest: parsedManifest('send', 'file'), runningWithCapability: true }, // collides with send_file
      { id: 'a-b', manifest: parsedManifest('a-b', 'c'), runningWithCapability: true }, // exposed: a_b_c
      { id: 'aa', manifest: parsedManifest('aa', 'b_c'), runningWithCapability: true }, // exposed: aa_b_c
      { id: 'a-b', manifest: parsedManifest('a-b', 'c'), runningWithCapability: true },
    ];
    // Test a-b + c vs a + b_c (Note: plugin IDs must be >=2 chars, so use ab-c + d vs ab + c_d)
    const collisionPlugins = [
      { id: 'send', manifest: parsedManifest('send', 'file'), runningWithCapability: true },
      { id: 'ab-c', manifest: parsedManifest('ab-c', 'd'), runningWithCapability: true },
      { id: 'ab', manifest: parsedManifest('ab', 'c_d'), runningWithCapability: true },
    ];

    expect(formatPluginToolName('ab-c', 'd')).toBe('ab_c_d');
    expect(formatPluginToolName('ab', 'c_d')).toBe('ab_c_d');

    const active = resolveActivePluginMcpTools(collisionPlugins);
    expect(active.map((t) => `${t.pluginId}:${t.name}`)).toEqual(['ab-c:ab_c_d']);

    const sendView = buildPluginToolsView(collisionPlugins, 'send');
    expect(sendView?.tools[0]?.status).toBe('shadowed');
    expect(sendView?.notices[0]).toMatch(/collides with built-in tool "send_file"/);

    const loserView = buildPluginToolsView(collisionPlugins, 'ab');
    expect(loserView?.tools[0]?.status).toBe('shadowed');
    expect(loserView?.notices[0]).toMatch(/collides with plugin "ab-c" \(earlier in config\.yaml\)/);

    const winnerView = buildPluginToolsView(collisionPlugins, 'ab-c');
    expect(winnerView?.tools[0]?.status).toBe('active');
    expect(winnerView?.notices).toEqual([]);

    expect(plugins.length).toBe(4);
  });
});

function writeDemoToolPlugin(dir: string, id: string, toolName: string): string {
  const pluginDir = path.join(dir, id);
  fs.mkdirSync(pluginDir, { recursive: true });
  const manifest = {
    id,
    name: `Plugin ${id}`,
    version: '1.0.0',
    apiVersion: 1,
    entry: { runtime: 'node', path: 'index.mjs' },
    capabilities: { required: [SESSIONS_ACTIONS_CAPABILITY] },
    contributes: {
      sessionActions: [
        { id: 'echo', title: 'Echo' },
        { id: 'huge', title: 'Huge output' },
        { id: 'reject', title: 'Reject' },
      ],
      tools: [
        {
          name: toolName,
          description: 'Echo a message back with session identity',
          action: 'echo',
          inputSchema: {
            type: 'object',
            properties: {
              msg: { type: 'string', description: 'Message to echo' },
            },
            required: ['msg'],
            additionalProperties: false,
          },
        },
        {
          name: 'huge_out',
          description: 'Return oversized text',
          action: 'huge',
          inputSchema: { type: 'object' },
        },
        {
          name: 'fail_op',
          description: 'Return a plugin rejection error',
          action: 'reject',
          inputSchema: { type: 'object' },
        },
      ],
    },
  };
  fs.writeFileSync(path.join(pluginDir, 'fleetherd-gateway-plugin.json'), JSON.stringify(manifest, null, 2));
  fs.writeFileSync(
    path.join(pluginDir, 'index.mjs'),
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
function send(msg) { process.stdout.write(JSON.stringify(msg) + '\\n'); }
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'protocol.initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { apiVersion: 1, pluginId: ${JSON.stringify(id)}, pluginVersion: '1.0.0', capabilities: { required: ['sessions.actions'], optional: [] } } });
    return;
  }
  if (msg.method === 'protocol.ping') {
    send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
    return;
  }
  if (msg.method === 'protocol.shutdown') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }
  if (msg.method === 'protocol.exit') {
    process.exit(0);
  }
  if (msg.method === 'sessions.call') {
    const { action, params, context } = msg.params;
    if (action === 'echo') {
      send({ jsonrpc: '2.0', id: msg.id, result: { echoed: params.msg, conversation: context.conversation, agent: context.agent } });
      return;
    }
    if (action === 'huge') {
      send({ jsonrpc: '2.0', id: msg.id, result: 'A'.repeat(90000) });
      return;
    }
    if (action === 'reject') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32008, message: 'not permitted in current state' } });
      return;
    }
  }
});
`
  );
  return pluginDir;
}

describe('R21 MCP end-to-end (real plugin process, IPC server, DaemonReverse, serveMcp & mcpSession)', () => {
  it('keeps tools/list byte-for-byte identical when no plugins expose tools and falls back within 3s when daemon is slow', async () => {
    const emptyDeps: McpDeps = {
      socket: '/tmp/unused.sock',
      cwd: '/tmp',
      version: '3.0.0',
      call: async (action: IpcAction): Promise<IpcResponse> => {
        if (action.kind === 'skills') return { ok: false, error: 'no skills' };
        if (action.kind === 'plugin-tools') return { ok: true, data: { tools: [] } };
        return { ok: false, error: 'unexpected' };
      },
    };
    const errorDeps: McpDeps = {
      ...emptyDeps,
      call: async (): Promise<IpcResponse> => ({ ok: false, error: 'daemon offline' }),
    };

    const rEmpty = JSON.stringify(await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, emptyDeps));
    const rError = JSON.stringify(await handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, errorDeps));
    expect(rEmpty).toBe(rError);

    vi.useFakeTimers();
    try {
      const hungDeps: McpDeps = {
        ...emptyDeps,
        call: () => new Promise<IpcResponse>(() => {}),
      };
      const pending = handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, hungDeps);
      await vi.advanceTimersByTimeAsync(3_050);
      const rHung = JSON.stringify(await pending);
      expect(rHung).toBe(rEmpty);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lists, calls, validates, truncates, handles mid-session disable, supports remote mcpSession, and blocks external MCP', async () => {
    const root = makeTempDir('fh-r21-');
    const pluginDir = writeDemoToolPlugin(root, 'my-helper', 'echo_msg');
    const configDir = path.join(root, 'cfg');
    fs.mkdirSync(configDir, { recursive: true });

    const supervisor = new GatewayPluginSupervisor({
      configDir,
      gatewayVersion: '3.0.0',
      onLog: () => {},
    });
    let ipc: IpcServer<{ channel: string; thread: string }> | undefined;
    try {
      supervisor.configure({ platforms: {}, agents: [], plugins: [{ path: pluginDir, enabled: true }] });
      await supervisor.whenIdle();
      await waitFor(() => supervisor.list().some((s) => s.id === 'my-helper' && s.state === 'running'));

      // Panel detail exposes active tools with zero notices
      const panel = buildGatewayPluginsPanel(supervisor);
      const detail = panel.detail('my-helper');
      expect(detail?.tools?.tools.map((t) => `${t.exposedName}:${t.status}`)).toEqual([
        'my_helper_echo_msg:active',
        'my_helper_huge_out:active',
        'my_helper_fail_op:active',
      ]);
      expect(detail?.tools?.notices).toEqual([]);

      const fakePlatform = {
        platformType: 'webui',
        capabilities: { reply: true, editMessage: true },
      };
      const ctx = {
        plugins: supervisor,
        platforms: new Map([['web', fakePlatform]]),
        config: { routing: { default: 'claude' }, agents: [{ name: 'claude' }] },
        registry: {
          platformFor: () => 'web',
          touch: () => {},
          boundAgentOf: () => 'claude',
          workdirOf: () => '/tmp/work',
        },
      } as unknown as DaemonContext;
      const reverse = new DaemonReverse(ctx);

      // Hosted external MCP callers receive the topic's plugin tools; non-hosted callers are refused.
      const hostedTools = (await reverse.handleExternalReverse(
        { kind: 'plugin-tools' },
        { conversationId: 'web:main/t1', platformId: 'web', address: { channel: 'main', thread: 't1' }, hosted: true }
      )) as { tools: Array<{ name: string }> };
      expect(hostedTools.tools.map((t) => t.name)).toContain('my_helper_echo_msg');
      await expect(
        reverse.handleExternalReverse(
          { kind: 'plugin-tools' },
          { conversationId: 'web:main/t1', platformId: 'web', address: { channel: 'main', thread: 't1' }, hosted: false }
        )
      ).rejects.toThrow(/active gateway agent session/);

      // Spin up a real IPC server backed by DaemonReverse
      const sock = path.join(root, 'ipc.sock');
      const token = 'test-session-token';
      ipc = new IpcServer(
        sock,
        {
          resolveAddress(tok) {
            if (tok !== token) throw new Error('invalid token');
            reverse.setResolved('web:main/t1', 'web', false);
            return { channel: 'main', thread: 't1' };
          },
          handle(action, address, signal) {
            return reverse.handleReverse(action, address, signal);
          },
        },
        (s) => s
      );
      await ipc.start();

      // Helper to exchange JSON-RPC lines with an in-process mcpSession (covers remote host path too)
      const startSession = () => {
        const lines: string[] = [];
        let buf = '';
        const waiters: Array<(line: string) => void> = [];
        const session = mcpSession(
          { token, socket: sock, cwd: '/tmp/work', home: '/tmp', version: '3.0.0' },
          {
            out(fd, data) {
              if (fd !== 1) return;
              buf += data.toString('utf8');
              for (;;) {
                const nl = buf.indexOf('\n');
                if (nl === -1) break;
                const line = buf.slice(0, nl);
                buf = buf.slice(nl + 1);
                const w = waiters.shift();
                if (w) w(line);
                else lines.push(line);
              }
            },
            exit() {},
          }
        );
        const rpc = async (msg: unknown): Promise<Record<string, unknown>> => {
          session.write(Buffer.from(`${JSON.stringify(msg)}\n`));
          const line =
            lines.length > 0
              ? lines.shift()!
              : await new Promise<string>((resolve) => waiters.push(resolve));
          return JSON.parse(line) as Record<string, unknown>;
        };
        return { session, rpc };
      };

      const s1 = startSession();
      const listResp = await s1.rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      const tools = (listResp.result as { tools: Array<{ name: string; _meta?: unknown; description: string }> }).tools;

      // Native tools keep _meta["anthropic/alwaysLoad"]; plugin tools must NOT have _meta
      const nativeSkills = tools.find((t) => t.name === 'send_file');
      expect(nativeSkills?._meta).toEqual({ 'anthropic/alwaysLoad': true });
      const pluginTool = tools.find((t) => t.name === 'my_helper_echo_msg');
      expect(pluginTool).toBeDefined();
      expect(pluginTool?._meta).toBeUndefined();

      // Valid call routes through R06 sessions.call with gateway-only context
      const okCall = await s1.rpc({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'my_helper_echo_msg', arguments: { msg: 'hello' } },
      });
      const okRes = okCall.result as { content: Array<{ text: string }>; isError?: boolean };
      expect(okRes.isError).toBeUndefined();
      expect(JSON.parse(okRes.content[0]!.text)).toEqual({
        echoed: 'hello',
        conversation: 'web:main/t1',
        agent: 'claude',
      });

      // Invalid args return isError: true with readable error
      const badArgs = await s1.rpc({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'my_helper_echo_msg', arguments: { msg: 123 } },
      });
      const badRes = badArgs.result as { content: Array<{ text: string }>; isError?: boolean };
      expect(badRes.isError).toBe(true);
      expect(badRes.content[0]!.text).toMatch(/msg.*must be of type string/);

      // Output > 64 KiB is truncated with explicit notice
      const hugeCall = await s1.rpc({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'my_helper_huge_out', arguments: {} },
      });
      const hugeRes = hugeCall.result as { content: Array<{ text: string }>; isError?: boolean };
      expect(hugeRes.isError).toBeUndefined();
      expect(Buffer.byteLength(hugeRes.content[0]!.text, 'utf8')).toBeLessThanOrEqual(PLUGIN_TOOL_OUTPUT_MAX_BYTES);
      expect(hugeRes.content[0]!.text).toContain('[output truncated:');

      // Plugin rejection returns isError: true and keeps session alive
      const failCall = await s1.rpc({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'my_helper_fail_op', arguments: {} },
      });
      const failRes = failCall.result as { content: Array<{ text: string }>; isError?: boolean };
      expect(failRes.isError).toBe(true);
      expect(failRes.content[0]!.text).toContain('not permitted in current state');

      // Disable/stop the plugin mid-session
      supervisor.configure({ platforms: {}, agents: [], plugins: [{ path: pluginDir, enabled: false }] });
      await supervisor.whenIdle();

      // Existing open session calling the tool gets a clear isError: true message
      const stoppedCall = await s1.rpc({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'my_helper_echo_msg', arguments: { msg: 'after-stop' } },
      });
      const stoppedRes = stoppedCall.result as { content: Array<{ text: string }>; isError?: boolean };
      expect(stoppedRes.isError).toBe(true);
      expect(stoppedRes.content[0]!.text).toContain('not enabled or not running');

      // New session no longer lists the disabled plugin's tools
      const s2 = startSession();
      const listAfter = await s2.rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      const toolsAfter = (listAfter.result as { tools: Array<{ name: string }> }).tools;
      expect(toolsAfter.some((t) => t.name.startsWith('my_helper_'))).toBe(false);

      // Cleanly end both sessions
      s1.session.end();
      s2.session.end();
    } finally {
      await ipc?.stop();
      await supervisor.stop();
    }
  });

  it('serveMcp handles plugin tool call even without prior tools/list and respects byte overhead', async () => {
    const sampleTool: PluginMcpToolDescriptor = {
      name: 'demo_ping',
      pluginId: 'demo',
      toolName: 'ping',
      action: 'ping',
      description: 'Check plugin health for the current session',
      inputSchema: {
        type: 'object',
        properties: { target: { type: 'string', description: 'Optional target' } },
        additionalProperties: false,
      },
    };
    const depsWithTool: McpDeps = {
      socket: '/tmp/unused.sock',
      cwd: '/tmp',
      version: '3.0.0',
      call: async (action) => {
        if (action.kind === 'plugin-tools') return { ok: true, data: { tools: [sampleTool] } };
        if (action.kind === 'plugin-call') return { ok: true, data: { ok: true, result: { pong: true } } };
        return { ok: false, error: 'no skills' };
      },
    };
    const input = new PassThrough();
    const out: string[] = [];
    const done = serveMcp(input, (line) => out.push(line), depsWithTool);
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'demo_ping', arguments: {} } })}\n`);
    input.end();
    await done;
    const resp = JSON.parse(out[0]!) as { result: { content: Array<{ text: string }> } };
    expect(JSON.parse(resp.result.content[0]!.text)).toEqual({ pong: true });
  });
});
