import type {
  TurnChangeFile,
  TurnChangeRootSummary,
  TurnChangesAway,
  TurnChangeTurnSummary,
} from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { renderEmptyState } from '../../components/index.js';
import { renderIcon } from '../../components/shared.js';
import type { PluginContext } from '../../plugins/api.js';
import { turnAwayText } from '../topic/transcript/turn-diff.js';
import { gitStatusColorVar, gitStatusLetter } from './diff-helpers.js';
import type { ChangesScope, DiffEditorInput, TurnMessageInfo } from './types.js';

export const CHANGES_SCOPE_STORAGE_KEY = 'changes.scope';

export interface TurnFileSelection {
  readonly topicId: string;
  readonly turn: number;
  readonly rootIndex: number;
  readonly path: string;
}

export interface TurnRootFilesState {
  loading: boolean;
  loaded: boolean;
  files: TurnChangeFile[];
  error?: string;
  truncated?: boolean;
}

export interface TopicTurnsState {
  turns: TurnChangeTurnSummary[];
  expanded: Set<string>;
  roots: Map<string, TurnRootFilesState>;
  selected: TurnFileSelection | null;
  loading: boolean;
  loadingMore: boolean;
  more: boolean;
  fetched: number;
  error: string | null;
  listSeq: number;
  rootSeqs: Map<string, number>;
}

export interface TurnListPayload {
  readonly ok?: boolean;
  readonly turns?: TurnChangeTurnSummary[];
  readonly more?: boolean;
  readonly text?: string;
  readonly error?: string;
}

export interface TurnStatusPayload {
  readonly ok?: boolean;
  readonly files?: TurnChangeFile[];
  readonly truncated?: boolean;
  readonly text?: string;
  readonly error?: string;
  readonly away?: TurnChangesAway;
}

export interface FlatTurnFile {
  readonly topicId: string;
  readonly turn: number;
  readonly rootIndex: number;
  readonly file: TurnChangeFile;
}

export function createTopicTurnsState(): TopicTurnsState {
  return {
    turns: [],
    expanded: new Set<string>(),
    roots: new Map<string, TurnRootFilesState>(),
    selected: null,
    loading: false,
    loadingMore: false,
    more: false,
    fetched: 0,
    error: null,
    listSeq: 0,
    rootSeqs: new Map<string, number>(),
  };
}

export function resetTopicTurnsState(state: TopicTurnsState): void {
  state.turns = [];
  state.expanded.clear();
  state.roots.clear();
  state.selected = null;
  state.loading = false;
  state.loadingMore = false;
  state.more = false;
  state.fetched = 0;
  state.error = null;
  state.listSeq += 1;
  state.rootSeqs.clear();
}

export function isChangesScope(value: unknown): value is ChangesScope {
  return value === 'topic' || value === 'repo';
}

export function turnSourceTopicId(activeTopicId: string, turn: Pick<TurnChangeTurnSummary, 'topicId'>): string {
  return turn.topicId ?? activeTopicId;
}

export function turnItemKey(topicId: string, turn: number): string {
  return `${topicId}:${turn}`;
}

export function turnRootKey(topicId: string, turn: number, rootIndex: number): string {
  return `${topicId}:${turn}:${rootIndex}`;
}

export function buildTurnListUrl(topicId: string, skip?: number): string {
  const base = `/api/turn-changes/turns?t=${encodeURIComponent(topicId)}`;
  return skip && skip > 0 ? `${base}&skip=${skip}` : base;
}

export function buildTurnStatusUrl(
  activeTopicId: string,
  sourceTopicId: string,
  turn: number,
  rootIndex: number,
): string {
  const src = sourceTopicId !== activeTopicId ? `&source=${encodeURIComponent(sourceTopicId)}` : '';
  return `/api/turn-changes/status?t=${encodeURIComponent(activeTopicId)}${src}&turn=${turn}&root=${rootIndex}`;
}

export function buildTurnFileUrl(
  activeTopicId: string,
  sourceTopicId: string,
  turn: number,
  rootIndex: number,
): string {
  const src = sourceTopicId !== activeTopicId ? `&source=${encodeURIComponent(sourceTopicId)}` : '';
  return `/api/turn-changes/file?t=${encodeURIComponent(activeTopicId)}${src}&turn=${turn}&root=${rootIndex}`;
}

