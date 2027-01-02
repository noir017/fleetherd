import type { FilesPanelBookmark } from '../../../workbench.js';
import type { Topic } from '../../topics.js';
import { LOCAL_HOST } from '../features/files/helpers.js';
import type { TopicAgentPlace } from '../features/files/types.js';
import type { HistoryReadResponse } from '../features/history/helpers.js';
import { NEW_TOPIC_DRAFT, NEW_TOPIC_KEY_PREFIX } from '../features/topic/composer/drafts.js';
import type { LaunchChoice, TranscriptDeps, WorkdirScreen } from '../features/topic/transcript/index.js';
import { waitingTopics } from '../features/topics/tree.js';
import { t as tr } from '../i18n/index.js';
import type { TopicInfo } from '../plugins/api.js';
import { post } from '../services/api.js';
import type { OpenEditorRequest } from '../workbench/shell.js';
import {
  cacheWorkdirScreen,
  deleteTopic,
  draftSession,
  dropDraft,
  isUnusedNew,
  leaveDraft,
  listView,
  paintTopicList,
  pendingLaunch,
  pendingWorkdir,
} from './drafts.js';
import { drawDraftLauncher } from './launch.js';
import { closeMobileSidebar, findPinnedTopicPanel, leaveSessionTopic, switchTopic } from './navigation.js';
import { ensureTopicEditorOpen, focusedSession, mainSession, resetSessionView, sessionsForTopic } from './sessions.js';
import {
  MAIN_PANEL_ID,
  isDraft,
  toTopicInfos,
  topicById,
  type AppRuntime,
  type PendingTopic,
  type TopicEditorSession,
} from './state.js';

/** How long an answer of `historyOf` is good for: until the page it was asked for has drawn it. */
export const HISTORY_READ_MS = 10_000;

export interface CreateTopicResponse {
  readonly id?: string;
  readonly topic?: Topic;
  readonly agents?: LaunchChoice;
  readonly workdir?: WorkdirScreen;
  readonly error?: string;
}

export function beginCreateTopicView(rt: AppRuntime, prevTopic: string): void {
  closeMobileSidebar(rt);
  const session = mainSession(rt.state);
  if (session) ++session.enterToken;
  if (!prevTopic) return;
  leaveSessionTopic(rt, session, prevTopic);
  ensureTopicEditorOpen(rt, prevTopic);
  const editor = mainSession(rt.state)?.editor;
  if (!editor) return;
  editor.els.log.replaceChildren();
  editor.transcript?.banners.resetForTopicSwitch();
  editor.transcript?.banners.showSkeleton();
}

export function prependCreatedTopic(rt: AppRuntime, topic: Topic | undefined): void {
  if (listCreatedTopic(rt, topic)) rt.events.emit('topic.list', { topics: toTopicInfos(rt.state.topics) });
}

export function listCreatedTopic(rt: AppRuntime, topic: Topic | undefined): boolean {
  if (!topic || rt.state.topics.some((t) => t.id === topic.id)) return false;
  rt.state.topics = [topic, ...rt.state.topics];
  return true;
}

export function restoreAfterCreateFailure(rt: AppRuntime, prevTopic: string, message?: string): void {
  const session = mainSession(rt.state);
  const current = session ? session.topicId : rt.state.topic;
  if (prevTopic && prevTopic === current) {
    if (session) session.topicId = '';
    rt.state.topic = '';
    switchTopic(rt, prevTopic);
  }
  const editor = mainSession(rt.state)?.editor;
  if (message && editor) {
    editor.els.noteEl.textContent = message;
  }
}

export function applyCreatedTopicDraft(rt: AppRuntime, id: string, draft: string | undefined): void {
  if (!draft) return;
  const editor = mainSession(rt.state)?.editor;
  if (editor?.composer) {
    editor.composer.seedDraft(id, draft);
  } else {
    editor?.insertIntoComposer(draft);
  }
}

