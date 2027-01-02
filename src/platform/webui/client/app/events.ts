import type { BackgroundTasksView } from '../../../../types.js';
import type { WebEvent } from '../../protocol.js';
import { countsAsNews } from '../../unread.js';
import type { ComposerAttachment } from '../features/topic/composer/types.js';
import type { LaunchChoice, TranscriptMessage } from '../features/topic/transcript/index.js';
import { isBeforeLoaded, type TopicSnapshotPayload } from '../features/topics/index.js';
import type { TopicInfo } from '../plugins/api.js';
import type { CacheCopy, CacheMessage } from '../services/cache.js';
import { applyTopicRows, type StreamEventPayload } from '../services/stream.js';
import { maybeRefreshLaunch } from './launch.js';
import {
  consumePendingJump,
  countLoadedMessages,
  finishSessionResume,
  maybeFillShortViewport,
  switchTopic,
  syncOlderIndicator,
} from './navigation.js';
import { createTopic, keepReadingGone } from './new-topic.js';
import {
  ensureTopicEditorOpen,
  focusedSession,
  isBackgroundTopic,
  liveCopyOf,
  mainSession,
  noteStreamEpoch,
  scheduleStreamPlan,
  sessionsForTopic,
  visibleTopicIds,
} from './sessions.js';
import {
  MAIN_PANEL_ID,
  isDraft,
  messageKey,
  toTopicInfos,
  topicById,
  type AppRuntime,
  type AppState,
  type TopicEditorSession,
} from './state.js';

function resolveSyncTargets(rt: AppRuntime, topicId: string): { targets: TopicEditorSession[]; named: boolean } {
  const { state } = rt;
  const matched = sessionsForTopic(state, topicId);
  if (matched.length > 0) return { targets: matched, named: false };
  const main = mainSession(state);
  // A draft is no topic's editor: a sync for the topic left behind is not adopted into it.
  if (isDraft(main)) return { targets: [], named: false };
  if (main && !main.topicId) {
    main.topicId = topicId;
    if (!state.topic) state.topic = topicId;
    ensureTopicEditorOpen(rt, topicId);
    rt.topicHistory?.replace(topicId);
    return { targets: [main], named: true };
  }
  if (!state.topic) {
    state.topic = topicId;
    ensureTopicEditorOpen(rt, topicId);
    rt.topicHistory?.replace(topicId);
    const created = mainSession(state);
    return { targets: created ? [created] : [], named: true };
  }
  return { targets: [], named: false };
}

function windowOverlapsSession(
  session: TopicEditorSession,
  ev: Extract<WebEvent, { t: 'sync' }>,
  epoch: number,
): boolean {
  for (let i = 0; i < ev.messages.length; i++) {
    const m = ev.messages[i];
    if (!m || !m.id || m.settings || m.wasSettings) continue;
    if (session.els[`${m.g || epoch}:${m.id}`]) return true;
  }
  return false;
}

function syncSessionFromEvent(
  rt: AppRuntime,
  session: TopicEditorSession,
  ev: Extract<WebEvent, { t: 'sync' }>,
  named: boolean,
  overlaps: boolean,
): void {
  const scroll = session.editor?.transcript?.scroll;
  const arriving = scroll ? scroll.isArriving(session.entering) : false;
  const stick = scroll ? scroll.atBottom() : false;
  session.entering = false;
  session.settleOnResume = false;
  session.synced = true;
  session.stale = Boolean(ev.stale);
  session.transcriptDamaged = Boolean(ev.transcriptDamaged);
  if (ev.agents) rt.state.launchCache.takeAgents(ev.agents);
  session.launch = mergeSyncLaunch(session, ev);
  applySyncToSession(rt, session, ev, named, arriving, stick, overlaps);
  if (named) adoptCachedTopicMessages(rt, session, ev.topic);
  if (session.panelId === MAIN_PANEL_ID) rt.usage?.arrivals.current(session.topicId);
}

