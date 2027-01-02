import type { Topic } from '../../topics.js';
import { planStreamTopics, withinBacklog } from '../features/topics/index.js';
import type { TopicInfo } from '../plugins/api.js';
import type { CacheCopy } from '../services/cache.js';
import {
  MAIN_PANEL_ID,
  toTopicInfos,
  topicById,
  type AppRuntime,
  type AppState,
  type TopicEditorSession,
} from './state.js';

/**
 * How long a change to the topics the stream follows in the background is left to settle before
 * it reopens: copies arrive a few at a time after a load, and each reopen is a round trip.
 */
export const STREAM_PLAN_MS = 1000;
/** How long before a topic whose copy was not in the database is looked for there again. */
export const WARM_RETRY_MS = 30_000;

export function createSession(): TopicEditorSession {
  return {
    panelId: '',
    pinned: false,
    editor: null,
    topicId: '',
    data: {},
    els: {},
    synced: false,
    entering: true,
    stale: false,
    transcriptDamaged: false,
    launch: null,
    launchWdSeq: 0,
    launchSetupTopic: '',
    launchSetupSeq: 0,
    seedWorkdir: null,
    pending: null,
    settleOnResume: false,
    enterToken: 0,
    hasMore: false,
    oldestSeq: 0,
    loadingOlder: false,
    olderChanges: null,
    olderError: false,
    autoFillPages: 0,
    resumeHealAttempted: false,
  };
}

export function getOrCreateSession(state: AppState, root: HTMLElement): TopicEditorSession {
  let session = state.sessionByRoot.get(root);
  if (!session) {
    session = createSession();
    state.sessionByRoot.set(root, session);
  }
  return session;
}

export function mainSession(state: AppState): TopicEditorSession | null {
  return state.sessions.get(MAIN_PANEL_ID) ?? null;
}

export function focusedSession(state: AppState): TopicEditorSession | null {
  const focused = state.sessions.get(state.focusedPanelId);
  if (focused) return focused;
  const main = mainSession(state);
  if (main) return main;
  for (const s of state.sessions.values()) return s;
  return null;
}

export function sessionsForTopic(state: AppState, topicId: string): TopicEditorSession[] {
  const out: TopicEditorSession[] = [];
  for (const s of state.sessions.values()) {
    if (s.topicId === topicId) out.push(s);
  }
  return out;
}

export function subscribedTopics(state: AppState): string[] {
  const out: string[] = [];
  const main = mainSession(state);
  if (main?.topicId) out.push(main.topicId);
  for (const s of state.sessions.values()) {
    if (s.topicId && !out.includes(s.topicId)) out.push(s.topicId);
  }
  if (out.length === 0 && state.topic) out.push(state.topic);
  return out;
}

/** The topic the stream falls back to when no pane names one; it is the main pane's to adopt. */
export function fallbackTopic(state: AppState): string {
  for (const s of state.sessions.values()) if (s.topicId) return '';
  return state.topic;
}

/** A topic the stream follows with no pane showing it: its events go to its copy, not to a screen. */
export function isBackgroundTopic(state: AppState, id: string): boolean {
  return (
    Boolean(id) &&
    state.streamSet.includes(id) &&
    sessionsForTopic(state, id).length === 0 &&
    id !== fallbackTopic(state)
  );
}

/** The page's copy of a topic as of this run, with the point it stands at: what the stream carries on. */
export function liveCopyOf(rt: AppRuntime, id: string): CacheCopy | null {
  const c = rt.cacheService.memCopy(id);
  const epoch = rt.state.epoch;
  return c && c.last && epoch && c.epoch === epoch && c.last.startsWith(`${id}.`) ? c : null;
}

/** Whether a topic no pane shows can join the stream: a live copy the daemon's backlog still reaches. */
export function canFollow(rt: AppRuntime, t: Topic): boolean {
  if (rt.state.restarting) return false;
  const c = liveCopyOf(rt, t.id);
  return Boolean(c && withinBacklog(c.last, t.last));
}