export interface CreateTopicSeed {
  readonly text?: string;
  readonly draft?: string;
  readonly agent?: string;
  readonly cwd?: string;
  readonly onError?: (err: string) => void;
}

export function buildCreateTopicBody(seed?: CreateTopicSeed): Record<string, string> {
  const body: Record<string, string> = {};
  if (seed?.agent) body.agent = seed.agent;
  if (seed?.cwd) body.cwd = seed.cwd;
  return body;
}

export function finishCreatedTopic(
  rt: AppRuntime,
  id: string,
  prevTopic: string,
  data: CreateTopicResponse,
  draft: string | undefined,
): void {
  prependCreatedTopic(rt, data.topic);
  switchTopic(rt, id, {
    fresh: true,
    alreadyLeft: Boolean(prevTopic),
    ...(data.agents ? { launch: data.agents } : {}),
    ...(data.workdir ? { workdir: data.workdir } : {}),
  });
  applyCreatedTopicDraft(rt, id, draft);
}

/**
 * Open a new topic at once: the editor shows an empty, untitled topic (a draft) with the launcher
 * drawn from the cache, the list shows its row, and the server is asked for it in the background
 * (`openDraft`) — nothing waits on that answer. False when there is no editor to show it in, and the
 * caller opens one on the server instead.
 */
export function openDraftTopic(rt: AppRuntime): boolean {
  const current = mainSession(rt.state);
  // An empty new topic is already in front: + has nothing to add, but tries again one not opened.
  if (current && isUnusedNew(rt, current)) {
    closeMobileSidebar(rt);
    if (isDraft(current) && !current.pending.opening) void openDraft(rt, current.pending);
    return true;
  }
  const pending: PendingTopic = { key: `${NEW_TOPIC_KEY_PREFIX}${Math.random().toString(36).slice(2, 10)}`, at: Date.now() };
  rt.state.drafts = [pending, ...rt.state.drafts];
  if (!showDraft(rt, pending)) {
    rt.state.drafts = rt.state.drafts.filter((d) => d !== pending);
    return false;
  }
  void openDraft(rt, pending);
  paintTopicList(rt);
  return true;
}

/** A new topic with its agent and folder chosen already, as if picked in its launcher. */
export function openDraftTopicAt(rt: AppRuntime, at: { readonly agent?: string; readonly cwd: string }): void {
  const pending: PendingTopic = {
    key: `${NEW_TOPIC_KEY_PREFIX}${Math.random().toString(36).slice(2, 10)}`,
    at: Date.now(),
    ...(at.agent ? { agent: at.agent } : {}),
    cwd: at.cwd,
  };
  rt.state.drafts = [pending, ...rt.state.drafts];
  if (!showDraft(rt, pending)) {
    rt.state.drafts = rt.state.drafts.filter((d) => d !== pending);
    void createTopic(rt, at);
    return;
  }
  void openDraft(rt, pending);
  paintTopicList(rt);
}

/** The agents a new topic can start with: the default one, the active topic's, then the rest. */
export function topicAgentPlaces(rt: AppRuntime): TopicAgentPlace[] | null {
  const { launchCache: cache, topic } = rt.state;
  const agents = cache.agents();
  if (!agents) return null;
  const ids = [agents.current, topicById(rt.state, topic)?.agent?.id, ...agents.groups.flatMap((g) => g.agents.map((a) => a.id))];
  const out: TopicAgentPlace[] = [];
  for (const id of new Set(ids)) {
    const root = id ? cache.screen(id) : undefined;
    if (id && root?.root) out.push({ id, host: root.host ?? LOCAL_HOST, root: root.root });
  }
  return out;
}

/** A bookmark picked outside the file window: the window comes up there, and a file opens as well. */
export function openBookmark(rt: AppRuntime, b: FilesPanelBookmark): void {
  const { host, path } = b;
  rt.shell.views.reveal('files');
  void rt.commands.execute('files.revealInTree', { host, path, ...(b.kind === 'file' ? {} : { enter: true }) });
  if (b.kind === 'file') void rt.commands.execute('files.openFile', { host, path });
}

