// Web UI client entrypoint: plugin/service wiring, login gate, startup sequence, mobile/window
// controls, quick tools, and side view buttons.
// Bundled by `scripts/webui-client.mjs` into `dist/webui-assets/app-<hash>.js` with two build-time
// markers replaced before bundling with `clientIcons()` (`icons.ts`) and `CACHE_CORE` (`cache-script.ts`).

import type { PluginCard, PluginCardOpenView } from '../../../types.js';
import type { WebMessage } from '../protocol.js';
import type { Topic } from '../topics.js';
import { Emitter } from './base/event.js';
import { TopicHistory } from './base/topic-history.js';
import { createCodeViewLoader } from './features/reader/index.js';
import { inlineCodeHtml as inl } from './features/settings/render.js';
import { createStatusNotifyBridge } from './features/status/notify-bridge.js';
import type { StatusPluginError } from './features/status/types.js';
import { TERMINAL_TOGGLE_COMMAND } from './features/terminal/plugin.js';
import type { LocalBubbleMessage } from './features/topic/composer/index.js';
import { createDraftStore } from './features/topic/composer/drafts.js';
import type { WorkdirMkdirRequest } from './components/workdirpicker/index.js';
import type { ComposerTopicStatusBridge } from './features/topic/composer/types.js';
import { createUnsentStore } from './features/topic/composer/unsent.js';
import {
  paintTopicEditorTexts,
  type TopicEditorElements,
  type TopicEditorHandle,
  type TopicEditorToolDescriptor,
} from './features/topic/editor/index.js';
import { LaunchCache } from './features/topic/launch-cache.js';
import { stClock } from './features/topic/status/index.js';
import { offlineMarks } from './components/agentpicker/index.js';
import type { AskFormDrafts } from './features/topic/transcript/ask-form.js';
import type {
  HandoffAction,
  TranscriptMessage,
} from './features/topic/transcript/index.js';
import type { FilesPanelBookmark } from '../../workbench.js';
import type { FilesPluginDeps } from './features/files/types.js';
import { xhrUpload } from './features/files/upload.js';
import { subtreeOf } from './features/topics/tree.js';
import { createSkillSearchesSource } from './features/skills/searches-source.js';
import {
  CMD_GATEWAY_PLUGINS_OPEN_VIEW,
  createGatewayPluginNotificationsSource,
  parsePluginViewQuery,
  parsePluginViewSoloQuery,
  type PluginViewDockAdapter,
} from './features/gateway-plugins/index.js';
import { applyDomI18n, getLocale, initLocale, onLocaleChange, setLocale, t as tr } from './i18n/index.js';
import { getTheme, setTheme } from './theme.js';
import type { ActivityContribution, TopicInfo, TopicToolContribution } from './plugins/api.js';
import { ChangedCounts } from './features/changes/changed-count.js';
import {
  createDefaultBuiltinPluginFactories,
  registerBuiltinPlugins,
  type BuiltinPluginsDeps,
} from './plugins/builtin.js';
import { PluginManager } from './plugins/host.js';
import { ExternalPluginLoader, type PluginLoadFailure } from './plugins/loader.js';
import { createExtrasLoader } from './plugins/lazy-extras.js';
import { ContributionRegistry, titleText, WebuiEventBus } from './plugins/registry.js';
import { createApiClient, pageFetch, post, setRequestListener, setUnauthorizedListener } from './services/api.js';
import { readBootConfig } from './services/boot.js';
import {
  collectCacheableMessages,
  createCacheService,
  type CacheMessage,
} from './services/cache.js';
import { CommandRegistry } from './services/commands.js';
import { postUsage, usageName, UsageRecorder } from './services/usage.js';
import { KeybindingService } from './services/keybindings.js';
import { OverlayManager } from './services/overlays.js';
import { createReadsService } from './services/reads.js';
import { createActivityService } from './services/activity.js';
import { StorageService } from './services/storage.js';
import { createStreamClient } from './services/stream.js';
import { mountWorkbench, type WorkbenchShell } from './workbench/shell.js';
import { isSoloWindow, openSoloWindow, soloWindowTitle } from './workbench/solo-window.js';
import {
  MAIN_PANEL_ID,
  isDraft,
  isHistory,
  keyOf,
  toTopicInfos,
  topicById,
  type AppRuntime,
  type AppState,
  type CacheCoreBundle,
  type TopicEditorSession,
} from './app/state.js';
import {
  ensureTopicEditorOpen,
  focusedSession,
  getOrCreateSession,
  mainSession,
  markVisibleTopicsRead,
  onScreenSig,
  replanStream,
  resetSessionView,
  scheduleStreamPlan,
  sessionsForTopic,
  setFocusedTopicSession,
  streamTopics,
  subscribedTopics,
  syncOnScreen,
  visibleTopicIds,
} from './app/sessions.js';
import {
  deleteTopic,
  listedTopics,
  shownTopics,
  waitingCount,
} from './app/drafts.js';
import {
  LOCAL_CACHE_WAIT_MS,
  adoptCachedCopy,
  closeMobileSidebar,
  currentTopicUrl,
  enterSession,
  jumpToMessage,
  loadOlderPage,
  maybeFillShortViewport,
  switchTopic,
} from './app/navigation.js';
import {
  browseLaunchWorkdir,
  createTopicWorkdir,
  handleLaunchShown,
  pickLaunchWorkdir,
  refreshLaunch,
  refreshLaunchAgents,
  refreshLaunchWorkdir,
  selectLaunchAgent,
  wireLaunchRefresh,
} from './app/launch.js';
import {
  buildDecisionDeps,
  buildHandoffDraft,
  createTopic,
  discardDraft,
  goToWaiting,
  historyOf,
  openBookmark,
  openDraft,
  openDraftTopicAt,
  openTalk,
  openTopicOrDraft,
  sendFromDraft,
  topicAgentPlaces,
} from './app/new-topic.js';
import { handleStreamEvent } from './app/events.js';

const READER_OPEN_COMMAND = 'reader.open';
const READER_OPEN_IMAGE_COMMAND = 'reader.openImage';

function loadCacheCore(): CacheCoreBundle {
  // eslint-disable-next-line @typescript-eslint/no-unused-expressions -- replaced at build time with CACHE_CORE
  __FH_CACHE_CORE__;
  return { STORE, cacheOpen, newer, cacheRecord, cachePut, cacheEvict, snapshotMsgs };
}

function readInitialJumpMsgId(): string {
  const fromQuery = new URLSearchParams(location.search).get('m');
  if (fromQuery) return fromQuery;
  const hash = location.hash;
  return hash.startsWith('#m=') ? decodeURIComponent(hash.slice(3)) : '';
}

async function forkTopic(rt: AppRuntime, id: string): Promise<void> {
  const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
  await post('api/send', { topic: id, text: '/fork', nonce }, 0);
}

async function rewindTopic(rt: AppRuntime, id: string, turn: number): Promise<void> {
  if (!id || !Number.isFinite(turn) || turn <= 0) return;
  const nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
  await post('api/send', { topic: id, text: `/rewind ${turn}`, nonce }, 0);
}

function buildTopicEditorDeps(rt: AppRuntime) {
  return {
    transcriptDeps: (els: TopicEditorElements, getTopicId: () => string) =>
      buildTranscriptDeps(rt, els, getTopicId),
    statusDeps: (els: TopicEditorElements, getTopicId: () => string) =>
      buildStatusDeps(rt, els, getTopicId),
    composerDeps: (els: TopicEditorElements, getTopicId: () => string) =>
      buildComposerDeps(rt, els, getTopicId),
  };
}

function wireTopicHistory(rt: AppRuntime): void {
  rt.topicHistory = new TopicHistory({
    win: window,
    urlFor: currentTopicUrl,
    getCurrentTopic: () => mainSession(rt.state)?.topicId || rt.state.topic,
    hasTopic: (id) => Boolean(topicById(rt.state, id)),
    switchToTopic: (id) => switchTopic(rt, id, { fromHistory: true }),
    focusMainTopic: () => {
      const id = mainSession(rt.state)?.topicId || rt.state.topic;
      if (id) ensureTopicEditorOpen(rt, id);
    },
    openHistory: (id) => void openTalk(rt, id),
    closeHistory: (id) => {
      const panelId = `history:${id}`;
      if (rt.shell.dock.getPanel(panelId)) rt.shell.dock.removePanel(panelId);
    },
  });
}

const formDrafts: AskFormDrafts = new Map();