export function buildTurnDiffInput(
  ctx: PluginContext,
  topicId: string,
  sel: TurnFileSelection,
): DiffEditorInput {
  return {
    topicId,
    path: sel.path,
    ref: `turn ${sel.turn}`,
    source: {
      title: ctx.i18n.t('msg.turnChangesTitle', { turn: sel.turn }),
      fileUrl: buildTurnFileUrl(topicId, sel.topicId, sel.turn, sel.rootIndex),
    },
  };
}

export function visibleTurnRoots(turn: TurnChangeTurnSummary): readonly TurnChangeRootSummary[] {
  const nonEmpty = turn.roots.filter((r) => r.files > 0);
  return nonEmpty.length > 0 ? nonEmpty : turn.roots;
}

export function flattenTurnFiles(
  state: TopicTurnsState,
  activeTopicId: string,
  sourceTopicId: string,
  turnNum: number,
): FlatTurnFile[] {
  const turn = state.turns.find(
    (t) => t.turn === turnNum && turnSourceTopicId(activeTopicId, t) === sourceTopicId,
  );
  if (!turn) return [];
  const out: FlatTurnFile[] = [];
  for (const root of visibleTurnRoots(turn)) {
    const entry = state.roots.get(turnRootKey(sourceTopicId, turn.turn, root.index));
    if (!entry) continue;
    for (const file of entry.files) {
      out.push({ topicId: sourceTopicId, turn: turn.turn, rootIndex: root.index, file });
    }
  }
  return out;
}

export function turnStatusFailureText(ctx: PluginContext, data: TurnStatusPayload | null): string {
  if (data?.away) return turnAwayText(data.away);
  return (data && (data.text || data.error)) || ctx.i18n.t('git.readChangesFailed');
}

function splitFilePath(filePath: string): { name: string; dir: string } {
  const idx = filePath.lastIndexOf('/');
  if (idx < 0) return { name: filePath, dir: '' };
  return { name: filePath.slice(idx + 1), dir: filePath.slice(0, idx) };
}

function renderStats(additions: number, deletions: number, binary?: boolean): TemplateResult {
  if (binary) return html`<span class="fh-changes-stat-del">bin</span>`;
  if (additions === 0 && deletions === 0) return html`<span class="fh-changes-stat-dim">0</span>`;
  return html`${additions > 0
      ? html`<span class="fh-changes-stat-add" style="color:var(--fh-git-add)">+${additions}</span>`
      : nothing}${deletions > 0
      ? html`<span class="fh-changes-stat-del" style="color:var(--fh-git-del)">\u2212${deletions}</span>`
      : nothing}`;
}

export interface TopicTurnsRenderOpts {
  readonly ctx: PluginContext;
  readonly topicId: string;
  readonly topicRunning: boolean;
  readonly state: TopicTurnsState;
  readonly formatAgo: (at: number) => string;
  readonly lookupTurnMessage?: (topicId: string, turn: number) => TurnMessageInfo | null;
  readonly hasJumpToMessage: boolean;
  readonly onToggleTurn: (turn: TurnChangeTurnSummary) => void;
  readonly onLocateTurn: (msgId: string) => void;
  readonly onOpenTopic: (topicId: string) => void;
  readonly onLoadMore: () => void;
  readonly onSelectFile: (sel: TurnFileSelection) => void;
  readonly onOpenDiffEditor: (sel: TurnFileSelection) => void;
  readonly onSwitchToRepo: () => void;
}

