import type { GitCommitSummary, GitMode, GitStatusFile, TurnChangeTurnSummary } from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { html, nothing, render, type TemplateResult } from '../../base/html.js';
import { DisposableStore } from '../../base/lifecycle.js';
import {
  type FhDropdownElement,
  renderActionBar,
  renderEmptyState,
  renderNotice,
  renderSegmented,
} from '../../components/index.js';
import { renderIcon } from '../../components/shared.js';
import type { PluginContext, TopicInfo } from '../../plugins/api.js';
import type { ApiClient } from '../../services/api.js';
import {
  buildBranchesUrl,
  buildCommitUrl,
  buildLogUrl,
  buildStatusUrl,
  defaultFormatAgo,
  fetchGitJson,
  gitStatusColorVar,
  gitStatusLetter,
  isChangesMode,
  isFilesEnabled,
  isNoRepoError,
  joinRepoPath,
  openDiffEditor,
  openFileInEditor,
  resolveChangesApi,
} from './diff-helpers.js';
import type { CommentDraftStore } from './comment-queue.js';
import { createDiffViewer, type DiffViewerController } from './diff-view.js';
import type { HunkNavState } from './hunk-nav.js';
import type {
  ChangesScope,
  ChangesMode,
  ChangesPluginDeps,
  DiffEditorInput,
  FeaturePanelComponent,
  FeaturePanelInitContext,
  GitBranchesPayload,
  GitCommitDetail,
  GitCommitPayload,
  GitLogPayload,
  GitRepoInfo,
  GitStatusPayload,
} from './types.js';
import {
  buildTurnDiffInput,
  buildTurnListUrl,
  buildTurnStatusUrl,
  CHANGES_SCOPE_STORAGE_KEY,
  createTopicTurnsState,
  flattenTurnFiles,
  isChangesScope,
  renderTopicTurnsView,
  resetTopicTurnsState,
  turnItemKey,
  turnRootKey,
  turnSourceTopicId,
  turnStatusFailureText,
  visibleTurnRoots,
  type TopicTurnsState,
  type TurnFileSelection,
  type TurnListPayload,
  type TurnStatusPayload,
} from './topic-turns.js';

interface EmptyReason {
  readonly title: string;
  readonly description?: string;
  readonly showCommitsAction?: boolean;
}

interface ChangesToolState {
  topicId: string;
  topicRunning: boolean;
  scope: ChangesScope;
  turns: TopicTurnsState;
  mode: ChangesMode;
  base: string;
  branches: string[];
  repo: GitRepoInfo | null;
  files: GitStatusFile[];
  selectedPath: string;
  commits: GitCommitSummary[];
  commitMore: boolean;
  commit: GitCommitDetail | null;
  commitFiles: GitStatusFile[];
  bodyOpen: boolean;
  notice: { text: string; tone: 'err' | 'warn' | 'info' } | null;
  emptyReason: EmptyReason | null;
  loading: boolean;
  mobileDiffOpen: boolean;
  savedListScrollTop: number;
  hunkState: HunkNavState;
  statusSeq: number;
  logSeq: number;
  commitSeq: number;
  disposed: boolean;
}

interface ChangesToolCtx {
  readonly ctx: PluginContext;
  readonly deps: ChangesPluginDeps;
  readonly api: Pick<ApiClient, 'get'>;
  readonly formatAgo: (at: number) => string;
  readonly state: ChangesToolState;
  readonly viewer: DiffViewerController;
  readonly rootEl: HTMLElement;
  readonly headerHost: HTMLElement;
  readonly noticeHost: HTMLElement;
  readonly listHost: HTMLElement;
  readonly previewBarHost: HTMLElement;
  readonly mobileFootHost: HTMLElement;
}

function buildDiffInput(state: ChangesToolState, path: string): DiffEditorInput {
  if (state.commit) {
    const shortRef = state.commit.short || state.commit.sha.slice(0, 7);
    return {
      topicId: state.topicId,
      path,
      ref: shortRef,
      sha: state.commit.sha,
      commitShort: shortRef,
    };
  }
  const mode: GitMode = state.mode === 'commits' ? 'working' : state.mode;
  return {
    topicId: state.topicId,
    path,
    ref: mode === 'working' ? 'working' : state.base || mode,
    mode,
    base: mode === 'working' ? undefined : state.base || undefined,
  };
}

function emptyChangesReason(ctx: PluginContext, mode: ChangesMode, baseName: string): EmptyReason {
  const base = baseName || ctx.i18n.t('git.baseBranchFallback');
  if (mode === 'working') {
    return {
      title: ctx.i18n.t('git.noChanges'),
      description: ctx.i18n.t('git.noChangesWorkingSub'),
      showCommitsAction: true,
    };
  }
  if (mode === 'branch') {
    return {
      title: ctx.i18n.t('git.noChangesBranch', { base }),
      description: ctx.i18n.t('git.noChangesBranchSub', { base }),
      showCommitsAction: true,
    };
  }
  return {
    title: ctx.i18n.t('git.noChangesCommitted', { base }),
    description: ctx.i18n.t('git.noChangesCommittedSub', { base }),
    showCommitsAction: true,
  };
}

function renderFileStats(ctx: PluginContext, file: GitStatusFile): TemplateResult {
  if (file.binary) return html`<span class="fh-changes-stat-del">bin</span>`;
  if (file.statsUnknown) {
    return html`<span class="fh-changes-stat-dim" title=${ctx.i18n.t('git.countsNotReadTitle')}>
      ${ctx.i18n.t('git.countsNotRead')}
    </span>`;
  }
  if (file.additions === 0 && file.deletions === 0) {
    return html`<span class="fh-changes-stat-dim">0</span>`;
  }
  return html`${file.additions > 0
      ? html`<span class="fh-changes-stat-add" style="color:var(--fh-git-add)">+${file.additions}</span>`
      : nothing}${file.deletions > 0
      ? html`<span class="fh-changes-stat-del" style="color:var(--fh-git-del)">\u2212${file.deletions}</span>`
      : nothing}`;
}