function buildTranscriptDeps(rt: AppRuntime, els: TopicEditorElements, getTopicId: () => string) {
  const { state, icons, codeView } = rt;
  const session = getOrCreateSession(state, els.root);
  return {
    log: els.log,
    formDrafts,
    btwBox: els.btwBox,
    btwQ: els.btwQ,
    btwBody: els.btwBody,
    btwClose: els.btwClose,
    machineNoteEl: els.machineNoteEl,
    subagentTrayEl: els.subagentTrayEl,
    getTasks: () => state.bgTasks.get(getTopicId()),
    forkNote: els.forkNote,
    getExtraCodeRoots: () => Array.from(document.querySelectorAll<HTMLElement>('.wb-reader-editor')),
    getData: () => session.data,
    getEls: () => session.els,
    getTopic: getTopicId,
    getTopics: () => state.topics,
    topicById: (id: string) => topicById(state, id) ?? null,
    getEpoch: () => state.epoch,
    isSynced: () => session.synced,
    isStale: () => session.stale,
    isTranscriptDamaged: () => session.transcriptDamaged,
    isEntering: () => session.entering,
    getLaunch: () => session.launch,
    keyOf,
    isHistory: (m: TranscriptMessage | undefined) => isHistory(state, m),
    getIcons: () => icons,
    formatStatusClock: stClock,
    codeView,
    copyText: (s: string, cb: (ok: boolean) => void) => session.editor?.composer?.copyText(s, cb),
    hasOutbox: (nonce: string) => Boolean(session.editor?.composer?.hasOutbox(nonce)),
    claim: (m: TranscriptMessage) => Boolean(session.editor?.composer?.claim(m as unknown as WebMessage)),
    adoptLegacy: (m: TranscriptMessage) => Boolean(session.editor?.composer?.adoptLegacy(m as unknown as WebMessage)),
    showUnsent: (tId: string) => session.editor?.composer?.showUnsent(tId),
    cacheSave: () => rt.cacheService.scheduleSave(session.topicId),
    getHistoryMessage: () => undefined,
    repaintHistoryMessage: () => {},
    paintTopics: () => rt.events.emit('topic.list', { topics: toTopicInfos(state.topics) }),
    paintStatus: () => session.editor?.status?.paintStatus(),
    switchTopic: (id: string) => switchTopic(rt, id),
    openTopicLink: (id: string) => switchTopic(rt, id, { push: true }),
    openGone: (id: string) => void openTalk(rt, id, undefined, { push: true }),
    isNarrow: () => rt.shell.getMode() !== 'desktop',
    setSidebar: (open: boolean) => rt.shell.setPartVisible('sidebar', open),
    openShot: (img: HTMLImageElement) => {
      void rt.commands.execute(READER_OPEN_IMAGE_COMMAND, { src: img.src, alt: img.alt, restoreFocus: img });
    },
    sendCommand: (cmd: string) => session.editor?.composer?.command(cmd),
    onLaunchShown: (agentId: string) => handleLaunchShown(rt, session, getTopicId(), agentId),
    selectLaunchAgent: (agentId: string) => {
      const tid = getTopicId();
      if (tid || session.pending) selectLaunchAgent(rt, session, els, tid, agentId);
    },
    refreshLaunchAgents: () => refreshLaunchAgents(rt, session, els, getTopicId()),
    browseLaunchWorkdir: (dir: string) => browseLaunchWorkdir(rt, session, getTopicId(), dir),
    refreshLaunchWorkdir: (dir: string) => refreshLaunchWorkdir(rt, session, getTopicId(), dir),
    pickLaunchWorkdir: (cwd: string) => pickLaunchWorkdir(rt, session, els, getTopicId(), cwd),
    createWorkdir: (req: WorkdirMkdirRequest) => createTopicWorkdir(rt, session, getTopicId(), req),
    openReader: (link: Element) => {
      void rt.commands.execute(READER_OPEN_COMMAND, link);
    },
    openCardView: (card: PluginCard, view: PluginCardOpenView) => {
      const topic = getTopicId();
      void rt.commands.execute(CMD_GATEWAY_PLUGINS_OPEN_VIEW, {
        plugin: card.pluginId,
        title: card.title,
        ...view,
        ...(topic ? { topic } : {}),
      });
    },
    onHandoff: (handoff: HandoffAction, btn: HTMLButtonElement) => {
      if (btn.disabled) return;
      btn.disabled = true;
      btn.classList.add('busy');
      const cur = topicById(state, session.topicId || getTopicId());
      const draft = buildHandoffDraft(handoff, cur);
      const cwd = handoff.workdir && handoff.sameHost !== false ? handoff.workdir : undefined;
      let errMsg: string | undefined;
      void createTopic(rt, {
        agent: handoff.agentId,
        ...(cwd ? { cwd } : {}),
        draft,
        onError: (err) => {
          errMsg = err;
        },
      }).then((ok) => {
        btn.disabled = false;
        btn.classList.remove('busy');
        if (!ok) {
          els.noteEl.textContent = tr('topic.createFailed', { err: errMsg || tr('topic.createReachErr') });
        }
      });
    },
    deliverLocal: (nonce: string) => session.editor?.composer?.deliver(nonce),
    copyLocal: (nonce: string, btn: Element) => {
      if (btn instanceof HTMLElement) session.editor?.composer?.copyLocal(nonce, btn);
    },
    discardLocal: (nonce: string) => session.editor?.composer?.discardLocal(nonce),
    onLoadOlder: () => {
      void loadOlderPage(rt, session);
    },
    onViewportShown: () => {
      maybeFillShortViewport(rt, session);
    },
    onJumpToMessage: (msgId: string) => {
      void jumpToMessage(rt, session, msgId);
    },
    decision: buildDecisionDeps(rt),
  };
}

function buildStatusDeps(rt: AppRuntime, els: TopicEditorElements, getTopicId: () => string) {
  const { state, icons } = rt;
  const session = getOrCreateSession(state, els.root);
  return {
    statusEl: els.statusEl,
    modelEl: els.modelEl,
    planEl: els.planEl,
    goalEl: els.goalEl,
    pendingQueueEl: els.pendingQueueEl,
    askBar: {
      el: els.askBarEl,
      log: els.log,
      findMessageEl: (msgId: string) => session.editor?.transcript?.findMessageEl(msgId) ?? null,
      onJump: (msgId: string) => jumpToMessage(rt, session, msgId),
    },
    modelPopEls: {
      modelPop: els.modelPop,
      mpList: els.mpList,
      mpFilter: els.mpFilter,
      mpAgent: els.mpAgent,
      mpHeading: els.mpHeading,
      mpFoot: els.mpFoot,
      mpClose: els.mpClose,
    },
    getTopic: getTopicId,
    draftAgent: () => (isDraft(session) ? session.pending.agent : undefined),
    openDraft: () =>
      isDraft(session)
        ? openDraft(rt, session.pending).then((id) => Boolean(id) && session.topicId === id)
        : Promise.resolve(Boolean(session.topicId)),
    isSynced: () => session.synced,
    hasLauncher: () => Boolean(session.editor?.transcript?.banners.hasLaunch()),
    hasMessages: () => Boolean(els.log.querySelector('.m')),
    narrow: () => rt.shell.getMode() !== 'desktop',
    getIcons: () => icons.icon,
    inl,
    setNote: (msg: string) => {
      els.noteEl.textContent = msg;
    },
    onRetireLocalNonce: (nonce: string) => session.editor?.composer?.retireLocalNonce(nonce),
    onRecallContent: (content: string) => session.editor?.composer?.recallContent(content),
  };
}

