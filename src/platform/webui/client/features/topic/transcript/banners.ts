import { addDisposableListener } from '../../../base/dom.js';
import { type Disposable, DisposableStore } from '../../../base/lifecycle.js';
import { agentCardsHtml, chosenMarks, offlineMarks, type OfflineMarks } from '../../../components/agentpicker/index.js';
import { setWorkdirMarkup, unmountWorkdirIndexes, withCurrentWorkdir, workdirPickerHtml } from '../../../components/workdirpicker/index.js';
import { t as tr } from '../../../i18n/index.js';
import { text } from '../../../services/api.js';
import type {
  LaunchChoice,
  OfflineMachine,
  TranscriptIcons,
  TranscriptMessage,
  TranscriptTopicLike,
  WorkdirScreen,
} from './types.js';

export const SKELETON_HTML =
  '<div class="sk own"><i style="width:34%"></i></div>' +
  '<div class="sk"><i style="width:86%"></i><i style="width:73%"></i><i style="width:41%"></i></div>' +
  '<div class="sk own"><i style="width:52%"></i><i style="width:28%"></i></div>' +
  '<div class="sk"><i style="width:79%"></i><i style="width:62%"></i></div>';

export function forkNoteSignature(
  cur: TranscriptTopicLike | null | undefined,
  src: TranscriptTopicLike | null | undefined,
): string {
  if (!cur || !src) return '';
  return `${src.id}|${cur.forkTurn || ''}|${src.title || ''}`;
}

export function forkNoteMarkup(
  src: TranscriptTopicLike,
  forkTurn: number | undefined,
  icons: TranscriptIcons,
): string {
  return (
    (icons.icon.fork ?? '') +
    `<span>${text(tr('topic.forkedFromPrefix'))}</span>` +
    `<span class="fork-src">${text(src.title || tr('common.untitled'))}</span>` +
    (forkTurn ? `<span>${text(tr('topic.forkedTurn', { turn: forkTurn }))}</span>` : '')
  );
}

export interface LaunchFoldState {
  readonly agents?: boolean;
  readonly workdir?: boolean;
}

export type LaunchFoldPart = 'agents' | 'workdir';

function launchHeadHtml(choice: LaunchChoice, icons: TranscriptIcons, folded: boolean): string {
  const refreshLabel = tr('chat.launchRefresh');
  return (
    '<div class="ap-head"><div class="ap-title-row">' +
    `<span class="ap-title">${icons.icon.bot ?? ''}<span>${text(tr('chat.launchTitle'))}</span></span>` +
    '<span class="ap-head-right">' +
    `<span class="ap-meta launch-choice-agent" title="${text(tr('chat.launchAgentLabel'))}">${text(choice.current)}</span>` +
    `<button type="button" class="ap-act launch-refresh" data-launch-refresh="1" title="${text(refreshLabel)}" aria-label="${text(refreshLabel)}"${folded ? ' hidden' : ''}>${icons.icon.refresh ?? ''}</button>` +
    `<span class="launch-choice"${folded ? '' : ' hidden'}>` +
    `<button type="button" class="launch-choice-change" data-launch-unfold="agents">${text(tr('chat.launchChange'))}</button></span>` +
    '</span></div>' +
    `<div class="ap-hint launch-sub"${folded ? ' hidden' : ''}>${text(tr('chat.launchSubPrefix'))}<b>${text(choice.current)}</b>${text(tr('chat.launchSubSuffix'))}</div>` +
    '</div>'
  );
}

export function launchHtml(
  choice: LaunchChoice,
  icons: TranscriptIcons,
  offline: OfflineMarks,
  _cwd = '',
  fold: LaunchFoldState = {},
): string {
  const cards = agentCardsHtml({
    groups: choice.groups,
    current: choice.current,
    icons,
    offline,
    tag: tr('chat.defaultTag'),
    titlePrefix: '/agent ',
  });
  return (
    `<div class="agent-picker${fold.agents ? ' folded' : ''}">${launchHeadHtml(choice, icons, Boolean(fold.agents))}` +
    `<div class="launch-agents"${fold.agents ? ' hidden' : ''}>${cards}</div></div>` +
    '<div class="launch-wd" hidden></div>'
  );
}