function modeLabelText(ctx: PluginContext, mode: ChangesMode): string {
  if (mode === 'branch') return ctx.i18n.t('git.modeBranch');
  if (mode === 'committed') return ctx.i18n.t('git.modeCommitted');
  if (mode === 'commits') return ctx.i18n.t('git.modeCommits');
  return ctx.i18n.t('git.modeWorking');
}

function splitFilePath(path: string): { name: string; dir: string } {
  const idx = path.lastIndexOf('/');
  if (idx < 0) return { name: path, dir: '' };
  return { name: path.slice(idx + 1), dir: path.slice(0, idx) };
}

function activeFileList(state: ChangesToolState): readonly GitStatusFile[] {
  return state.commit ? state.commitFiles : state.files;
}

function hasActiveSelection(state: ChangesToolState): boolean {
  return state.scope === 'topic' ? state.turns.selected !== null : Boolean(state.selectedPath);
}

function saveListScroll(ct: ChangesToolCtx): void {
  if (!ct.state.mobileDiffOpen) ct.state.savedListScrollTop = ct.listHost.scrollTop;
}

function restoreListScroll(ct: ChangesToolCtx): void {
  const top = ct.state.savedListScrollTop;
  ct.listHost.scrollTop = top;
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      if (!ct.state.disposed && !ct.state.mobileDiffOpen) ct.listHost.scrollTop = top;
    });
  }
}

function selectFileInline(ct: ChangesToolCtx, path: string, openMobile: boolean): void {
  const { state } = ct;
  if (!state.topicId) return;
  if (openMobile) saveListScroll(ct);
  state.selectedPath = path;
  if (openMobile) state.mobileDiffOpen = true;
  syncMobileClass(ct);
  paintList(ct);
  paintPreviewChrome(ct);
  void ct.viewer.load(buildDiffInput(state, path));
}

function selectTurnFileInline(ct: ChangesToolCtx, sel: TurnFileSelection, openMobile: boolean): void {
  const { ctx, state } = ct;
  if (!state.topicId) return;
  if (openMobile) saveListScroll(ct);
  state.turns.selected = sel;
  if (openMobile) state.mobileDiffOpen = true;
  syncMobileClass(ct);
  paintList(ct);
  paintPreviewChrome(ct);
  void ct.viewer.load(buildTurnDiffInput(ctx, state.topicId, sel));
}

function syncMobileClass(ct: ChangesToolCtx): void {
  const active = hasActiveSelection(ct.state);
  ct.rootEl.classList.toggle('has-preview', active);
  ct.rootEl.classList.toggle('is-mobile-diff', ct.state.mobileDiffOpen && active);
}

function renderSummaryBar(ct: ChangesToolCtx): TemplateResult | typeof nothing {
  const { ctx, state } = ct;
  const list = activeFileList(state);
  if (list.length === 0) return nothing;
  let adds = 0;
  let dels = 0;
  for (const f of list) {
    if (!f.binary && !f.statsUnknown) {
      adds += f.additions;
      dels += f.deletions;
    }
  }
  const base = state.commit
    ? state.commit.short || state.commit.sha.slice(0, 7)
    : state.mode === 'working'
      ? 'HEAD'
      : state.base || 'HEAD';
  return html`<div class="fh-changes-summary">
    <span>${ctx.i18n.t('changes.summary', { base, count: list.length })}</span>
    <span class="fh-changes-summary-stats">
      <span style="color:var(--fh-git-add)">+${adds}</span>
      <span style="color:var(--fh-git-del)">\u2212${dels}</span>
    </span>
  </div>`;
}

interface PreviewTarget {
  readonly path: string;
  readonly total: number;
  readonly index: number;
  readonly openEditor: () => void;
  readonly stepTo: (nextIndex: number) => void;
}

function resolvePreviewTarget(ct: ChangesToolCtx): PreviewTarget | null {
  const { ctx, state } = ct;
  if (state.scope === 'topic') {
    const sel = state.turns.selected;
    if (!sel) return null;
    const flat = flattenTurnFiles(state.turns, state.topicId, sel.topicId, sel.turn);
    const idx = flat.findIndex((item) => item.rootIndex === sel.rootIndex && item.file.path === sel.path);
    return {
      path: sel.path,
      total: flat.length,
      index: idx,
      openEditor: () => openDiffEditor(ctx, buildTurnDiffInput(ctx, state.topicId, sel)),
      stepTo: (nextIndex) => {
        const next = flat[nextIndex];
        if (next) {
          selectTurnFileInline(
            ct,
            { topicId: next.topicId, turn: next.turn, rootIndex: next.rootIndex, path: next.file.path },
            true,
          );
        }
      },
    };
  }
  if (!state.selectedPath) return null;
  const list = activeFileList(state);
  const idx = list.findIndex((f) => f.path === state.selectedPath);
  return {
    path: state.selectedPath,
    total: list.length,
    index: idx,
    openEditor: () => openDiffEditor(ctx, buildDiffInput(state, state.selectedPath)),
    stepTo: (nextIndex) => {
      const next = list[nextIndex];
      if (next) selectFileInline(ct, next.path, true);
    },
  };
}