function buildComposerDeps(rt: AppRuntime, els: TopicEditorElements, getTopicId: () => string) {
  const { state, icons, boot, overlays } = rt;
  const session = getOrCreateSession(state, els.root);
  return {
    els: {
      input: els.input,
      chips: els.chips,
      hints: els.hints,
      note: els.noteEl,
      picker: els.picker,
      attachBtn: els.attachBtn,
      micBtn: els.micBtn,
      composerForm: els.composerForm,
      copyRefBtn: null,
      killBtn: document.createElement('button'),
      stopBtn: els.stopBtn,
    },
    overlays,
    instanceId: boot.instance || 'web',
    drafts: rt.draftStore,
    unsent: rt.unsentStore,
    getTopic: getTopicId,
    holdSend: () => {
      if (!isDraft(session)) return false;
      void sendFromDraft(rt, session);
      return true;
    },
    onSendMoved: (id: string, accepted: boolean) => {
      for (const s of sessionsForTopic(state, id)) {
        const cards = s.editor?.transcript;
        if (accepted) cards?.decision.accepted(id);
        else cards?.decision.sync();
      }
    },
    draftKey: () => (isDraft(session) ? session.pending.key : ''),
    getTopics: () => state.topics,
    topicById: (id: string) => topicById(state, id),
    getEpoch: () => state.epoch,
    isNarrow: () => rt.shell.getMode() !== 'desktop',
    isHistoryOpen: () => false,
    getHistoryRef: () => null,
    getIcons: () => icons.icon,
    openShot: (img: HTMLImageElement) => {
      void rt.commands.execute(READER_OPEN_IMAGE_COMMAND, { src: img.src, alt: img.alt, restoreFocus: img });
    },
    settleAdopted: () => {},
    cacheSave: () => rt.cacheService.scheduleSave(session.topicId),
    topicStatus: ({
      addLocalPending: (item) => session.editor?.status?.addLocalPending(item),
      removeLocalPending: (nonce) => session.editor?.status?.removeLocalPending(nonce) ?? false,
      hasLocalPending: (nonce) => session.editor?.status?.hasLocalPending(nonce) ?? false,
    }) satisfies ComposerTopicStatusBridge,
    transcript: {
      getMessage: (key: string) => session.data[key] as unknown as LocalBubbleMessage | undefined,
      setMessage: (key: string, msg: LocalBubbleMessage) => {
        session.data[key] = msg as unknown as TranscriptMessage;
      },
      deleteMessage: (key: string) => session.editor?.transcript?.retireLocalKey(key),
      hasElement: (key: string) => Boolean(session.els[key]),
      removeElement: (key: string) => {
        const el = session.els[key];
        if (el) {
          el.remove();
          delete session.els[key];
        }
      },
      adoptElement: (fromKey: string, toKey: string) => session.editor?.transcript?.transferLocalKey(fromKey, toKey),
      paint: (key: string) => session.editor?.transcript?.paint(key),
      drop: (key: string) => session.editor?.transcript?.drop(key),
      sinkLocals: () => session.editor?.transcript?.sinkLocals(),
      syncEmptyNote: () => session.editor?.transcript?.banners.syncEmptyNote(),
      atBottom: () => Boolean(session.editor?.transcript?.scroll.atBottom()),
      toBottom: () => session.editor?.transcript?.scroll.toBottom(),
      onBtwAsked: (key: string, msg: LocalBubbleMessage) => {
        const trCtrl = session.editor?.transcript;
        if (trCtrl && trCtrl.btwAsked(key, msg as unknown as TranscriptMessage) !== null) {
          trCtrl.btw.open(key);
        }
      },
      onClaimKeyMoved: (fromKey: string, toKey: string) => session.editor?.transcript?.btw.transferKey(fromKey, toKey),
    },
  };
}

function buildTopicPluginDeps(rt: AppRuntime): Pick<BuiltinPluginsDeps, 'topics' | 'topic'> {
  const { boot, icons, overlays, registry, shell, state } = rt;
  return {
    topics: {
      instanceId: boot.instance || 'web',
      overlays,
      registry,
      getIcons: () => icons.icon,
      getTopics: () => listedTopics(state),
      getAllTopics: () => state.topics,
      getActiveTopicId: () => {
        const focused = focusedSession(state);
        return isDraft(focused) ? focused.pending.key : state.topic;
      },
      onDiscardDraft: (key) => discardDraft(rt, key),
      getOnScreen: () => rt.readsService.onScreen(),
      unreadOf: (t) => rt.readsService.unreadOf(t),
      needsRead: (t) => rt.readsService.needsRead(t),
      canOpenInNewTab: () => shell.getMode() === 'desktop',
      canOpenInNewWindow: () => canOpenTopicWindow(shell),
      onOpenInNewWindow: (id) => openTopicWindow(rt, id),
      onGoToWaiting: (id) => goToWaiting(rt, id),
      onCreateTopic: () => createTopic(rt),
      ...(rt.boot.files ? { files: { api: rt.api, open: (b: FilesPanelBookmark) => openBookmark(rt, b) } } : {}),
      prefetchDeps: {
        isDbAvailable: () => rt.cacheService.isDbAvailable(),
        isStreamParked: () => rt.streamClient.isParked(),
        isStreamOpen: () => rt.streamClient.isOpen(),
        getEpoch: () => state.epoch,
        isOpen: (id) => sessionsForTopic(state, id).length > 0 || state.streamSet.includes(id),
        getVersion: (id) => rt.cacheService.getVersion(id),
        isNewer: (a, b) => rt.cacheService.isNewer(a, b),
        peekCache: (id) => rt.cacheService.peek(id),
        getCache: (id) => rt.cacheService.get(id),
        putCache: (id, msgs, meta) => {
          const written = rt.cacheService.put(id, msgs, meta);
          // A copy of this run is what lets the stream follow the topic from here.
          scheduleStreamPlan(rt);
          return written;
        },
        snapshotMsgs: (d) => rt.cacheCore.snapshotMsgs(d),
      },
      onStarTopic: async (id, nextStarred) => {
        await post('api/topics/star', { topic: id, starred: nextStarred }, 0);
      },
      onForkTopic: (id) => forkTopic(rt, id),
      onPromoteTopic: async (id) => {
        await post('api/topics/promote', { topic: id }, 0);
      },
      onEndTopic: async (id) => {
        const ids = subtreeOf(id, state.topics)
          .filter((t) => Boolean(t.live))
          .map((t) => t.id);
        if (ids.length === 0) return;
        await post('api/topics/kill', { topic: id, topics: ids }, 0);
      },
      onDeleteTopic: (id) => deleteTopic(rt, id),
      onMarkAllRead: (list) => {
        void rt.readsService.markAllRead(list, 'topics', () => {});
      },
      onClearUnstarred: async () => {
        await post('api/topics/clear', {}, 0);
      },
    },
    topic: {
      registry,
      overlays,
      instanceId: boot.instance || 'web',
      resolveIcon: (name) => icons.icon[name] ?? '',
      // The terminal is one of the project's tools, listed beside the transcript (quickTools).
      getTopicTools: (topic) =>
        registry
          .listAvailableTopicTools(topic)
          .filter((tool) => tool.id !== TERMINAL_TOOL)
          .map((tool) => topicToolDescriptor(shell, tool, topic)),
      getQuickTools: (topic) => quickTools(rt, topic),
      onQuickTool: (toolId, topicId) => toggleQuickTool(rt, toolId, topicId),
      onToggleTopicTool: (toolId, topicId) => {
        const tool = registry.getTopicTool(toolId);
        if (tool?.onClick) {
          const topic = state.topics.find((t) => t.id === topicId);
          if (topic) tool.onClick(topic);
          return;
        }
        shell.tools.toggle(toolId, { topicId });
        for (const s of state.sessions.values()) s.editor?.refreshHeader();
      },
      onToggleSidebar: () => {
        shell.setPartVisible('sidebar', !shell.isPartVisible('sidebar'));
      },
      notify: (msg) => shell.notify(msg),
      isNarrow: () => shell.getMode() !== 'desktop',
      getWaitingCount: () => waitingCount(rt),
      getSideViews: () => sideViewDescriptors(shell),
      onToggleSideView: (viewId) => {
        shell.toggleView(viewId);
      },
      getSecondaryToggle: () => shell.secondaryToggleState(),
      onToggleSecondary: () => {
        shell.toggleSecondarySide();
      },
      onForkTopic: (id) => void forkTopic(rt, id),
      onRewindTopic: (id, turn) => void rewindTopic(rt, id, turn),
      onPromoteTopic: (id) => {
        void post('api/topics/promote', { topic: id }, 0);
      },
      onDeleteTopic: (id) => void deleteTopic(rt, id),
      onCloseIdle: () => void rt.commands.execute('status.closeIdle'),
      onEditorCreated: (handle) => handleEditorMounted(rt, handle),
      onEditorFocused: (handle) => {
        const pid = handle.getPanelId();
        if (pid) setFocusedTopicSession(rt, pid);
      },
      onEditorDisposed: (handle) => handleEditorDisposed(rt, handle),
      onRegisterInsertHandler: (handler) => {
        state.insertHandler = handler;
      },
      ...buildTopicEditorDeps(rt),
    },
  };
}