function renderTurnFileRow(
  opts: TopicTurnsRenderOpts,
  sourceTopicId: string,
  turn: number,
  rootIndex: number,
  file: TurnChangeFile,
): TemplateResult {
  const { ctx, state } = opts;
  const sel: TurnFileSelection = { topicId: sourceTopicId, turn, rootIndex, path: file.path };
  const selected =
    state.selected !== null &&
    state.selected.topicId === sourceTopicId &&
    state.selected.turn === turn &&
    state.selected.rootIndex === rootIndex &&
    state.selected.path === file.path;
  const colorVar = gitStatusColorVar(file.status);
  const { name, dir } = splitFilePath(file.path);
  return html`<div
    class=${`fh-changes-file${selected ? ' is-selected' : ''}`}
    data-changes-path=${file.path}
    data-changes-turn=${turn}
    data-changes-root=${rootIndex}
    data-git-status=${file.status}
  >
    <button
      type="button"
      class="fh-changes-file-main"
      @click=${() => opts.onSelectFile(sel)}
      @dblclick=${() => opts.onOpenDiffEditor(sel)}
    >
      <span class="fh-changes-badge" style=${`color:${colorVar}`}>${gitStatusLetter(file.status)}</span>
      <span class="fh-changes-path-wrap" title=${file.path}>
        <span class="fh-changes-path">${file.path}</span>
        <span class="fh-changes-name">${name}</span>
        ${dir ? html`<span class="fh-changes-dir">${dir}</span>` : nothing}
      </span>
      <span class="fh-changes-stats">${renderStats(file.additions, file.deletions, file.binary)}</span>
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
          opts.onOpenDiffEditor(sel);
        }}
      >${renderIcon(icon('diff'), 'fh-icon')}</button>
    </div>
  </div>`;
}

function renderRootGroup(
  opts: TopicTurnsRenderOpts,
  sourceTopicId: string,
  turn: TurnChangeTurnSummary,
  root: TurnChangeRootSummary,
): TemplateResult {
  const { ctx, state } = opts;
  const entry = state.roots.get(turnRootKey(sourceTopicId, turn.turn, root.index));
  return html`<div class="fh-changes-root" data-turn-root=${root.index}>
    <div class="fh-changes-root-head">
      <span class="fh-changes-root-name" title=${root.root}>${root.name}</span>
      ${root.branch ? html`<span class="fh-changes-root-branch" title=${root.branch}>${root.branch}</span>` : nothing}
      ${root.committed
        ? html`<span class="fh-changes-root-tag" data-root-committed>${ctx.i18n.t('changes.rootCommitted')}</span>`
        : nothing}
      ${root.deleted
        ? html`<span class="fh-changes-root-tag fh-changes-root-tag--deleted" data-root-deleted>${ctx.i18n.t('changes.rootDeleted')}</span>`
        : nothing}
    </div>
    ${entry?.loading
      ? html`<div class="fh-changes-root-note">${ctx.i18n.t('common.loading')}</div>`
      : entry?.error
        ? html`<div class="fh-changes-root-note fh-changes-root-note--err">${entry.error}</div>`
        : entry && entry.files.length > 0
          ? html`<div class="fh-changes-files">
              ${entry.files.map((f) => renderTurnFileRow(opts, sourceTopicId, turn.turn, root.index, f))}
            </div>`
          : nothing}
  </div>`;
}

function renderSubagentHeader(opts: TopicTurnsRenderOpts, turn: TurnChangeTurnSummary): TemplateResult {
  const { ctx } = opts;
  const childId = turn.topicId!;
  const title = turn.topicTitle?.trim() || childId;
  const openable = turn.topicOpenable !== false;
  return html`<div class="fh-changes-turn-source">
    ${openable
      ? html`<button
          type="button"
          class="fh-changes-turn-source-link"
          data-turn-open-topic=${childId}
          title=${ctx.i18n.t('changes.openSubagentTopic', { title })}
          @click=${() => opts.onOpenTopic(childId)}
        >
          <span class="fh-changes-turn-source-icon" aria-hidden="true">${renderIcon(icon('subagent'), 'fh-icon')}</span>
          <span class="fh-changes-turn-source-title">${title}</span>
        </button>`
      : html`<span
          class="fh-changes-turn-source-label is-deleted"
          data-turn-deleted-topic=${childId}
          title=${title}
        >
          <span class="fh-changes-turn-source-icon" aria-hidden="true">${renderIcon(icon('subagent'), 'fh-icon')}</span>
          <span class="fh-changes-turn-source-title">${title}</span>
        </span>`}
  </div>`;
}

function renderTurnLocateButton(
  opts: TopicTurnsRenderOpts,
  turn: number,
  msgId: string | undefined,
): TemplateResult | typeof nothing {
  if (!msgId || !opts.hasJumpToMessage) return nothing;
  const label = opts.ctx.i18n.t('changes.locateTurn');
  return html`<button
    type="button"
    class="fh-btn fh-btn--ghost fh-btn--icon fh-changes-turn-locate"
    data-turn-locate=${turn}
    title=${label}
    aria-label=${label}
    @click=${(ev: MouseEvent) => {
      ev.stopPropagation();
      opts.onLocateTurn(msgId);
    }}
  >${renderIcon(icon('mapPin'), 'fh-icon')}</button>`;
}

