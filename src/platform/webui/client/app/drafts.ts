import type { Topic } from '../../topics.js';
import { withCurrentWorkdir } from '../components/workdirpicker/index.js';
import type { LaunchChoice, WorkdirScreen } from '../features/topic/transcript/index.js';
import { countWaiting } from '../features/topics/tree.js';
import type { DraftTopic, ListView } from '../features/topics/types.js';
import { post } from '../services/api.js';
import { mainSession } from './sessions.js';
import {
  isDraft,
  toTopicInfos,
  topicById,
  type AppRuntime,
  type AppState,
  type PendingTopic,
  type TopicEditorSession,
} from './state.js';

/** Anything in the draft worth keeping: something typed or attached, a choice made, a send waiting. */
export function draftHolds(session: TopicEditorSession, pending: PendingTopic): boolean {
  return Boolean(pending.agent || pending.cwd || pending.sending || session.editor?.composer?.holdsFor(pending.key));
}

/**
 * Nothing in what the editor shows yet: a draft with nothing in it, or a topic + opened here that
 * nobody has written in, named, starred, started an agent in or chosen an agent or folder for.
 * Reads the box as it is now (it is stashed first).
 */
export function isUnusedNew(rt: AppRuntime, session: TopicEditorSession): boolean {
  const composer = session.editor?.composer;
  if (isDraft(session)) {
    composer?.stashDraft(session.pending.key);
    return !draftHolds(session, session.pending);
  }
  const id = session.topicId;
  if (!id || !rt.state.freshTopics.has(id)) return false;
  composer?.stashDraft(id);
  return unusedTopic(rt, session, id);
}

export function unusedTopic(rt: AppRuntime, session: TopicEditorSession, id: string): boolean {
  const t = topicById(rt.state, id);
  if (!t || t.title || t.msgCount || t.starred || t.running || t.asking || t.live) return false;
  if (session.launch?.agentChosen || session.launch?.cwdChosen) return false;
  return !session.editor?.composer?.holdsFor(id);
}

/** A topic + opened here, left with nothing in it (stashed already), is deleted: it was never used. */
export function dropIfUnused(rt: AppRuntime, session: TopicEditorSession, id: string): void {
  if (!rt.state.freshTopics.has(id) || !unusedTopic(rt, session, id)) return;
  rt.state.freshTopics.delete(id);
  // The stream would otherwise go on asking for it while a draft is in front.
  if (rt.state.topic === id) rt.state.topic = '';
  void deleteTopic(rt, id).catch(() => undefined);
}

/** The editor leaves a draft: what was typed stays with it, and one with nothing in it goes. */
export function leaveDraft(rt: AppRuntime, session: TopicEditorSession & { pending: PendingTopic }): void {
  const pending = session.pending;
  const composer = session.editor?.composer;
  if (!pending.dropped) composer?.stashDraft(pending.key);
  if (pending.dropped || !draftHolds(session, pending)) dropDraft(rt, pending);
  paintTopicList(rt);
}

export function dropDraft(rt: AppRuntime, pending: PendingTopic): void {
  pending.dropped = true;
  mainSession(rt.state)?.editor?.composer?.forgetTopic(pending.key);
  rt.state.drafts = rt.state.drafts.filter((d) => d !== pending);
}

export function shownTopics(state: AppState): readonly Topic[] {
  return state.topics;
}

/** The list's rows: one per draft without an id, before the topics. */
export function listedTopics(state: AppState): readonly Topic[] {
  const shown = shownTopics(state);
  if (!state.drafts.length) return shown;
  const agents = state.launchCache.agents();
  const rows = state.drafts.map((d): DraftTopic => draftRow(state, d, agents));
  return [...rows, ...shown];
}

export function draftRow(state: AppState, pending: PendingTopic, agents: LaunchChoice | null): DraftTopic {
  const agentId = pending.agent ?? agents?.current;
  const entry = agentId ? agents?.groups.flatMap((g) => g.agents).find((a) => a.id === agentId) : undefined;
  const host = agentId ? state.launchCache.screen(agentId)?.host : undefined;
  const name = pending.cwd ? pending.cwd.replace(/\/+$/, '').split('/').pop() || pending.cwd : '';
  return {
    id: pending.key,
    title: '',
    lastAt: pending.at,
    draft: pending.failed ? 'failed' : 'opening',
    ...(agentId ? { agent: { id: agentId, harness: entry?.harness ?? '' } } : {}),
    ...(pending.cwd ? { dir: { name, path: pending.cwd, ...(host ? { host } : {}) } } : {}),
  };
}

export function paintTopicList(rt: AppRuntime): void {
  rt.events.emit('topic.list', { topics: toTopicInfos(rt.state.topics) });
}

export function listView(rt: AppRuntime): ListView {
  return { topics: shownTopics(rt.state), activeTopicId: rt.state.topic, onScreen: rt.readsService.onScreen(), now: Date.now() };
}

/** What the badges say: every decision and failure in the topic list, a scheduled run's included. */
export function waitingCount(rt: AppRuntime): number {
  const view = listView(rt);
  return countWaiting(view.topics, view);
}

export function pendingLaunch(agents: LaunchChoice, pending: PendingTopic): LaunchChoice {
  return {
    ...agents,
    current: pending.agent ?? agents.current,
    ...(pending.agent ? { agentChosen: true } : {}),
    ...(pending.cwd ? { cwdChosen: true } : {}),
  };
}

/** The folders the opened topic's launcher starts on: those on screen, else the server's for its agent. */
export function pendingWorkdir(
  agentId: string,
  pending: PendingTopic,
  shown: WorkdirScreen | null,
  sent: WorkdirScreen | undefined,
): WorkdirScreen | undefined {
  const screen = [shown, sent].find((s) => s?.agentId === agentId);
  if (!screen) return undefined;
  return withCurrentWorkdir(screen, pending.cwd ?? (screen.current || screen.root || screen.browsing));
}

export function draftSession(state: AppState, pending: PendingTopic): TopicEditorSession | null {
  for (const s of state.sessions.values()) if (s.pending === pending && !s.topicId) return s;
  return null;
}

export async function deleteTopic(rt: AppRuntime, id: string): Promise<void> {
  rt.state.deletedHere.add(id);
  await post('api/topics/delete', { topic: id }, 0);
}

export function cacheWorkdirScreen(state: AppState, screen: WorkdirScreen, isRoot = false): void {
  state.launchCache.putScreen(screen, isRoot);
}
