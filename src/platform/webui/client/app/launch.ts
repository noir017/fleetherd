import { withCurrentWorkdir, type WorkdirMkdirRequest } from '../components/workdirpicker/index.js';
import type { TopicEditorElements } from '../features/topic/editor/index.js';
import type { LaunchSnapshot } from '../features/topic/launch-cache.js';
import type { LaunchChoice, WorkdirScreen } from '../features/topic/transcript/index.js';
import { t as tr } from '../i18n/index.js';
import { pageFetch, post } from '../services/api.js';
import { cacheWorkdirScreen, paintTopicList, pendingLaunch } from './drafts.js';
import { mainSession } from './sessions.js';
import {
  isDraft,
  topicById,
  type AppRuntime,
  type AppState,
  type PendingTopic,
  type TopicEditorSession,
} from './state.js';

/** How often an open page checks whether its launch snapshot is an hour old (`maybeRefreshLaunch`). */
export const LAUNCH_CHECK_MS = 5 * 60_000;

/**
 * The draft's launcher from the cache, as its choices left it; placeholder blocks until the first
 * snapshot is here. `late`: drawn over those placeholders once it is.
 */
export function drawDraftLauncher(rt: AppRuntime, session: TopicEditorSession, late = false): void {
  const cache = rt.state.launchCache;
  const banners = session.editor?.transcript?.banners;
  if (late) banners?.clearSkeleton();
  else banners?.resetForTopicSwitch();
  if (!cache.known()) {
    banners?.showSkeleton();
    const token = session.enterToken;
    void refreshLaunch(rt).then((ok) => {
      // Not to be had: an empty new topic still takes a message, which the default agent answers.
      if (!ok && token === session.enterToken && isDraft(session)) session.editor?.transcript?.banners.clearSkeleton();
    });
    return;
  }
  const agents = cache.agents();
  const launch = agents && session.pending ? pendingLaunch(agents, session.pending) : agents;
  session.launch = launch;
  const root = launch ? cache.screen(launch.current) : undefined;
  const cwd = session.pending?.cwd;
  session.seedWorkdir = root ? withCurrentWorkdir(root, cwd ?? (root.root || root.browsing)) : null;
  banners?.syncLaunch(Boolean(launch));
}

/**
 * An answer about `tid` still has its view: that topic — or, asked from a new topic (`tid` ''), the
 * same one since given its id, which keeps the view (`adoptDraftTopic` leaves `enterToken`).
 */
export function answersFor(session: TopicEditorSession, tid: string, token: number): boolean {
  return session.topicId === tid || (!tid && token === session.enterToken);
}

/** A folder listing for the launcher; `tid` '' is a draft, whose folders are asked for by agent alone. */
export function loadLaunchWorkdirs(
  rt: AppRuntime,
  session: TopicEditorSession,
  tid: string,
  agentId: string,
  opts?: {
    readonly dir?: string;
    readonly atRoot?: boolean;
    readonly refresh?: boolean;
    readonly preserveOnError?: boolean;
  },
): void {
  const seq = ++session.launchWdSeq;
  const token = session.enterToken;
  const params = new URLSearchParams({ ...(tid ? { t: tid } : {}), agent: agentId });
  if (opts?.dir) params.set('dir', opts.dir);
  if (opts?.atRoot) params.set('root', '1');
  if (opts?.refresh) params.set('refresh', '1');
  const here = (): boolean => seq === session.launchWdSeq && token === session.enterToken && answersFor(session, tid, token);
  void pageFetch(`api/topics/workdirs?${params.toString()}`, { credentials: 'same-origin' })
    .then((r) => (r.ok ? (r.json() as Promise<WorkdirScreen>) : null))
    .then((screen) => {
      if (screen && typeof screen.browsing === 'string' && !screen.error) {
        cacheWorkdirScreen(rt.state, screen, Boolean(opts?.atRoot));
      }
      if (!here()) return;
      const banners = session.editor?.transcript?.banners;
      if (screen && typeof screen.browsing === 'string') {
        banners?.setLaunchWorkdir(screen, false);
      } else if (opts?.preserveOnError) {
        banners?.setLaunchWorkdirError(tr('common.networkError'));
      } else {
        banners?.setLaunchWorkdir(null, false);
      }
    })
    .catch(() => {
      if (!here()) return;
      const banners = session.editor?.transcript?.banners;
      if (opts?.preserveOnError) banners?.setLaunchWorkdirError(tr('common.networkError'));
      else banners?.setLaunchWorkdir(null, false);
    });
}