/**
 * The topics the stream is opened on, at most `MAX_STREAM_TOPICS`: every pane's, then the ones it
 * follows in the background — running, waiting on a person, recently active — when the page holds
 * a copy of this run to carry on from. Recorded as what the stream carries, and each followed
 * topic's resume point set from its copy, so the stream picks up exactly where the copy stops.
 */
export function streamTopics(rt: AppRuntime): string[] {
  const { state } = rt;
  const plan = planStreamTopics({
    open: subscribedTopics(state),
    topics: state.topics,
    canFollow: (t) => canFollow(rt, t),
    now: Date.now(),
  });
  for (const id of plan.ids) {
    if (sessionsForTopic(state, id).length > 0) continue;
    const c = liveCopyOf(rt, id);
    if (c) rt.streamClient.setLastEventId(c.last, id);
  }
  state.streamSet = plan.ids;
  warmTopics(rt, plan.waiting);
  return plan.ids;
}

/** Read the database's copies of topics the stream would follow into memory, then plan again. */
export function warmTopics(rt: AppRuntime, ids: readonly string[]): void {
  const { state } = rt;
  if (!state.epoch || state.restarting || !rt.cacheService.isDbAvailable()) return;
  const now = Date.now();
  for (const id of ids) {
    const at = state.warmTried.get(id);
    if (at !== undefined && now - at < WARM_RETRY_MS) continue;
    const v = rt.cacheService.getVersion(id);
    if (v && (!v.last || v.epoch !== state.epoch)) continue;
    state.warmTried.set(id, now);
    void rt.cacheService.warm(id).then((c) => {
      if (c && c.epoch === state.epoch) scheduleStreamPlan(rt);
    });
  }
}

export function sameTopics(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((id) => set.has(id));
}

/** Reopen the stream on the topics it should follow now, if they are not the ones it carries. */
export function replanStream(rt: AppRuntime): void {
  const { state } = rt;
  if (state.planTimer !== undefined) {
    clearTimeout(state.planTimer);
    state.planTimer = undefined;
  }
  if (!state.bootstrapped) return;
  if (!rt.streamClient.isOpen()) {
    // Reopening: try again once it is up. A parked stream is planned afresh when it comes back.
    if (!rt.streamClient.isParked() && !rt.workbenchRoot.hidden && document.visibilityState !== 'hidden') {
      scheduleStreamPlan(rt);
    }
    return;
  }
  const next = planStreamTopics({
    open: subscribedTopics(state),
    topics: state.topics,
    canFollow: (t) => canFollow(rt, t),
    now: Date.now(),
  });
  warmTopics(rt, next.waiting);
  if (sameTopics(next.ids, state.streamSet)) return;
  rt.streamClient.retarget(true);
}

export function scheduleStreamPlan(rt: AppRuntime): void {
  if (rt.state.planTimer !== undefined) return;
  rt.state.planTimer = setTimeout(() => {
    rt.state.planTimer = undefined;
    replanStream(rt);
  }, STREAM_PLAN_MS);
}

export function visibleTopicIds(rt: AppRuntime): string[] {
  const out: string[] = [];
  let laidOut = false;
  for (const group of rt.shell.dock.getGroups()) {
    const panelId = group.activePanelId;
    if (!panelId) continue;
    laidOut = true;
    const session = rt.state.sessions.get(panelId);
    if (session?.topicId && !out.includes(session.topicId)) out.push(session.topicId);
  }
  // Before the first panel only: a topic behind a file or a settings tab is not on screen.
  if (!laidOut && rt.state.topic) out.push(rt.state.topic);
  return out;
}

export function setFocusedTopicSession(rt: AppRuntime, panelId: string): void {
  const session = rt.state.sessions.get(panelId);
  if (!session) return;
  const changed = rt.state.focusedPanelId !== panelId || rt.state.topic !== session.topicId;
  rt.state.focusedPanelId = panelId;
  if (session.topicId) rt.state.topic = session.topicId;
  if (!changed) return;
  if (session.topicId) {
    rt.readsService.markTopicFromList(session.topicId, rt.state.topics);
    rt.readsService.reportSeen();
    const active = topicById(rt.state, session.topicId);
    rt.events.emit('topic.active', { id: session.topicId, topic: active as unknown as TopicInfo | undefined });
  }
}

