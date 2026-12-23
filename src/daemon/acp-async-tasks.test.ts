import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { SessionUpdate, Stream } from '@agentclientprotocol/sdk';
import { BackgroundTaskBoard } from '../core/background-tasks.js';
import {
  AsyncTaskRelay,
  isStopAcknowledgement,
  readAsyncTaskStamp,
  readAsyncTaskUpdate,
  relayAsyncTasks,
} from './acp-async-tasks.js';
import { adapterModule } from './claude-adapter.test-helpers.js';

type Message = Stream['readable'] extends ReadableStream<infer M> ? M : never;

const SESSION = 'sess-1';

interface AsyncTaskRuntime {
  taskStarted(message: unknown): Promise<void>;
  taskProgress(message: unknown): Promise<void>;
  taskNotification(message: unknown): Promise<void>;
  claimStop(taskId: string): boolean;
  taskStopped(taskId: string): Promise<void>;
  autonomousTurnStarted(cause?: string): Promise<void>;
  autonomousTurnEnded(state: string): Promise<void>;
}
// The adapter's own runtime, so these shapes are what it sends and not a copy of them.
const { AsyncTaskRuntime } = await adapterModule<{
  AsyncTaskRuntime: new (enabled: boolean, sessionId: string, publish: (n: unknown) => Promise<void>) => AsyncTaskRuntime;
}>('async-tasks.js');

/** What the SDK's session/update handler parses every notification with (acp.js SessionUpdateRouter). */
async function sdkSchema(): Promise<{ zSessionNotification: { parse(v: unknown): { update: SessionUpdate } } }> {
  const entry = createRequire(import.meta.url).resolve('@agentclientprotocol/sdk');
  return (await import(pathToFileURL(path.join(path.dirname(entry), 'schema', 'zod.gen.js')).href)) as never;
}

/** Drive the installed adapter's AsyncTaskRuntime and collect what it publishes, as wire messages. */
function adapter(): { runtime: AsyncTaskRuntime; sent: Message[] } {
  const sent: Message[] = [];
  const runtime = new AsyncTaskRuntime(true, SESSION, async (notification) => {
    sent.push({ jsonrpc: '2.0', method: 'session/update', params: notification } as Message);
  });
  return { runtime, sent };
}

describe('async_task_* from the installed claude-agent-acp, through the relay', () => {
  it('becomes a stamped session_info_update the SDK accepts, and reads back as the event', async () => {
    const { runtime, sent } = adapter();
    await runtime.taskStarted({
      type: 'system',
      subtype: 'task_started',
      task_id: 'bash-1',
      tool_use_id: 'toolu_1',
      description: 'Wait before the next check',
      is_backgrounded: true,
      task_type: 'local_bash',
      output_file: '/tmp/claude-1000/proj/sess/tasks/bash-1.output',
    });
    await runtime.taskProgress({ task_id: 'bash-1', summary: 'still sleeping', usage: { total_tokens: 10, tool_uses: 0, duration_ms: 5 } });
    await runtime.taskNotification({ task_id: 'bash-1', status: 'completed', summary: 'done' });
    expect(sent.map((m) => ((m as { params: { update: { sessionUpdate: string } } }).params.update.sessionUpdate))).toEqual([
      'async_task_spawned',
      'async_task_progress',
      'async_task_state_update',
    ]);

    const { zSessionNotification } = await sdkSchema();
    const relay = new AsyncTaskRelay();
    const board = new BackgroundTaskBoard();
    for (const msg of sent) {
      // As sent, the SDK refuses it: this is why the relay exists.
      expect(() => zSessionNotification.parse((msg as { params: unknown }).params)).toThrow();
      const passed = relay.inbound(msg);
      const parsed = zSessionNotification.parse((passed as { params: unknown }).params);
      const ev = readAsyncTaskStamp(parsed.update);
      expect(ev).toBeDefined();
      board.apply(ev!, 1);
    }
    const view = board.view();
    expect(view.tasks).toEqual([]);
    expect(view.settled[0]).toMatchObject({ id: 'bash-1', kind: 'command', state: 'completed', toolCallId: 'toolu_1', hasOutput: true, summary: 'done' });
    expect(board.outputPathOf('bash-1')).toBe('/tmp/claude-1000/proj/sess/tasks/bash-1.output');
  });

  it('reads the stop acknowledgement the adapter writes to a client without notices', async () => {
    const { runtime, sent } = adapter();
    await runtime.taskStarted({ task_id: 'b-1', tool_use_id: 'toolu_b', task_type: 'local_bash', description: 'watch the log', is_backgrounded: true });
    expect(runtime.claimStop('b-1')).toBe(true);
    await runtime.taskStopped('b-1');
    const updates = sent.map((m) => (m as { params: { update: SessionUpdate } }).params.update);
    const ack = updates.find((u) => u.sessionUpdate === 'agent_message_chunk');
    expect(ack).toBeDefined();
    expect(isStopAcknowledgement(ack!)).toBe(true);
    expect(updates.some((u) => (u as { sessionUpdate: string }).sessionUpdate === 'async_task_state_update')).toBe(true);
  });

  it('says a monitor cannot be stopped by task id (0.119.2; 0.81 stopped one), so no Stop is drawn for it', async () => {
    const { runtime, sent } = adapter();
    await runtime.taskStarted({ task_id: 'm-1', tool_use_id: 'toolu_m', task_type: 'local_monitor', description: 'watch the log', is_backgrounded: true });
    expect(runtime.claimStop('m-1')).toBe(false);
    const board = new BackgroundTaskBoard();
    const relayed = new AsyncTaskRelay().inbound(sent[0]!) as { params: { update: SessionUpdate } };
    board.apply(readAsyncTaskStamp(relayed.params.update)!, 1);
    expect(board.view().tasks).toMatchObject([{ id: 'm-1', kind: 'monitor', stoppable: false }]);
  });

  it('files a turn the agent runs by itself as a task, which the board keeps out of sight', async () => {
    const { runtime, sent } = adapter();
    const board = new BackgroundTaskBoard();
    const seen: boolean[] = [];
    const read = (): void => {
      for (const msg of sent.splice(0)) {
        const relayed = new AsyncTaskRelay().inbound(msg) as { params: { update: SessionUpdate } };
        expect(board.apply(readAsyncTaskStamp(relayed.params.update)!, 1)).toBe(false);
      }
      seen.push(board.inOwnTurn());
      expect(board.view()).toEqual({ tasks: [], settled: [] });
    };
    await runtime.autonomousTurnStarted('A scheduled wakeup fired.');
    read();
    await runtime.autonomousTurnStarted('Another cause for the turn already open.');
    read();
    await runtime.autonomousTurnEnded('completed');
    read();
    expect(seen).toEqual([true, true, false]);
  });

  it('does not take an ordinary reply for the acknowledgement', () => {
    const chunk = (text: string): SessionUpdate => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    expect(isStopAcknowledgement(chunk('**Task stopped by user:** sleep 40.'))).toBe(true);
    expect(isStopAcknowledgement(chunk('**Task stopped by user**'))).toBe(true);
    // As 0.119.2 writes it (session-notices.js), whichever version is installed here.
    expect(isStopAcknowledgement(chunk('\n\n> **Task stopped by user:** sleep 40.\n\n'))).toBe(true);
    expect(isStopAcknowledgement(chunk('> The task stopped by user request.'))).toBe(false);
    expect(isStopAcknowledgement(chunk('The task stopped by user request.'))).toBe(false);
    expect(isStopAcknowledgement(chunk('**Task stopped by users of the API** is a thing'))).toBe(false);
  });
});