export function handleLaunchShown(rt: AppRuntime, session: TopicEditorSession, tid: string, agentId: string): void {
  if (!tid && !session.pending) return;
  const banners = session.editor?.transcript?.banners;
  const seeded = session.seedWorkdir;
  session.seedWorkdir = null;
  if (seeded && seeded.agentId === agentId) {
    banners?.setLaunchWorkdir(seeded, false);
    return;
  }
  const cached = rt.state.launchCache.screen(agentId);
  if (cached && showCachedRoot(rt, session, tid, cached)) return;
  // Never listed (its host did not answer the last snapshot): the one time it is asked for.
  loadLaunchWorkdirs(rt, session, tid, agentId, cached ? { preserveOnError: true } : undefined);
}

/** Draw an agent's cached root for this topic; false when the topic's own folder still has to be asked for. */
export function showCachedRoot(rt: AppRuntime, session: TopicEditorSession, tid: string, cached: WorkdirScreen): boolean {
  const knownCwd = tid ? topicById(rt.state, tid)?.dir?.path : undefined;
  session.editor?.transcript?.banners.setLaunchWorkdir(withCurrentWorkdir(cached, knownCwd || cached.root || cached.browsing), false);
  // A folder chosen earlier that the topic list has not named: only the server knows which.
  return !tid || Boolean(knownCwd) || !session.launch?.cwdChosen;
}

/** An agent's folders in the launcher: from the cache when listed before, else fetched once. */
export function showAgentWorkdir(rt: AppRuntime, session: TopicEditorSession, tid: string, agentId: string): void {
  const banners = session.editor?.transcript?.banners;
  const cached = rt.state.launchCache.screen(agentId);
  if (cached) {
    banners?.setLaunchWorkdir(withCurrentWorkdir(cached, cached.root || cached.browsing), false);
    return;
  }
  banners?.setLaunchWorkdir(null, true);
  loadLaunchWorkdirs(rt, session, tid, agentId, { atRoot: true });
}

export function rollbackAgentChoice(
  session: TopicEditorSession,
  els: TopicEditorElements,
  prevLaunch: LaunchChoice | null,
  prevScreen: WorkdirScreen | null,
  errorMsg: string,
): void {
  ++session.launchWdSeq;
  const banners = session.editor?.transcript?.banners;
  if (prevLaunch && session.launch) {
    session.launch = prevLaunch;
    banners?.setLaunchAgent(prevLaunch.current, { fold: Boolean(prevLaunch.agentChosen) });
  }
  if (prevScreen) banners?.setLaunchWorkdir(prevScreen, false);
  else banners?.setLaunchWorkdir(null, false);
  session.editor?.status?.clearAgentChoice(prevLaunch?.agentChosen ? prevLaunch.current : undefined);
  els.noteEl.textContent = errorMsg;
}

