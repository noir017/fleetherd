import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { SessionUpdate, Stream } from '@agentclientprotocol/sdk';
import type { AgentDef } from '../config/schema.js';
import { HARNESSES } from '../config/schema.js';
import { clientCapabilitiesFor } from './agent-acp-harness.js';
import { isReplayHeld, translateUpdate, type TurnState } from './agent-acp-translate.js';
import { compactionInbound, readCompactionStamp } from './acp-compaction.js';
import { NativeSubagentRelay } from './acp-native-subagents.js';
import { claudeCompactionTokens } from './harness/claude.js';
import { adapterModule } from './claude-adapter.test-helpers.js';
import type { ContextCompaction } from '../types.js';

type Message = Stream['readable'] extends ReadableStream<infer M> ? M : never;

const SESSION = 'sess-1';

const { clientSupportsCompactionUpdates, contextCompactionMetadataFromBoundary, ContextCompactionLifecycle } = await adapterModule<{
  clientSupportsCompactionUpdates(capabilities: unknown): boolean;
  contextCompactionMetadataFromBoundary(metadata: unknown, by?: { idleCompaction?: boolean }): unknown;
  ContextCompactionLifecycle: new (send: (n: { update: unknown }) => Promise<void>, opts: Record<string, unknown>) => {
    start(id: string): Promise<void>;
    finish(id: string, status: string, metadata?: unknown, boundary?: boolean): Promise<void>;
  };
}>('context-compaction.js');
const { isAirClient } = await adapterModule<{ isAirClient(capabilities: unknown): boolean }>('air-extension.js');

/** What the SDK's session/update handler parses every notification with (acp.js SessionUpdateRouter). */
async function sdkSchema(): Promise<{ zSessionNotification: { parse(v: unknown): { update: SessionUpdate } } }> {
  const entry = createRequire(import.meta.url).resolve('@agentclientprotocol/sdk');
  return (await import(pathToFileURL(path.join(path.dirname(entry), 'schema', 'zod.gen.js')).href)) as never;
}

const wire = (update: unknown, sessionId = SESSION): Message =>
  ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } }) as unknown as Message;
const paramsOf = (msg: Message | undefined): unknown => (msg as { params: unknown }).params;

/** An update as the reader gets it: relayed, then through the SDK's own parse. */
async function received(update: unknown): Promise<SessionUpdate> {
  const { zSessionNotification } = await sdkSchema();
  return zSessionNotification.parse(paramsOf(compactionInbound(wire(update)))).update;
}

function reader(compactionTokens?: TurnState['compactionTokens']): { state: TurnState; seen: ContextCompaction[] } {
  const seen: ContextCompaction[] = [];
  const state = {
    handlers: { onCompaction: (c: ContextCompaction) => seen.push(c) },
    lastSegment: 'none',
    toolLedger: new Map(),
    toolIndexSeq: 0,
    ...(compactionTokens ? { compactionTokens } : {}),
  } as unknown as TurnState;
  return { state, seen };
}

const def = (harness: AgentDef['harness']): AgentDef => ({ id: harness, harness, args: [] }) as unknown as AgentDef;

describe('compaction_update from the installed claude-agent-acp, through the relay', () => {
  it('is accepted by the SDK, and reads back with the numbers the adapter adds', async () => {
    const sent: unknown[] = [];
    // The sizes go to an AIR client alone, which the gateway is.
    const lifecycle = new ContextCompactionLifecycle(async (n) => void sent.push(n.update), {
      sessionId: SESSION,
      presentation: 'compaction_update',
      airClient: isAirClient(clientCapabilitiesFor(def('claude'))),
    });
    await lifecycle.start('c1');
    await lifecycle.finish('c1', 'completed');
    await lifecycle.finish(
      'c1',
      'completed',
      contextCompactionMetadataFromBoundary({ trigger: 'auto', pre_tokens: 369_089, post_tokens: 16_670, duration_ms: 99_470 }),
      true
    );
    await lifecycle.start('c2');
    await lifecycle.finish(
      'c2',
      'completed',
      contextCompactionMetadataFromBoundary({ trigger: 'manual', pre_tokens: 260_022, post_tokens: 2533 }, { idleCompaction: true }),
      true
    );
    const { state, seen } = reader(claudeCompactionTokens);
    for (const update of sent) translateUpdate(await received(update), state);
    expect(seen).toEqual([
      { id: 'c1', status: 'in_progress' },
      { id: 'c1', status: 'completed' },
      { id: 'c1', status: 'completed', tokens: { before: 369_089, after: 16_670, trigger: 'automatic' } },
      { id: 'c2', status: 'in_progress' },
      { id: 'c2', status: 'completed', tokens: { before: 260_022, after: 2533, trigger: 'idle' } },
    ]);
  });

  it('would not reach the reader as sent: the SDK refuses the update', async () => {
    const { zSessionNotification } = await sdkSchema();
    const update = { sessionUpdate: 'compaction_update', compactionId: 'c1', status: 'completed' };
    expect(() => zSessionNotification.parse(paramsOf(wire(update)))).toThrow();
  });
});