function paintPreviewChrome(ct: ChangesToolCtx): void {
  const { ctx, state, previewBarHost, mobileFootHost } = ct;
  if (state.disposed) return;
  const target = resolvePreviewTarget(ct);
  if (!target) {
    render(nothing, previewBarHost);
    render(nothing, mobileFootHost);
    return;
  }
  const { name, dir } = splitFilePath(target.path);
  const hunkTotal = state.hunkState.total;
  const hunkLabel =
    hunkTotal > 0
      ? ctx.i18n.t('changes.hunkCounter', {
          current: state.hunkState.activeIndex >= 0 ? state.hunkState.activeIndex + 1 : 0,
          total: hunkTotal,
        })
      : '';

  render(
    html`<div class="fh-changes-preview-bar">
      <button
        type="button"
        class="fh-btn fh-btn--ghost fh-changes-mobile-back"
        data-changes-mobile-back
        @click=${() => {
          state.mobileDiffOpen = false;
          syncMobileClass(ct);
          restoreListScroll(ct);
        }}
      >${renderIcon(icon('chevronLeft'), 'fh-icon')}<span>${ctx.i18n.t('changes.backToList')}</span></button>
      <div class="fh-changes-preview-meta">
        <span class="fh-changes-preview-name" title=${target.path}>${name}</span>
        ${dir ? html`<span class="fh-changes-preview-dir">${dir}</span>` : nothing}
      </div>
      <div class="fh-changes-preview-acts">
        ${hunkLabel ? html`<span class="fh-diff-hunk-counter">${hunkLabel}</span>` : nothing}
        ${renderActionBar({
          compact: true,
          items: [
            {
              id: 'prev-hunk',
              icon: icon('arrowUp'),
              title: ctx.i18n.t('changes.prevHunk'),
              disabled: hunkTotal <= 0,
              onClick: () => ct.viewer.navigateHunk(-1),
            },
            {
              id: 'next-hunk',
              icon: icon('arrowDown'),
              title: ctx.i18n.t('changes.nextHunk'),
              disabled: hunkTotal <= 0,
              onClick: () => ct.viewer.navigateHunk(1),
            },
            {
              id: 'open-editor',
              icon: icon('diff'),
              title: ctx.i18n.t('changes.openInEditor'),
              onClick: target.openEditor,
            },
          ],
        })}
      </div>
    </div>`,
    previewBarHost,
  );

  const canStep = target.total > 1 && target.index >= 0;
  render(
    target.total > 0 && target.index >= 0
      ? html`<div class="fh-changes-mobile-foot">
          <button
            type="button"
            class="fh-changes-step-btn"
            data-changes-prev-file
            ?disabled=${!canStep}
            @click=${() => {
              target.stepTo((target.index - 1 + target.total) % target.total);
            }}
          >\u2039 ${ctx.i18n.t('changes.prevFile')}</button>
          <span class="fh-changes-step-count">${ctx.i18n.t('changes.fileCounter', { current: target.index + 1, total: target.total })}</span>
          <button
            type="button"
            class="fh-changes-step-btn"
            data-changes-next-file
            ?disabled=${!canStep}
            @click=${() => {
              target.stepTo((target.index + 1) % target.total);
            }}
          >${ctx.i18n.t('changes.nextFile')} \u203A</button>
        </div>`
      : nothing,
    mobileFootHost,
  );
}

function paintNotice(ct: ChangesToolCtx): void {
  if (ct.state.disposed) return;
  render(
    ct.state.notice ? renderNotice({ tone: ct.state.notice.tone, message: ct.state.notice.text }) : nothing,
    ct.noticeHost,
  );
}

function renderFileRow(ct: ChangesToolCtx, file: GitStatusFile, allowEdit: boolean): TemplateResult {
  const { ctx, deps, state } = ct;
  const selected = file.path === state.selectedPath;
  const colorVar = gitStatusColorVar(file.status);
  const absPath = joinRepoPath(state.repo?.root ?? '', file.path);
  const { name, dir } = splitFilePath(file.path);
  return html`<div
    class=${`fh-changes-file${selected ? ' is-selected' : ''}`}
    data-changes-path=${file.path}
    data-git-status=${file.status}
  >
    <button
      type="button"
      class="fh-changes-file-main"
      @click=${() => {
        selectFileInline(ct, file.path, true);
      }}
      @dblclick=${() => {
        if (state.topicId) openDiffEditor(ctx, buildDiffInput(state, file.path));
      }}
    >
      <span class="fh-changes-badge" style=${`color:${colorVar}`}>${gitStatusLetter(file.status)}</span>
      <span class="fh-changes-path-wrap" title=${file.path}>
        <span class="fh-changes-path">${file.path}</span>
        <span class="fh-changes-name">${name}</span>
        ${dir ? html`<span class="fh-changes-dir">${dir}</span>` : nothing}
      </span>
      <span class="fh-changes-stats">${renderFileStats(ctx, file)}</span>
      <span class="fh-changes-chevron" aria-hidden="true">${renderIcon(icon('chevronRight'), 'fh-icon')}</span>
    </button>
    <div class="fh-changes-row-actions">
      <button
        type="button"
        class="fh-btn fh-btn--ghost fh-btn--icon"
        data-open-diff-editor=${file.path}
        title=${ctx.i18n.t('changes.openInEditor')}
        aria-label=${ctx.i18n.t('changes.openInEditor')}
        @click=${(ev: MouseEvent) => {
          ev.stopPropagation();
          if (state.topicId) openDiffEditor(ctx, buildDiffInput(state, file.path));
        }}
      >${renderIcon(icon('diff'), 'fh-icon')}</button>
      ${allowEdit && isFilesEnabled(deps)
        ? html`<button
            type="button"
            class="fh-btn fh-btn--ghost fh-btn--icon"
            data-open-file-editor=${absPath}
            title=${ctx.i18n.t('git.editFileTitle')}
            aria-label=${ctx.i18n.t('git.editFileTitle')}
            @click=${(ev: MouseEvent) => {
              ev.stopPropagation();
              openFileInEditor(ctx, { topicId: state.topicId, path: absPath });
            }}
          >${renderIcon(icon('pencil'), 'fh-icon')}</button>`
        : nothing}
    </div>
  </div>`;
}