export function selectLaunchAgent(
  rt: AppRuntime,
  session: TopicEditorSession,
  els: TopicEditorElements,
  tid: string,
  agentId: string,
): void {
  const banners = session.editor?.transcript?.banners;
  const prevLaunch = session.launch;
  const prevScreen = banners?.getLaunchWorkdir() ?? null;
  const sameAgent = prevLaunch?.current === agentId;
  const pending = isDraft(session) ? session.pending : null;
  // A draft only remembers the choice; it goes to the server when the topic is opened.
  if (pending) {
    pending.agent = agentId;
    pending.cwd = undefined;
  }

  if (session.launch) session.launch = { ...session.launch, current: agentId, agentChosen: true };
  banners?.setLaunchAgent(agentId, { fold: true });
  session.editor?.status?.onAgentChosen(agentId);
  // Re-confirming the agent already shown keeps its folders as they are.
  if (!(sameAgent && prevScreen?.agentId === agentId)) showAgentWorkdir(rt, session, tid, agentId);

  if (pending) {
    session.editor?.status?.peekOptions();
    paintTopicList(rt);
    return;
  }
  const setupSeq = ++session.launchSetupSeq;
  session.launchSetupTopic = tid;
  void post('api/topics/setup', { topic: tid, agent: agentId }, 1)
    .then((r) => r.json().then((j: { ok?: boolean; agent?: string; cwd?: string; error?: string }) => ({ r, j })))
    .then(({ r, j }) => {
      if (session.topicId !== tid || setupSeq !== session.launchSetupSeq) return;
      if (!r.ok || !j.ok) {
        rollbackAgentChoice(session, els, prevLaunch, prevScreen, j.error || tr('common.networkError'));
        return;
      }
      if (j.cwd) banners?.setLaunchCwd(j.cwd);
      session.editor?.status?.peekOptions();
    })
    .catch(() => {
      if (session.topicId !== tid || setupSeq !== session.launchSetupSeq) return;
      rollbackAgentChoice(session, els, prevLaunch, prevScreen, tr('common.networkError'));
    });
}

export function browseLaunchWorkdir(rt: AppRuntime, session: TopicEditorSession, tid: string, dir: string): void {
  const agentId = session.launch?.current;
  if (!agentId || (!tid && !session.pending)) return;
  const banners = session.editor?.transcript?.banners;
  const cached = rt.state.launchCache.screen(agentId, dir);
  if (cached) {
    const cwd = banners?.getLaunchWorkdir()?.current || cached.root || cached.browsing;
    banners?.setLaunchWorkdir(withCurrentWorkdir(cached, cwd), false);
    return;
  }
  banners?.setLaunchWorkdir(null, true);
  loadLaunchWorkdirs(rt, session, tid, agentId, { dir });
}

export function refreshLaunchWorkdir(rt: AppRuntime, session: TopicEditorSession, tid: string, dir: string): void {
  const agentId = session.launch?.current;
  if (!agentId || (!tid && !session.pending)) return;
  session.editor?.transcript?.banners.setLaunchWorkdir(null, true);
  loadLaunchWorkdirs(rt, session, tid, agentId, { dir, refresh: true, preserveOnError: true });
}

/**
 * Ask the gateway for its launch snapshot (`GET /api/launch`) and keep it. `force` (the launcher's
 * refresh) has it listed afresh and forgets every folder the page had; otherwise the gateway answers
 * from its own copy while that is under an hour old. One ask at a time unless forced.
 */
export function refreshLaunch(rt: AppRuntime, force = false): Promise<boolean> {
  const { state } = rt;
  if (state.launchFetch && !force) return state.launchFetch;
  const asked = pageFetch(`api/launch${force ? '?refresh=1' : ''}`, { credentials: 'same-origin', cache: 'no-store' })
    .then((r) => (r.ok ? (r.json() as Promise<LaunchSnapshot>) : null))
    .then((snap) => {
      if (!snap || !Array.isArray(snap.roots)) return false;
      if (force) state.launchCache.clearScreens();
      state.launchCache.takeSnapshot(snap, Date.now());
      const main = mainSession(state);
      // A draft opened before any snapshot was here is drawn now.
      if (isDraft(main) && !main.launch && !main.editor?.transcript?.banners.hasLaunch()) drawDraftLauncher(rt, main, true);
      return true;
    })
    .catch(() => false)
    .finally(() => {
      if (state.launchFetch === asked) state.launchFetch = null;
    });
  state.launchFetch = asked;
  return asked;
}