function renderTurnSection(opts: TopicTurnsRenderOpts, turn: TurnChangeTurnSummary): TemplateResult {
  const { ctx, state, formatAgo } = opts;
  const sourceTopicId = turnSourceTopicId(opts.topicId, turn);
  const isChild = sourceTopicId !== opts.topicId;
  const expanded = state.expanded.has(turnItemKey(sourceTopicId, turn.turn));
  const info = isChild ? null : opts.lookupTurnMessage?.(opts.topicId, turn.turn) ?? null;
  const promptText = info?.text?.trim() || ctx.i18n.t('changes.turnFallback', { turn: turn.turn });
  const filesLabel =
    turn.files === 1
      ? ctx.i18n.t('changes.turnFilesOne')
      : ctx.i18n.t('changes.turnFilesMany', { count: turn.files });
  const when = formatAgo(turn.at);

  return html`<section
    class=${`fh-changes-turn${isChild ? ' fh-changes-turn--child' : ''}`}
    data-turn=${turn.turn}
    data-turn-topic=${isChild ? sourceTopicId : nothing}
    data-expanded=${expanded ? 'true' : 'false'}
  >
    ${isChild ? renderSubagentHeader(opts, turn) : nothing}
    <div class="fh-changes-turn-head">
      <button
        type="button"
        class="fh-changes-turn-toggle"
        data-turn-toggle=${turn.turn}
        aria-expanded=${expanded ? 'true' : 'false'}
        @click=${() => opts.onToggleTurn(turn)}
      >
        <span class="fh-changes-turn-chevron" aria-hidden="true">
          ${renderIcon(icon(expanded ? 'chevronDown' : 'chevronRight'), 'fh-icon')}
        </span>
        <span class="fh-changes-turn-info">
          <span class="fh-changes-turn-line1">
            <span class="fh-changes-turn-prompt" title=${promptText}>${promptText}</span>
            ${when ? html`<span class="fh-changes-turn-time">${when}</span>` : nothing}
          </span>
          <span class="fh-changes-turn-meta">
            <span>${filesLabel}</span>
            <span class="fh-changes-stats">${renderStats(turn.additions, turn.deletions)}</span>
          </span>
        </span>
      </button>
      ${renderTurnLocateButton(opts, turn.turn, info?.msgId)}
    </div>
    ${expanded
      ? html`<div class="fh-changes-turn-body">
          ${visibleTurnRoots(turn).map((root) => renderRootGroup(opts, sourceTopicId, turn, root))}
        </div>`
      : nothing}
  </section>`;
}

export function renderTopicTurnsView(opts: TopicTurnsRenderOpts): TemplateResult | typeof nothing {
  const { ctx, state, topicRunning } = opts;
  const runningBanner = topicRunning
    ? html`<div class="fh-changes-running" data-changes-running>${ctx.i18n.t('changes.turnRunning')}</div>`
    : nothing;

  if (state.loading && state.turns.length === 0) {
    return html`${runningBanner}${renderEmptyState({ title: ctx.i18n.t('common.loading') })}`;
  }
  if (state.turns.length === 0) {
    if (state.error) return runningBanner;
    return html`${runningBanner}${renderEmptyState({
      title: ctx.i18n.t('changes.topicEmpty'),
      action: { label: ctx.i18n.t('changes.goToRepo'), onClick: opts.onSwitchToRepo },
    })}`;
  }
  return html`${runningBanner}<div class="fh-changes-turns">
    ${state.turns.map((turn) => renderTurnSection(opts, turn))}
    ${state.more
      ? html`<div class="fh-changes-turns-more">
          <button
            type="button"
            class="fh-btn fh-btn--secondary fh-changes-turns-more-btn"
            data-turns-more
            ?disabled=${state.loadingMore}
            @click=${() => opts.onLoadMore()}
          >
            ${state.loadingMore ? ctx.i18n.t('common.loading') : ctx.i18n.t('changes.turnsMore')}
          </button>
        </div>`
      : nothing}
  </div>`;
}