function mergeSyncLaunch(session: TopicEditorSession, ev: Extract<WebEvent, { t: 'sync' }>): LaunchChoice | null {
  if (ev.agents && session.launch && session.launchSetupTopic === ev.topic && session.launchSetupSeq > 0) {
    return {
      ...ev.agents,
      current: session.launch.current,
      ...(session.launch.agentChosen ? { agentChosen: true } : {}),
      ...(session.launch.cwdChosen ? { cwdChosen: true } : {}),
    };
  }
  return ev.agents || null;
}

function applySyncGlobals(
  rt: AppRuntime,
  ev: Extract<WebEvent, { t: 'sync' }>,
): { epochChanged: boolean; hasGlobals: boolean } {
  const { state } = rt;
  const prevEpoch = state.epoch;
  if (state.epochConfirmed && state.epoch && ev.epoch && ev.epoch !== state.epoch) rt.streamClient.checkBuild();
  state.epoch = ev.epoch || 0;
  state.epochConfirmed = state.epoch !== 0;
  const hasGlobals = ev.topics !== undefined;
  if (hasGlobals) {
    state.topics = ev.topics || [];
    state.offline = ev.offline || [];
    seedInitialTopicReads(rt);
  }
  if (ev.commands !== undefined) state.commands = ev.commands;
  if (ev.tv !== undefined) rt.streamClient.setTopicsVersion(ev.tv);
  return { epochChanged: Boolean(prevEpoch && state.epoch && prevEpoch !== state.epoch), hasGlobals };
}

function seedInitialTopicReads(rt: AppRuntime): void {
  if (rt.state.topicsSynced) return;
  rt.state.topicsSynced = true;
  rt.readsService.syncTopics(rt.state.topics);
}

function handleSyncEvent(rt: AppRuntime, ev: Extract<WebEvent, { t: 'sync' }>): void {
  const was = rt.state.topics;
  adoptSync(rt, ev);
  if (ev.topics !== undefined) keepReadingGone(rt, was);
}

function adoptSync(rt: AppRuntime, ev: Extract<WebEvent, { t: 'sync' }>): void {
  const { state } = rt;
  // A sync is the first sure sign the page is signed in: the snapshot can be asked for from here.
  maybeRefreshLaunch(rt);
  const { targets, named } = resolveSyncTargets(rt, ev.topic);
  if (targets.length === 0) {
    // Nobody shows that topic (a draft is open), but the list it carries is everyone's.
    if (applySyncGlobals(rt, ev).hasGlobals) rt.events.emit('topic.list', { topics: toTopicInfos(state.topics) });
    return;
  }

  const { epochChanged, hasGlobals } = applySyncGlobals(rt, ev);
  setTopicBgTasks(rt, ev.topic, ev.bgtasks);
  state.topicStatus.set(ev.topic, ev.status);
  state.topicPending.set(ev.topic, ev.pending || []);
  state.topicAsks.set(ev.topic, ev.asks || []);
  for (const session of targets) {
    const overlaps = !epochChanged && windowOverlapsSession(session, ev, state.epoch);
    session.autoFillPages = 0;
    updateSessionPagingFromSync(session, ev, epochChanged, overlaps);
    syncSessionFromEvent(rt, session, ev, named, overlaps);
    consumePendingJump(rt, session);
    maybeFillShortViewport(rt, session);
  }

  if (visibleTopicIds(rt).includes(ev.topic)) {
    const count = ev.totalCount ?? topicById(state, ev.topic)?.msgCount ?? ev.messages.length;
    rt.readsService.setCount(ev.topic, count);
  }
  const activeId = focusedSession(state)?.topicId || ev.topic;
  state.topic = activeId;
  if (ev.epoch) state.restarting = false;
  scheduleStreamPlan(rt);
  if (hasGlobals) rt.events.emit('topic.list', { topics: toTopicInfos(state.topics) });
  rt.events.emit('topic.active', { id: activeId, topic: topicById(state, activeId) as unknown as TopicInfo | undefined });
  rt.readsService.reportSeen();
  rt.registry.refreshActivityBadges();
}