/** The hourly ask: only from a page someone has in front of them, and only for a copy an hour old. */
export function maybeRefreshLaunch(rt: AppRuntime): void {
  if (!rt.state.bootstrapped || document.visibilityState === 'hidden') return;
  if (rt.state.launchCache.isStale(Date.now())) void refreshLaunch(rt);
}

export function wireLaunchRefresh(rt: AppRuntime): void {
  document.addEventListener('visibilitychange', () => maybeRefreshLaunch(rt));
  setInterval(() => maybeRefreshLaunch(rt), LAUNCH_CHECK_MS);
}

/**
 * The agent card's refresh: the gateway lists every agent and starting folder again, and every
 * folder the page had is forgotten; the one on screen is shown afresh. With the folder card's own
 * refresh, the only time the launcher asks for what it has already been shown.
 */
export function refreshLaunchAgents(rt: AppRuntime, session: TopicEditorSession, els: TopicEditorElements, tid: string): void {
  const banners = session.editor?.transcript?.banners;
  const token = session.enterToken;
  banners?.setLaunchAgentsBusy(true);
  void refreshLaunch(rt, true).then((ok) => {
    if (token !== session.enterToken) return;
    session.editor?.transcript?.banners.setLaunchAgentsBusy(false);
    if (!ok) {
      els.noteEl.textContent = tr('common.networkError');
      return;
    }
    const agents = rt.state.launchCache.agents();
    if (session.launch && agents) {
      const { agentChosen, cwdChosen, current } = session.launch;
      session.launch = { ...agents, current, ...(agentChosen ? { agentChosen } : {}), ...(cwdChosen ? { cwdChosen } : {}) };
      session.editor?.transcript?.banners.syncLaunch(true);
    }
    showRefreshedWorkdir(rt, session, tid);
  });
}

/** After a refresh, the folder on screen as listed now: the starting folder from the snapshot, any other asked for. */
export function showRefreshedWorkdir(rt: AppRuntime, session: TopicEditorSession, tid: string): void {
  const banners = session.editor?.transcript?.banners;
  const shown = banners?.getLaunchWorkdir();
  const agentId = session.launch?.current;
  if (!shown || !agentId || shown.agentId !== agentId) return;
  const root = rt.state.launchCache.screen(agentId);
  if (root && root.browsing === shown.browsing) {
    banners?.setLaunchWorkdir(withCurrentWorkdir(root, shown.current || root.root || root.browsing), false);
    return;
  }
  refreshLaunchWorkdir(rt, session, tid, shown.browsing);
}

export function setMkdirBusy(picker: HTMLElement, busy: boolean, error?: string): void {
  const input = picker.querySelector<HTMLInputElement>('.wd-mkdir-input');
  const submit = picker.querySelector<HTMLButtonElement>('button[data-wd-mkdir-submit]');
  const err = picker.querySelector<HTMLElement>('.wd-mkdir-err');
  if (input) input.disabled = busy;
  if (submit) {
    submit.disabled = busy;
    submit.textContent = busy ? tr('workdir.creating') : tr('workdir.create');
  }
  if (err) {
    err.textContent = error ?? '';
    err.hidden = !error;
  }
}

export function invalidateWorkdirCache(state: AppState, agentId: string, dir: string): void {
  state.launchCache.dropScreen(agentId, dir);
}