function renderCommitDetail(ct: ChangesToolCtx, commit: GitCommitDetail): TemplateResult {
  const { ctx, state, formatAgo } = ct;
  return html`
    <div class="fh-changes-commit-nav">
      <button
        type="button"
        class="fh-btn fh-btn--ghost"
        data-changes-back
        @click=${() => {
          state.commit = null;
          state.commitFiles = [];
          state.selectedPath = '';
          ct.viewer.clear(ctx.i18n.t('git.pickCommit'));
          paintList(ct);
        }}
      >${renderIcon(icon('chevronLeft'), 'fh-icon')}<span>${ctx.i18n.t('git.modeCommits')}</span></button>
    </div>
    <div class="fh-changes-commit-head">
      <div class="fh-changes-commit-subject">${commit.subject}</div>
      <div class="fh-changes-commit-meta">
        <span>${commit.short || commit.sha.slice(0, 7)}</span>
        <span>${commit.author}</span>
        <span>${formatAgo(commit.at)}</span>
      </div>
      ${commit.body
        ? html`<button
              type="button"
              class="fh-btn fh-btn--ghost"
              @click=${() => {
                state.bodyOpen = !state.bodyOpen;
                paintList(ct);
              }}
            >${state.bodyOpen ? ctx.i18n.t('git.hideDetails') : ctx.i18n.t('git.showDetails')}</button>
            ${state.bodyOpen ? html`<pre class="fh-changes-commit-body">${commit.body}</pre>` : nothing}`
        : nothing}
    </div>
    <div class="fh-changes-files">
      ${state.commitFiles.map((f) => renderFileRow(ct, f, false))}
    </div>
  `;
}

function renderCommitsList(ct: ChangesToolCtx): TemplateResult {
  const { ctx, state, formatAgo } = ct;
  if (state.commits.length === 0) {
    return renderEmptyState({
      title: state.emptyReason?.title ?? ctx.i18n.t('git.noCommits'),
      description: state.emptyReason?.description ?? ctx.i18n.t('git.noCommitsSub'),
    });
  }
  return html`<div class="fh-changes-commits">
    ${state.commits.map(
      (c) => html`<button
        type="button"
        class="fh-changes-commit-row"
        data-commit-sha=${c.sha}
        @click=${() => void openCommit(ct, c.sha)}
      >
        <span class="fh-changes-commit-subject">${c.subject}</span>
        <span class="fh-changes-commit-meta">
          <span>${c.short || c.sha.slice(0, 7)}</span>
          <span>${c.author}</span>
          <span>${formatAgo(c.at)}</span>
        </span>
      </button>`,
    )}
    ${state.commitMore
      ? html`<button type="button" class="fh-btn fh-btn--secondary" data-commits-more @click=${() => void loadLog(ct, true)}>
          ${ctx.i18n.t('git.loadMore')}
        </button>`
      : nothing}
  </div>`;
}

function paintList(ct: ChangesToolCtx): void {
  const { ctx, state, listHost } = ct;
  if (state.disposed) return;
  if (!state.topicId) {
    render(renderEmptyState({ title: ctx.i18n.t('changes.noActiveTopic') }), listHost);
    return;
  }
  if (state.scope === 'topic') {
    render(
      renderTopicTurnsView({
        ctx,
        topicId: state.topicId,
        topicRunning: state.topicRunning,
        state: state.turns,
        formatAgo: ct.formatAgo,
        lookupTurnMessage: ct.deps.lookupTurnMessage,
        hasJumpToMessage: Boolean(ct.deps.jumpToMessage),
        onToggleTurn: (turn) => toggleTurn(ct, turn),
        onLocateTurn: (msgId) => ct.deps.jumpToMessage?.(state.topicId, msgId),
        onOpenTopic: (id) => ctx.topics.open(id),
        onLoadMore: () => void loadMoreTurns(ct),
        onSelectFile: (sel) => selectTurnFileInline(ct, sel, true),
        onOpenDiffEditor: (sel) => openDiffEditor(ctx, buildTurnDiffInput(ctx, state.topicId, sel)),
        onSwitchToRepo: () => setScope(ct, 'repo'),
      }),
      listHost,
    );
    return;
  }
  if (state.loading && state.files.length === 0 && state.commits.length === 0 && !state.commit) {
    render(renderEmptyState({ title: ctx.i18n.t('common.loading') }), listHost);
    return;
  }
  if (state.commit) {
    render(renderCommitDetail(ct, state.commit), listHost);
    return;
  }
  if (state.mode === 'commits') {
    render(renderCommitsList(ct), listHost);
    return;
  }
  if (state.files.length === 0) {
    render(
      state.emptyReason
        ? renderEmptyState({
            title: state.emptyReason.title,
            description: state.emptyReason.description,
            action: state.emptyReason.showCommitsAction
              ? { label: ctx.i18n.t('git.seeCommits'), onClick: () => setMode(ct, 'commits') }
              : undefined,
          })
        : nothing,
      listHost,
    );
    return;
  }
  render(
    html`${renderSummaryBar(ct)}<div class="fh-changes-files">${state.files.map((f) => renderFileRow(ct, f, true))}</div>`,
    listHost,
  );
}

function paintHeader(ct: ChangesToolCtx): void {
  const { ctx, state, headerHost } = ct;
  if (state.disposed) return;
  const isRepo = state.scope === 'repo';
  const isBusy = isRepo ? state.loading : state.turns.loading;
  const showBase = isRepo && (state.mode === 'branch' || state.mode === 'committed');
  const branchText = state.repo?.branch
    ? `${state.repo.branch} · ${modeLabelText(ctx, state.mode)}`
    : modeLabelText(ctx, state.mode);
  render(
    html`<div class="fh-changes-head-top">
        <div class="fh-changes-scope">
          ${renderSegmented({
            kind: 'nav',
            ariaLabel: ctx.i18n.t('changes.scopeAria'),
            value: state.scope,
            options: [
              { value: 'topic', label: ctx.i18n.t('changes.scopeTopic') },
              { value: 'repo', label: ctx.i18n.t('changes.scopeRepo') },
            ],
            onChange: (val) => {
              if (isChangesScope(val)) setScope(ct, val);
            },
          })}
        </div>
        ${renderActionBar({
          compact: true,
          items: [
            {
              id: 'refresh',
              icon: icon('refresh'),
              title: ctx.i18n.t('git.refreshTitle'),
              disabled: !state.topicId || isBusy,
              onClick: () => refreshCurrent(ct, true),
            },
          ],
        })}
      </div>
      ${isRepo
        ? html`<span class="fh-changes-branch" title=${branchText}>${branchText}</span>
            <div class="fh-changes-modes">
              ${renderSegmented({
                kind: 'nav',
                ariaLabel: ctx.i18n.t('git.compareAria'),
                value: state.mode,
                options: [
                  { value: 'working', label: ctx.i18n.t('git.modeWorking') },
                  { value: 'branch', label: ctx.i18n.t('git.modeBranch') },
                  { value: 'committed', label: ctx.i18n.t('git.modeCommitted') },
                  { value: 'commits', label: ctx.i18n.t('git.modeCommits') },
                ],
                onChange: (val) => {
                  if (isChangesMode(val)) setMode(ct, val);
                },
              })}
            </div>`
        : nothing}
      ${showBase && state.branches.length > 0
        ? html`<fh-dropdown
            class="fh-changes-base"
            aria-label=${ctx.i18n.t('git.baseTitle')}
            .value=${state.base}
            @change=${(ev: Event) => {
              state.base = (ev.target as FhDropdownElement).value;
              state.selectedPath = '';
              ct.viewer.clear();
              void loadStatus(ct);
            }}
          >
            ${state.branches.map((b) => html`<option value=${b} ?selected=${b === state.base}>${b}</option>`)}
          </fh-dropdown>`
        : nothing}`,
    headerHost,
  );
}