describe('AsyncTaskRelay', () => {
  const note = (update: Record<string, unknown>): Message => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SESSION, update } }) as Message;

  it('passes every other message through untouched', () => {
    const relay = new AsyncTaskRelay();
    const text = note({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } });
    expect(relay.inbound(text)).toBe(text);
    const response = { jsonrpc: '2.0', id: 1, result: {} } as Message;
    expect(relay.inbound(response)).toBe(response);
  });

  it('drops an async task update it cannot read rather than letting the SDK choke on it', () => {
    const relay = new AsyncTaskRelay();
    expect(relay.inbound(note({ sessionUpdate: 'async_task_spawned' }))).toBeUndefined();
    expect(relay.inbound(note({ sessionUpdate: 'async_task_state_update', asyncTaskId: 'a', state: 'exploded' }))).toBeUndefined();
  });

  it('streams: what it stamps reaches the reader, in order', async () => {
    const msgs = [
      note({ sessionUpdate: 'tool_call', toolCallId: 'toolu_1', title: 'sleep', kind: 'execute', rawInput: { command: 'sleep 40' } }),
      note({ sessionUpdate: 'async_task_spawned', asyncTaskId: 'b1', name: 'sleep', taskType: 'shell', description: 'sleep', showInTranscript: false, canStop: true }),
    ];
    const readable = new ReadableStream<Message>({
      start(c) {
        for (const m of msgs) c.enqueue(m);
        c.close();
      },
    });
    const out = relayAsyncTasks({ readable, writable: new WritableStream<Message>() });
    const got: Message[] = [];
    for await (const m of out.readable as unknown as AsyncIterable<Message>) got.push(m);
    expect(got).toHaveLength(2);
    expect(readAsyncTaskStamp((got[1] as { params: { update: SessionUpdate } }).params.update)).toMatchObject({ kind: 'spawned', id: 'b1' });
  });
});

describe('readAsyncTaskUpdate', () => {
  it('reads the three kinds, keeping only fields that are what they claim to be', () => {
    expect(
      readAsyncTaskUpdate({
        sessionUpdate: 'async_task_spawned',
        asyncTaskId: 'w1',
        name: 'nightly',
        taskType: 'workflow',
        description: 'Run the nightly workflow',
        showInTranscript: true,
        canStop: true,
        outputFilePath: '/tmp/w1.output',
      })
    ).toEqual({ kind: 'spawned', id: 'w1', name: 'nightly', taskType: 'workflow', description: 'Run the nightly workflow', canStop: true, outputFilePath: '/tmp/w1.output' });
    expect(
      readAsyncTaskUpdate({ sessionUpdate: 'async_task_progress', asyncTaskId: 'w1', usage: { totalTokens: 'lots', toolUses: 2 }, lastToolName: 'Bash' })
    ).toEqual({ kind: 'progress', id: 'w1', lastToolName: 'Bash', toolUses: 2 });
    expect(readAsyncTaskUpdate({ sessionUpdate: 'async_task_state_update', asyncTaskId: 'w1', state: 'failed', toolCallId: 'toolu_9' })).toEqual({
      kind: 'state',
      id: 'w1',
      state: 'failed',
      toolCallId: 'toolu_9',
    });
    expect(readAsyncTaskUpdate({ sessionUpdate: 'async_task_progress' })).toBeUndefined();
  });
});