export interface BannersDeps {
  readonly log: HTMLElement;
  readonly machineNoteEl: HTMLElement;
  readonly forkNote: HTMLElement;
  readonly getTopic: () => string;
  readonly getTopics: () => readonly TranscriptTopicLike[];
  readonly topicById: (id: string) => TranscriptTopicLike | null | undefined;
  readonly getData: () => Readonly<Record<string, TranscriptMessage | undefined>>;
  readonly getEls: () => Readonly<Record<string, HTMLElement | undefined>>;
  readonly isSynced: () => boolean;
  readonly isStale: () => boolean;
  readonly isTranscriptDamaged?: () => boolean;
  readonly getLaunch: () => LaunchChoice | null;
  readonly isHistory: (m: TranscriptMessage | undefined) => boolean;
  readonly getIcons: () => TranscriptIcons;
  readonly formatStatusClock: (ms: number) => string;
  readonly paintTopics: () => void;
  readonly paintStatus: () => void;
  readonly switchTopic: (id: string) => void;
  readonly isNarrow: () => boolean;
  readonly setSidebar: (open: boolean) => void;
  readonly onLaunchShown?: (agentId: string) => void;
}

export interface BannersController extends Disposable {
  showSkeleton(): void;
  clearSkeleton(): void;
  hasMessages(): boolean;
  syncEmptyNote(): void;
  syncLaunch(want: boolean): void;
  hasLaunch(): boolean;
  getLaunchWorkdir(): WorkdirScreen | null;
  setLaunchAgentsBusy(busy: boolean): void;
  setLaunchAgent(agentId: string, opts?: { readonly fold?: boolean }): void;
  setLaunchWorkdir(screen: WorkdirScreen | null, loading?: boolean): void;
  clearLaunchWorkdirLoading(): void;
  setLaunchWorkdirError(error: string): void;
  setLaunchCwd(cwd: string, opts?: { readonly fold?: boolean }): void;
  unfoldLaunch(part?: LaunchFoldPart): void;
  takeMachines(list: readonly OfflineMachine[] | null | undefined): boolean;
  setMachines(list: readonly OfflineMachine[] | null | undefined): void;
  offSince(name: string): number;
  offWhen(at: number): string;
  offTitle(name: string): string;
  paintMachineNote(): void;
  paintForkNote(cur: TranscriptTopicLike | null | undefined): void;
  attachForkNoteClick(): Disposable;
  placeDivider(): void;
  showSyncing(): void;
  clearSyncing(): void;
  getSyncingEl(): HTMLElement | null;
  resetForTopicSwitch(): void;
  /** The new topic on screen was given its id: the launcher drawn for it is that topic's. */
  adoptTopic(id: string): void;
  refreshI18n(): void;
}

/** What the launcher draws from a choice, whatever order its fields came in: equal means nothing to redraw. */
function launchSig(launch: LaunchChoice): string {
  return JSON.stringify([launch.current, Boolean(launch.agentChosen), Boolean(launch.cwdChosen), launch.groups]);
}

class BannersControllerImpl implements BannersController {
  private readonly _deps: BannersDeps;
  private _skeleton = false;
  private _emptyEl: HTMLElement | null = null;
  private _launchEl: HTMLElement | null = null;
  private _launchSig = '';
  private _launchWorkdir: WorkdirScreen | null = null;
  private _launchFoldTopic = '';
  private _agentsFolded = false;
  private _wdFolded = false;
  private _launchCwd = '';
  private _dividerEl: HTMLElement | null = null;
  private _syncingEl: HTMLElement | null = null;
  private _forkNoteKey = '';
  private _offline: OfflineMarks;
  private _offlineSig = '[]';
  private readonly _disposables = new DisposableStore();

  constructor(deps: BannersDeps) {
    this._deps = deps;
    this._offline = offlineMarks([], deps.formatStatusClock);
  }

  offSince(name: string): number {
    return this._offline.offSince(name);
  }

  offWhen(at: number): string {
    return this._offline.offWhen(at);
  }

  offTitle(name: string): string {
    return this._offline.offTitle(name);
  }