function updateSessionPagingFromSync(
  session: TopicEditorSession,
  ev: Extract<WebEvent, { t: 'sync' }>,
  epochChanged: boolean,
  overlaps: boolean,
): void {
  const incomingHasMore = Boolean(ev.hasMore);
  const incomingOldest = ev.oldestSeq || 0;
  if (epochChanged || !incomingHasMore || !overlaps || session.oldestSeq <= 0) {
    session.hasMore = incomingHasMore;
    session.oldestSeq = incomingOldest;
  } else if (incomingOldest > 0 && incomingOldest < session.oldestSeq) {
    session.oldestSeq = incomingOldest;
  }
  session.loadingOlder = false;
  session.olderError = false;
}

function syncComposerAfterReconcile(
  composer: NonNullable<TopicEditorSession['editor']>['composer'],
  ev: Extract<WebEvent, { t: 'sync' }>,
): void {
  if (!composer) return;
  if (ev.recentNonces) {
    for (const nonce of ev.recentNonces) composer.retireLocalNonce(nonce);
  }
  composer.settleUnsure();
  if (ev.commands !== undefined) composer.setCommands(ev.commands);
}

function applySyncToSession(
  rt: AppRuntime,
  session: TopicEditorSession,
  ev: Extract<WebEvent, { t: 'sync' }>,
  named: boolean,
  arriving: boolean,
  stick: boolean,
  overlaps: boolean,
): void {
  const editor = session.editor;
  if (!editor) return;
  const { transcript, composer, status } = editor;
  if (named && composer) composer.loadDraftIfEmpty(session.topicId);
  if (transcript) {
    if (ev.topics !== undefined) transcript.takeMachines(ev.offline || []);
    transcript.repaintHistory();
  }
  if (composer) composer.showUnsent(session.topicId);
  const partial = Boolean(ev.hasMore) && overlaps;
  const dropDisconnected = Boolean(ev.hasMore) && !overlaps;
  if (transcript) transcript.reconcile(ev.messages, { partial, dropDisconnected, rewindAbove: ev.rewindAbove === true });
  syncComposerAfterReconcile(composer, ev);
  if (transcript) {
    syncOlderIndicator(session);
    transcript.banners.placeDivider();
    transcript.banners.syncEmptyNote();
    if (transcript.btw.isOpen()) transcript.btw.render(false);
  }
  rt.cacheService.scheduleSave(session.topicId);
  editor.els.noteEl.textContent = '';
  if (transcript) {
    if (arriving) transcript.scroll.land(session.els);
    else if (stick) transcript.scroll.toBottom();
    transcript.scroll.clearView();
  }
  if (status) {
    status.setStatus(ev.status);
    status.setPending(ev.pending);
    status.setAsks(ev.asks, arriving);
  }
  editor.refreshHeader();
}

function adoptCachedTopicMessages(rt: AppRuntime, session: TopicEditorSession, topicId: string): void {
  const token = session.enterToken;
  void rt.cacheService.get(topicId).then((c) => {
    if (
      c &&
      c.msgs.length &&
      topicId === session.topicId &&
      rt.state.sessions.get(session.panelId) === session &&
      token === session.enterToken &&
      !(session.panelId === MAIN_PANEL_ID && rt.state.creatingTopic)
    ) {
      session.editor?.transcript?.adopt(c.msgs as unknown as readonly TranscriptMessage[]);
    }
  });
}

/** A topic's background tasks changed: keep them, and repaint the bar of every pane showing it. */
function setTopicBgTasks(rt: AppRuntime, topicId: string, view: BackgroundTasksView | undefined): void {
  const { state } = rt;
  state.bgTasks.set(topicId, view ?? { tasks: [], settled: [] });
  for (const s of sessionsForTopic(state, topicId)) s.editor?.transcript?.tasksChanged();
}

function eventTargetTopic(state: AppState, evTopic?: string): string {
  return evTopic || mainSession(state)?.topicId || state.topic;
}

/** Put a message on a pane; false for a change to one the pane has not loaded, which is left to paging. */
function takeMessage(session: TopicEditorSession, ev: Extract<WebEvent, { t: 'msg' }>, epoch: number): boolean {
  const { msg, seq } = ev;
  if (!session.data[messageKey(msg, epoch)] && isBeforeLoaded(seq, session.oldestSeq)) {
    session.olderChanges?.push(msg);
    return false;
  }
  const editor = session.editor;
  editor?.composer?.claim(msg);
  editor?.transcript?.upsert(msg);
  editor?.transcript?.btw.onArrived(msg);
  editor?.status?.onMessageArrived();
  return true;
}

