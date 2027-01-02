import { resolveLocalizedText } from '../../core/localized-text.js';
import type { WorkbenchPluginPush } from '../workbench.js';
import type { TopicNotice } from './topic-stage.js';

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function buildPluginPushNotice(
  push: WorkbenchPluginPush,
  locale: string,
  resolvedTopic: string | undefined,
  openViewTopic: string | undefined
): TopicNotice {
  const title = oneLine(resolveLocalizedText(push.title, locale));
  const body = push.body !== undefined ? oneLine(resolveLocalizedText(push.body, locale)) : '';
  const tag = push.tag ?? resolvedTopic ?? `plugin:${push.pluginId}:${push.id}`;
  const openView = push.openView
    ? {
        plugin: push.pluginId,
        view: push.openView.view,
        ...(push.openView.title !== undefined
          ? { title: resolveLocalizedText(push.openView.title, locale) }
          : {}),
        ...(push.openView.key !== undefined ? { key: push.openView.key } : {}),
        ...(openViewTopic !== undefined ? { topic: openViewTopic } : {}),
        ...(push.openView.params !== undefined ? { params: push.openView.params } : {}),
        ...(push.openView.mode !== undefined ? { mode: push.openView.mode } : {}),
      }
    : undefined;
  return {
    topic: resolvedTopic ?? '',
    title,
    body,
    tag,
    ...(openView ? { openView } : {}),
  };
}
export interface PluginPushDispatchCtx {
  readonly locale: string;
  readonly notifier: ((notice: TopicNotice) => void) | null;
  readonly notifyTimers: Map<string, NodeJS.Timeout>;
  readonly suppressTopicPushUntil: Map<string, number>;
  readonly resolveTopic: (raw?: string) => string | undefined;
}

export function isTopicPushSuppressed(
  suppressTopicPushUntil: Map<string, number>,
  topicId: string,
  stage: string | undefined
): boolean {
  const until = suppressTopicPushUntil.get(topicId);
  if (until === undefined) return false;
  if (Date.now() < until) return stage !== 'answer';
  suppressTopicPushUntil.delete(topicId);
  return false;
}

export function dispatchPluginPush(ctx: PluginPushDispatchCtx, push: WorkbenchPluginPush): boolean {
  if (!ctx.notifier) return false;
  const resolvedTopic = ctx.resolveTopic(push.topic);
  if (resolvedTopic) {
    const pending = ctx.notifyTimers.get(resolvedTopic);
    if (pending) clearTimeout(pending);
    ctx.notifyTimers.delete(resolvedTopic);
    ctx.suppressTopicPushUntil.set(resolvedTopic, Date.now() + 60_000);
  }
  const notice = buildPluginPushNotice(push, ctx.locale, resolvedTopic, ctx.resolveTopic(push.openView?.topic));
  try {
    ctx.notifier(notice);
    return true;
  } catch (e) {
    console.warn('[webui] could not send a plugin notification:', e instanceof Error ? e.message : e);
    return false;
  }
}