export function markVisibleTopicsRead(rt: AppRuntime): void {
  for (const id of visibleTopicIds(rt)) {
    rt.readsService.markTopicFromList(id, rt.state.topics);
  }
  rt.readsService.reportSeen();
}

/**
 * Which topics are in front of the person decides what the lists and badges say needs them: draw them
 * again. After the caller is done: the dock tells of a change in the middle of a switch, when the
 * topic it goes to is not the active one yet.
 */
export function onScreenSig(rt: AppRuntime): string {
  // A finished job's topic is listed for as long as a panel holds it, in front or behind another tab.
  return `${rt.readsService.onScreen().join()}|${[...rt.state.sessions.values()].map((s) => s.topicId).join()}`;
}

export function syncOnScreen(rt: AppRuntime): void {
  queueMicrotask(() => {
    if (!rt.state.bootstrapped) return;
    const sig = onScreenSig(rt);
    if (sig === rt.state.onScreenSig) return;
    rt.state.onScreenSig = sig;
    rt.events.emit('topic.list', { topics: toTopicInfos(rt.state.topics) });
    rt.registry.refreshActivityBadges();
  });
}

export function ensureTopicEditorOpen(rt: AppRuntime, topicId: string): void {
  const panel = rt.shell.dock.getPanel(MAIN_PANEL_ID);
  const session = mainSession(rt.state);
  const existing = session?.editor ?? null;
  if (panel && existing) {
    if (existing.getTopicId() !== topicId) {
      rt.shell.editors.open('topic', { topicId }, { id: MAIN_PANEL_ID });
    } else if (rt.shell.getMode() !== 'mobile' || rt.shell.dock.getActiveGroupPanel() !== MAIN_PANEL_ID) {
      existing.update?.({ topicId });
      panel.focus();
      rt.shell.dock.setActiveGroup(panel.group);
    } else {
      existing.update?.({ topicId });
    }
    if (rt.shell.getMode() === 'mobile' && document.activeElement === existing.els.input) {
      existing.els.input.blur();
    }
    return;
  }
  rt.shell.editors.open('topic', { topicId }, { id: MAIN_PANEL_ID });
}

export function resetSessionView(session: TopicEditorSession, id: string): void {
  const editor = session.editor;
  session.topicId = id;
  session.data = {};
  session.els = {};
  session.stale = false;
  session.transcriptDamaged = false;
  session.entering = true;
  session.synced = false;
  session.launch = null;
  session.launchSetupTopic = '';
  session.launchSetupSeq = 0;
  session.seedWorkdir = null;
  session.pending = null;
  session.settleOnResume = false;
  session.hasMore = false;
  session.oldestSeq = 0;
  session.loadingOlder = false;
  session.olderChanges = null;
  session.olderError = false;
  session.autoFillPages = 0;
  session.resumeHealAttempted = false;
  if (editor) {
    editor.transcript?.setOlderState({ hasMore: false, loading: false });
    editor.els.log.replaceChildren();
    editor.transcript?.subagents.reset();
    editor.status?.closeModelPop();
    editor.status?.setStatus(null);
    editor.status?.setPending([]);
    editor.status?.setAsks([], true);
  }
}

/** An event of the daemon's run arrived: after a restart, copies of this run can be followed again. */
export function noteStreamEpoch(rt: AppRuntime, epoch: number | undefined): void {
  const { state } = rt;
  if (!epoch) return;
  if (state.epochConfirmed && state.epoch && epoch !== state.epoch) rt.streamClient.checkBuild();
  state.epoch = epoch;
  state.epochConfirmed = true;
  if (state.restarting) {
    state.restarting = false;
    scheduleStreamPlan(rt);
  }
}
