import type { SessionUpdate, Stream } from '@agentclientprotocol/sdk';
import type { AsyncTaskEvent } from '../core/background-tasks.js';
import type { BackgroundTaskState } from '../types.js';

type Message = Stream['readable'] extends ReadableStream<infer M> ? M : never;

/** The AIR capability that makes claude-agent-acp report its background tasks (0.81.0 air-extension.d.ts). */
export const ASYNC_TASKS_CAPABILITY = 'asyncTasks';

/** The extension request that stops one background task without cancelling the turn (acp-agent.js ASYNC_TASK_STOP_METHOD). */
export const ASYNC_TASK_STOP_METHOD = '_session/async_task/stop';

/** Where the relay leaves the event it read on the update it passes on; read by `readAsyncTaskStamp`. */
const STAMP_KEY = 'fleetherd/asyncTask';

/**
 * claude-agent-acp's background task lifecycle (AIR `asyncTasks`: `async_task_spawned`,
 * `async_task_progress`, `async_task_state_update`), carried into the SDK as a stamped
 * `session_info_update` — the shape acp-native-subagents.ts gives a subagent's end, for the same
 * reason.
 *
 * ⚠️ HYRUM'S LAW: a draft extension the SDK's schema does not know (ACP PR #1992). SDK 0.29.0's
 * session/update handler runs `zSessionNotification.parse`, whose `sessionUpdate` union has none of
 * these three, so passed on as sent they never reach the reader. Stamping them keeps them in the
 * order they were sent, after the tool call that started the task, which is what lets the reader
 * find the command a background Bash runs. Shapes replayed from the installed adapter's own
 * AsyncTaskRuntime in acp-async-tasks.test.ts.
 */
export class AsyncTaskRelay {
  /** One inbound message as it should reach the SDK, or undefined to drop it. */
  inbound(msg: Message): Message | undefined {
    if (!('method' in msg) || msg.method !== 'session/update' || !isRecord(msg.params)) return msg;
    const update = isRecord(msg.params.update) ? msg.params.update : undefined;
    const kind = typeof update?.sessionUpdate === 'string' ? update.sessionUpdate : '';
    if (!update || !kind.startsWith('async_task_')) return msg;
    const event = readAsyncTaskUpdate(update);
    if (!event) {
      console.debug(`[acp] dropping a ${kind} the gateway cannot read`);
      return undefined;
    }
    return {
      ...msg,
      params: { ...msg.params, update: { sessionUpdate: 'session_info_update', _meta: { [STAMP_KEY]: event } } },
    };
  }
}

/** The stream an ACP connection reads, with background task updates in a shape the SDK accepts. */
export function relayAsyncTasks(stream: Stream): Stream {
  const relay = new AsyncTaskRelay();
  const readable = stream.readable.pipeThrough(
    new TransformStream<Message, Message>({
      transform(msg, out) {
        const passed = relay.inbound(msg);
        if (passed !== undefined) out.enqueue(passed);
      },
    })
  );
  return { writable: stream.writable, readable };
}

/** One `async_task_*` update off the wire, or undefined when it is not one the gateway can read. */
export function readAsyncTaskUpdate(u: Record<string, unknown>): AsyncTaskEvent | undefined {
  const id = text(u.asyncTaskId);
  if (!id) return undefined;
  switch (u.sessionUpdate) {
    case 'async_task_spawned':
      return readSpawned(id, u);
    case 'async_task_progress':
      return readProgress(id, u);
    case 'async_task_state_update': {
      const state = stateOf(u.state);
      if (!state) return undefined;
      return { kind: 'state', id, state, ...optional(u, 'summary'), ...located(u) };
    }
    default:
      return undefined;
  }
}

function readSpawned(id: string, u: Record<string, unknown>): AsyncTaskEvent {
  const description = text(u.description) ?? '';
  return {
    kind: 'spawned',
    id,
    name: text(u.name) ?? description,
    taskType: text(u.taskType) ?? 'task',
    description,
    canStop: u.canStop === true,
    ...located(u),
  };
}

function readProgress(id: string, u: Record<string, unknown>): AsyncTaskEvent {
  const usage = isRecord(u.usage) ? u.usage : {};
  const totalTokens = count(usage.totalTokens);
  const toolUses = count(usage.toolUses);
  return {
    kind: 'progress',
    id,
    ...optional(u, 'description'),
    ...optional(u, 'summary'),
    ...optional(u, 'lastToolName'),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(toolUses !== undefined ? { toolUses } : {}),
    ...located(u),
  };
}

/** Where its output is and which call started it: on any of the three, and may come late. */
function located(u: Record<string, unknown>): { outputFilePath?: string; toolCallId?: string } {
  return { ...optional(u, 'outputFilePath'), ...optional(u, 'toolCallId') };
}

function optional<K extends string>(u: Record<string, unknown>, key: K): Partial<Record<K, string>> {
  const v = text(u[key]);
  return v === undefined ? {} : ({ [key]: v } as Partial<Record<K, string>>);
}

/** The event the relay stamped on an update, if it is one. In-process data, still checked like wire data. */
export function readAsyncTaskStamp(update: SessionUpdate): AsyncTaskEvent | undefined {
  if (update.sessionUpdate !== 'session_info_update') return undefined;
  return asAsyncTaskEvent(isRecord(update._meta) ? update._meta[STAMP_KEY] : undefined);
}

/** A stamped event read back, or undefined when it is not one. */
export function asAsyncTaskEvent(ev: unknown): AsyncTaskEvent | undefined {
  if (!isRecord(ev) || typeof ev.id !== 'string') return undefined;
  return ev.kind === 'spawned' || ev.kind === 'progress' || ev.kind === 'state' ? (ev as AsyncTaskEvent) : undefined;
}

/**
 * The line claude-agent-acp writes after a stop it was asked for (async-tasks.js `taskStopped`):
 * a `notice` to a client that declared `session.notices`, and otherwise this bold-label text as an
 * ordinary `agent_message_chunk` (`**Task stopped by user:** <name>.`, in 0.119.2 a blockquote with
 * blank lines around it). The gateway declares no notices, and the task's own `stopped` state already
 * says it, so this text is held back — it would otherwise open a follow-up bubble on its own, words
 * the agent never wrote.
 */
export function isStopAcknowledgement(update: SessionUpdate): boolean {
  if (update.sessionUpdate !== 'agent_message_chunk' || update.content.type !== 'text') return false;
  return /^\s*(?:> )?\*\*Task stopped by user(?::\*\*|\*\*)/.test(update.content.text);
}

function stateOf(v: unknown): BackgroundTaskState | undefined {
  return v === 'running' || v === 'paused' || v === 'completed' || v === 'failed' || v === 'stopped' ? v : undefined;
}

function text(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function count(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