function buildFilesDeps(rt: AppRuntime, codeBlocks: (root: Element) => void): FilesPluginDeps {
  return {
    filesEnabled: Boolean(rt.boot.files),
    api: rt.api,
    codeView: rt.codeView,
    codeBlocks,
    overlays: rt.overlays,
    topicAgents: () => topicAgentPlaces(rt),
    openTopicAt: (at) => openDraftTopicAt(rt, at),
    showComposer: () => closeMobileSidebar(rt),
    upload: async (...args) => {
      const res = await xhrUpload(...args);
      if (res.status === 401) checkSignIn(rt, true);
      return res;
    },
  };
}

function buildGatewayPluginsDock(shell: WorkbenchShell): PluginViewDockAdapter {
  return {
    getMode: () => shell.getMode(),
    isSolo: () => shell.isSolo(),
    getEditorWidth: () => document.querySelector('.wb-editor-area')?.getBoundingClientRect().width || window.innerWidth,
    getActiveGroupId: () => shell.dock.getActiveGroupId(),
    getActiveGroupPanel: () => shell.dock.getActiveGroupPanel(),
    getGroups: () => shell.dock.getGroups(),
    getPanel: (id) => shell.dock.getPanel(id),
    setActiveGroup: (groupId) => shell.dock.setActiveGroup(groupId),
    removePanel: (id) => shell.dock.removePanel(id),
    maximizeGroup: (groupId) => shell.dock.maximizeGroup(groupId),
    exitMaximized: () => shell.dock.exitMaximized(),
    getMaximizedGroup: () => shell.dock.getMaximizedGroup(),
    closeMobileDrawers: () => shell.closeMobileDrawers(),
    openEditor: (kind, input, opts) => shell.editors.open(kind, input, opts),
    revealView: (id) => shell.views.reveal(id) !== undefined,
    onDidLayoutChange: shell.dock.onDidLayoutChange,
  };
}

function buildGatewayPluginsDeps(rt: AppRuntime): BuiltinPluginsDeps['gatewayPlugins'] {
  return {
    fetchFn: pageFetch,
    overlays: rt.overlays,
    onBadgeChange: () => rt.registry.refreshActivityBadges(),
    isDesktop: () => rt.shell.getMode() === 'desktop',
    dock: buildGatewayPluginsDock(rt.shell),
    notify: (msg) => rt.shell.notify(msg),
    closeSide: () => rt.shell.setPartVisible('secondary', false),
    refreshViewTitles: () => rt.shell.refreshViewTitles(),
    getAgentCatalog: () => rt.state.launchCache.agents(),
    loadAgentCatalog: () => refreshLaunch(rt),
    getOfflineMarks: () => offlineMarks(rt.state.offline, stClock),
    getIcons: () => rt.icons,
  };
}

function buildStatusPluginDeps(rt: AppRuntime): BuiltinPluginsDeps['status'] {
  const { boot, overlays, shell, storage, state } = rt;
  return {
    storage,
    overlays,
    appElement: rt.workbenchRoot,
    notify: rt.notifyBridge,
    version: boot.version ? `v${boot.version}` : boot.build ? boot.build.slice(0, 7) : '',
    getPluginErrors: () => [...rt.pluginManager.getErrors(), ...rt.externalPluginErrors],
    onPluginError: (cb) => {
      const sub1 = rt.pluginManager.onDidError(cb);
      const sub2 = rt.externalPluginErrorEmitter.event(cb);
      return {
        dispose: () => {
          sub1.dispose();
          sub2.dispose();
        },
      };
    },
    onUpdateAvailable: (cb) => rt.updateEmitter.event(cb),
    onBeforeReload: () => {
      for (const s of state.sessions.values()) {
        if (s.topicId) s.editor?.composer?.stashDraft(s.topicId);
      }
    },
    onResetLayout: () => shell.resetLayout(),
    onRefreshStatusBar: (id) => shell.statusBarApi.refresh(id),
    emitEvent: (key, payload) => rt.events.emit(key, payload),
    postFn: post,
  };
}

function buildBuiltinDeps(rt: AppRuntime): BuiltinPluginsDeps {
  const { boot, icons, overlays, commands, keybindings, registry, shell, storage, state, codeView, api } = rt;
  const codeBlocks = (root: Element): void => focusedSession(state)?.editor?.transcript?.codeBlocks.enhance(root);
  return {
    ...buildTopicPluginDeps(rt),
    extrasLoader: createExtrasLoader({ onFailed: () => checkSignIn(rt, false) }),
    history: {
      getIcons: () => icons.icon,
      readTopic: (id) => historyOf(rt, id),
      codeBlocks,
      openShot: (img) => {
        if (img instanceof HTMLImageElement) {
          void rt.commands.execute(READER_OPEN_IMAGE_COMMAND, {
            src: img.src,
            alt: img.alt,
            restoreFocus: img,
          });
        }
      },
    },
    schedules: {
      overlays,
      registry,
      getIcons: () => icons.icon,
      unreadOf: (t) => rt.readsService.unreadOf(t as unknown as Topic),
      getOnScreen: () => rt.readsService.onScreen(),
      markAllRead: async (list) => {
        await rt.readsService.markAllRead(list as unknown as Topic[], tr('topic.nounPlural'), (msg) =>
          console.warn('[schedules]', msg),
        );
      },
      canOpenInNewTab: () => shell.getMode() === 'desktop',
      onStarTopic: async (id, nextStarred) => {
        await post('api/topics/star', { topic: id, starred: nextStarred }, 0);
      },
      onEndTopic: async (id) => {
        const ids = subtreeOf(id, state.topics)
          .filter((t) => Boolean(t.live))
          .map((t) => t.id);
        if (ids.length === 0) return;
        await post('api/topics/kill', { topic: id, topics: ids }, 0);
      },
      onBadgeChange: () => registry.refreshActivityBadges(),
    },
    skills: {
      icons: () => icons.icon,
      codeView,
      overlays,
    },
    gatewayPlugins: buildGatewayPluginsDeps(rt),
    notifications: {
      sources: [
        createGatewayPluginNotificationsSource({
          onOpenView: (req) => {
            if (shell.getMode() !== 'desktop') shell.setPartVisible('secondary', false);
            void rt.commands.execute(CMD_GATEWAY_PLUGINS_OPEN_VIEW, req);
          },
          onGotoTopic: (id) => {
            if (shell.getMode() !== 'desktop') shell.setPartVisible('secondary', false);
            goToWaiting(rt, id);
          },
        }),
        createSkillSearchesSource(),
      ],
      onBadgeChange: () => registry.refreshActivityBadges(),
    },
    settings: {
      instrOk: Boolean(boot.instructions),
      listDeviceSections: () => registry.listSettingsSections(),
      onDidChangeDeviceSections: registry.onDidChangeSettings,
      getEpoch: () => state.epoch,
      getTopic: () => state.topic,
      getTopics: () => state.topics,
      post,
      fetchFn: pageFetch,
      onReady: (bridge) => {
        state.settingsBridge = bridge;
      },
    },
    changes: {
      api,
      codeView,
      filesEnabled: Boolean(boot.files),
      narrow: () => shell.getMode() !== 'desktop',
      lookupTurnMessage: (topicId, turn) => lookupTopicTurnMessage(state, topicId, turn),
      jumpToMessage: (topicId, msgId) => {
        const target =
          sessionsForTopic(state, topicId).find((s) => s.panelId === state.focusedPanelId) ??
          sessionsForTopic(state, topicId)[0];
        if (shell.getMode() !== 'desktop') shell.setPartVisible('secondary', false);
        if (target) void jumpToMessage(rt, target, msgId);
      },
    },
    files: buildFilesDeps(rt, codeBlocks),
    terminal: {
      boot,
      toggleTool: (topicId) => shell.tools.toggle('terminal', { topicId }),
      minimizePanel: () => shell.setPartVisible('panel', false),
      post,
      storage,
      resolveIcon: (name) => icons.icon[name] ?? '',
    },
    reader: {
      boot,
      doc: document,
      win: window,
      fetchFn: pageFetch,
      notify: (msg) => shell.notify(msg),
      overlays,
      codeView,
      codeBlocks,
    },
    status: buildStatusPluginDeps(rt),
    palette: {
      listTopics: () => toTopicInfos(shownTopics(state)),
      commands,
      keybindings,
      overlays,
    },
  };
}