export function createTopicWorkdir(
  rt: AppRuntime,
  session: TopicEditorSession,
  tid: string,
  req: WorkdirMkdirRequest,
): void {
  if (!tid && !isDraft(session)) return;
  const seq = req.mode === 'launch' ? ++session.launchWdSeq : 0;
  const token = session.enterToken;
  setMkdirBusy(req.picker, true);
  const body = { ...(tid ? { topic: tid } : {}), agent: req.agentId, dir: req.dir, name: req.name };
  void post('api/topics/workdirs/mkdir', body, 1)
    .then((r) =>
      r
        .json()
        .catch(() => ({}))
        .then((j: { ok?: boolean; path?: string; screen?: WorkdirScreen; error?: string }) => ({ r, j })),
    )
    .then(({ r, j }) => {
      if (!answersFor(session, tid, token)) return;
      if (req.mode === 'launch' && seq !== session.launchWdSeq) return;
      if (!r.ok || !j.ok) {
        setMkdirBusy(req.picker, false, j.error || tr('common.networkError'));
        req.picker.querySelector<HTMLInputElement>('.wd-mkdir-input')?.focus();
        return;
      }
      invalidateWorkdirCache(rt.state, req.agentId, req.dir);
      if (req.mode === 'launch' && j.screen && typeof j.screen.browsing === 'string') {
        cacheWorkdirScreen(rt.state, j.screen);
        session.editor?.transcript?.banners.setLaunchWorkdir(j.screen, false);
        return;
      }
      setMkdirBusy(req.picker, false);
      const bar = req.picker.querySelector<HTMLElement>('.wd-mkdir');
      if (bar) bar.hidden = true;
      const input = req.picker.querySelector<HTMLInputElement>('.wd-mkdir-input');
      if (input) input.value = '';
      req.picker.querySelector<HTMLButtonElement>('button.wd-refresh')?.click();
    })
    .catch(() => {
      if (!answersFor(session, tid, token)) return;
      if (req.mode === 'launch' && seq !== session.launchWdSeq) return;
      setMkdirBusy(req.picker, false, tr('common.networkError'));
      req.picker.querySelector<HTMLInputElement>('.wd-mkdir-input')?.focus();
    });
}

/** A draft only remembers the folder; it goes to the server with the agent when the topic is opened. */
export function pickDraftWorkdir(session: TopicEditorSession & { pending: PendingTopic }, agentId: string, cwd: string): void {
  const sameAgent = session.pending.agent === agentId;
  session.pending.agent = agentId;
  session.pending.cwd = cwd;
  if (session.launch) session.launch = { ...session.launch, agentChosen: true, cwdChosen: true };
  session.editor?.transcript?.banners.setLaunchCwd(cwd, { fold: true });
  // The strip already reads this agent: picking its folder changes nothing there.
  if (sameAgent) return;
  session.editor?.status?.onAgentChosen(agentId);
  session.editor?.status?.peekOptions();
}

export function pickLaunchWorkdir(
  rt: AppRuntime,
  session: TopicEditorSession,
  els: TopicEditorElements,
  tid: string,
  cwd: string,
): void {
  const agentId = session.launch?.current;
  if (!agentId || (!tid && !session.pending)) return;
  // Cancel any in-flight background directory refresh so it cannot overwrite the chosen path.
  ++session.launchWdSeq;
  if (isDraft(session)) {
    pickDraftWorkdir(session, agentId, cwd);
    paintTopicList(rt);
    return;
  }
  if (session.launch) session.launch = { ...session.launch, agentChosen: true, cwdChosen: true };
  session.editor?.transcript?.banners.setLaunchCwd(cwd, { fold: true });
  session.editor?.status?.onAgentChosen(agentId);
  const setupSeq = ++session.launchSetupSeq;
  session.launchSetupTopic = tid;
  void post('api/topics/setup', { topic: tid, agent: agentId, cwd }, 1)
    .then((r) => r.json().then((j: { ok?: boolean; agent?: string; cwd?: string; error?: string }) => ({ r, j })))
    .then(({ r, j }) => {
      if (session.topicId !== tid || setupSeq !== session.launchSetupSeq) return;
      if (!r.ok || !j.ok) {
        els.noteEl.textContent = j.error || tr('common.networkError');
        return;
      }
      if (j.cwd) session.editor?.transcript?.banners.setLaunchCwd(j.cwd);
      session.editor?.status?.peekOptions();
    })
    .catch(() => {
      if (session.topicId !== tid || setupSeq !== session.launchSetupSeq) return;
      els.noteEl.textContent = tr('common.networkError');
    });
}