function handleMessageEvent(rt: AppRuntime, ev: Extract<WebEvent, { t: 'msg' }>): void {
  const { state } = rt;
  const { msg } = ev;
  const targetTopic = eventTargetTopic(state, ev.topic);
  const all = sessionsForTopic(state, targetTopic);
  if (all.length > 0 && state.settingsBridge?.handleMessage(msg)) return;
  // Only room.post() (and a new-in-gap mergeReplay) omits seq; emitChange() carries the message's seq.
  const key = messageKey(msg, state.epoch);
  const isNew = ev.seq === undefined && !all.some((s) => Boolean(s.data[key]));
  const taken = all.filter((s) => takeMessage(s, ev, state.epoch));
  if (all.length > 0 && taken.length === 0) return;
  for (const s of taken) s.editor?.status?.refreshAskBar();
  rt.cacheService.scheduleSave(targetTopic);
  if (isNew && countsAsNews(msg)) {
    if (visibleTopicIds(rt).includes(targetTopic)) rt.readsService.increment(targetTopic);
    const cur = topicById(state, targetTopic);
    if (cur) cur.msgCount = (cur.msgCount || 0) + 1;
  }
  rt.events.emit('topic.message', { topicId: targetTopic, message: msg });
  rt.events.emit('topic.list', { topics: toTopicInfos(state.topics) });
  rt.registry.refreshActivityBadges();
}

function handleTopicsEvent(
  rt: AppRuntime,
  ev: Extract<WebEvent, { t: 'topics' | 'topic-rows' }>,
): void {
  const { state } = rt;
  const was = state.topics;
  state.topics = ev.t === 'topics' ? ev.topics || [] : applyTopicRows(state.topics, ev);
  if (ev.t === 'topics') seedInitialTopicReads(rt);
  rt.streamClient.setTopicsVersion(ev.tv || 0);
  rt.events.emit('topic.list', { topics: toTopicInfos(state.topics) });
  rt.readsService.reportSeen();
  const known = new Set(state.topics.map((t) => t.id));
  for (const map of [state.topicStatus, state.topicPending, state.topicAsks, state.warmTried]) {
    for (const id of map.keys()) if (!known.has(id)) map.delete(id);
  }
  keepReadingGone(rt, was);
  for (const session of [...state.sessions.values()]) {
    if (session.pinned && session.topicId && !known.has(session.topicId)) {
      rt.shell.dock.removePanel(session.panelId);
    }
  }
  recoverMissingMainTopic(rt, known);
  rt.registry.refreshActivityBadges();
  for (const session of state.sessions.values()) session.editor?.refreshHeader();
  scheduleStreamPlan(rt);
}

function recoverMissingMainTopic(rt: AppRuntime, known: ReadonlySet<string>): void {
  const { state } = rt;
  const main = mainSession(state);
  if (!main?.topicId || known.has(main.topicId)) return;
  const first = state.topics.find((t) => sessionsForTopic(state, t.id).length === 0) ?? state.topics[0];
  if (!first) {
    void createTopic(rt);
    return;
  }
  if (sessionsForTopic(state, first.id).length > 0) rt.shell.dock.removePanel(MAIN_PANEL_ID);
  switchTopic(rt, first.id);
}

function handleReactEvent(rt: AppRuntime, ev: Extract<WebEvent, { t: 'react' }>): void {
  const targetTopic = eventTargetTopic(rt.state, ev.topic);
  const rk = `${rt.state.epoch}:${ev.id}`;
  let updated = false;
  for (const session of sessionsForTopic(rt.state, targetTopic)) {
    const m = session.data[rk];
    if (!m) continue;
    const kept = (m.reactions || []).filter((e) => e !== ev.emoji);
    m.reactions = ev.on ? kept.concat([ev.emoji]) : kept;
    session.editor?.transcript?.paint(rk);
    updated = true;
  }
  if (updated) rt.cacheService.scheduleSave(targetTopic);
}