  clearSkeleton(): void {
    if (!this._skeleton) return;
    this._skeleton = false;
    this._deps.log.innerHTML = '';
    this._emptyEl = null;
    this._launchEl = null;
    this._launchSig = '';
    this._launchWorkdir = null;
    this._dividerEl = null;
    this._syncingEl = null;
  }

  showSkeleton(): void {
    if (this._deps.log.firstChild) return;
    this._deps.log.innerHTML = SKELETON_HTML;
    this._skeleton = true;
  }

  hasMessages(): boolean {
    const els = this._deps.getEls();
    for (const k in els) {
      if (Object.prototype.hasOwnProperty.call(els, k)) return true;
    }
    return false;
  }

  hasLaunch(): boolean {
    return Boolean(this._launchEl);
  }

  getLaunchWorkdir(): WorkdirScreen | null {
    return this._launchWorkdir;
  }

  setLaunchAgentsBusy(busy: boolean): void {
    const btn = this._launchEl?.querySelector<HTMLButtonElement>('.launch-refresh');
    if (!btn) return;
    btn.disabled = busy;
    btn.classList.toggle('busy', busy);
  }

  clearLaunchWorkdirLoading(): void {
    const host = this._launchEl?.querySelector<HTMLElement>('.launch-wd');
    if (host) host.classList.remove('loading');
    const refreshBtn = host?.querySelector<HTMLButtonElement>('.wd-refresh');
    if (refreshBtn) {
      refreshBtn.disabled = false;
      refreshBtn.classList.remove('busy');
    }
  }

  setLaunchWorkdirError(error: string): void {
    if (!this._launchWorkdir) {
      this.clearLaunchWorkdirLoading();
      return;
    }
    this.setLaunchWorkdir({ ...this._launchWorkdir, error }, false);
  }

  getSyncingEl(): HTMLElement | null {
    return this._syncingEl;
  }

  paintMachineNote(): void {
    const curTopic = this._deps.getTopic();
    const topics = this._deps.getTopics();
    let cur: TranscriptTopicLike | null = null;
    for (let i = 0; i < topics.length; i++) {
      const row = topics[i];
      if (row && row.id === curTopic) {
        cur = row;
        break;
      }
    }
    const name = cur && cur.dir && cur.dir.host ? cur.dir.host : '';
    const off = this.offSince(name);
    if (!off || this._launchEl) {
      this._deps.machineNoteEl.hidden = true;
      this._deps.machineNoteEl.innerHTML = '';
      return;
    }
    this._deps.machineNoteEl.innerHTML =
      (this._deps.getIcons().icon.offline ?? '') +
      `<span>${text(tr('chat.machineOfflineNote', { name, when: this.offWhen(off) }))}</span>`;
    this._deps.machineNoteEl.title = this.offTitle(name);
    this._deps.machineNoteEl.hidden = false;
  }

  syncLaunch(want: boolean): void {
    const launch = this._deps.getLaunch();
    const active = want && Boolean(launch);
    const s = active && launch ? launchSig(launch) + this._offlineSig : '';
    if (s === this._launchSig && active === Boolean(this._launchEl)) return;
    const topicId = this._deps.getTopic();
    const sameTopic = active && topicId === this._launchFoldTopic;
    const keptWd = sameTopic ? this._launchWorkdir : null;
    const keptCwd = sameTopic ? this._launchCwd : '';
    if (!sameTopic) this._resetLaunchFold(active ? topicId : '', active ? launch : null);
    this._teardownLaunchEl();
    if (active && launch) this._mountLaunchEl(launch, topicId, keptWd, keptCwd, s);
    this._deps.paintStatus();
    this.paintMachineNote();
  }

  private _resetLaunchFold(topicId: string, launch?: LaunchChoice | null): void {
    this._launchFoldTopic = topicId;
    this._agentsFolded = Boolean(launch?.agentChosen);
    this._wdFolded = Boolean(launch?.cwdChosen);
    this._launchCwd = '';
  }

  private _teardownLaunchEl(): void {
    if (this._launchEl) unmountWorkdirIndexes(this._launchEl);
    if (this._launchEl?.parentNode) {
      this._launchEl.parentNode.removeChild(this._launchEl);
    }
    this._launchEl = null;
    this._launchSig = '';
    this._launchWorkdir = null;
  }