/** Put the draft `pending` in the main editor, leaving whatever it showed. False with no editor. */
export function showDraft(rt: AppRuntime, pending: PendingTopic): boolean {
  const current = mainSession(rt.state);
  closeMobileSidebar(rt);
  if (current) {
    ++current.enterToken;
    if (current.topicId) leaveSessionTopic(rt, current, current.topicId);
    else if (isDraft(current)) leaveDraft(rt, current);
    resetSessionView(current, '');
  }
  ensureTopicEditorOpen(rt, '');
  const session = mainSession(rt.state);
  if (!session?.editor) return false;
  if (session !== current) {
    ++session.enterToken;
    resetSessionView(session, '');
  }
  // The stream stays on the topic left, so the list goes on updating; nothing of it is drawn here.
  session.pending = pending;
  rt.events.emit('topic.active', { id: '', topic: undefined });
  const composer = session.editor.composer;
  if (composer && !composer.hasDraft(pending.key) && composer.hasDraft(NEW_TOPIC_DRAFT)) {
    composer.moveDraft(NEW_TOPIC_DRAFT, pending.key);
  }
  composer?.loadDraft(pending.key);
  drawDraftLauncher(rt, session);
  if (pending.agent) {
    session.editor.status?.onAgentChosen(pending.agent);
    session.editor.status?.peekOptions();
  }
  return true;
}

/** The row's Discard: the draft goes, and a topic opened for it meanwhile with it. */
export function discardDraft(rt: AppRuntime, key: string): void {
  const pending = rt.state.drafts.find((d) => d.key === key);
  if (!pending) return;
  const session = mainSession(rt.state);
  pending.dropped = true;
  if (session?.pending !== pending) {
    dropDraft(rt, pending);
    paintTopicList(rt);
    return;
  }
  const back = topicById(rt.state, rt.state.topic)?.id ?? rt.state.topics[0]?.id;
  if (back) {
    if (findPinnedTopicPanel(rt, back)) {
      dropDraft(rt, pending);
      rt.shell.dock.removePanel(MAIN_PANEL_ID);
    }
    switchTopic(rt, back);
    return;
  }
  dropDraft(rt, pending);
  resetSessionView(session, '');
  openDraftTopic(rt);
}

/** A tap on a draft's row: shown again, and opened again if the last try failed. */
export function openDraftRow(rt: AppRuntime, key: string): void {
  const pending = rt.state.drafts.find((d) => d.key === key);
  if (!pending) return;
  if (mainSession(rt.state)?.pending === pending) {
    closeMobileSidebar(rt);
    return;
  }
  if (!showDraft(rt, pending)) return;
  void openDraft(rt, pending);
  paintTopicList(rt);
}

/** Open a topic where it waits for the person: at its last line, wherever the reading was left. */
export function goToWaiting(rt: AppRuntime, id: string): void {
  if (!topicById(rt.state, id)) return;
  closeMobileSidebar(rt);
  const open = sessionsForTopic(rt.state, id)[0];
  const scroll = () => (open ?? mainSession(rt.state))?.editor?.transcript?.scroll;
  scroll()?.forgetView(id);
  const here = Boolean(open);
  switchTopic(rt, id);
  if (here) scroll()?.toBottom();
}

/** The card under a proposal: what it asks of the page (transcript/decision-card.ts). */
export function buildDecisionDeps(rt: AppRuntime): NonNullable<TranscriptDeps['decision']> {
  return {
    isAnswering: (id) => sessionsForTopic(rt.state, id).some((s) => Boolean(s.editor?.composer?.isAnswering(id))),
    notNow: async (topic, at) => {
      const ok = await post('api/seen', { topic, notNow: at }, 1).then((r) => r.ok, () => false);
      if (!ok) rt.shell.notify(tr('decide.notNowFailed'));
      return ok;
    },
    othersWaiting: (id) => waitingTopics(listView(rt)).filter((t) => t.id !== id).length,
    goNext: (id) => void rt.commands.execute('topics.nextWaiting', id),
  };
}

