import type { ManagedTopicControlActionName, ManagedTopicMeta } from '../../../../workbench.js';
import { isDialogOpen, openConfirmDialog } from '../../components/index.js';
import { t as tr, type MessageKey } from '../../i18n/index.js';
import type { PluginContext, TopicInfo } from '../../plugins/api.js';
import { ApiError } from '../../services/api.js';
import type { OverlayManager } from '../../services/overlays.js';

export const MANAGED_CONTROL_TOOL_PREFIX = 'managed-control:';

interface ControlSpec {
  readonly action: ManagedTopicControlActionName;
  readonly icon: string;
  readonly labelKey: MessageKey;
  readonly danger?: boolean;
}

const CONTROL_SPECS: readonly ControlSpec[] = [
  { action: 'pause', icon: 'pause', labelKey: 'topic.managed.pause' },
  { action: 'resume', icon: 'play', labelKey: 'topic.managed.resume' },
  { action: 'takeover', icon: 'hand', labelKey: 'topic.managed.takeover' },
  { action: 'handback', icon: 'undo', labelKey: 'topic.managed.handback' },
  { action: 'pause-all', icon: 'pauseAll', labelKey: 'topic.managed.pauseAll', danger: true },
  { action: 'resume-all', icon: 'resumeAll', labelKey: 'topic.managed.resumeAll' },
  { action: 'terminate', icon: 'failed', labelKey: 'topic.managed.terminate', danger: true },
];

export function managedControlToolId(action: ManagedTopicControlActionName): string {
  return `${MANAGED_CONTROL_TOOL_PREFIX}${action}`;
}

export function isManagedControlActionAvailable(
  managed: ManagedTopicMeta | undefined,
  action: ManagedTopicControlActionName,
): boolean {
  if (!managed) return false;
  const status = managed.controlStatus ?? 'active';
  if (status === 'terminated') return false;
  switch (action) {
    case 'pause':
      return status === 'active';
    case 'resume':
      return status === 'paused';
    case 'takeover':
      return status === 'active' || status === 'paused';
    case 'handback':
      return status === 'taken_over';
    case 'terminate':
      return true;
    case 'pause-all':
      return managed.role === 'primary' && !managed.pausedAll;
    case 'resume-all':
      return managed.role === 'primary' && Boolean(managed.pausedAll);
    default: {
      const _exhaustive: never = action;
      return _exhaustive;
    }
  }
}

function noopPanel() {
  return {
    element: document.createElement('div'),
    init(): void {},
    dispose(): void {},
  };
}

function extractErrorMessage(err: unknown): string | undefined {
  if (err instanceof ApiError && err.body && typeof err.body === 'object') {
    const msg = (err.body as Record<string, unknown>).error;
    if (typeof msg === 'string' && msg.trim()) return msg.trim();
  }
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  return undefined;
}

export interface ManagedTopicControlDeps {
  readonly overlays?: OverlayManager;
  readonly notify?: (message: string) => void;
  readonly doc?: Document;
}

export function registerManagedTopicControls(ctx: PluginContext, deps: ManagedTopicControlDeps = {}): void {
  const inflight = new Set<string>();
  const doc = deps.doc ?? (typeof document !== 'undefined' ? document : undefined);

  const runAction = async (topic: TopicInfo, action: ManagedTopicControlActionName): Promise<void> => {
    if (!topic.managed || inflight.has(topic.id)) return;
    if (action === 'terminate') {
      if (doc && isDialogOpen(doc)) return;
      const title = topic.title || topic.id || tr('common.untitled');
      const confirmed = await openConfirmDialog({
        title: tr('topic.managed.confirmTerminateTitle', { title }),
        body: tr('topic.managed.confirmTerminateBody'),
        confirmLabel: tr('topic.managed.terminate'),
        danger: true,
        overlays: deps.overlays,
        doc,
      });
      if (!confirmed) return;
    }
    inflight.add(topic.id);
    try {
      await ctx.api.post('/api/topics/managed-control', { topic: topic.id, action });
    } catch (err) {
      const detail = extractErrorMessage(err);
      deps.notify?.(
        detail ? tr('topic.managed.controlFailed', { error: detail }) : tr('topic.managed.controlFailedGeneric'),
      );
    } finally {
      inflight.delete(topic.id);
    }
  };

  for (const spec of CONTROL_SPECS) {
    ctx.topicTools.register({
      id: managedControlToolId(spec.action),
      title: () => tr(spec.labelKey),
      icon: spec.icon,
      defaultPart: 'panel',
      ...(spec.danger ? { danger: true } : {}),
      available: (topic) => isManagedControlActionAvailable(topic.managed, spec.action),
      component: () => noopPanel(),
      onClick: (topic) => {
        void runAction(topic, spec.action);
      },
    });
  }

  let lastRevealedId = '';
  ctx.events?.on('topic.active', (ev) => {
    const topic = ev.topic;
    if (!topic?.managed || topic.managed.role !== 'work' || topic.managed.finished) {
      lastRevealedId = '';
      return;
    }
    if (lastRevealedId === topic.id && topic.managed.visibility !== 'collapsed') return;
    lastRevealedId = topic.id;
    void ctx.api.post('/api/topics/managed-visibility', { topic: topic.id, visibility: 'visible' }).catch(() => {});
  });
}