function handleTypingEvent(rt: AppRuntime, on: boolean, evTopic?: string): void {
  const targetTopic = eventTargetTopic(rt.state, evTopic);
  const cur = topicById(rt.state, targetTopic);
  if (cur) cur.running = on;
  rt.events.emit('topic.list', { topics: toTopicInfos(rt.state.topics) });
  for (const session of sessionsForTopic(rt.state, targetTopic)) {
    const editor = session.editor;
    if (!on) editor?.transcript?.codeBlocks.sweep();
    editor?.refreshHeader();
  }
  if (!on) rt.events.emit('topic.turnEnd', { topicId: targetTopic });
}

function handleResumedEvent(rt: AppRuntime, ev: Extract<WebEvent, { t: 'resumed' }>): void {
  const { state } = rt;
  noteStreamEpoch(rt, ev.epoch);
  const targetTopic = eventTargetTopic(state, ev.topic);
  for (const session of sessionsForTopic(rt.state, targetTopic)) {
    finishSessionResume(rt, session, ev.visibleCount);
  }
  if (visibleTopicIds(rt).includes(targetTopic)) {
    rt.readsService.markTopicFromList(targetTopic, state.topics);
  }
  const activeId = focusedSession(state)?.topicId || targetTopic;
  if (activeId) {
    state.topic = activeId;
    rt.events.emit('topic.active', { id: activeId, topic: topicById(state, activeId) as unknown as TopicInfo | undefined });
  }
  rt.readsService.reportSeen();
  for (const s of sessionsForTopic(state, targetTopic)) s.editor?.status?.refreshAskBar();
  rt.registry.refreshActivityBadges();
}

function extractComposerAttachments(list: readonly unknown[] | undefined): ComposerAttachment[] {
  if (!Array.isArray(list) || list.length === 0) return [];
  const out: ComposerAttachment[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Partial<ComposerAttachment>;
    if (
      typeof rec.name === 'string' &&
      rec.name &&
      typeof rec.mime === 'string' &&
      typeof rec.data === 'string' &&
      rec.data
    ) {
      out.push({ name: rec.name, mime: rec.mime, data: rec.data });
    }
  }
  return out;
}

function resolveRewoundFromKey(fromKey: string | undefined, epoch: number): string {
  if (typeof fromKey !== 'string' || !fromKey) return '';
  return fromKey.includes(':') ? fromKey : `${epoch}:${fromKey}`;
}

function syncRewoundReadState(
  rt: AppRuntime,
  targetTopic: string,
  refSession: TopicEditorSession,
  dropped: number,
): void {
  const cur = topicById(rt.state, targetTopic);
  const remaining =
    refSession.hasMore && typeof cur?.msgCount === 'number'
      ? Math.max(0, cur.msgCount - dropped)
      : countLoadedMessages(refSession);
  if (cur && typeof cur.msgCount === 'number') {
    cur.msgCount = Math.min(cur.msgCount, remaining);
  }
  if (visibleTopicIds(rt).includes(targetTopic)) {
    rt.readsService.setCount(targetTopic, remaining);
    return;
  }
  const prevRead = rt.readsService.getCount(targetTopic);
  if (prevRead !== undefined && prevRead > remaining) {
    rt.readsService.setCount(targetTopic, remaining);
  }
}

function handleRewoundEvent(rt: AppRuntime, ev: Extract<WebEvent, { t: 'rewound' }>): void {
  const { state } = rt;
  const targetTopic = eventTargetTopic(state, ev.topic);
  if (!targetTopic) return;
  const fromKey = resolveRewoundFromKey(ev.fromKey, state.epoch);
  const sessions = sessionsForTopic(state, targetTopic);
  if (sessions.length === 0) {
    rt.cacheService.forget(targetTopic);
    rt.cacheService.drop(targetTopic);
    return;
  }
  let dropped = 0;
  for (const s of sessions) {
    if (fromKey) {
      const n = s.editor?.transcript?.truncateFrom(fromKey) ?? 0;
      if (n > dropped) dropped = n;
    }
  }
  syncRewoundReadState(rt, targetTopic, sessions[0]!, dropped);
  const focused = focusedSession(state);
  const composerSession = focused && focused.topicId === targetTopic ? focused : sessions[0];
  const files = extractComposerAttachments(ev.attachments);
  composerSession?.editor?.composer?.setRewoundDraft(ev.text ?? '', files);
  rt.cacheService.scheduleSave(targetTopic);
}