/**
 * What a topic's history says, kept for a moment: whether there is anything to open is asked first,
 * and the page that then opens takes the same answer.
 */
export function historyOf(rt: AppRuntime, id: string): Promise<HistoryReadResponse> {
  const { historyReads } = rt.state;
  const asked = historyReads.get(id) ?? rt.api.getJson<HistoryReadResponse>(`/api/history/read?topic=${encodeURIComponent(id)}`);
  if (!historyReads.has(id)) {
    historyReads.set(id, asked);
    asked.then(
      () => setTimeout(() => historyReads.delete(id), HISTORY_READ_MS),
      () => historyReads.delete(id),
    );
  }
  return asked;
}

/** The topic, or once it was deleted what was said there, read-only. Nothing when the history has nothing. */
export async function openTalk(
  rt: AppRuntime,
  id: string,
  title?: string,
  opts?: { readonly push?: boolean; readonly notifyUnavailable?: boolean },
): Promise<void> {
  if (topicById(rt.state, id)) return switchTopic(rt, id, opts);
  if (!rt.boot.history) {
    if (opts?.notifyUnavailable) rt.shell.notify(tr('topics.iterHistoryDisabled'));
    return;
  }
  const fromTopic = mainSession(rt.state)?.topicId || rt.state.topic;
  const has = await historyOf(rt, id).then(() => true, (err: unknown) => (err as { status?: unknown } | null)?.status !== 404);
  if (!has) {
    if (opts?.notifyUnavailable) rt.shell.notify(tr('topics.iterHistoryUnavailable'));
    return;
  }
  const panelId = `history:${id}`;
  const alreadyActive = rt.shell.dock.getActiveGroupPanel() === panelId;
  openHistoryOf(rt, id, title);
  if (opts?.push && !alreadyActive) {
    const curTopic = mainSession(rt.state)?.topicId || rt.state.topic || fromTopic;
    rt.topicHistory?.pushHistory(id, curTopic);
  }
}

export function openHistoryOf(rt: AppRuntime, topic: string, title: string | undefined, opts?: OpenEditorRequest): void {
  rt.shell.editors.open('history', { topic, ...(title ? { title } : {}) }, { ...opts, id: `history:${topic}` });
}

/**
 * The gateway deleted a finished job's topic that is open here: whoever reads it goes on reading, now
 * from the history, in the same place. The main pane goes to `up`, behind it.
 */
export function keepReading(rt: AppRuntime, session: TopicEditorSession, topic: Topic, up: string): void {
  const { dock } = rt.shell;
  const { panelId } = session;
  const group = dock.getPanel(panelId)?.group;
  const front = group === undefined ? undefined : dock.getActiveGroupPanel(group);
  const focused = dock.getActiveGroupPanel();
  if (!session.pinned) switchTopic(rt, up);
  openHistoryOf(rt, topic.id, topic.title, {
    keepDrawers: true,
    ...(group === undefined ? {} : { position: { group } }),
  });
  if (session.pinned) dock.removePanel(panelId);
  for (const id of [front, focused]) if (id && id !== panelId) dock.getPanel(id)?.focus();
}

/**
 * After the list changed from `was`: the panes on a finished job's topic that is not in it any more,
 * unless the person deleted it here, or its iteration went with it.
 * With no list before, the page was loaded on a topic already gone, as a phone does with one it
 * dropped meanwhile: nothing here says whose that was, only the history whether there is any.
 */
export function keepReadingGone(rt: AppRuntime, was: readonly Topic[]): void {
  const known = new Set(rt.state.topics.map((t) => t.id));
  const main = mainSession(rt.state);
  if (!was.length && main?.topicId && !known.has(main.topicId)) return readLost(rt, main.topicId);
}

