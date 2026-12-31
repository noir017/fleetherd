import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentDef } from '../config/schema.js';
import { createAcpAgentFactory } from './agent-acp.js';
import { clientCapabilitiesFor } from './agent-acp-harness.js';
import { ConversationStore } from './conversation-store.js';

describe('clientCapabilitiesFor: what initialize tells the harness', () => {
  const def = (harness: AgentDef['harness']): AgentDef => ({ id: harness, harness, args: [] }) as unknown as AgentDef;

  it('asks claude-agent-acp for its background task lifecycle (AIR asyncTasks), beside failures and subagents', () => {
    const air = (clientCapabilitiesFor(def('claude'))._meta as { jetbrains: { air: { version: number; capabilities: string[] } } }).jetbrains.air;
    expect(air.version).toBe(1);
    expect(air.capabilities).toEqual(['sessionFailure', 'nativeSubagentSessions', 'asyncTasks']);
  });

  it('tells no other harness of AIR', () => {
    expect(clientCapabilitiesFor(def('opencode'))._meta).toBeUndefined();
  });
});

const FAKE_MCP_PROBE_AGENT = `
const fs = require('node:fs');
const readline = require('node:readline');
const logFile = process.env.MCP_PROBE_LOG;
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [] } });
  }
  if (msg.method === 'session/new') {
    fs.appendFileSync(logFile, JSON.stringify({ method: 'session/new', mcpServers: msg.params?.mcpServers ?? [] }) + '\\n');
    return send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-new-1' } });
  }
  if (msg.method === 'session/load') {
    fs.appendFileSync(logFile, JSON.stringify({ method: 'session/load', sessionId: msg.params?.sessionId, mcpServers: msg.params?.mcpServers ?? [] }) + '\\n');
    return send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
  if (msg.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
    return send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;

describe('AcpSession native MCP server name on session/new and session/load', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  it('passes mcpServers named fh to both session/new and session/load', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-mcp-name-'));
    dirs.push(dir);
    const script = path.join(dir, 'agent.cjs');
    const logFile = path.join(dir, 'probe.jsonl');
    fs.writeFileSync(script, FAKE_MCP_PROBE_AGENT);

    const store = new ConversationStore(path.join(dir, 'conversations.json'));
    const cfg = {
      agents: [{ id: 'a1', harness: 'custom', command: process.execPath, args: [script], cwd: dir, env: { MCP_PROBE_LOG: logFile } }],
      platforms: {},
      routing: { default: 'a1' },
      session: { turnTimeoutMs: 10_000 },
    } as unknown as Parameters<typeof createAcpAgentFactory>[0];

    const origArgv1 = process.argv[1];
    process.argv[1] = path.join(dir, 'cli.js');
    try {
      const noopHandlers = {
        onText: () => {},
        onToolStart: () => {},
        onToolFinish: () => {},
        onSegmentBreak: () => {},
      };
      // 1. Fresh session -> session/new
      const factory1 = createAcpAgentFactory(cfg, path.join(dir, 'reverse.sock'), store, { provisions: [] });
      const s1 = factory1.getOrCreate('web:main/t1', 'a1');
      await s1.runTurn({ prompt: 'hi', sessionToken: 'tok-1' }, noopHandlers);
      await factory1.dispose('web:main/t1');

      // 2. Resumed session (persisted in store) -> session/load
      const factory2 = createAcpAgentFactory(cfg, path.join(dir, 'reverse.sock'), store, { provisions: [] });
      const s2 = factory2.getOrCreate('web:main/t1', 'a1');
      await s2.runTurn({ prompt: 'again', sessionToken: 'tok-2' }, noopHandlers);
      await factory2.dispose('web:main/t1');
    } finally {
      process.argv[1] = origArgv1!;
    }

    const entries = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as {
      method: string;
      sessionId?: string;
      mcpServers: Array<{ name: string }>;
    });
    expect(entries.map((e) => e.method)).toEqual(['session/new', 'session/load']);
    expect(entries[0]?.mcpServers.map((s) => s.name)).toEqual(['fh']);
    expect(entries[1]?.sessionId).toBe('sess-new-1');
    expect(entries[1]?.mcpServers.map((s) => s.name)).toEqual(['fh']);
  });
});
