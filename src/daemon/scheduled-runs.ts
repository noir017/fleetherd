import type { ConversationAddress, ConversationRef } from '../core/conversation.js';
import type { ScheduleTask } from '../core/schedule.js';
import type { BackgroundTask, BackgroundTaskState, BackgroundTasksView } from '../types.js';

/** The page's id for a scheduled run's row: the task's id behind a prefix no harness task id has. */
export const SCHEDULED_RUN_PREFIX = 'schedule:';

/** Ended runs a topic keeps showing: enough for "it finished", not a history (`schedule show` is that). */
const KEEP_ENDED = 5;

/** How much of the command the row's details show. */
const COMMAND_SHOWN = 200;

interface LiveRun {
  platform: string;
  address: ConversationAddress;
  row: BackgroundTask;
}

/**
 * The bash runs the gateway is making for a topic, as that topic's background tasks — the tray the
 * web UI already draws for a harness's own (`TopicPresence.setBackgroundTasks`, source `schedule`).
 * A run is shown only where its output is known to go before it starts: a fixed-session task's
 * topic. One that opens a topic of its own (`--session new` / `daily`) has nowhere yet.
 */
export class ScheduledRunBoard {
  private readonly live = new Map<string, LiveRun>();
  /** Topic key → its ended runs, newest first. */
  private readonly ended = new Map<string, BackgroundTask[]>();

  constructor(private readonly push: (platform: string, address: ConversationAddress, view: BackgroundTasksView) => void) {}

  start(task: ScheduleTask, at: number): void {
    if (task.run.kind !== 'bash' || task.run.session === 'new' || task.run.session === 'daily' || !task.target.thread) return;
    const address = { channel: task.target.channel, thread: task.target.thread };
    const command = task.run.command.length > COMMAND_SHOWN ? `${task.run.command.slice(0, COMMAND_SHOWN - 1)}…` : task.run.command;
    this.live.set(task.id, {
      platform: task.target.platform,
      address,
      row: {
        id: SCHEDULED_RUN_PREFIX + task.id,
        kind: 'scheduled',
        name: task.name,
        state: 'running',
        startedAt: at,
        lastAt: at,
        limitMs: task.run.timeoutMs,
        summary: `#${task.id} · ${task.run.host ?? 'gateway'} · ${command}`,
        stoppable: true,
        hasOutput: false,
        holds: false,
      },
    });
    this.publish(task.target.platform, address);
  }

  end(taskId: string, state: Exclude<BackgroundTaskState, 'running' | 'paused'>, at: number): void {
    const run = this.live.get(taskId);
    if (!run) return;
    this.live.delete(taskId);
    const key = topicKey(run.platform, run.address);
    const ended = [{ ...run.row, state, endedAt: at, lastAt: at, stoppable: false }, ...(this.ended.get(key) ?? [])];
    this.ended.set(key, ended.slice(0, KEEP_ENDED));
    this.publish(run.platform, run.address);
  }

  /** The task whose run `rowId` names, when that run is going in the topic at `ref`. */
  liveIn(ref: Pick<ConversationRef, 'platform' | 'channel' | 'thread'>, rowId: string): string | undefined {
    if (!rowId.startsWith(SCHEDULED_RUN_PREFIX)) return undefined;
    const taskId = rowId.slice(SCHEDULED_RUN_PREFIX.length);
    const run = this.live.get(taskId);
    if (!run || run.platform !== ref.platform || topicKey(run.platform, run.address) !== topicKey(ref.platform, ref)) return undefined;
    return taskId;
  }

  view(platform: string, address: ConversationAddress): BackgroundTasksView {
    const key = topicKey(platform, address);
    const tasks = [...this.live.values()].filter((r) => topicKey(r.platform, r.address) === key).map((r) => ({ ...r.row }));
    return { tasks, settled: [...(this.ended.get(key) ?? [])] };
  }

  private publish(platform: string, address: ConversationAddress): void {
    this.push(platform, address, this.view(platform, address));
  }
}

function topicKey(platform: string, address: Pick<ConversationAddress, 'channel' | 'thread'>): string {
  return `${platform}\u0000${address.channel}\u0000${address.thread ?? ''}`;
}