function paintAll(ct: ChangesToolCtx): void {
  paintHeader(ct);
  paintNotice(ct);
  paintList(ct);
  paintPreviewChrome(ct);
  syncMobileClass(ct);
}

async function loadBranches(ct: ChangesToolCtx): Promise<void> {
  const topicId = ct.state.topicId;
  if (!topicId) return;
  try {
    const res = await fetchGitJson<GitBranchesPayload>(ct.api, buildBranchesUrl(topicId));
    if (ct.state.disposed || ct.state.topicId !== topicId || !res.ok || !res.data?.ok) return;
    ct.state.branches = res.data.branches ?? [];
    if (!ct.state.base) ct.state.base = res.data.base || ct.state.branches[0] || '';
    paintHeader(ct);
  } catch {
    // Branch list is secondary; status error handles connectivity feedback.
  }
}

function handleStatusFailure(ct: ChangesToolCtx, d: GitStatusPayload | null): void {
  const { ctx, state } = ct;
  state.files = [];
  state.repo = null;
  state.selectedPath = '';
  state.mobileDiffOpen = false;
  ct.viewer.clear();
  if (d && isNoRepoError(d)) {
    state.notice = null;
    const isMissing = d.reason === 'missing';
    state.emptyReason = {
      title: ctx.i18n.t(isMissing ? 'git.dirNotFound' : 'git.notGit'),
      description: d.text || ctx.i18n.t(isMissing ? 'git.dirNotFoundSub' : 'git.notGitSub'),
    };
  } else {
    state.emptyReason = null;
    state.notice = { text: (d && (d.text || d.error)) || ctx.i18n.t('git.readChangesFailed'), tone: 'err' };
  }
  paintAll(ct);
}

function handleStatusSuccess(ct: ChangesToolCtx, d: GitStatusPayload): void {
  const { ctx, state } = ct;
  state.repo = d.repo ?? null;
  state.files = d.files ?? [];
  state.emptyReason = null;
  state.notice = d.truncated ? { text: ctx.i18n.t('git.tooManyChanges'), tone: 'warn' } : null;
  if (state.files.length === 0) {
    state.selectedPath = '';
    state.mobileDiffOpen = false;
    ct.viewer.clear();
    if (!d.truncated) state.emptyReason = emptyChangesReason(ctx, state.mode, state.base);
  } else if (state.selectedPath && !state.files.some((f) => f.path === state.selectedPath)) {
    state.selectedPath = '';
    state.mobileDiffOpen = false;
    ct.viewer.clear(ctx.i18n.t('git.fileGone'));
  } else if (!state.selectedPath && state.files[0]) {
    state.selectedPath = state.files[0].path;
    void ct.viewer.load(buildDiffInput(state, state.files[0].path));
  }
  paintAll(ct);
}

async function loadStatus(ct: ChangesToolCtx): Promise<void> {
  const topicId = ct.state.topicId;
  if (!topicId) return;
  const mine = ++ct.state.statusSeq;
  ct.state.loading = true;
  ct.state.emptyReason = null;
  paintHeader(ct);
  paintList(ct);
  try {
    const res = await fetchGitJson<GitStatusPayload>(ct.api, buildStatusUrl(topicId, ct.state.mode, ct.state.base));
    if (ct.state.disposed || mine !== ct.state.statusSeq || ct.state.topicId !== topicId) return;
    ct.state.loading = false;
    if (!res.ok || !res.data?.ok) {
      handleStatusFailure(ct, res.data);
      return;
    }
    handleStatusSuccess(ct, res.data);
  } catch {
    if (ct.state.disposed || mine !== ct.state.statusSeq || ct.state.topicId !== topicId) return;
    ct.state.loading = false;
    ct.state.files = [];
    ct.state.repo = null;
    ct.state.selectedPath = '';
    ct.state.mobileDiffOpen = false;
    ct.state.emptyReason = null;
    ct.viewer.clear();
    ct.state.notice = { text: ct.ctx.i18n.t('common.reachServerError'), tone: 'err' };
    paintAll(ct);
  }
}

function applyLogResponse(ct: ChangesToolCtx, ok: boolean, d: GitLogPayload | null, more: boolean): void {
  if (!ok || !d?.ok) {
    ct.state.notice = { text: (d && (d.text || d.error)) || ct.ctx.i18n.t('git.readCommitsFailed'), tone: 'err' };
    paintAll(ct);
    return;
  }
  ct.state.commits = more ? [...ct.state.commits, ...(d.commits ?? [])] : [...(d.commits ?? [])];
  ct.state.commitMore = Boolean(d.more);
  if (d.repo) ct.state.repo = d.repo;
  ct.state.notice = null;
  paintAll(ct);
}

