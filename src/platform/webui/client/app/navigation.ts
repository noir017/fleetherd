import type { WebMessage } from '../../protocol.js';
import { countsAsNews } from '../../unread.js';
import type { LaunchChoice, TranscriptMessage, WorkdirScreen } from '../features/topic/transcript/index.js';
import { isRowCurrent } from '../features/topics/index.js';
import type { TopicInfo } from '../plugins/api.js';
import { pageFetch } from '../services/api.js';
import type { CacheCopy } from '../services/cache.js';
import { cacheWorkdirScreen, dropIfUnused, leaveDraft } from './drafts.js';
import {
  ensureTopicEditorOpen,
  liveCopyOf,
  mainSession,
  resetSessionView,
  scheduleStreamPlan,
  sessionsForTopic,
  setFocusedTopicSession,
} from './sessions.js';
import {
  MAIN_PANEL_ID,
  isDraft,
  messageKey,
  topicById,
  type AppRuntime,
  type TopicEditorSession,
} from './state.js';

export const LOCAL_CACHE_WAIT_MS = 300;
export const AUTO_FILL_TOP_BUFFER_PX = 240;
export const MAX_AUTO_FILL_PAGES = 3;

export function currentTopicUrl(topicId: string): string {
  const url = new URL(location.href);
  if (topicId) url.searchParams.set('t', topicId);
  else url.searchParams.delete('t');
  return `${url.pathname}${url.search}${url.hash}`;
}

export function canResumeFromCache(c: CacheCopy | null, epoch: number): c is CacheCopy {
  return Boolean(c && c.msgs.length && c.last && epoch && c.epoch === epoch);
}

export function adoptCachedCopy(
  rt: AppRuntime,
  session: TopicEditorSession,
  id: string,
  c: CacheCopy,
  resume: boolean,
): void {
  const editor = session.editor;
  const composer = editor?.composer;
  if (composer) {
    for (const msg of c.msgs) composer.claim(msg as unknown as WebMessage);
  }
  if (resume) {
    session.stale = c.stale;
    session.hasMore = Boolean(c.hasMore);
    session.oldestSeq = c.oldestSeq || 0;
    session.olderError = false;
  }
  if (!c.msgs.length) return;
  const row = topicById(rt.state, id);
  const current = resume && isRowCurrent(row, c.last, (a, b) => rt.cacheService.isNewer(a, b));
  editor?.transcript?.adopt(c.msgs as unknown as readonly TranscriptMessage[], current);
  if (session.panelId === MAIN_PANEL_ID) rt.usage?.arrivals.seen(id);
  if (resume) syncOlderIndicator(session);
}

export function syncOlderIndicator(session: TopicEditorSession): void {
  session.editor?.transcript?.setOlderState({
    hasMore: session.hasMore && session.oldestSeq > 0,
    loading: session.loadingOlder,
    error: session.olderError,
  });
}

export interface OlderMessagesPage {
  readonly topic: string;
  readonly epoch: number;
  readonly messages: readonly WebMessage[];
  readonly hasMore: boolean;
  readonly oldestSeq?: number;
  readonly totalCount: number;
}

export function placeOlderPage(
  session: TopicEditorSession,
  page: OlderMessagesPage,
  changes: readonly WebMessage[],
  epoch: number,
): void {
  const transcript = session.editor?.transcript;
  session.loadingOlder = false;
  session.hasMore = Boolean(page.hasMore);
  session.oldestSeq = page.oldestSeq ?? 0;
  transcript?.prependOlder(page.messages as unknown as readonly TranscriptMessage[]);
  for (const msg of changes) if (session.data[messageKey(msg, epoch)]) transcript?.upsert(msg);
  syncOlderIndicator(session);
}

