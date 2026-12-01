import type { ConversationRef } from '../core/conversation.js';
import type { BackgroundTasksPanel } from '../platform/workbench.js';
import type { AgentSession } from './agent.js';

/**
 * The web UI's hands on a conversation's background tasks: stop one, read the end of its output.
 * Only the session already serving the conversation is asked — nothing is started to answer — and
 * only by task id: the file read is the one the harness named (AgentSession.backgroundTaskOutput).
 */
export function buildBackgroundTasksPanel(sessionFor: (ref: ConversationRef) => AgentSession | undefined): BackgroundTasksPanel {
  return {
    async stop(ref, taskId) {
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