async function loadLog(ct: ChangesToolCtx, more: boolean): Promise<void> {
  const topicId = ct.state.topicId;
  if (!topicId) return;
  const mine = ++ct.state.logSeq;
  const skip = more ? ct.state.commits.length : 0;
  ct.state.loading = true;
  paintHeader(ct);
  try {
    const res = await fetchGitJson<GitLogPayload>(ct.api, buildLogUrl(topicId, skip));
    if (ct.state.disposed || mine !== ct.state.logSeq || ct.state.topicId !== topicId) return;
    ct.state.loading = false;
    applyLogResponse(ct, res.ok, res.data, more);
  } catch {
    if (ct.state.disposed || mine !== ct.state.logSeq) return;
    ct.state.loading = false;
    ct.state.notice = { text: ct.ctx.i18n.t('common.reachServerError'), tone: 'err' };
    paintAll(ct);
  }
}

function applyCommitResponse(ct: ChangesToolCtx, ok: boolean, d: GitCommitPayload | null): void {
  if (!ok || !d?.ok) {
    ct.state.notice = { text: (d && (d.text || d.error)) || ct.ctx.i18n.t('git.readCommitFailed'), tone: 'err' };
    ct.viewer.clear();
    paintNotice(ct);
    paintList(ct);
    return;
  }
  ct.state.commit = d.commit ?? ct.state.commit;
  ct.state.commitFiles = d.files ?? [];
  ct.state.notice = d.truncated ? { text: ct.ctx.i18n.t('git.tooManyCommitFiles'), tone: 'warn' } : null;
  ct.viewer.clear(ct.state.commitFiles.length === 0 ? ct.ctx.i18n.t('git.commitNoFiles') : ct.ctx.i18n.t('git.selectFile'));
  paintNotice(ct);
  paintList(ct);
}

async function openCommit(ct: ChangesToolCtx, sha: string): Promise<void> {
  const topicId = ct.state.topicId;
  if (!topicId) return;
  const mine = ++ct.state.commitSeq;
  const known = ct.state.commits.find((c) => c.sha === sha);
  ct.state.commit = known ?? { sha, short: sha.slice(0, 7), subject: '', author: '', at: 0, parents: 0 };
  ct.state.commitFiles = [];
  ct.state.selectedPath = '';
  ct.state.bodyOpen = false;
  ct.viewer.clear(ct.ctx.i18n.t('common.loading'));
  paintList(ct);
  try {
    const res = await fetchGitJson<GitCommitPayload>(ct.api, buildCommitUrl(topicId, sha));
    if (ct.state.disposed || mine !== ct.state.commitSeq || ct.state.topicId !== topicId) return;
    applyCommitResponse(ct, res.ok, res.data);
  } catch {
    if (ct.state.disposed || mine !== ct.state.commitSeq) return;
    ct.state.notice = { text: ct.ctx.i18n.t('common.reachServerError'), tone: 'err' };
    paintNotice(ct);
  }
}

async function loadTurnRootFiles(
  ct: ChangesToolCtx,
  sourceTopicId: string,
  turn: number,
  rootIndex: number,
): Promise<void> {
  const topicId = ct.state.topicId;
  if (!topicId) return;
  const key = turnRootKey(sourceTopicId, turn, rootIndex);
  const mine = (ct.state.turns.rootSeqs.get(key) ?? 0) + 1;
  ct.state.turns.rootSeqs.set(key, mine);
  ct.state.turns.roots.set(key, { loading: true, loaded: false, files: [] });
  paintList(ct);
  try {
    const res = await fetchGitJson<TurnStatusPayload>(
      ct.api,
      buildTurnStatusUrl(topicId, sourceTopicId, turn, rootIndex),
    );
    if (ct.state.disposed || ct.state.topicId !== topicId || ct.state.turns.rootSeqs.get(key) !== mine) return;
    if (!res.ok || !res.data?.ok) {
      ct.state.turns.roots.set(key, {
        loading: false,
        loaded: true,
        files: [],
        error: turnStatusFailureText(ct.ctx, res.data),
      });
    } else {
      ct.state.turns.roots.set(key, {
        loading: false,
        loaded: true,
        files: res.data.files ?? [],
        truncated: res.data.truncated,
      });
    }
    paintList(ct);
    paintPreviewChrome(ct);
  } catch {
    if (ct.state.disposed || ct.state.topicId !== topicId || ct.state.turns.rootSeqs.get(key) !== mine) return;
    ct.state.turns.roots.set(key, {
      loading: false,
      loaded: true,
      files: [],
      error: ct.ctx.i18n.t('common.reachServerError'),
    });
    paintList(ct);
  }
}

function ensureTurnLoaded(ct: ChangesToolCtx, turn: TurnChangeTurnSummary): void {
  const sourceTopicId = turnSourceTopicId(ct.state.topicId, turn);
  for (const root of visibleTurnRoots(turn)) {
    const entry = ct.state.turns.roots.get(turnRootKey(sourceTopicId, turn.turn, root.index));
    if (!entry || (!entry.loading && !entry.loaded)) {
      void loadTurnRootFiles(ct, sourceTopicId, turn.turn, root.index);
    }
  }
}

function toggleTurn(ct: ChangesToolCtx, turn: TurnChangeTurnSummary): void {
  const itemKey = turnItemKey(turnSourceTopicId(ct.state.topicId, turn), turn.turn);
  if (ct.state.turns.expanded.has(itemKey)) {
    ct.state.turns.expanded.delete(itemKey);
    paintList(ct);
    return;
  }
  ct.state.turns.expanded.add(itemKey);
  paintList(ct);
  ensureTurnLoaded(ct, turn);
}

function applyTurnsFailure(ct: ChangesToolCtx, msg: string): void {
  ct.state.turns.error = msg;
  ct.state.notice = { text: msg, tone: 'err' };
  paintAll(ct);
}