export function readLost(rt: AppRuntime, id: string): void {
  if (!rt.boot.history) return;
  void historyOf(rt, id).then(
    () => {
      const main = mainSession(rt.state);
      const first = rt.state.topics[0];
      if (main?.topicId === id && first) keepReading(rt, main, { id, title: '', lastAt: 0 }, first.id);
      else openHistoryOf(rt, id, undefined);
    },
    () => undefined,
  );
}

/** What the plugin API's `topics.open` and a tap on a row reach: a topic, or a draft's row. */
export function openTopicOrDraft(rt: AppRuntime, id: string): void {
  if (id.startsWith(NEW_TOPIC_KEY_PREFIX)) openDraftRow(rt, id);
  else switchTopic(rt, id);
}

/**
 * Open the draft on the server, with the agent and folder chosen in its launcher; the topic's id,
 * or null when it could not be opened. Asked again while it is opening, the same answer.
 */
export function openDraft(rt: AppRuntime, pending: PendingTopic): Promise<string | null> {
  pending.opening ??= createDraftTopic(rt, pending);
  return pending.opening;
}

export interface DraftChoices {
  readonly agent?: string;
  readonly cwd?: string;
}

export function choiceBody(c: DraftChoices): Record<string, string> {
  return { ...(c.agent ? { agent: c.agent } : {}), ...(c.cwd ? { cwd: c.cwd } : {}) };
}

export async function createDraftTopic(rt: AppRuntime, pending: PendingTopic): Promise<string | null> {
  const sent: DraftChoices = { agent: pending.agent, cwd: pending.cwd };
  if (pending.failed) {
    pending.failed = false;
    paintTopicList(rt);
  }
  let failure: string;
  try {
    const res = await post('api/topics', choiceBody(sent), 0);
    const { id, data } = await readCreateTopic(res);
    if (id) {
      await settleDraftTopic(rt, pending, id, data, sent);
      return id;
    }
    failure = data.error || tr('common.networkError');
  } catch {
    failure = tr('common.networkError');
  }
  pending.opening = undefined;
  if (pending.dropped) return null;
  pending.failed = true;
  const shown = draftSession(rt.state, pending);
  if (shown?.editor) shown.editor.els.noteEl.textContent = tr('topic.createFailed', { err: failure });
  paintTopicList(rt);
  return null;
}

/** The draft has its id: given its late choices, then shown as the topic — or kept, or deleted. */
export async function settleDraftTopic(
  rt: AppRuntime,
  pending: PendingTopic,
  id: string,
  data: CreateTopicResponse,
  sent: DraftChoices,
): Promise<void> {
  if (data.agents) rt.state.launchCache.takeAgents(data.agents);
  if (!pending.dropped) await applyLateChoices(rt, pending, id, sent);
  rt.state.drafts = rt.state.drafts.filter((d) => d !== pending);
  if (pending.dropped) {
    void deleteTopic(rt, id).catch(() => undefined);
    paintTopicList(rt);
    return;
  }
  rt.state.freshTopics.add(id);
  // Listed, adopted, then painted once: the draft's row becomes the topic's in a single paint.
  listCreatedTopic(rt, data.topic);
  const session = draftSession(rt.state, pending);
  if (session) adoptDraftTopic(rt, session, id, data, pending);
  else mainSession(rt.state)?.editor?.composer?.moveDraft(pending.key, id);
  paintTopicList(rt);
}

/**
 * What was chosen while the topic was being opened goes to it before it is shown or sent to; a
 * refusal leaves the topic as the server has it, and says why.
 */
export async function applyLateChoices(rt: AppRuntime, pending: PendingTopic, id: string, sent: DraftChoices): Promise<void> {
  let applied = sent;
  while (!pending.dropped && (pending.agent !== applied.agent || pending.cwd !== applied.cwd)) {
    const want: DraftChoices = { agent: pending.agent, cwd: pending.cwd };
    const refusal = await post('api/topics/setup', { topic: id, ...choiceBody(want) }, 1)
      .then((r) =>
        r
          .json()
          .catch(() => ({}))
          .then((j: { ok?: boolean; error?: string }) => (r.ok && j.ok ? '' : j.error || tr('common.networkError'))),
      )
      .catch(() => tr('common.networkError'));
    if (refusal) {
      pending.agent = applied.agent;
      pending.cwd = applied.cwd;
      const shown = draftSession(rt.state, pending);
      if (shown?.editor) shown.editor.els.noteEl.textContent = refusal;
      return;
    }
    applied = want;
  }
}