function handleEditorMounted(rt: AppRuntime, handle: TopicEditorHandle): void {
  const { state } = rt;
  const session = getOrCreateSession(state, handle.els.root);
  const panelId = handle.getPanelId() || MAIN_PANEL_ID;
  session.panelId = panelId;
  session.pinned = panelId !== MAIN_PANEL_ID;
  session.editor = handle;
  session.topicId = handle.getTopicId();
  state.sessions.set(panelId, session);
  if (state.commands.length > 0) handle.composer?.setCommands(state.commands);
  if (state.offline.length > 0) handle.transcript?.takeMachines(state.offline);
  if (!session.pinned) {
    if (session.topicId) state.topic = session.topicId;
    state.focusedPanelId = panelId;
    return;
  }
  if (state.bootstrapped && session.topicId) {
    setFocusedTopicSession(rt, panelId);
    handle.composer?.loadDraftIfEmpty(session.topicId);
    handle.transcript?.banners.showSkeleton();
    enterSession(rt, session, session.topicId);
  }
}

function handleEditorDisposed(rt: AppRuntime, handle: TopicEditorHandle): void {
  const { state } = rt;
  const panelId = handle.getPanelId() || MAIN_PANEL_ID;
  const session = state.sessions.get(panelId);
  if (!session || session.editor !== handle) return;
  if (session.topicId) rt.cacheService.leave(session.topicId);
  state.sessions.delete(panelId);
  if (state.focusedPanelId === panelId) {
    const next = focusedSession(state);
    state.focusedPanelId = next?.panelId || MAIN_PANEL_ID;
    if (next?.topicId) {
      state.topic = next.topicId;
      const active = topicById(state, next.topicId);
      rt.events.emit('topic.active', { id: next.topicId, topic: active as unknown as TopicInfo | undefined });
    }
  }
  if (state.bootstrapped && session.topicId && sessionsForTopic(state, session.topicId).length === 0) {
    replanStream(rt);
  }
}

function showBootStatus(rt: AppRuntime, state: 'connecting' | 'reconnecting', text: string): void {
  const el = rt.bootStatus;
  if (!el || !rt.workbenchRoot.hidden || (rt.gateForm && !rt.gateForm.hidden)) return;
  if (state === 'connecting' && !el.hidden && el.dataset.state === 'reconnecting') return;
  el.dataset.state = state;
  el.textContent = text;
  el.hidden = false;
}

function hideBootStatus(rt: AppRuntime): void {
  if (!rt.bootStatus) return;
  rt.bootStatus.hidden = true;
  delete rt.bootStatus.dataset.state;
}

/** The page gives way to the login gate. It is hidden as it stands: what is typed in it is there after signing in. */
function showGate(rt: AppRuntime): void {
  // What follows is someone typing a password, not a page being slow.
  rt.usage?.arrivals.drop();
  rt.signInCheck = undefined;
  // It may well be up still: it was admitted when it was opened, and is not asked again.
  rt.streamClient.close();
  hideBootStatus(rt);
  rt.workbenchRoot.hidden = true;
  if (rt.gateForm) rt.gateForm.hidden = false;
  if (rt.gate) rt.gate.hidden = false;
  rt.secretInput?.focus();
  rt.events.emit('stream.state', { state: 'closed' });
}

/**
 * A request was answered 401 (`refused`), or failed as it would without a sign-in. Not taken at its
 * word: a plugin's route has 401s of its own, and one can arrive after the person signed in again.
 */
function checkSignIn(rt: AppRuntime, refused: boolean): void {
  if (!rt.gateForm?.hidden || rt.signInCheck) return;
  const mine = {};
  rt.signInCheck = mine;
  void rt.streamClient.signedIn(!refused).then((signedIn) => {
    if (rt.signInCheck !== mine) return;
    rt.signInCheck = undefined;
    if (!signedIn) showGate(rt);
  });
}

function wireStreamAndCache(rt: AppRuntime): void {
  const { state, boot, cacheCore } = rt;
  rt.streamClient = createStreamClient({
    getTopic: () => mainSession(state)?.topicId || state.topic,
    getTopics: () => streamTopics(rt),
    isLoggedOut: () => rt.workbenchRoot.hidden && Boolean(rt.gateForm && !rt.gateForm.hidden),
    getBuild: () => boot.build,
    onBeforeConnect: () => {
      showBootStatus(rt, 'connecting', tr('gate.connecting'));
      rt.events.emit('stream.state', { state: 'connecting' });
      for (const s of state.sessions.values()) {
        // A draft has no sync coming: its launcher (or empty page) stays as it is.
        if (!s.synced && !isDraft(s)) s.editor?.transcript?.banners.showSkeleton();
      }
    },
    onOpen: (info) => {
      const fresh = rt.workbenchRoot.hidden || !info.quiet;
      hideBootStatus(rt);
      if (rt.gateForm) rt.gateForm.hidden = true;
      if (rt.gate) rt.gate.hidden = true;
      rt.workbenchRoot.hidden = false;
      for (const s of state.sessions.values()) {
        if (s.editor) s.editor.els.noteEl.textContent = '';
      }
      rt.events.emit('stream.state', { state: 'open' });
      scheduleStreamPlan(rt);
      startExternalPlugins(rt);
      if (fresh && rt.shell.getMode() === 'desktop') {
        focusedSession(state)?.editor?.focus?.();
      }
    },
    onReconnecting: () => {
      showBootStatus(rt, 'reconnecting', tr('gate.reconnecting'));
      rt.events.emit('stream.state', { state: 'reconnecting' });
      for (const s of state.sessions.values()) {
        if (s.editor) s.editor.els.noteEl.textContent = tr('chat.reconnecting');
      }
    },
    onRestarting: () => {
      state.restarting = true;
      showBootStatus(rt, 'reconnecting', tr('chat.restarting'));
      rt.events.emit('stream.state', { state: 'reconnecting' });
      for (const s of state.sessions.values()) {
        if (s.editor) s.editor.els.noteEl.textContent = tr('chat.restarting');
      }
    },
    onAuthExpired: () => showGate(rt),
    onBuildOutdated: () => {
      rt.updateEmitter.fire(true);
    },
    onVisibilityResume: () => {},
  });
  rt.streamClient.onEvent((ev) => handleStreamEvent(rt, ev));
  rt.streamClient.attachWindowEvents(document, window);

  rt.cacheService = createCacheService({
    core: cacheCore,
    getIndexedDB: () => window.indexedDB,
    getTopic: () => mainSession(state)?.topicId || state.topic,
    getEpoch: () => state.epoch,
    isSynced: () => Boolean(mainSession(state)?.synced),
    isStale: () => Boolean(mainSession(state)?.stale),
    getLastEventId: () => rt.streamClient.getLastEventId(mainSession(state)?.topicId || state.topic),
    collectScreenMessages: () => {
      const s = mainSession(state);
      const log = s?.editor?.els.log;
      if (!s || !log) return [];
      return collectCacheableMessages(log, s.data as Record<string, CacheMessage | undefined>);
    },
    getTopicState: (topicId) => {
      const s = sessionsForTopic(state, topicId)[0];
      if (!s) return null;
      return {
        synced: s.synced,
        stale: s.stale,
        lastEventId: rt.streamClient.getLastEventId(topicId),
        hasMore: s.hasMore,
        oldestSeq: s.oldestSeq,
        collectMessages: () => {
          const log = s.editor?.els.log;
          if (!log) return [];
          return collectCacheableMessages(log, s.data as Record<string, CacheMessage | undefined>);
        },
      };
    },
    getOpenTopics: () => subscribedTopics(state),
    isVisible: () => document.visibilityState !== 'hidden',
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') rt.cacheService.leave();
  });
  window.addEventListener('pagehide', () => {
    rt.cacheService.leave();
  });

  rt.readsService = createReadsService({
    getActiveTopic: () => state.topic,
    getVisibleTopics: () => visibleTopicIds(rt),
    getTopics: () => state.topics,
    isOverlayBlocking: () => false,
    postSeen: (topicId) => post('api/seen', { topic: topicId }, 0),
    onChanged: () => {
      rt.events.emit('topic.list', { topics: toTopicInfos(state.topics) });
      rt.registry.refreshActivityBadges();
    },
  });
  rt.readsService.attachWindowEvents(document, window);
  rt.activityService = createActivityService();
  rt.activityService.attachWindowEvents(document, window);
}

const BUILTIN_MORE_IDS = new Set(['history', 'settings']);