export function handleStreamEvent(rt: AppRuntime, raw: StreamEventPayload): void {
  const ev = raw as unknown as WebEvent;
  if (typeof ev.t === 'string' && ev.t.startsWith('plugin:')) {
    rt.events.emit(ev.t as `plugin:${string}:${string}`, (ev as { readonly data?: unknown }).data);
    return;
  }
  const { state } = rt;
  const topic = (ev as { readonly topic?: unknown }).topic;
  if (typeof topic === 'string' && topic && sessionsForTopic(state, topic).length === 0) {
    if (handlePanelessEvent(rt, ev, topic)) return;
  }
  const handlers: Record<WebEvent['t'], () => void> = {
    sync: () => handleSyncEvent(rt, ev as Extract<WebEvent, { t: 'sync' }>),
    msg: () => handleMessageEvent(rt, ev as Extract<WebEvent, { t: 'msg' }>),
    del: () => {
      const e = ev as Extract<WebEvent, { t: 'del' }>;
      const targetTopic = eventTargetTopic(state, e.topic);
      for (const s of sessionsForTopic(state, targetTopic)) {
        s.editor?.transcript?.drop(`${state.epoch}:${e.id}`);
        s.editor?.status?.refreshAskBar();
      }
      rt.cacheService.scheduleSave(targetTopic);
    },
    react: () => handleReactEvent(rt, ev as Extract<WebEvent, { t: 'react' }>),
    typing: () => {
      const e = ev as Extract<WebEvent, { t: 'typing' }>;
      handleTypingEvent(rt, e.on, e.topic);
    },
    commands: () => {
      const cmds = (ev as Extract<WebEvent, { t: 'commands' }>).commands || [];
      state.commands = cmds;
      for (const s of state.sessions.values()) s.editor?.composer?.setCommands(cmds);
    },
    status: () => {
      const e = ev as Extract<WebEvent, { t: 'status' }>;
      const targetTopic = eventTargetTopic(state, e.topic);
      state.topicStatus.set(targetTopic, e.status);
      for (const s of sessionsForTopic(state, targetTopic)) s.editor?.status?.setStatus(e.status);
    },
    pending: () => {
      const e = ev as Extract<WebEvent, { t: 'pending' }>;
      const targetTopic = eventTargetTopic(state, e.topic);
      state.topicPending.set(targetTopic, e.items || []);
      for (const s of sessionsForTopic(state, targetTopic)) s.editor?.status?.setPending(e.items || []);
    },
    asks: () => {
      const e = ev as Extract<WebEvent, { t: 'asks' }>;
      const targetTopic = eventTargetTopic(state, e.topic);
      state.topicAsks.set(targetTopic, e.items || []);
      for (const s of sessionsForTopic(state, targetTopic)) s.editor?.status?.setAsks(e.items || []);
    },
    bgtasks: () => {
      const e = ev as Extract<WebEvent, { t: 'bgtasks' }>;
      setTopicBgTasks(rt, eventTargetTopic(state, e.topic), e.tasks);
    },
    machines: () => {
      const offline = (ev as Extract<WebEvent, { t: 'machines' }>).offline || [];
      state.offline = offline;
      for (const s of state.sessions.values()) s.editor?.transcript?.setMachines(offline);
    },
    launch: () => {
      const agents = (ev as Extract<WebEvent, { t: 'launch' }>).agents;
      if (agents) state.launchCache.takeAgents(agents, true);
      else state.launchCache.clearAgents();
    },
    'gateway-plugins-changed': () => rt.events.emit('gatewayPlugins.changed', undefined),
    'gateway-plugin-entries-changed': () =>
      rt.events.emit('gatewayPlugins.entriesChanged', undefined),
    'gateway-plugin-notifications-changed': () =>
      rt.events.emit('gatewayPlugins.notificationsChanged', undefined),
    'gateway-plugin-view-event': () => {
      const viewEv = ev as Extract<WebEvent, { t: 'gateway-plugin-view-event' }>;
      rt.events.emit('gatewayPlugins.viewEvent', {
        instance: viewEv.instance,
        plugin: viewEv.plugin,
        view: viewEv.view,
        event: viewEv.event,
        ...(viewEv.data !== undefined ? { data: viewEv.data } : {}),
      });
    },
    topics: () => handleTopicsEvent(rt, ev as Extract<WebEvent, { t: 'topics' }>),
    'topic-rows': () => handleTopicsEvent(rt, ev as Extract<WebEvent, { t: 'topic-rows' }>),
    resumed: () => handleResumedEvent(rt, ev as Extract<WebEvent, { t: 'resumed' }>),
    rewound: () => handleRewoundEvent(rt, ev as Extract<WebEvent, { t: 'rewound' }>),
    bye: () => {},
  };
  handlers[ev.t]?.();
}