/** The launcher the adopted topic starts with: the draft's, with its choices and the folders on screen. */
export function adoptedLaunch(
  session: TopicEditorSession,
  data: CreateTopicResponse,
  pending: PendingTopic,
): { launch?: LaunchChoice; workdir?: WorkdirScreen } {
  const base = data.agents ?? session.launch;
  if (!base) return {};
  const launch = pendingLaunch(base, pending);
  const shown = session.editor?.transcript?.banners.getLaunchWorkdir() ?? null;
  const workdir = pendingWorkdir(launch.current, pending, shown, data.workdir);
  return workdir ? { launch, workdir } : { launch };
}

/**
 * The draft on screen is the topic `id` now, and nothing the person sees or is doing changes: the
 * launcher, the box (its text, caret and focus), a menu left open and the tab in front stay as
 * they are. Only what they belong to moves to the id, and the stream follows it unannounced. Not
 * `switchTopic`: that clears the transcript, reloads the box and brings the editor forward.
 */
export function adoptDraftTopic(
  rt: AppRuntime,
  session: TopicEditorSession,
  id: string,
  data: CreateTopicResponse,
  pending: PendingTopic,
): void {
  const editor = session.editor;
  const seeded = adoptedLaunch(session, data, pending);
  // The box is the draft's text: a copy kept under the key would only come back over it later.
  editor?.composer?.forgetTopic(pending.key);
  session.topicId = id;
  session.pending = null;
  session.synced = true;
  session.entering = false;
  editor?.adoptTopicId(id);
  rt.shell.editors.open('topic', { topicId: id }, { id: session.panelId, activate: false, keepDrawers: true });
  adoptLaunch(rt, session, id, seeded, Boolean(pending.agent || pending.cwd));
  editor?.status?.carryDraft(id);
  editor?.status?.paintStatus();
  if (session.panelId === MAIN_PANEL_ID) rt.topicHistory?.replace(id);
  if (focusedSession(rt.state) === session) {
    rt.state.topic = id;
    rt.readsService.markTopicFromList(id, rt.state.topics);
    rt.readsService.reportSeen();
    rt.events.emit('topic.active', { id, topic: topicById(rt.state, id) as unknown as TopicInfo | undefined });
  }
  rt.streamClient.clearLastEventId(id);
  rt.streamClient.retarget(rt.state.sessions.size > 1);
}

/**
 * The adopted topic's launcher: the one on screen, redrawn only if the gateway's answer differs from
 * it (a refused choice, a list changed meanwhile); drawn now if only placeholders were up.
 */
export function adoptLaunch(
  rt: AppRuntime,
  session: TopicEditorSession,
  id: string,
  seeded: { launch?: LaunchChoice; workdir?: WorkdirScreen },
  chosen: boolean,
): void {
  const banners = session.editor?.transcript?.banners;
  if (!seeded.launch) {
    banners?.clearSkeleton();
    return;
  }
  session.launch = seeded.launch;
  if (chosen) {
    // What the page chose is what a sync of the topic keeps (mergeSyncLaunch).
    session.launchSetupTopic = id;
    session.launchSetupSeq = Math.max(1, session.launchSetupSeq);
  }
  if (!banners?.hasLaunch() && seeded.workdir) {
    cacheWorkdirScreen(rt.state, seeded.workdir);
    session.seedWorkdir = seeded.workdir;
  }
  // Not over a message already sent from it (`holdSend`): the launcher only tops an empty topic.
  banners?.syncEmptyNote();
}