function syncMobileMoreState(rt: AppRuntime): void {
  const nav = rt.shell.mobileNavActivities();
  const extraItems = nav.extra
    .filter((a) => !BUILTIN_MORE_IDS.has(a.id))
    .map((a) => {
      const b = a.badge?.();
      return {
        id: a.id,
        title: titleText(a.title),
        icon: a.icon,
        view: a.view,
        badge:
          typeof b === 'number' && b > 0
            ? b > 99
              ? '99+'
              : String(b)
            : b === 'dot'
              ? '•'
              : undefined,
        onClick: a.onClick,
      };
    });
  let runningCount = 0;
  let idleCount = 0;
  for (const topic of rt.state.topics) {
    if (topic.running || topic.asking) runningCount += 1;
    else if (topic.live) idleCount += 1;
  }
  rt.shell.setMobileMoreState({
    extraItems,
    hiddenItems: nav.primary.map((a) => a.id).filter((id) => BUILTIN_MORE_IDS.has(id)),
    notificationsEnabled: rt.notifyBridge.getState().enabled,
    lowAttention: rt.workbenchRoot.classList.contains('calm'),
    theme: getTheme(),
    locale: getLocale(),
    connected: rt.state.streamConnected,
    version: rt.boot.version ? `v${rt.boot.version}` : rt.boot.build ? rt.boot.build.slice(0, 7) : undefined,
    runningCount,
    idleCount,
    onOpenHistory: () => { rt.shell.views.reveal('history'); },
    onOpenSettings: () => { rt.shell.views.reveal('settings'); },
    onOpenExtra: (viewId) => { rt.shell.views.reveal(viewId); },
    onToggleNotifications: () => {
      void Promise.resolve(rt.commands.execute('status.toggleNotify')).finally(() => syncMobileMoreState(rt));
    },
    onToggleLowAttention: () => {
      void rt.commands.execute('status.toggleCalm');
      syncMobileMoreState(rt);
    },
    onChangeTheme: (next) => {
      setTheme(next);
      rt.events.emit('theme.change', { theme: next });
      syncMobileMoreState(rt);
    },
    onChangeLocale: (next) => {
      setLocale(next);
      syncMobileMoreState(rt);
    },
    onCloseIdle: () => void rt.commands.execute('status.closeIdle'),
  });
}

function wireMobileMore(rt: AppRuntime): void {
  const sync = (): void => syncMobileMoreState(rt);
  rt.notifyBridge.onDidChange(sync);
  rt.registry.onDidChangeActivity(sync);
  rt.registry.onDidChangeActivityBadges(sync);
  rt.events.on('stream.state', ({ state }) => {
    rt.state.streamConnected = state === 'open';
    sync();
  });
  rt.events.on('topic.list', sync);
  rt.shell.onDidModeChange(sync);
  rt.shell.onDidChangeMobileNav(sync);
  sync();
}

function openTopicWindow(rt: AppRuntime, topicId: string): void {
  if (!openSoloWindow(window, topicId)) rt.shell.notify(tr('topics.windowBlocked'));
}

function canOpenTopicWindow(shell: WorkbenchShell): boolean {
  return !shell.isSolo() && shell.getMode() === 'desktop';
}

/** The page's own title, with how many topics wait in front: what another tab shows of this one. */
function wireWaitingTitle(rt: AppRuntime): void {
  const doc = document;
  const pageTitle = doc.title;
  const sync = (): void => {
    const n = waitingCount(rt);
    doc.title = n > 0 ? `(${n}) ${pageTitle}` : pageTitle;
  };
  rt.registry.onDidChangeActivityBadges(sync);
}

function wireSoloTitle(rt: AppRuntime): void {
  if (!rt.shell.isSolo()) {
    wireWaitingTitle(rt);
    return;
  }
  const pageTitle = document.title;
  const soloPluginView = parsePluginViewSoloQuery(location.search);
  if (soloPluginView) {
    document.title = soloWindowTitle(soloPluginView.title ?? soloPluginView.view, pageTitle);
    return;
  }
  const sync = (): void => {
    document.title = soloWindowTitle(topicById(rt.state, rt.state.topic)?.title ?? '', pageTitle);
  };
  rt.events.on('topic.list', sync);
  rt.events.on('topic.active', sync);
}

function wireLoginGate(rt: AppRuntime): void {
  rt.gateForm?.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!rt.boot.password) {
      location.reload();
      return;
    }
    if (rt.errEl) rt.errEl.textContent = '';
    const token = rt.secretInput ? rt.secretInput.value : '';
    void post('api/login', { token }, 0)
      .then((r) => {
        if (r.ok) {
          if (rt.secretInput) rt.secretInput.value = '';
          if (parsePluginViewSoloQuery(location.search)) {
            location.reload();
            return;
          }
          rt.streamClient.connect();
          return;
        }
        if (rt.errEl) {
          rt.errEl.textContent =
            r.status === 429 ? tr('gate.tooManyAttempts') : tr('gate.wrongToken');
        }
      })
      .catch(() => {
        if (rt.errEl) rt.errEl.textContent = tr('common.reachServerError');
      });
  });
}

function startExternalPlugins(rt: AppRuntime): void {
  if (rt.externalPluginsStarted || rt.boot.plugins.length === 0) return;
  rt.externalPluginsStarted = true;
  const basePath = new URL('.', location.href).pathname;
  const loader = new ExternalPluginLoader({
    manager: rt.pluginManager,
    doc: document,
    basePath,
    onError: (failure: PluginLoadFailure) => {
      console.warn(`[webui:plugin:${failure.pluginId}] failed during ${failure.phase}: ${failure.message}`);
      // Activation errors are already recorded by PluginManager.onDidError.
      if (failure.phase === 'activate') return;
      const record: StatusPluginError = {
        pluginId: failure.pluginId,
        phase: failure.phase,
        message: failure.message,
        timestamp: failure.timestamp,
      };
      rt.externalPluginErrors.push(record);
      rt.externalPluginErrorEmitter.fire(record);
    },
  });
  rt.externalPluginLoader = loader;
  void loader.load(rt.boot.plugins).catch((err: unknown) => {
    console.warn('[webui] external plugin loader failed:', err);
  });
}

function bootstrap(): void {
  initLocale();
  applyDomI18n(document);

  const boot = readBootConfig(document);
  const icons = __FH_ICONS__;
  const cacheCore = loadCacheCore();
  const codeView = createCodeViewLoader(boot.codeview);
  const storage = new StorageService();
  const overlays = new OverlayManager();
  overlays.attach(document);
  const commands = new CommandRegistry();
  const keybindings = new KeybindingService({
    executeCommand: (id, ...a) => commands.execute(id, ...a),
  });
  keybindings.attach(document);
  const api = createApiClient();
  const events = new WebuiEventBus();
  const registry = new ContributionRegistry({ commands, keybindings });

  const workbenchRoot = document.getElementById('workbench-root');
  if (!workbenchRoot) throw new Error('Missing required element #workbench-root');

  const shell = mountWorkbench(document, {
    storage,
    registry,
    resolveIcon: (name) => icons.icon[name] ?? '',
    solo: isSoloWindow(location.search),
  });
  if (!shell) throw new Error('Failed to mount WorkbenchShell');

  const state: AppState = {
    topics: [],
    topicsSynced: false,
    topic: new URLSearchParams(location.search).get('t') || '',
    focusedPanelId: MAIN_PANEL_ID,
    epoch: 0,
    epochConfirmed: false,
    offline: [],
    commands: [],
    bgTasks: new Map(),
    topicStatus: new Map(),
    topicPending: new Map(),
    topicAsks: new Map(),
    streamSet: [],
    restarting: false,
    planTimer: undefined,
    warmTried: new Map(),
    historyReads: new Map(),
    deletedHere: new Set(),
    sessions: new Map(),
    sessionByRoot: new WeakMap(),
    bootstrapped: false,
    creatingTopic: false,
    drafts: [],
    freshTopics: new Set(),
    launchCache: new LaunchCache(storage),
    launchFetch: null,
    insertHandler: null,
    settingsBridge: null,
    streamConnected: false,
    onScreenSig: '',
    pendingJumpMsgId: readInitialJumpMsgId(),
  };

  const notifyBridge = createStatusNotifyBridge({
    doc: document,
    win: window,
    postFn: post,
    onGotoTopic: (id) => goToWaiting(rt, id),
    onOpenView: (view) => {
      void rt.commands.execute(CMD_GATEWAY_PLUGINS_OPEN_VIEW, view);
    },
    onCachedMessage: (id, last, epoch) => rt.cacheService.noteVersion(id, last, epoch),
  });

  const rt = {
    boot,
    icons,
    storage,
    draftStore: createDraftStore(),
    unsentStore: createUnsentStore(),
    overlays,
    commands,
    keybindings,
    api,
    changedCounts: createChangedCounts(state),
    events,
    registry,
    shell,
    cacheCore,
    codeView,
    updateEmitter: new Emitter<boolean>(),
    externalPluginErrors: [] as StatusPluginError[],
    externalPluginErrorEmitter: new Emitter<StatusPluginError>(),
    externalPluginsStarted: false,
    state,
    gate: document.getElementById('login'),
    gateForm: document.getElementById('gate') as HTMLFormElement | null,
    secretInput: document.getElementById('secret') as HTMLInputElement | null,
    errEl: document.getElementById('err'),
    bootStatus: document.getElementById('boot-status'),
    workbenchRoot,
    notifyBridge,
  } as unknown as AppRuntime;

  if (boot.usage) rt.usage = recordUsage(rt);
  wireStreamAndCache(rt);
  setUnauthorizedListener(() => checkSignIn(rt, true));

  const pluginManager = new PluginManager({
    registry,
    events,
    topics: {
      list: () => toTopicInfos(state.topics),
      active: () => topicById(state, state.topic) as unknown as TopicInfo | undefined,
      open: (id) => openTopicOrDraft(rt, id),
      insertIntoComposer: (id, text) => {
        if (state.insertHandler?.(id, text)) return;
        if (id && id !== state.topic) switchTopic(rt, id);
        focusedSession(state)?.editor?.insertIntoComposer(text);
      },
    },
    api,
    storage,
  });
  (rt as { pluginManager: PluginManager }).pluginManager = pluginManager;

  registerBuiltinPlugins(pluginManager, createDefaultBuiltinPluginFactories(buildBuiltinDeps(rt)));
  void pluginManager.activateAll().then(() => finishBootstrap(rt));
  wireShellEventsAndLocale(rt);
  wireSideViewButtons(rt);
  wireChangedCounts(rt);
  wireSoloTitle(rt);

  registerWorkbenchFallbackControls(rt);

  wireLoginGate(rt);
}