/** A cached message's key, as the transcript keys it: its run, then its id. */
function cachedKey(m: CacheMessage, epoch: number): string {
  return `${m._g || epoch}:${String(m.id)}`;
}

function upsertCached(
  msgs: readonly CacheMessage[],
  ev: Extract<WebEvent, { t: 'msg' }>,
  epoch: number,
  oldestSeq: number | undefined,
): CacheMessage[] {
  const { msg } = ev;
  const g = typeof msg.g === 'number' && msg.g ? msg.g : epoch;
  const key = messageKey(msg, epoch);
  const at = msgs.findIndex((m) => cachedKey(m, epoch) === key);
  // The /setting page is never a transcript row (`snapshotMsgs`): one that became it leaves the copy.
  if (msg.settings || msg.wasSettings) return at < 0 ? [...msgs] : msgs.filter((_, i) => i !== at);
  const next = { ...(msg as unknown as CacheMessage), _g: g };
  if (at < 0) return isBeforeLoaded(ev.seq, oldestSeq) ? [...msgs] : [...msgs, next];
  const out = [...msgs];
  out[at] = next;
  return out;
}

function reactCached(
  msgs: readonly CacheMessage[],
  ev: Extract<WebEvent, { t: 'react' }>,
  epoch: number,
): CacheMessage[] {
  const key = `${epoch}:${ev.id}`;
  return msgs.map((m) => {
    if (cachedKey(m, epoch) !== key) return m;
    const kept = ((m.reactions as string[] | undefined) || []).filter((e) => e !== ev.emoji);
    return { ...m, reactions: ev.on ? kept.concat([ev.emoji]) : kept };
  });
}

/**
 * Where the event just delivered for a topic stands against its copy: next to it, in it, or past a gap.
 *
 * Next is what the stream delivered right after the copy's point, whatever its number: a replay folds a
 * message's edits into one event (`mergeReplay`), so numbers skip with nothing missed. Read as a gap,
 * a skip reopened the stream for the same replay, for ever.
 */
function followStep(rt: AppRuntime, topic: string, c: CacheCopy): 'next' | 'seen' | 'gap' {
  const [, run, seq] = rt.streamClient.getLastEventId(topic).split('.');
  const [, copyRun, copySeq] = c.last.split('.');
  if (run === undefined || run !== copyRun) return 'gap';
  if (Number(seq) <= Number(copySeq)) return 'seen';
  return rt.streamClient.eventBefore(topic) === c.last ? 'next' : 'gap';
}

/**
 * Apply one numbered event to the copy of a topic the stream follows with no pane. The copy moves
 * only one event at a time: an event past a gap (one dropped while there was no copy to apply it
 * to) would leave the copy claiming a point it never reached, so the stream is reopened from the
 * copy instead and the daemon hands over what it missed.
 */