describe('compaction_update as ACP defines it, from any agent', () => {
  it('carries the id, the status and a failure, and no numbers unless the harness has a reader for them', async () => {
    const { state, seen } = reader();
    const meta = { contextCompaction: { version: 1, preTokens: 1000, postTokens: 10, trigger: 'automatic' } };
    translateUpdate(await received({ sessionUpdate: 'compaction_update', compactionId: 'x', status: 'completed', _meta: meta }), state);
    translateUpdate(await received({ sessionUpdate: 'compaction_update', compactionId: 'y', status: 'failed', error: ' too big ' }), state);
    expect(seen).toEqual([
      { id: 'x', status: 'completed' },
      { id: 'y', status: 'failed', error: 'too big' },
    ]);
  });

  it('drops one it cannot read, and turns a summary chunk into an empty sign of life', async () => {
    expect(compactionInbound(wire({ sessionUpdate: 'compaction_update', compactionId: 'x', status: 'paused' }))).toBeUndefined();
    expect(compactionInbound(wire({ sessionUpdate: 'compaction_update', status: 'completed' }))).toBeUndefined();
    const { state, seen } = reader();
    const chunk = { sessionUpdate: 'compaction_summary_chunk', compactionId: 'x', content: { type: 'text', text: 'secret summary' } };
    const update = await received(chunk);
    expect(update).toEqual({ sessionUpdate: 'session_info_update' });
    translateUpdate(update, state);
    expect(seen).toEqual([]);
  });

  it('passes every other message on as it came', () => {
    const text = wire({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } });
    expect(compactionInbound(text)).toBe(text);
  });

  it('is held during a replay, like the messages around it', async () => {
    const update = await received({ sessionUpdate: 'compaction_update', compactionId: 'x', status: 'completed' });
    expect(readCompactionStamp(update)).toEqual({ id: 'x', status: 'completed' });
    expect(isReplayHeld(update)).toBe(true);
    expect(isReplayHeld({ sessionUpdate: 'session_info_update' })).toBe(false);
  });

  it("leaves out a subagent's own", async () => {
    const { zSessionNotification } = await sdkSchema();
    const native = new NativeSubagentRelay();
    native.inbound(wire({ sessionUpdate: 'subagent_spawned', subagentSessionId: 'child', name: 'Look' }));
    const moved = native.inbound(wire({ sessionUpdate: 'compaction_update', compactionId: 'x', status: 'completed' }, 'child'));
    const relayed = zSessionNotification.parse(paramsOf(compactionInbound(moved as Message)));
    const { state, seen } = reader();
    translateUpdate(relayed.update, state);
    expect(readCompactionStamp(relayed.update)).toBeDefined();
    expect(seen).toEqual([]);
  });
});

describe('who is told the client takes compaction updates', () => {
  it('is claude, codex and opencode, in the shape the installed claude adapter looks for', () => {
    const told = HARNESSES.filter((h) => 'session' in clientCapabilitiesFor(def(h)));
    expect(told).toEqual(['claude', 'codex', 'opencode']);
    expect(clientSupportsCompactionUpdates(clientCapabilitiesFor(def('claude')))).toBe(true);
    expect(clientSupportsCompactionUpdates(clientCapabilitiesFor(def('opencode')))).toBe(true);
    expect(clientSupportsCompactionUpdates(clientCapabilitiesFor(def('agy')))).toBe(false);
  });
});

describe('claudeCompactionTokens', () => {
  it('reads the sizes where 0.81 puts them, at the root of `_meta`: a host may still run that', () => {
    const meta = { contextCompaction: { version: 1, trigger: 'automatic', preTokens: 369_089, postTokens: 16_670 } };
    expect(claudeCompactionTokens(meta)).toEqual({ before: 369_089, after: 16_670, trigger: 'automatic' });
  });

  it('reads a /compact as one the person asked for, and nothing from anything else', () => {
    const meta = (c: unknown): unknown => ({ contextCompaction: c });
    expect(claudeCompactionTokens(meta({ trigger: 'manual', preTokens: 50_000 }))).toEqual({ before: 50_000, trigger: 'manual' });
    for (const none of [undefined, null, {}, meta(null), meta({ version: 1 }), meta({ preTokens: '5' }), meta({ preTokens: 0 })]) {
      expect(claudeCompactionTokens(none)).toBeUndefined();
    }
  });
});