function registerWorkbenchFallbackControls(rt: AppRuntime): void {
  const { commands, overlays, shell, state } = rt;
  commands.register('workbench.resetLayout', () => shell.resetLayout(), { title: 'Reset Layout' });
  commands.register('workbench.toggleTerminal', () => void commands.execute(TERMINAL_TOGGLE_COMMAND));
  overlays.registerFallback(() => {
    const editor = focusedSession(state)?.editor ?? null;
    if (editor?.composer?.isHintsOpen()) {
      editor.composer.closeHints();
      return true;
    }
    if (editor?.transcript?.btw.isOpen()) {
      editor.transcript.btw.close(true);
      return true;
    }
    return false;
  });
}

function recordUsage(rt: AppRuntime): UsageRecorder {
  const { commands, shell, state } = rt;
  const names = (list: readonly string[]): string[] => list.flatMap((id) => usageName(id) ?? []);
  const usage = new UsageRecorder({
    doc: document,
    win: window,
    send: postUsage,
    topic: () => state.topic,
    device: () => (shell.getMode() === 'desktop' ? 'desktop' : 'phone'),
    views: () => shell.shownKinds(),
    known: () => ({
      version: usageName(rt.boot.version) ?? 'unknown',
      commands: names(commands.list().map((c) => c.id)),
      views: names(shell.knownKinds()),
    }),
  });
  usage.watchCommands(commands);
  setRequestListener((...request) => usage.requested(...request));
  const sync = (): void => {
    if (state.bootstrapped) usage.syncViews();
  };
  shell.dock.onDidLayoutChange(sync);
  shell.dock.onDidActivePanelChange(sync);
  return usage;
}

function dropPinnedIfNonDesktop(rt: AppRuntime): void {
  if (rt.shell.getMode() === 'desktop') return;
  for (const s of [...rt.state.sessions.values()]) {
    if (s.pinned) rt.shell.dock.removePanel(s.panelId);
  }
}

function reconcileRestoredMainSession(rt: AppRuntime, urlTopic: string): void {
  const { state } = rt;
  const restoredMain = mainSession(state);
  if (restoredMain) {
    const targetId = urlTopic || restoredMain.topicId;
    if (targetId && targetId !== restoredMain.topicId) {
      resetSessionView(restoredMain, targetId);
      ensureTopicEditorOpen(rt, targetId);
    } else if (targetId) {
      state.topic = targetId;
    }
    return;
  }
  if (state.sessions.size === 0 || (urlTopic && sessionsForTopic(state, urlTopic).length === 0)) {
    ensureTopicEditorOpen(rt, urlTopic || state.topic);
  }
}

function finishBootstrap(rt: AppRuntime): void {
  const { shell, state } = rt;
  const soloPluginView = shell.isSolo() ? parsePluginViewSoloQuery(location.search) : null;
  if (soloPluginView) {
    state.bootstrapped = true;
    void rt.commands.execute(CMD_GATEWAY_PLUGINS_OPEN_VIEW, soloPluginView);
    rt.streamClient.connect();
    return;
  }
  const restored = shell.restoreLayout();
  dropPinnedIfNonDesktop(rt);
  shell.views.reveal('topics', { openPart: !restored && shell.getMode() === 'desktop' });
  reconcileRestoredMainSession(rt, new URLSearchParams(location.search).get('t') || '');
  const activePanel = shell.dock.getActiveGroupPanel();
  const activeSession = activePanel ? state.sessions.get(activePanel) : undefined;
  if (activePanel && activeSession) {
    state.focusedPanelId = activePanel;
    if (activeSession.topicId) state.topic = activeSession.topicId;
  }
  wireMobileMore(rt);
  const initialSessions: Array<{ session: TopicEditorSession; topicId: string; token: number }> = [];
  for (const session of state.sessions.values()) {
    if (!session.topicId) continue;
    session.editor?.composer?.loadDraftIfEmpty(session.topicId);
    initialSessions.push({ session, topicId: session.topicId, token: session.enterToken });
  }
  state.bootstrapped = true;
  rt.usage?.syncViews();
  wireLaunchRefresh(rt);
  wireTopicHistory(rt);
  startBootstrapStream(rt, initialSessions);
  const initialPluginView = parsePluginViewQuery(location.search);
  if (initialPluginView) {
    void rt.commands.execute(CMD_GATEWAY_PLUGINS_OPEN_VIEW, initialPluginView);
  }
}

function startBootstrapStream(
  rt: AppRuntime,
  initialSessions: ReadonlyArray<{ session: TopicEditorSession; topicId: string; token: number }>,
): void {
  if (initialSessions.length === 0 || !rt.cacheService.isDbAvailable()) {
    rt.streamClient.connect();
    return;
  }
  let connected = false;
  let resumeAny = false;
  const startStream = (): void => {
    if (connected) return;
    connected = true;
    rt.streamClient.connect(resumeAny);
  };
  const timer = setTimeout(startStream, LOCAL_CACHE_WAIT_MS);
  void Promise.all(
    initialSessions.map(({ session, topicId, token }) =>
      rt.cacheService.get(topicId).then((c) => {
        if (
          !c ||
          !c.msgs.length ||
          topicId !== session.topicId ||
          rt.state.sessions.get(session.panelId) !== session ||
          token !== session.enterToken ||
          (session.panelId === MAIN_PANEL_ID && rt.state.creatingTopic)
        ) {
          return;
        }
        const canResume = !connected && Boolean(c.last && c.epoch);
        if (canResume && c.epoch > rt.state.epoch) {
          // Seed epoch before adopting so older-run history messages and pre-`resumed` replays key accurately.
          rt.state.epoch = c.epoch;
        }
        adoptCachedCopy(rt, session, topicId, c, canResume);
        session.editor?.composer?.showUnsent(topicId);
        if (canResume) {
          rt.streamClient.setLastEventId(c.last, topicId);
          session.settleOnResume = true;
          resumeAny = true;
        }
      }),
    ),
  ).then(() => {
    clearTimeout(timer);
    startStream();
  });
}

const TERMINAL_TOOL = 'terminal';
const ASIDE_TOOL = 'aside';
const BROWSER_TOOL = 'browser';
/** The activity button of the browser plugin (features/gateway-plugins/entries-controller.ts entryKey). */
const BROWSER_ACTIVITY_PREFIX = 'gw-plugin-entry:browsermux:';
const CHANGES_VIEW = 'changes';
const PROJECT_FILES_VIEW = 'project-files';