function followEdit(
  rt: AppRuntime,
  topic: string,
  change: (msgs: readonly CacheMessage[], epoch: number, oldestSeq: number | undefined) => readonly CacheMessage[],
): void {
  const c = liveCopyOf(rt, topic);
  if (!c) {
    scheduleStreamPlan(rt);
    return;
  }
  const step = followStep(rt, topic, c);
  if (step === 'seen') return;
  if (step === 'gap') {
    rt.streamClient.setLastEventId(c.last, topic);
    if (rt.state.streamSet.includes(topic)) rt.streamClient.retarget(true);
    return;
  }
  const msgs = change(c.msgs, c.epoch, c.oldestSeq);
  rt.cacheService.hold(topic, msgs, {
    epoch: c.epoch,
    last: rt.streamClient.getLastEventId(topic),
    stale: c.stale && msgs.length === 0,
    ...(c.hasMore ? { hasMore: true } : {}),
    ...(c.oldestSeq ? { oldestSeq: c.oldestSeq } : {}),
  });
}

/** A whole window of a followed topic (its backlog did not reach the copy): it becomes the copy. */
function followSync(rt: AppRuntime, ev: Extract<WebEvent, { t: 'sync' }>, topic: string): void {
  const { state } = rt;
  const { hasGlobals } = applySyncGlobals(rt, ev);
  if (hasGlobals) rt.events.emit('topic.list', { topics: toTopicInfos(state.topics) });
  state.topicStatus.set(topic, ev.status);
  state.topicPending.set(topic, ev.pending || []);
  state.topicAsks.set(topic, ev.asks || []);
  setTopicBgTasks(rt, topic, ev.bgtasks);
  const last = rt.streamClient.getLastEventId(topic);
  if (!ev.epoch || !last.startsWith(`${topic}.`)) return;
  rt.cacheService.hold(topic, rt.cacheCore.snapshotMsgs(ev as unknown as TopicSnapshotPayload), {
    epoch: ev.epoch,
    last,
    stale: Boolean(ev.stale),
    ...(ev.hasMore ? { hasMore: true } : {}),
    ...(ev.oldestSeq ? { oldestSeq: ev.oldestSeq } : {}),
  });
}

function setRowRunning(rt: AppRuntime, topic: string, on: boolean): void {
  const cur = topicById(rt.state, topic);
  if (!cur || Boolean(cur.running) === on) return;
  cur.running = on;
  rt.events.emit('topic.list', { topics: toTopicInfos(rt.state.topics) });
}

/**
 * An event for a topic no pane shows — one the stream follows in the background, or one whose pane
 * just closed. It goes to the topic's copy and its row, never to a screen: no count of messages
 * bumped per streamed edit, no topic list repainted per edit, no `topic.message` / `topic.turnEnd`
 * for plugins (those stay about topics on screen), and no settings page taken from it. False for a
 * sync the main pane is to adopt (`resolveSyncTargets`).
 */
function handlePanelessEvent(rt: AppRuntime, ev: WebEvent, topic: string): boolean {
  const { state } = rt;
  switch (ev.t) {
    case 'sync':
      if (!isBackgroundTopic(state, topic)) return false;
      followSync(rt, ev, topic);
      return true;
    case 'msg':
      followEdit(rt, topic, (msgs, epoch, oldestSeq) => upsertCached(msgs, ev, epoch, oldestSeq));
      return true;
    case 'del':
      followEdit(rt, topic, (msgs, epoch) => msgs.filter((m) => cachedKey(m, epoch) !== `${epoch}:${ev.id}`));
      return true;
    case 'react':
      followEdit(rt, topic, (msgs, epoch) => reactCached(msgs, ev, epoch));
      return true;
    case 'typing':
      followEdit(rt, topic, (msgs) => msgs);
      setRowRunning(rt, topic, ev.on);
      if (!ev.on) rt.cacheService.flushHeld(topic);
      scheduleStreamPlan(rt);
      return true;
    case 'status':
      state.topicStatus.set(topic, ev.status);
      return true;
    case 'pending':
      state.topicPending.set(topic, ev.items || []);
      return true;
    case 'asks':
      state.topicAsks.set(topic, ev.items || []);
      return true;
    case 'bgtasks':
      setTopicBgTasks(rt, topic, ev.tasks);
      return true;
    case 'resumed':
      noteStreamEpoch(rt, ev.epoch);
      return true;
    case 'rewound':
      rt.cacheService.forget(topic);
      rt.cacheService.drop(topic);
      scheduleStreamPlan(rt);
      return true;
    default:
      return false;
  }
}