  private _mountLaunchEl(
    launch: LaunchChoice,
    topicId: string,
    keptWd: WorkdirScreen | null,
    keptCwd: string,
    sig: string,
  ): void {
    this.clearSkeleton();
    this._launchEl = this._deps.log.ownerDocument.createElement('div');
    this._launchEl.className = 'launch';
    const cwd = keptCwd || (this._deps.topicById(topicId)?.dir?.path ?? '');
    this._launchCwd = cwd;
    this._launchEl.innerHTML = launchHtml(
      launch,
      this._deps.getIcons(),
      this._offline,
      cwd,
      { agents: this._agentsFolded, workdir: this._wdFolded },
    );
    this._deps.log.appendChild(this._launchEl);
    this._launchSig = sig;
    if (keptWd) this.setLaunchWorkdir(keptWd);
    else this._syncLaunchFoldDom();
    this._deps.onLaunchShown?.(launch.current);
  }

  setLaunchAgent(agentId: string, opts?: { readonly fold?: boolean }): void {
    if (!this._launchEl) return;
    const icons = this._deps.getIcons();
    const cards = this._launchEl.querySelectorAll<HTMLButtonElement>('button[data-agent]');
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      if (!card) continue;
      const on = card.getAttribute('data-agent') === agentId;
      card.classList.toggle('def', on);
      const top = card.querySelector('.ac-top');
      if (!top) continue;
      top.querySelector('.ac-tag')?.remove();
      top.querySelector('.ac-check')?.remove();
      if (on) top.insertAdjacentHTML('beforeend', chosenMarks(tr('chat.defaultTag'), icons));
    }
    const subB = this._launchEl.querySelector('.launch-sub b');
    if (subB) subB.textContent = agentId;
    const choiceAgent = this._launchEl.querySelector('.launch-choice-agent');
    if (choiceAgent) choiceAgent.textContent = agentId;
    const launch = this._deps.getLaunch();
    if (launch) this._launchSig = launchSig(launch) + this._offlineSig;
    if (opts?.fold !== undefined) {
      this._agentsFolded = opts.fold;
      this._syncLaunchFoldDom();
    }
  }

  setLaunchWorkdir(screen: WorkdirScreen | null, loading = false): void {
    if (!this._launchEl) return;
    const host = this._launchEl.querySelector<HTMLElement>('.launch-wd');
    if (!host) return;
    host.classList.toggle('loading', loading);
    const existingRefresh = host.querySelector<HTMLButtonElement>('.wd-refresh');
    if (existingRefresh) {
      existingRefresh.disabled = loading;
      existingRefresh.classList.toggle('busy', loading);
    }
    if (screen) {
      this._launchWorkdir = screen;
      const cwd = screen.current || screen.browsing;
      if (cwd) this._launchCwd = cwd;
      setWorkdirMarkup(
        host,
        workdirPickerHtml(screen, this._deps.getIcons(), {
          kind: 'launch',
          folded: this._wdFolded,
          selectedPath: this._launchCwd || cwd,
        }),
      );
      this._syncLaunchFoldDom();
    } else if (!loading) {
      this._launchWorkdir = null;
      setWorkdirMarkup(host, '');
      this._syncLaunchFoldDom();
    }
  }

  setLaunchCwd(cwd: string, opts?: { readonly fold?: boolean }): void {
    if (!this._launchEl || !cwd) return;
    this._launchCwd = cwd;
    if (opts?.fold !== undefined) this._wdFolded = opts.fold;
    const launch = this._deps.getLaunch();
    if (launch) this._launchSig = launchSig(launch) + this._offlineSig;
    if (this._launchWorkdir) {
      this._launchWorkdir = withCurrentWorkdir(this._launchWorkdir, cwd);
      const host = this._launchEl.querySelector<HTMLElement>('.launch-wd');
      if (host) {
        setWorkdirMarkup(
          host,
          workdirPickerHtml(this._launchWorkdir, this._deps.getIcons(), {
            kind: 'launch',
            folded: this._wdFolded,
            selectedPath: cwd,
          }),
        );
      }
    }
    this._syncLaunchFoldDom();
  }

  unfoldLaunch(part?: LaunchFoldPart): void {
    if (!this._launchEl) return;
    if (!part || part === 'agents') this._agentsFolded = false;
    if (!part || part === 'workdir') this._wdFolded = false;
    this._syncLaunchFoldDom();
  }

  private _syncAgentsFoldDom(root: HTMLElement): void {
    const folded = this._agentsFolded;
    const parts = [['.launch-choice', !folded], ['.launch-agents', folded], ['.launch-sub', folded], ['.launch-refresh', folded]] as const;
    for (const [sel, hidden] of parts) {
      const el = root.querySelector<HTMLElement>(sel);
      if (el) el.hidden = hidden;
    }
    root.querySelector('.agent-picker')?.classList.toggle('folded', folded);
  }

  private _syncLaunchFoldDom(): void {
    if (!this._launchEl) return;
    this._syncAgentsFoldDom(this._launchEl);
    const wdEl = this._launchEl.querySelector<HTMLElement>('.launch-wd');
    if (wdEl) {
      wdEl.hidden = !this._launchWorkdir;
      const picker = wdEl.querySelector<HTMLElement>('.wd-picker');
      if (picker) {
        picker.classList.toggle('folded', this._wdFolded);
        const body = picker.querySelector<HTMLElement>('.wd-body');
        if (body) body.hidden = this._wdFolded;
        const hint = picker.querySelector<HTMLElement>('.wd-hint');
        if (hint) hint.hidden = this._wdFolded;
        const selected = picker.querySelector<HTMLElement>('.wd-selected');
        if (selected) {
          selected.hidden = !this._wdFolded;
          const code = selected.querySelector<HTMLElement>('.wd-path');
          const path = this._launchCwd || this._launchWorkdir?.current || this._launchWorkdir?.browsing || '';
          if (code && path) {
            code.textContent = path;
            code.title = path;
          }
        }
        const wdChange = picker.querySelector<HTMLButtonElement>('[data-launch-unfold="workdir"]');
        if (wdChange) wdChange.hidden = !this._wdFolded;
      }
    }
    this._launchEl.classList.toggle('agents-folded', this._agentsFolded);
    this._launchEl.classList.toggle('wd-folded', this._wdFolded);
  }

  syncEmptyNote(): void {
    const empty = !this.hasMessages();
    this.syncLaunch(Boolean(this._deps.getLaunch()) && empty);
    const damaged = Boolean(this._deps.isTranscriptDamaged?.());
    const noteKey = damaged ? 'chat.transcriptDamagedNote' : this._deps.isStale() && empty && !this._launchEl ? 'chat.emptyNote' : null;
    if (!noteKey) {
      if (this._emptyEl) {
        if (this._emptyEl.parentNode) this._emptyEl.parentNode.removeChild(this._emptyEl);
        this._emptyEl = null;
      }
      return;
    }
    if (!this._emptyEl) {
      this.clearSkeleton();
      this._emptyEl = this._deps.log.ownerDocument.createElement('div');
      this._emptyEl.className = 'empty';
      if (damaged && this._deps.log.firstChild) this._deps.log.insertBefore(this._emptyEl, this._deps.log.firstChild);
      else this._deps.log.appendChild(this._emptyEl);
    }
    this._emptyEl.classList.toggle('damaged', damaged);
    this._emptyEl.textContent = tr(noteKey);
  }

  takeMachines(list: readonly OfflineMachine[] | null | undefined): boolean {
    const items = list ?? [];
    const sigNow = JSON.stringify(items);
    if (sigNow === this._offlineSig) return false;
    this._offline = offlineMarks(items, this._deps.formatStatusClock);
    this._offlineSig = sigNow;
    return true;
  }

  setMachines(list: readonly OfflineMachine[] | null | undefined): void {
    if (!this.takeMachines(list)) return;
    this._deps.paintTopics();
    if (this._launchEl) this.syncLaunch(true);
    this.paintMachineNote();
  }

  paintForkNote(cur: TranscriptTopicLike | null | undefined): void {
    const src = cur && cur.forkOf ? this._deps.topicById(cur.forkOf) : null;
    const key = forkNoteSignature(cur, src);
    if (key === this._forkNoteKey) return;
    this._forkNoteKey = key;
    this._deps.forkNote.hidden = !src;
    if (!src) {
      this._deps.forkNote.innerHTML = '';
      this._deps.forkNote.removeAttribute('data-src');
      return;
    }
    this._deps.forkNote.innerHTML = forkNoteMarkup(src, cur?.forkTurn, this._deps.getIcons());
    this._deps.forkNote.setAttribute('data-src', src.id);
    this._deps.forkNote.title = tr('topic.backTo', { title: src.title || tr('common.untitled') });
  }

  attachForkNoteClick(): Disposable {
    const sub = addDisposableListener(this._deps.forkNote, 'click', () => {
      const id = this._deps.forkNote.getAttribute('data-src');
      if (!id || !this._deps.topicById(id)) return;
      this._deps.switchTopic(id);
      if (this._deps.isNarrow()) this._deps.setSidebar(false);
    });
    this._disposables.add(sub);
    return sub;
  }

  placeDivider(): void {
    const data = this._deps.getData();
    let last: ChildNode | null = null;
    // It says to carry on below, which nobody does in the topic of an iteration's finished job.
    const over = this._deps.topicById(this._deps.getTopic())?.iterate?.state !== undefined;
    for (let n: ChildNode | null = over ? null : this._deps.log.firstChild; n; n = n.nextSibling) {
      const k = n instanceof Element ? n.getAttribute('data-k') : null;
      if (k && this._deps.isHistory(data[k])) last = n;
    }
    if (!last) {
      if (this._dividerEl && this._dividerEl.parentNode) {
        this._dividerEl.parentNode.removeChild(this._dividerEl);
      }
      this._dividerEl = null;
      return;
    }
    if (!this._dividerEl) {
      this._dividerEl = this._deps.log.ownerDocument.createElement('div');
      this._dividerEl.className = 'divider';
      this._dividerEl.textContent = tr('chat.dividerNote');
    }
    if (last.nextSibling !== this._dividerEl) {
      this._deps.log.insertBefore(this._dividerEl, last.nextSibling);
    }
  }

  showSyncing(): void {
    if (this._syncingEl || this._deps.isSynced() || this._skeleton || !this._deps.log.firstChild) {
      return;
    }
    this._syncingEl = this._deps.log.ownerDocument.createElement('div');
    this._syncingEl.className = 'syncing';
    this._syncingEl.innerHTML = `<span class="dots"><i></i><i></i><i></i></span><span>${text(tr('chat.syncNote'))}</span>`;
    this._deps.log.appendChild(this._syncingEl);
  }

  clearSyncing(): void {
    if (this._syncingEl && this._syncingEl.parentNode) {
      this._syncingEl.parentNode.removeChild(this._syncingEl);
    }
    this._syncingEl = null;
  }

  resetForTopicSwitch(): void {
    this._skeleton = false;
    this._emptyEl = null;
    this._launchEl = null;
    this._launchSig = '';
    this._launchWorkdir = null;
    this._launchFoldTopic = '';
    this._agentsFolded = false;
    this._wdFolded = false;
    this._launchCwd = '';
    this._dividerEl = null;
    this._syncingEl = null;
  }

  adoptTopic(id: string): void {
    if (this._launchEl && !this._launchFoldTopic) this._launchFoldTopic = id;
  }

  refreshI18n(): void {
    this._forkNoteKey = '';
    this._launchSig = '';
    if (this._launchEl) this.syncLaunch(true);
    if (this._emptyEl) {
      this._emptyEl.textContent = tr(this._deps.isTranscriptDamaged?.() ? 'chat.transcriptDamagedNote' : 'chat.emptyNote');
    }
    if (this._dividerEl) this._dividerEl.textContent = tr('chat.dividerNote');
    if (this._syncingEl) {
      const sp = this._syncingEl.querySelectorAll('span');
      if (sp[1]) sp[1].textContent = tr('chat.syncNote');
    }
  }

  dispose(): void {
    this._disposables.dispose();
  }
}

export function createBannersController(deps: BannersDeps): BannersController {
  return new BannersControllerImpl(deps);
}