function topicToolDescriptor(shell: WorkbenchShell, tool: TopicToolContribution, topic: TopicInfo): TopicEditorToolDescriptor {
  return {
    id: tool.id,
    title: tool.titleForTopic ? tool.titleForTopic(topic) : titleText(tool.title),
    icon: tool.icon,
    active:
      shell.isPartVisible(tool.defaultPart) && shell.dock.getActivePartPanel(tool.defaultPart) === `tool:${tool.id}`,
    badge: tool.badge?.(topic) ?? null,
    ...(tool.danger ? { danger: true } : {}),
    disabledReason: tool.disabled?.(topic),
    hint: tool.hint?.(topic),
  };
}

/** What belongs to the topic's own project. A page that is about every topic has its place in a side bar. */
function quickTools(rt: AppRuntime, topic: TopicInfo): TopicEditorToolDescriptor[] {
  const { shell, registry } = rt;
  const out: TopicEditorToolDescriptor[] = [];
  if (topic.dir?.path) {
    if (rt.boot.files) {
      out.push({ id: PROJECT_FILES_VIEW, title: tr('quick.files'), icon: 'folder', active: shell.isViewShowing(PROJECT_FILES_VIEW) });
    }
    out.push({
      id: CHANGES_VIEW,
      title: tr('git.title'),
      icon: 'git',
      active: shell.isViewShowing(CHANGES_VIEW),
      badge: rt.changedCounts.get(topic.id),
    });
  }
  const terminal = registry.listAvailableTopicTools(topic).find((tool) => tool.id === TERMINAL_TOOL);
  if (terminal) out.push(topicToolDescriptor(shell, terminal, topic));
  const browser = browserActivity(registry);
  if (browser) out.push({ id: BROWSER_TOOL, title: titleText(browser.title), icon: browser.icon });
  if (topic.agent) out.push({ id: ASIDE_TOOL, title: tr('quick.aside'), icon: 'chat' });
  return out;
}

/** The browser plugin's own way in, there only while the plugin is installed and offers it. */
function browserActivity(registry: AppRuntime['registry']): ActivityContribution | undefined {
  return registry.listActivities().find((a) => a.id.startsWith(BROWSER_ACTIVITY_PREFIX) && a.onClick);
}

function toggleQuickTool(rt: AppRuntime, toolId: string, topicId: string): void {
  if (toolId === BROWSER_TOOL) {
    browserActivity(rt.registry)?.onClick?.();
    return;
  }
  if (toolId === ASIDE_TOOL) {
    const shown = sessionsForTopic(rt.state, topicId);
    (shown.find((s) => s.panelId === rt.state.focusedPanelId) ?? shown[0])?.editor?.startAside();
    return;
  }
  if (toolId === TERMINAL_TOOL) rt.shell.tools.toggle(toolId, { topicId });
  else rt.shell.toggleView(toolId);
  for (const s of rt.state.sessions.values()) s.editor?.refreshHeader();
}

function createChangedCounts(state: AppRuntime['state']): ChangedCounts {
  return new ChangedCounts({
    // Nobody asked for this number: a sign-in that ran out is for the next thing the person does to tell.
    api: createApiClient({ onUnauthorized: () => {} }),
    activeTopic: () => {
      const topic = topicById(state, state.topic);
      return topic?.dir?.path ? { id: topic.id, running: Boolean(topic.running) } : undefined;
    },
    visible: () => document.visibilityState !== 'hidden',
  });
}

function plainTextFromHtml(rawHtml: string): string {
  if (!rawHtml) return '';
  const tpl = document.createElement('template');
  tpl.innerHTML = rawHtml;
  return (tpl.content.textContent ?? '').replace(/\s+/g, ' ').trim();
}

function lookupTopicTurnMessage(
  state: AppRuntime['state'],
  topicId: string,
  turn: number,
): { readonly text?: string; readonly msgId?: string } | null {
  const session =
    sessionsForTopic(state, topicId).find((s) => s.panelId === state.focusedPanelId) ??
    sessionsForTopic(state, topicId)[0];
  if (!session) return null;
  const msgs = Object.values(session.data)
    .filter((m): m is NonNullable<typeof m> => Boolean(m))
    .sort((a, b) => (a.at || 0) - (b.at || 0));
  const replyIdx = msgs.findIndex((m) => !m.own && m.turnChanges?.turn === turn);
  if (replyIdx >= 0) {
    for (let i = replyIdx - 1; i >= 0; i--) {
      const prev = msgs[i];
      if (prev?.own) return { text: plainTextFromHtml(prev.html || ''), msgId: prev.id };
    }
    const reply = msgs[replyIdx];
    if (reply?.id) return { msgId: reply.id };
  }
  const rewindMatch = msgs.find((m) => m.own && m.rewindTurn === turn);
  if (rewindMatch) return { text: plainTextFromHtml(rewindMatch.html || ''), msgId: rewindMatch.id };
  return null;
}

function wireChangedCounts(rt: AppRuntime): void {
  const { changedCounts } = rt;
  const sync = (): void => changedCounts.sync();
  rt.events.on('topic.active', sync);
  rt.events.on('topic.list', sync);
  rt.events.on('topic.message', ({ topicId, message }) => {
    const tc = (message as { turnChanges?: { files?: unknown } } | null)?.turnChanges;
    if (topicId && typeof tc?.files === 'number') changedCounts.record(topicId, tc.files);
  });
  document.addEventListener('visibilitychange', sync);
  changedCounts.onDidChange(() => {
    for (const s of rt.state.sessions.values()) s.editor?.refreshHeader();
  });
}

function sideViewDescriptors(shell: WorkbenchShell): TopicEditorToolDescriptor[] {
  return shell.panelActivities().map(({ item, open }) => ({
    id: item.view,
    title: titleText(item.title),
    icon: item.icon,
    active: open,
    badge: item.badge?.() ?? null,
  }));
}

// The phone's topic header carries the right side's toggle and the buttons for views moved into the
// panel; repaint it only when one of them opened, closed or changed its badge, not on every layout tick.
function wireSideViewButtons(rt: AppRuntime): void {
  let last = '';
  const sync = (): void => {
    const quick = [rt.shell.isViewShowing(PROJECT_FILES_VIEW), rt.shell.isViewShowing(CHANGES_VIEW), rt.shell.isPartVisible('panel')];
    const sig = JSON.stringify([rt.shell.getMode(), sideViewDescriptors(rt.shell), rt.shell.secondaryToggleState() ?? null, quick]);
    if (sig === last) return;
    last = sig;
    for (const s of rt.state.sessions.values()) s.editor?.refreshHeader();
  };
  rt.shell.dock.onDidLayoutChange(sync);
  rt.registry.onDidChangeActivityBadges(sync);
  rt.registry.onDidChangeActivity(sync);
  rt.shell.onDidModeChange(sync);
}

function wireShellEventsAndLocale(rt: AppRuntime): void {
  const { shell, state, events } = rt;
  // The switch itself draws the lists again; the layout events after it need not.
  events.on('topic.active', () => {
    state.onScreenSig = onScreenSig(rt);
  });
  shell.dock.onDidActivePanelChange((ref) => {
    if (ref && state.sessions.has(ref.id)) setFocusedTopicSession(rt, ref.id);
    syncOnScreen(rt);
  });
  shell.dock.onDidLayoutChange(() => {
    if (state.bootstrapped) markVisibleTopicsRead(rt);
    syncOnScreen(rt);
  });
  document.addEventListener('visibilitychange', () => syncOnScreen(rt));
  shell.onDidModeChange(() => dropPinnedIfNonDesktop(rt));
  onLocaleChange((locale) => {
    applyDomI18n(document);
    events.emit('locale.change', { locale });
    for (const s of state.sessions.values()) {
      // First: the controllers after it write their own text over some of these.
      if (s.editor) paintTopicEditorTexts(s.editor.els);
      s.editor?.transcript?.refreshI18n();
      s.editor?.composer?.onLocaleChange();
      s.editor?.status?.onLocaleChange();
      s.editor?.refreshHeader();
    }
    shell.statusBarApi.refresh();
    shell.refreshViewTitles();
    shell.refreshMobileTabs();
    syncMobileMoreState(rt);
  });
}

bootstrap();