function applyTurnsSuccess(
  ct: ChangesToolCtx,
  turns: readonly TurnChangeTurnSummary[],
  more: boolean,
  prevTopKey: string | undefined,
  prevTopAt: number | undefined,
  forceReloadExpanded: boolean,
): void {
  const nextTurns = turns.filter((t) => t.files > 0);
  ct.state.turns.turns = nextTurns;
  ct.state.turns.more = more;
  ct.state.turns.fetched = turns.length;
  if (forceReloadExpanded) ct.state.turns.roots.clear();
  const newest = nextTurns[0];
  const newestKey = newest ? turnItemKey(turnSourceTopicId(ct.state.topicId, newest), newest.turn) : undefined;
  const shouldExpandNewest =
    newest !== undefined &&
    newestKey !== undefined &&
    (ct.state.turns.expanded.size === 0 ||
      (prevTopKey !== undefined && newestKey !== prevTopKey && newest.at >= (prevTopAt ?? 0)));
  if (shouldExpandNewest) ct.state.turns.expanded.add(newestKey);
  paintAll(ct);
  for (const t of nextTurns) {
    if (ct.state.turns.expanded.has(turnItemKey(turnSourceTopicId(ct.state.topicId, t), t.turn))) {
      ensureTurnLoaded(ct, t);
    }
  }
}

async function loadTurns(ct: ChangesToolCtx, forceReloadExpanded = false): Promise<void> {
  const topicId = ct.state.topicId;
  if (!topicId) return;
  const mine = ++ct.state.turns.listSeq;
  const isStale = (): boolean => ct.state.disposed || mine !== ct.state.turns.listSeq || ct.state.topicId !== topicId;
  const prevTop = ct.state.turns.turns[0];
  const prevTopKey = prevTop ? turnItemKey(turnSourceTopicId(topicId, prevTop), prevTop.turn) : undefined;
  const prevTopAt = prevTop?.at;
  ct.state.turns.loading = true;
  ct.state.turns.loadingMore = false;
  ct.state.turns.error = null;
  ct.state.notice = null;
  paintHeader(ct);
  paintNotice(ct);
  paintList(ct);
  try {
    const res = await fetchGitJson<TurnListPayload>(ct.api, buildTurnListUrl(topicId));
    if (isStale()) return;
    ct.state.turns.loading = false;
    if (!res.ok || !res.data?.ok) {
      applyTurnsFailure(ct, res.data?.text || res.data?.error || ct.ctx.i18n.t('changes.readTurnsFailed'));
      return;
    }
    applyTurnsSuccess(ct, res.data.turns ?? [], Boolean(res.data.more), prevTopKey, prevTopAt, forceReloadExpanded);
  } catch {
    if (isStale()) return;
    ct.state.turns.loading = false;
    applyTurnsFailure(ct, ct.ctx.i18n.t('common.reachServerError'));
  }
}

function appendUniqueTurns(
  existing: readonly TurnChangeTurnSummary[],
  incoming: readonly TurnChangeTurnSummary[],
  topicId: string,
): TurnChangeTurnSummary[] {
  const seen = new Set(existing.map((t) => turnItemKey(turnSourceTopicId(topicId, t), t.turn)));
  const appended: TurnChangeTurnSummary[] = [];
  for (const t of incoming) {
    if (t.files <= 0) continue;
    const key = turnItemKey(turnSourceTopicId(topicId, t), t.turn);
    if (seen.has(key)) continue;
    seen.add(key);
    appended.push(t);
  }
  return [...existing, ...appended];
}

async function loadMoreTurns(ct: ChangesToolCtx): Promise<void> {
  const topicId = ct.state.topicId;
  if (!topicId || ct.state.turns.loading || ct.state.turns.loadingMore || !ct.state.turns.more) return;
  const mine = ct.state.turns.listSeq;
  const skip = ct.state.turns.fetched;
  ct.state.turns.loadingMore = true;
  paintList(ct);
  const stale = () => ct.state.disposed || mine !== ct.state.turns.listSeq || ct.state.topicId !== topicId;
  try {
    const res = await fetchGitJson<TurnListPayload>(ct.api, buildTurnListUrl(topicId, skip));
    if (stale()) return;
    ct.state.turns.loadingMore = false;
    if (!res.ok || !res.data?.ok) {
      ct.state.notice = {
        text: res.data?.text || res.data?.error || ct.ctx.i18n.t('changes.readTurnsFailed'),
        tone: 'err',
      };
      paintNotice(ct);
      paintList(ct);
      return;
    }
    const incoming = res.data.turns ?? [];
    ct.state.turns.turns = appendUniqueTurns(ct.state.turns.turns, incoming, topicId);
    ct.state.turns.fetched += incoming.length;
    ct.state.turns.more = Boolean(res.data.more);
    paintList(ct);
  } catch {
    if (stale()) return;
    ct.state.turns.loadingMore = false;
    ct.state.notice = { text: ct.ctx.i18n.t('common.reachServerError'), tone: 'err' };
    paintNotice(ct);
    paintList(ct);
  }
}

function setScope(ct: ChangesToolCtx, next: ChangesScope): void {
  if (next === ct.state.scope) return;
  ct.state.scope = next;
  ct.ctx.storage.set(CHANGES_SCOPE_STORAGE_KEY, next);
  ct.state.selectedPath = '';
  ct.state.turns.selected = null;
  ct.state.mobileDiffOpen = false;
  ct.state.notice = null;
  ct.state.emptyReason = null;
  ct.viewer.clear();
  paintAll(ct);
  if (!ct.state.topicId) return;
  if (next === 'repo') {
    if (ct.state.branches.length === 0) void loadBranches(ct);
    if (ct.state.mode === 'commits') void loadLog(ct, false);
    else void loadStatus(ct);
  } else {
    void loadTurns(ct);
  }
}

function setMode(ct: ChangesToolCtx, next: ChangesMode): void {
  if (next === ct.state.mode) return;
  ct.state.mode = next;
  ct.state.selectedPath = '';
  ct.state.mobileDiffOpen = false;
  ct.state.commit = null;
  ct.state.commitFiles = [];
  ct.state.commits = [];
  ct.state.commitMore = false;
  ct.state.notice = null;
  ct.state.emptyReason = null;
  ct.state.statusSeq += 1;
  ct.state.logSeq += 1;
  ct.state.commitSeq += 1;
  ct.viewer.clear();
  paintHeader(ct);
  paintNotice(ct);
  if (next === 'commits') void loadLog(ct, false);
  else void loadStatus(ct);
}