/** The draft's first send: shown at once (`holdSend`), sent once its topic is open. */
export async function sendFromDraft(rt: AppRuntime, session: TopicEditorSession): Promise<void> {
  const pending = session.pending;
  if (!pending) return;
  pending.sending = true;
  const id = await openDraft(rt, pending);
  pending.sending = false;
  const composer = session.editor?.composer;
  if (!composer) return;
  if (pending.dropped) {
    composer.takeHeld();
    return;
  }
  if (id && session.topicId === id) {
    composer.releaseHeld();
    return;
  }
  if (id || session.pending !== pending) {
    // The editor moved on before the topic opened: the message waits there as its draft.
    const held = composer.takeHeld();
    if (held) composer.keepDraft(id ?? pending.key, held.typed, held.files);
    paintTopicList(rt);
    return;
  }
  composer.restoreHeld();
}

export function rememberLaunchAgents(rt: AppRuntime, data: CreateTopicResponse, seed?: CreateTopicSeed): void {
  if (data.agents) rt.state.launchCache.takeAgents(data.agents);
  else if (!seedsSetup(seed)) rt.state.launchCache.clearAgents();
}

export function seedsSetup(seed?: CreateTopicSeed): boolean {
  return Boolean(seed?.agent || seed?.cwd);
}

export async function readCreateTopic(res: Response): Promise<{ id: string | undefined; data: CreateTopicResponse }> {
  const data = (await res.json().catch(() => ({}))) as CreateTopicResponse;
  return { id: res.ok ? (data.topic?.id ?? data.id) : undefined, data };
}

export async function createTopic(rt: AppRuntime, seed?: CreateTopicSeed): Promise<boolean> {
  if (!seed && openDraftTopic(rt)) return true;
  if (rt.state.creatingTopic) return false;
  rt.state.creatingTopic = true;
  const prevTopic = mainSession(rt.state)?.topicId || rt.state.topic;
  beginCreateTopicView(rt, prevTopic);
  try {
    const res = await post('api/topics', buildCreateTopicBody(seed), 0);
    const { id, data } = await readCreateTopic(res);
    if (!id) {
      restoreAfterCreateFailure(rt, prevTopic, res.ok ? undefined : data.error || tr('common.networkError'));
      if (!res.ok) seed?.onError?.(data.error || `HTTP ${res.status}`);
      return false;
    }
    rememberLaunchAgents(rt, data, seed);
    finishCreatedTopic(rt, id, prevTopic, data, seed?.draft);
    return true;
  } catch {
    restoreAfterCreateFailure(rt, prevTopic, tr('common.networkError'));
    seed?.onError?.(tr('topic.createReachErr'));
    return false;
  } finally {
    rt.state.creatingTopic = false;
  }
}

export function buildHandoffDraft(
  handoff: {
    readonly fromAgent: string;
    readonly sessionId: string;
    readonly workdir?: string;
    readonly fromTopicId?: string;
    readonly fromTopicTitle?: string;
  },
  fallbackTopic: { readonly id: string; readonly title?: string } | null | undefined,
): string {
  const lines = [tr('msg.handoffDraftHead', { agent: handoff.fromAgent, sessionId: handoff.sessionId })];
  if (handoff.workdir) {
    lines.push(tr('msg.handoffDraftWorkdir', { workdir: handoff.workdir }));
  }
  const topicId = handoff.fromTopicId || fallbackTopic?.id;
  const title = handoff.fromTopicTitle || fallbackTopic?.title;
  let link: string | undefined;
  if (topicId) {
    const rel = `?t=${encodeURIComponent(topicId)}`;
    try {
      link = new URL(rel, window.location.href).href;
    } catch {
      link = rel;
    }
  }
  if (title && link) {
    lines.push(tr('msg.handoffDraftTopicWithLink', { title, link }));
  } else if (link) {
    lines.push(tr('msg.handoffDraftTopicLinkOnly', { link }));
  } else if (title) {
    lines.push(tr('msg.handoffDraftTopicTitleOnly', { title }));
  }
  return `${lines.join('\n')}\n\n`;
}