export async function loadOlderPage(
  rt: AppRuntime,
  session: TopicEditorSession,
  opts?: { readonly limit?: number },
): Promise<boolean> {
  const topicId = session.topicId;
  if (!topicId || !session.hasMore || session.loadingOlder || session.oldestSeq <= 0) return false;
  const token = session.enterToken;
  const before = session.oldestSeq;
  const limit = opts?.limit ?? 50;
  session.loadingOlder = true;
  const changes: WebMessage[] = [];
  session.olderChanges = changes;
  session.olderError = false;
  syncOlderIndicator(session);
  try {
    const res = await pageFetch(
      `api/messages?t=${encodeURIComponent(topicId)}&before=${encodeURIComponent(String(before))}&limit=${limit}`,
      { credentials: 'same-origin', cache: 'no-store' },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const page = (await res.json()) as OlderMessagesPage;
    if (token !== session.enterToken || topicId !== session.topicId) return false;
    placeOlderPage(session, page, changes, rt.state.epoch);
    session.editor?.status?.refreshAskBar();
    rt.cacheService.scheduleSave(topicId);
    return true;
  } catch {
    if (token !== session.enterToken || topicId !== session.topicId) return false;
    session.loadingOlder = false;
    session.olderError = true;
    syncOlderIndicator(session);
    return false;
  } finally {
    if (session.olderChanges === changes) session.olderChanges = null;
  }
}

export function maybeFillShortViewport(rt: AppRuntime, session: TopicEditorSession): void {
  const log = session.editor?.els.log;
  if (!log || log.clientHeight <= 0) return;
  if (!session.hasMore || session.oldestSeq <= 0 || session.loadingOlder || session.olderError) return;
  if (session.autoFillPages >= MAX_AUTO_FILL_PAGES) return;
  if (log.scrollHeight > log.clientHeight + AUTO_FILL_TOP_BUFFER_PX) return;
  const token = session.enterToken;
  const topicId = session.topicId;
  session.autoFillPages += 1;
  void loadOlderPage(rt, session).then((ok) => {
    if (!ok || token !== session.enterToken || topicId !== session.topicId) return;
    maybeFillShortViewport(rt, session);
  });
}

export async function jumpToMessage(rt: AppRuntime, session: TopicEditorSession, msgId: string): Promise<boolean> {
  if (!msgId || !session.editor?.transcript) return false;
  if (session.editor.transcript.scrollToMessage(msgId)) return true;
  const topicId = session.topicId;
  const token = session.enterToken;
  while (session.hasMore && session.oldestSeq > 0 && topicId === session.topicId && token === session.enterToken) {
    const ok = await loadOlderPage(rt, session, { limit: 100 });
    if (!ok) return false;
    if (session.editor?.transcript?.scrollToMessage(msgId)) return true;
  }
  return Boolean(session.editor?.transcript?.scrollToMessage(msgId));
}

export function consumePendingJump(rt: AppRuntime, session: TopicEditorSession): void {
  const target = rt.state.pendingJumpMsgId;
  if (!target || session.panelId !== MAIN_PANEL_ID) return;
  rt.state.pendingJumpMsgId = '';
  void jumpToMessage(rt, session, target);
}

export function applyCachedTopicEntry(
  rt: AppRuntime,
  session: TopicEditorSession,
  id: string,
  c: CacheCopy | null,
): boolean {
  const resume = canResumeFromCache(c, rt.state.epoch);
  if (c) adoptCachedCopy(rt, session, id, c, resume);
  if (id) session.editor?.composer?.showUnsent(id);
  if (resume && c) {
    rt.streamClient.setLastEventId(c.last, id);
    session.settleOnResume = true;
  } else if (id) {
    rt.streamClient.clearLastEventId(id);
  }
  return resume;
}

/**
 * Enter a topic the stream already follows in the background, without touching the stream: its
 * copy is everything the stream has delivered for it, so the pane is painted from that and resumed
 * here, as a `resumed` from the daemon would. False when the copy is not exactly where the stream
 * stands, is empty, or another pane already shows the topic (then the copy is not the one kept current).
 */
export function enterFollowed(rt: AppRuntime, session: TopicEditorSession, id: string): boolean {
  const { state } = rt;
  // The stream need not be open this instant: reopening, it resumes the topic from the same point.
  if (!id || state.restarting || !state.streamSet.includes(id)) return false;
  if (sessionsForTopic(state, id).some((s) => s !== session)) return false;
  const c = liveCopyOf(rt, id);
  // An empty room's choice of agents comes only with a sync (`canResumeFromCache`).
  if (!canResumeFromCache(c, state.epoch) || rt.streamClient.getLastEventId(id) !== c.last) return false;
  applyCachedTopicEntry(rt, session, id, c);
  const editor = session.editor;
  editor?.status?.setStatus(state.topicStatus.get(id));
  editor?.status?.setPending(state.topicPending.get(id) || []);
  finishSessionResume(rt, session);
  editor?.status?.setAsks(state.topicAsks.get(id) || [], true);
  scheduleStreamPlan(rt);
  return true;
}

export function enterSession(
  rt: AppRuntime,
  session: TopicEditorSession,
  id: string,
  opts?: { readonly skipCache?: boolean },
): void {
  const mine = ++session.enterToken;
  if (!opts?.skipCache && enterFollowed(rt, session, id)) return;
  let used = false;
  const multi = rt.state.sessions.size > 1;
  const v = id ? rt.cacheService.getVersion(id) : undefined;
  if (!multi) rt.streamClient.close();
  const here = (): boolean =>
    mine === session.enterToken &&
    id === session.topicId &&
    rt.state.sessions.get(session.panelId) === session;

  const go = (c: CacheCopy | null): void => {
    if (used) return;
    used = true;
    if (!here()) return;
    const resume = applyCachedTopicEntry(rt, session, id, c);
    if (multi) {
      rt.streamClient.connect(true, true);
    } else {
      rt.streamClient.connect(resume);
    }
  };

  if (opts?.skipCache || !id) {
    go(null);
    return;
  }
  const m = rt.cacheService.memCopy(id);
  if (m) {
    go(m);
    return;
  }
  void rt.cacheService.get(id).then((c) => {
    if (!used) {
      go(c);
      return;
    }
    if (c && c.msgs.length && here()) {
      session.editor?.transcript?.adopt(c.msgs as unknown as readonly TranscriptMessage[]);
    }
  });
  const epoch = rt.state.epoch;
  if (epoch && rt.cacheService.isDbAvailable() && (!v || (v.last && v.epoch === epoch))) {
    setTimeout(() => go(null), LOCAL_CACHE_WAIT_MS);
  } else {
    go(null);
  }
}

export interface SwitchTopicOptions {
  readonly fresh?: boolean;
  readonly alreadyLeft?: boolean;
  readonly launch?: LaunchChoice;
  readonly workdir?: WorkdirScreen;
  readonly push?: boolean;
  readonly fromHistory?: boolean;
}

export function leaveSessionTopic(rt: AppRuntime, session: TopicEditorSession | null, topicId: string): void {
  rt.cacheService.leave(topicId);
  session?.editor?.transcript?.scroll.saveView(topicId, session.entering);
  session?.editor?.transcript?.forms.leave();
  session?.editor?.composer?.stashDraft(topicId);
  if (session) dropIfUnused(rt, session, topicId);
}

export function mountSeededLaunch(rt: AppRuntime, session: TopicEditorSession, opts: SwitchTopicOptions): void {
  if (!opts.launch) {
    session.editor?.transcript?.banners.showSkeleton();
    return;
  }
  session.launch = opts.launch;
  if (opts.workdir) {
    cacheWorkdirScreen(rt.state, opts.workdir);
    session.seedWorkdir = opts.workdir;
  }
  session.editor?.transcript?.banners.syncLaunch(true);
}

export function closeMobileSidebar(rt: AppRuntime): void {
  rt.shell.closeMobileDrawers();
}

/** What the editor keeps of the topic it leaves — or, leaving a draft, of what was typed there. */
export function leaveForSwitch(rt: AppRuntime, session: TopicEditorSession | null, prev: string, id: string): void {
  if (prev && prev !== id) leaveSessionTopic(rt, session, prev);
  else if (isDraft(session)) leaveDraft(rt, session);
}

export function findPinnedTopicPanel(rt: AppRuntime, id: string) {
  for (const session of sessionsForTopic(rt.state, id)) {
    if (session.panelId === MAIN_PANEL_ID) continue;
    const panel = rt.shell.dock.getPanel(session.panelId);
    if (panel) return { session, panel };
  }
  return null;
}

export function recordTopicHistory(rt: AppRuntime, id: string, prev: string, opts?: SwitchTopicOptions): void {
  if (opts?.fromHistory) return;
  if (opts?.push) rt.topicHistory?.pushTopic(id, prev);
  else rt.topicHistory?.replace(id);
}

export function switchTopic(rt: AppRuntime, id: string, opts?: SwitchTopicOptions): void {
  if (!id) return;
  const pinned = !opts?.fresh ? findPinnedTopicPanel(rt, id) : null;
  if (pinned) {
    pinned.panel.focus();
    rt.shell.dock.setActiveGroup(pinned.panel.group);
    setFocusedTopicSession(rt, pinned.session.panelId);
    closeMobileSidebar(rt);
    return;
  }
  const session = mainSession(rt.state);
  const prev = session ? session.topicId : rt.state.topic;
  if (prev !== id) rt.usage?.arrivals.begin(id);
  if (!opts?.alreadyLeft) leaveForSwitch(rt, session, prev, id);
  rt.state.topic = id;
  rt.state.focusedPanelId = MAIN_PANEL_ID;
  if (prev !== id) {
    if (session) resetSessionView(session, id);
    recordTopicHistory(rt, id, prev, opts);
    ensureTopicEditorOpen(rt, id);
    const activeMain = mainSession(rt.state);
    rt.readsService.markTopicFromList(id, rt.state.topics);
    rt.readsService.reportSeen();
    const active = topicById(rt.state, id);
    rt.events.emit('topic.active', { id, topic: active as unknown as TopicInfo | undefined });
    if (activeMain) {
      mountSeededLaunch(rt, activeMain, opts ?? {});
      enterSession(rt, activeMain, id, opts?.fresh ? { skipCache: true } : undefined);
    }
  } else {
    ensureTopicEditorOpen(rt, id);
    rt.readsService.reportSeen();
    const active = topicById(rt.state, id);
    rt.events.emit('topic.active', { id, topic: active as unknown as TopicInfo | undefined });
  }
  closeMobileSidebar(rt);
}

export function countLoadedMessages(session: TopicEditorSession): number {
  let count = 0;
  for (const k of Object.keys(session.els)) {
    const m = session.data[k];
    if (m && !m._local && countsAsNews(m)) count += 1;
  }
  return count;
}

export function finishSessionResume(rt: AppRuntime, session: TopicEditorSession, visibleCount?: number): void {
  if (session.synced) return;
  // Self-heal cached transcripts whose paging cursor was lost (e.g. written before sw.ts kept hasMore/oldestSeq).
  if (
    !(session.hasMore && session.oldestSeq > 0) &&
    !session.resumeHealAttempted &&
    typeof visibleCount === 'number' &&
    visibleCount > countLoadedMessages(session)
  ) {
    session.resumeHealAttempted = true;
    rt.streamClient.clearLastEventId(session.topicId);
    rt.streamClient.connect(rt.state.sessions.size > 1, true);
    return;
  }
  const editor = session.editor;
  session.synced = true;
  session.entering = false;
  session.autoFillPages = 0;
  const settle = session.settleOnResume;
  session.settleOnResume = false;
  if (editor) {
    const { transcript, composer, status } = editor;
    if (settle && composer) composer.settleUnsure();
    if (transcript) {
      transcript.repaintHistory();
      transcript.banners.clearSyncing();
      transcript.banners.placeDivider();
      transcript.banners.syncEmptyNote();
      transcript.banners.paintMachineNote();
      if (transcript.btw.isOpen()) transcript.btw.render(false);
      transcript.scroll.clearView();
    }
    // Re-evaluate status now that session.synced is true: `status` events arrive before `resumed`.
    if (status) {
      status.paintStatus();
      status.paintPending();
    }
    editor.els.noteEl.textContent = '';
    editor.refreshHeader();
  }
  syncOlderIndicator(session);
  rt.cacheService.scheduleSave(session.topicId);
  consumePendingJump(rt, session);
  maybeFillShortViewport(rt, session);
  if (session.panelId === MAIN_PANEL_ID) rt.usage?.arrivals.current(session.topicId);
}
