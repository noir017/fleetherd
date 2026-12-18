import type { ConversationRef } from '../core/conversation.js';
import type { BackgroundTasksPanel } from '../platform/workbench.js';
import type { AgentSession } from './agent.js';
import { SCHEDULED_RUN_PREFIX } from './scheduled-runs.js';
import type { ScheduleService } from './schedule-service.js';

/**
 * The web UI's hands on a conversation's background tasks: stop one, read the end of its output.
 * Only the session already serving the conversation is asked — nothing is started to answer — and
 * only by task id: the file read is the one the harness named (AgentSession.backgroundTaskOutput).
 * A scheduled run's row (ScheduledRunBoard) is the schedule's to stop, and has no output to read.
 */
export function buildBackgroundTasksPanel(
  sessionFor: (ref: ConversationRef) => AgentSession | undefined,
  schedules?: Pick<ScheduleService, 'stopRun'>
): BackgroundTasksPanel {
  return {
    async stop(ref, taskId) {
      if (taskId.startsWith(SCHEDULED_RUN_PREFIX)) {
        return schedules ? schedules.stopRun(ref, taskId) : { ok: false, error: 'scheduled tasks are off here' };
      }
      const session = sessionFor(ref);
      if (!session?.stopBackgroundTask) return { ok: false, error: 'no agent is running here' };
      try {
        return { ok: true, stopped: await session.stopBackgroundTask(taskId) };
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        console.warn(`[tasks] ${session.conversationId}: stopping background task ${taskId} failed: ${why}`);
        return { ok: false, error: why };
      }
    },
    async output(ref, taskId) {
      if (taskId.startsWith(SCHEDULED_RUN_PREFIX)) return { ok: false, error: 'a scheduled run posts its output here when it ends' };
      const session = sessionFor(ref);
      if (!session?.backgroundTaskOutput) return { ok: false, error: 'no agent is running here' };
      try {
        const out = await session.backgroundTaskOutput(taskId);
        return out ? { ok: true, ...out } : { ok: false, error: 'this task has no output file' };
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        console.warn(`[tasks] ${session.conversationId}: reading background task ${taskId}'s output failed: ${why}`);
        return { ok: false, error: why };
      }
    },
  };
}