function refreshCurrent(ct: ChangesToolCtx, forceReloadExpanded = false): void {
  if (!ct.state.topicId) return;
  if (ct.state.scope === 'topic') {
    void loadTurns(ct, forceReloadExpanded);
    return;
  }
  if (ct.state.mode === 'commits') void loadLog(ct, false);
  else void loadStatus(ct);
}

function bindTopic(ct: ChangesToolCtx, topic: TopicInfo | undefined): void {
  const nextId = topic?.dir?.path ? topic.id : '';
  const running = Boolean(topic?.running);
  if (nextId === ct.state.topicId && ct.state.topicId !== '') {
    const runningChanged = ct.state.topicRunning !== running;
    ct.state.topicRunning = running;
    if (ct.state.scope === 'topic' && (runningChanged || ct.state.turns.turns.length > 0)) {
      paintList(ct);
    }
    return;
  }
  ct.state.topicId = nextId;
  ct.state.topicRunning = running;
  resetTopicTurnsState(ct.state.turns);
  ct.state.repo = null;
  ct.state.files = [];
  ct.state.branches = [];
  ct.state.base = '';
  ct.state.selectedPath = '';
  ct.state.mobileDiffOpen = false;
  ct.state.savedListScrollTop = 0;
  ct.state.commits = [];
  ct.state.commit = null;
  ct.state.commitFiles = [];
  ct.state.notice = null;
  ct.state.emptyReason = null;
  ct.state.statusSeq += 1;
  ct.state.logSeq += 1;
  ct.state.commitSeq += 1;
  ct.viewer.clear();
  paintAll(ct);
  if (!nextId) return;
  if (ct.state.scope === 'repo') {
    void loadBranches(ct);
    refreshCurrent(ct);
  } else {
    void loadTurns(ct);
  }
}

function messageHasTurnChanges(message: unknown): boolean {
  return Boolean(message && typeof message === 'object' && 'turnChanges' in message && (message as { turnChanges?: unknown }).turnChanges);
}

export function createChangesToolPanel(
  ctx: PluginContext,
  deps: ChangesPluginDeps,
  commentQueue?: CommentDraftStore,
): FeaturePanelComponent {
  const doc = deps.doc ?? document;
  const store = new DisposableStore();

  const element = doc.createElement('div');
  element.className = 'fh-changes-tool';
  const headerHost = doc.createElement('div');
  headerHost.className = 'fh-changes-header';
  const noticeHost = doc.createElement('div');
  noticeHost.className = 'fh-changes-notice';
  const listHost = doc.createElement('div');
  listHost.className = 'fh-changes-list';
  const previewHost = doc.createElement('div');
  previewHost.className = 'fh-changes-preview';
  const previewBarHost = doc.createElement('div');
  previewBarHost.className = 'fh-changes-preview-bar-host';
  const mobileFootHost = doc.createElement('div');
  mobileFootHost.className = 'fh-changes-mobile-foot-host';

  const api = resolveChangesApi(deps);
  const viewer = store.add(
    createDiffViewer({
      ctx,
      api,
      codeView: deps.codeView ?? (async () => null),
      initialLayout: 'unified',
      doc,
      commentQueue,
      onHunkChange: (next) => {
        state.hunkState = next;
        paintPreviewChrome(ct);
      },
    }),
  );
  previewHost.append(previewBarHost, viewer.el, mobileFootHost);
  element.append(headerHost, noticeHost, listHost, previewHost);

  const savedScope = ctx.storage.get<string>(CHANGES_SCOPE_STORAGE_KEY);
  const state: ChangesToolState = {
    topicId: '',
    topicRunning: false,
    scope: isChangesScope(savedScope) ? savedScope : 'topic',
    turns: createTopicTurnsState(),
    mode: 'working',
    base: '',
    branches: [],
    repo: null,
    files: [],
    selectedPath: '',
    commits: [],
    commitMore: false,
    commit: null,
    commitFiles: [],
    bodyOpen: false,
    notice: null,
    emptyReason: null,
    loading: false,
    mobileDiffOpen: false,
    savedListScrollTop: 0,
    hunkState: { activeIndex: -1, total: 0 },
    statusSeq: 0,
    logSeq: 0,
    commitSeq: 0,
    disposed: false,
  };

  const ct: ChangesToolCtx = {
    ctx,
    deps,
    api,
    formatAgo: deps.formatAgo ?? defaultFormatAgo,
    state,
    viewer,
    rootEl: element,
    headerHost,
    noticeHost,
    listHost,
    previewBarHost,
    mobileFootHost,
  };

  return {
    element,
    init(_params: unknown, _initCtx: FeaturePanelInitContext): void {
      store.add(ctx.events.on('topic.active', ({ topic }) => bindTopic(ct, topic)));
      store.add(
        ctx.events.on('topic.list', ({ topics }) => {
          if (!state.topicId) return;
          const found = topics.find((t) => t.id === state.topicId);
          const running = Boolean(found?.running);
          if (running !== state.topicRunning) {
            state.topicRunning = running;
            if (state.scope === 'topic') paintList(ct);
          }
        }),
      );
      store.add(
        ctx.events.on('topic.turnEnd', ({ topicId }) => {
          if (!topicId || topicId !== state.topicId) return;
          state.topicRunning = false;
          refreshCurrent(ct, false);
        }),
      );
      store.add(
        ctx.events.on('topic.message', ({ topicId, message }) => {
          if (topicId && topicId === state.topicId && state.scope === 'topic' && messageHasTurnChanges(message)) {
            void loadTurns(ct, false);
          }
        }),
      );
      bindTopic(ct, ctx.topics.active());
    },
    focus(): void {
      element.focus?.();
    },
    dispose(): void {
      if (state.disposed) return;
      state.disposed = true;
      state.statusSeq += 1;
      state.logSeq += 1;
      state.commitSeq += 1;
      state.turns.listSeq += 1;
      state.turns.rootSeqs.clear();
      store.dispose();
      render(nothing, headerHost);
      render(nothing, noticeHost);
      render(nothing, listHost);
      render(nothing, previewBarHost);
      render(nothing, mobileFootHost);
      element.remove();
    },
  };
}
