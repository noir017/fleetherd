import type { FleetherdUI, UiTemplate } from 'fleetherd-webview-sdk';
import { isZhLocale } from './i18n.js';
import {
  afterStopLabelKey,
  OPTION_VALUES,
  scheduleKindLabelKey,
  scheduleModeLabelKey,
  scheduleOverlapLabelKey,
} from './options.js';

export interface SourcesDraft {
  manual: boolean;
  goalDecompose: boolean;
  explore: boolean;
  schedule: boolean;
  external: boolean;
  goalCriteria: string;
  exploreMinReadyTasks: number;
  exploreBatchSize: number;
  exploreAllowedScopes: string[];
  exploreForbiddenScopes: string[];
}

export interface StopDraft {
  whenQueueDrained: boolean;
  whenGoalAchieved: boolean;
  whenExploreExhausted: boolean;
  exploreMaxEmptyPasses: number;
  whenLimitsReached: boolean;
  sleepWhenIdle: boolean;
  onNewTaskAfterStop: 'reject' | 'reopen' | 'queue_pending';
}

export interface ScheduleRuleDraft {
  id: string;
  mode: 'enqueue_task' | 'wake_iteration';
  exprKind: 'cron' | 'at';
  cron: string;
  at: string;
  tz: string;
  overlapPolicy: 'skip' | 'coalesce';
  taskTitle: string;
  taskDescription: string;
}

export interface SchedulePreviewItem {
  readonly valid: boolean;
  readonly timezone: string;
  readonly nextRuns: readonly { readonly epochMs: number; readonly formatted: string }[];
  readonly error?: string;
  readonly errorZh?: string;
}

export interface TimeWindowDraft {
  daysOfWeek: number[];
  start: string;
  end: string;
}

export function detectBrowserTimezone(): string {
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && tz.trim()) return tz.trim();
  } catch {
    // Fallback when Intl timezone is unavailable.
  }
  return 'UTC';
}

/**
 * Converts a `YYYY-MM-DDTHH:mm` wall-clock string interpreted in `tz` into UTC epoch milliseconds.
 */
export function deadlineLocalToEpochMs(localStr: string, tz: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(localStr.trim());
  if (!m) return 0;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const guessUtc = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(guessUtc));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? '0');
    const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'), 0);
    const offsetMs = asUtc - guessUtc;
    return guessUtc - offsetMs;
  } catch {
    return guessUtc;
  }
}

/**
 * Formats UTC epoch milliseconds as `YYYY-MM-DDTHH:mm` wall-clock time in `tz`.
 */
export function epochMsToDeadlineLocal(epochMs: number, tz: string): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return '';
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz || 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(epochMs));
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
    return `${get('year')}-${get('month')}-${get('day')}T${get('hour')}:${get('minute')}`;
  } catch {
    const d = new Date(epochMs);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  }
}

export interface D2aTemplateMeta {
  readonly id: string;
  readonly enabled: boolean;
  readonly comingSoon: boolean;
  readonly requiresManager: boolean;
  readonly sources?: Partial<SourcesDraft>;
  readonly stop?: Partial<StopDraft>;
  readonly limits?: {
    readonly timezone?: string;
    readonly maxTasks?: number;
  };
}

export interface D2aExtrasState {
  sources: SourcesDraft;
  stop: StopDraft;
  timezone: string;
  windows: TimeWindowDraft[];
  deadlineLocal: string;
  maxTasks: number;
  reviewerDailyTokenLimit: number;
  workspaceAllowParallel: boolean;
  workspaceAckConflictRisk: boolean;
  scheduleRules: ScheduleRuleDraft[];
  exploreAllowedText: string;
  exploreForbiddenText: string;
}

export function defaultSourcesForTemplate(tpl?: D2aTemplateMeta): SourcesDraft {
  const s = tpl?.sources;
  return {
    manual: s?.manual ?? true,
    goalDecompose: s?.goalDecompose ?? false,
    explore: s?.explore ?? false,
    schedule: s?.schedule ?? false,
    external: s?.external ?? false,
    goalCriteria: s?.goalCriteria ?? '',
    exploreMinReadyTasks: s?.exploreMinReadyTasks ?? 2,
    exploreBatchSize: s?.exploreBatchSize ?? 3,
    exploreAllowedScopes: [...(s?.exploreAllowedScopes ?? [])],
    exploreForbiddenScopes: [...(s?.exploreForbiddenScopes ?? [])],
  };
}

export function defaultStopForTemplate(tpl?: D2aTemplateMeta): StopDraft {
  const st = tpl?.stop;
  return {
    whenQueueDrained: st?.whenQueueDrained ?? true,
    whenGoalAchieved: st?.whenGoalAchieved ?? false,
    whenExploreExhausted: st?.whenExploreExhausted ?? false,
    exploreMaxEmptyPasses: st?.exploreMaxEmptyPasses ?? 1,
    whenLimitsReached: st?.whenLimitsReached ?? true,
    sleepWhenIdle: st?.sleepWhenIdle ?? false,
    onNewTaskAfterStop: st?.onNewTaskAfterStop ?? 'reject',
  };
}

export function defaultD2aExtras(tpl?: D2aTemplateMeta): D2aExtrasState {
  const sources = defaultSourcesForTemplate(tpl);
  const stop = defaultStopForTemplate(tpl);
  const tplTz = tpl?.limits?.timezone?.trim();
  const defaultTz = tplTz && tplTz !== 'UTC' ? tplTz : detectBrowserTimezone();
  return {
    sources,
    stop,
    timezone: defaultTz,
    windows: [],
    deadlineLocal: '',
    maxTasks: tpl?.limits?.maxTasks ?? 0,
    reviewerDailyTokenLimit: 0,
    workspaceAllowParallel: false,
    workspaceAckConflictRisk: false,
    scheduleRules: [],
    exploreAllowedText: sources.exploreAllowedScopes.join('\n'),
    exploreForbiddenText: sources.exploreForbiddenScopes.join('\n'),
  };
}

export function splitLines(raw: string): string[] {
  return raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * Computes human-readable descriptions of which already-configured fields will change
 * when switching from the current state to a target template's defaults.
 */
export function describeTemplateSwitchChanges(
  current: D2aExtrasState,
  targetTpl: D2aTemplateMeta,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string[] {
  const nextSrc = defaultSourcesForTemplate(targetTpl);
  const nextStop = defaultStopForTemplate(targetTpl);
  const nextMaxTasks = targetTpl.limits?.maxTasks ?? 0;
  const changes: string[] = [];

  if (
    current.sources.manual !== nextSrc.manual ||
    current.sources.goalDecompose !== nextSrc.goalDecompose ||
    current.sources.explore !== nextSrc.explore ||
    current.sources.schedule !== nextSrc.schedule ||
    current.sources.external !== nextSrc.external
  ) {
    changes.push(t('d2a.switchFieldSources'));
  }

  if (
    current.stop.whenQueueDrained !== nextStop.whenQueueDrained ||
    current.stop.whenGoalAchieved !== nextStop.whenGoalAchieved ||
    current.stop.whenExploreExhausted !== nextStop.whenExploreExhausted ||
    current.stop.whenLimitsReached !== nextStop.whenLimitsReached ||
    current.stop.sleepWhenIdle !== nextStop.sleepWhenIdle ||
    current.stop.onNewTaskAfterStop !== nextStop.onNewTaskAfterStop
  ) {
    changes.push(t('d2a.switchFieldStop'));
  }

  if (current.maxTasks !== nextMaxTasks) {
    changes.push(t('d2a.switchFieldMaxTasks', { from: current.maxTasks, to: nextMaxTasks }));
  }

  if (
    current.sources.exploreBatchSize !== nextSrc.exploreBatchSize ||
    current.sources.exploreMinReadyTasks !== nextSrc.exploreMinReadyTasks
  ) {
    changes.push(t('d2a.switchFieldExplore'));
  }

  return changes;
}

export function applyTemplateDefaultsToExtras(extras: D2aExtrasState, tpl: D2aTemplateMeta): void {
  const nextSrc = defaultSourcesForTemplate(tpl);
  const nextStop = defaultStopForTemplate(tpl);
  // Preserve user-written goalCriteria and scope text if already entered.
  const prevCriteria = extras.sources.goalCriteria;
  const prevAllowed = extras.exploreAllowedText;
  const prevForbidden = extras.exploreForbiddenText;
  extras.sources = {
    ...nextSrc,
    goalCriteria: prevCriteria || nextSrc.goalCriteria,
    exploreAllowedScopes: prevAllowed ? splitLines(prevAllowed) : nextSrc.exploreAllowedScopes,
    exploreForbiddenScopes: prevForbidden ? splitLines(prevForbidden) : nextSrc.exploreForbiddenScopes,
  };
  extras.stop = nextStop;
  extras.maxTasks = tpl.limits?.maxTasks ?? 0;
  if (!extras.timezone && tpl.limits?.timezone) {
    extras.timezone = tpl.limits.timezone;
  }
}

export function buildD2aPayloadFragment(extras: D2aExtrasState) {
  const tz = extras.timezone.trim() || detectBrowserTimezone();
  return {
    sources: {
      ...extras.sources,
      exploreAllowedScopes: splitLines(extras.exploreAllowedText),
      exploreForbiddenScopes: splitLines(extras.exploreForbiddenText),
    },
    stop: extras.stop,
    timezone: tz,
    windows: extras.windows
      .filter((w) => w.start.trim() && w.end.trim())
      .map((w) => ({
        ...(w.daysOfWeek.length > 0 ? { daysOfWeek: [...w.daysOfWeek].sort((a, b) => a - b) } : {}),
        start: w.start.trim(),
        end: w.end.trim(),
      })),
    deadlineAt: deadlineLocalToEpochMs(extras.deadlineLocal, tz),
    maxTasks: extras.maxTasks,
    reviewerDailyTokenLimit: extras.reviewerDailyTokenLimit,
    workspaceAllowParallel: extras.workspaceAllowParallel,
    workspaceAckConflictRisk: extras.workspaceAckConflictRisk,
    scheduleRules: extras.scheduleRules.map((r) => ({
      id: r.id,
      mode: r.mode,
      cron: r.exprKind === 'cron' ? r.cron : '',
      at: r.exprKind === 'at' ? r.at : '',
      tz: r.tz || tz,
      overlapPolicy: r.overlapPolicy,
      taskTitle: r.taskTitle,
      taskDescription: r.taskDescription,
    })),
  };
}

export interface D2aPanelCallbacks {
  onMutate(immediatePreview?: boolean): void;
  onPreviewSchedule(index: number): void;
}

export function renderD2aWorkspaceSection(opts: {
  ui: FleetherdUI;
  t: (key: string, vars?: Record<string, string | number>) => string;
  workspaceMode: string;
  targetBranch: string;
  extras: D2aExtrasState;
  onChangeMode: (mode: string) => void;
  onChangeBranch: (branch: string) => void;
  onMutate: (immediate?: boolean) => void;
}): UiTemplate {
  const { ui, t, workspaceMode, targetBranch, extras, onChangeMode, onChangeBranch, onMutate } = opts;
  const { html, renderNotice } = ui;
  const modes = [
    { id: 'worktree', title: t('create.wsWorktree'), desc: t('d2a.wsWorktreeDesc') },
    { id: 'shared', title: t('create.wsShared'), desc: t('d2a.wsSharedDesc') },
    { id: 'isolated', title: t('create.wsIsolated'), desc: t('d2a.wsIsolatedDesc') },
  ];

  return html`
    <section class="fh-card iter-create-section" data-section="workspace">
      <h2 class="iter-create-section-title">${t('d2a.sectionWorkspace')}</h2>
      <div class="d2a-ws-grid">
        ${modes.map(
          (m) => html`
            <button
              type="button"
              class=${`d2a-ws-card ${workspaceMode === m.id ? 'd2a-ws-card--active' : ''}`}
              data-ws-mode=${m.id}
              @click=${() => onChangeMode(m.id)}
            >
              <span class="d2a-ws-title">${m.title}</span>
              <p class="d2a-ws-desc">${m.desc}</p>
            </button>
          `,
        )}
      </div>

      ${workspaceMode === 'worktree'
        ? html`
            <label class="iter-field">
              <span class="iter-field-label">${t('create.fieldBranch')}</span>
              <input
                class="iter-input"
                type="text"
                name="targetBranch"
                .value=${targetBranch}
                @input=${(e: Event) => onChangeBranch((e.target as HTMLInputElement).value)}
              />
            </label>
          `
        : ''}

      ${workspaceMode === 'shared'
        ? html`
            ${renderNotice({ tone: 'warn', message: t('d2a.wsSharedWarning') })}
            <div class="d2a-check-group">
              <label class="d2a-check-row">
                <input
                  type="checkbox"
                  name="workspaceAllowParallel"
                  .checked=${extras.workspaceAllowParallel}
                  @change=${(e: Event) => {
                    extras.workspaceAllowParallel = (e.target as HTMLInputElement).checked;
                    if (!extras.workspaceAllowParallel) extras.workspaceAckConflictRisk = false;
                    onMutate(true);
                  }}
                />
                <span>${t('d2a.wsSharedAllowParallel')}</span>
              </label>
              ${extras.workspaceAllowParallel
                ? html`
                    <label class="d2a-check-row">
                      <input
                        type="checkbox"
                        name="workspaceAckConflictRisk"
                        .checked=${extras.workspaceAckConflictRisk}
                        @change=${(e: Event) => {
                          extras.workspaceAckConflictRisk = (e.target as HTMLInputElement).checked;
                          onMutate(true);
                        }}
                      />
                      <span>${t('d2a.wsSharedAckRisk')}</span>
                    </label>
                  `
                : ''}
            </div>
          `
        : ''}
    </section>
  `;
}

export function renderD2aTemplatePanels(opts: {
  ui: FleetherdUI;
  t: (key: string, vars?: Record<string, string | number>) => string;
  locale: string;
  direction: string;
  extras: D2aExtrasState;
  schedulePreviews: Readonly<Record<number, SchedulePreviewItem | 'loading'>>;
  onDirectionChange: (v: string) => void;
  cb: D2aPanelCallbacks;
}): UiTemplate {
  const { ui, t, locale, direction, extras, schedulePreviews, onDirectionChange, cb } = opts;
  const { html, renderNotice } = ui;
  const isZh = isZhLocale(locale);
  const showGoal = extras.sources.goalDecompose || extras.stop.whenGoalAchieved;
  const showExplore = extras.sources.explore;
  const showSchedule = extras.sources.schedule || extras.sources.external;

  return html`
    ${showGoal
      ? html`
          <section class="fh-card iter-create-section" data-section="goal">
            <h2 class="iter-create-section-title">${t('d2a.sectionGoal')}</h2>
            ${renderNotice({ tone: 'info', message: t('d2a.goalSplitNotice') })}
            <div class="iter-form-grid">
              <label class="iter-field iter-field--full">
                <span class="iter-field-label">${t('d2a.fieldGoalDirection')}</span>
                <textarea
                  class="iter-textarea iter-textarea--compact"
                  name="goalDirection"
                  placeholder=${t('d2a.placeholderGoalDirection')}
                  .value=${direction}
                  @input=${(e: Event) => onDirectionChange((e.target as HTMLTextAreaElement).value)}
                ></textarea>
              </label>
              <label class="iter-field iter-field--full">
                <span class="iter-field-label">${t('d2a.fieldGoalCriteria')}</span>
                <textarea
                  class="iter-textarea iter-textarea--compact"
                  name="goalCriteria"
                  placeholder=${t('d2a.placeholderGoalCriteria')}
                  .value=${extras.sources.goalCriteria}
                  @input=${(e: Event) => {
                    extras.sources.goalCriteria = (e.target as HTMLTextAreaElement).value;
                    cb.onMutate(false);
                  }}
                ></textarea>
              </label>
            </div>
          </section>
        `
      : ''}

    ${showExplore
      ? html`
          <section class="fh-card iter-create-section" data-section="explore">
            <h2 class="iter-create-section-title">${t('d2a.sectionExplore')}</h2>
            <div class="iter-form-grid">
              <label class="iter-field iter-field--full">
                <span class="iter-field-label">${t('d2a.fieldExploreDirection')}</span>
                <textarea
                  class="iter-textarea iter-textarea--compact"
                  name="exploreDirection"
                  placeholder=${t('d2a.placeholderExploreDirection')}
                  .value=${direction}
                  @input=${(e: Event) => onDirectionChange((e.target as HTMLTextAreaElement).value)}
                ></textarea>
              </label>
              <label class="iter-field">
                <span class="iter-field-label">${t('d2a.fieldExploreBatch')}</span>
                <input
                  class="iter-input"
                  type="number"
                  name="exploreBatchSize"
                  min="1"
                  max="50"
                  .value=${String(extras.sources.exploreBatchSize)}
                  @input=${(e: Event) => {
                    const n = Number.parseInt((e.target as HTMLInputElement).value, 10);
                    extras.sources.exploreBatchSize = Number.isFinite(n) && n > 0 ? n : 3;
                    cb.onMutate(false);
                  }}
                />
              </label>
              <label class="iter-field">
                <span class="iter-field-label">${t('d2a.fieldExploreMinReady')}</span>
                <input
                  class="iter-input"
                  type="number"
                  name="exploreMinReadyTasks"
                  min="0"
                  max="50"
                  .value=${String(extras.sources.exploreMinReadyTasks)}
                  @input=${(e: Event) => {
                    const n = Number.parseInt((e.target as HTMLInputElement).value, 10);
                    extras.sources.exploreMinReadyTasks = Number.isFinite(n) && n >= 0 ? n : 2;
                    cb.onMutate(false);
                  }}
                />
              </label>
              <label class="iter-field">
                <span class="iter-field-label">${t('d2a.fieldExploreMaxEmpty')}</span>
                <input
                  class="iter-input"
                  type="number"
                  name="exploreMaxEmptyPasses"
                  min="1"
                  max="20"
                  .value=${String(extras.stop.exploreMaxEmptyPasses)}
                  @input=${(e: Event) => {
                    const n = Number.parseInt((e.target as HTMLInputElement).value, 10);
                    extras.stop.exploreMaxEmptyPasses = Number.isFinite(n) && n > 0 ? n : 1;
                    cb.onMutate(false);
                  }}
                />
              </label>
              <label class="iter-field iter-field--full">
                <span class="iter-field-label">${t('d2a.fieldExploreAllowed')}</span>
                <textarea
                  class="iter-textarea iter-textarea--compact"
                  name="exploreAllowedScopes"
                  placeholder=${t('d2a.placeholderExploreAllowed')}
                  .value=${extras.exploreAllowedText}
                  @input=${(e: Event) => {
                    extras.exploreAllowedText = (e.target as HTMLTextAreaElement).value;
                    cb.onMutate(false);
                  }}
                ></textarea>
              </label>
              <label class="iter-field iter-field--full">
                <span class="iter-field-label">${t('d2a.fieldExploreForbidden')}</span>
                <textarea
                  class="iter-textarea iter-textarea--compact"
                  name="exploreForbiddenScopes"
                  placeholder=${t('d2a.placeholderExploreForbidden')}
                  .value=${extras.exploreForbiddenText}
                  @input=${(e: Event) => {
                    extras.exploreForbiddenText = (e.target as HTMLTextAreaElement).value;
                    cb.onMutate(false);
                  }}
                ></textarea>
              </label>
            </div>
          </section>
        `
      : ''}

    ${showSchedule
      ? html`
          <section class="fh-card iter-create-section" data-section="daemon">
            <div class="d2a-schedule-head">
              <h2 class="iter-create-section-title">${t('d2a.sectionDaemon')}</h2>
              ${extras.sources.schedule
                ? html`
                    <button
                      type="button"
                      class="fh-btn fh-btn--secondary"
                      data-action="add-schedule"
                      @click=${() => {
                        extras.scheduleRules.push({
                          id: `sched-${extras.scheduleRules.length + 1}`,
                          mode: 'enqueue_task',
                          exprKind: 'cron',
                          cron: '0 9 * * 1-5',
                          at: '',
                          tz: extras.timezone || 'UTC',
                          overlapPolicy: 'skip',
                          taskTitle: '',
                          taskDescription: '',
                        });
                        cb.onMutate(true);
                        cb.onPreviewSchedule(extras.scheduleRules.length - 1);
                      }}
                    >
                      ${t('d2a.scheduleAddBtn')}
                    </button>
                  `
                : ''}
            </div>
            ${extras.sources.external ? html`<p class="d2a-note">${t('d2a.daemonExternalHint')}</p>` : ''}
            ${extras.sources.schedule
              ? extras.scheduleRules.length === 0
                ? html`<p class="d2a-note">${t('d2a.scheduleEmpty')}</p>`
                : html`
                    <div class="d2a-schedule-list">
                      ${extras.scheduleRules.map((rule, idx) => {
                        const prev = schedulePreviews[idx];
                        return html`
                          <div class="d2a-schedule-card" data-schedule-idx=${idx}>
                            <div class="d2a-schedule-head">
                              <strong>#${idx + 1} · ${rule.id || `sched-${idx + 1}`}</strong>
                              <div class="d2a-switch-actions">
                                <button
                                  type="button"
                                  class="fh-btn fh-btn--ghost"
                                  @click=${() => cb.onPreviewSchedule(idx)}
                                >
                                  ${t('d2a.schedulePreviewBtn')}
                                </button>
                                <button
                                  type="button"
                                  class="fh-btn fh-btn--ghost"
                                  @click=${() => {
                                    extras.scheduleRules.splice(idx, 1);
                                    cb.onMutate(true);
                                  }}
                                >
                                  ${t('d2a.scheduleRemoveBtn')}
                                </button>
                              </div>
                            </div>
                            <div class="iter-form-grid">
                              <label class="iter-field">
                                <span class="iter-field-label">${t('d2a.scheduleRuleId')}</span>
                                <input
                                  class="iter-input"
                                  type="text"
                                  .value=${rule.id}
                                  @input=${(e: Event) => {
                                    rule.id = (e.target as HTMLInputElement).value;
                                    cb.onMutate(false);
                                  }}
                                />
                              </label>
                              <label class="iter-field">
                                <span class="iter-field-label">${t('d2a.scheduleMode')}</span>
                                <select
                                  class="iter-select"
                                  .value=${rule.mode}
                                  @change=${(e: Event) => {
                                    rule.mode = (e.target as HTMLSelectElement).value as 'enqueue_task' | 'wake_iteration';
                                    cb.onMutate(true);
                                  }}
                                >
                                  ${OPTION_VALUES.scheduleMode.map(
                                    (v) => html`<option value=${v}>${t(scheduleModeLabelKey(v))}</option>`,
                                  )}
                                </select>
                              </label>
                              <label class="iter-field">
                                <span class="iter-field-label">${t('d2a.scheduleExprKind')}</span>
                                <select
                                  class="iter-select"
                                  .value=${rule.exprKind}
                                  @change=${(e: Event) => {
                                    rule.exprKind = (e.target as HTMLSelectElement).value as 'cron' | 'at';
                                    cb.onMutate(true);
                                    cb.onPreviewSchedule(idx);
                                  }}
                                >
                                  ${OPTION_VALUES.scheduleKind.map(
                                    (v) => html`<option value=${v}>${t(scheduleKindLabelKey(v))}</option>`,
                                  )}
                                </select>
                              </label>
                              ${rule.exprKind === 'cron'
                                ? html`
                                    <label class="iter-field">
                                      <span class="iter-field-label">${t('d2a.scheduleCron')}</span>
                                      <input
                                        class="iter-input"
                                        type="text"
                                        name="scheduleCron"
                                        placeholder=${t('d2a.scheduleCronPlaceholder')}
                                        .value=${rule.cron}
                                        @input=${(e: Event) => {
                                          rule.cron = (e.target as HTMLInputElement).value;
                                          cb.onMutate(false);
                                        }}
                                        @blur=${() => cb.onPreviewSchedule(idx)}
                                      />
                                    </label>
                                  `
                                : html`
                                    <label class="iter-field">
                                      <span class="iter-field-label">${t('d2a.scheduleAt')}</span>
                                      <input
                                        class="iter-input"
                                        type="text"
                                        name="scheduleAt"
                                        placeholder=${t('d2a.scheduleAtPlaceholder')}
                                        .value=${rule.at}
                                        @input=${(e: Event) => {
                                          rule.at = (e.target as HTMLInputElement).value;
                                          cb.onMutate(false);
                                        }}
                                        @blur=${() => cb.onPreviewSchedule(idx)}
                                      />
                                    </label>
                                  `}
                              ${rule.mode === 'enqueue_task'
                                ? html`
                                    <label class="iter-field">
                                      <span class="iter-field-label">${t('d2a.scheduleTaskTitle')}</span>
                                      <input
                                        class="iter-input"
                                        type="text"
                                        name="scheduleTaskTitle"
                                        placeholder=${t('d2a.scheduleTaskTitlePlaceholder')}
                                        .value=${rule.taskTitle}
                                        @input=${(e: Event) => {
                                          rule.taskTitle = (e.target as HTMLInputElement).value;
                                          cb.onMutate(false);
                                        }}
                                      />
                                    </label>
                                    <label class="iter-field">
                                      <span class="iter-field-label">${t('d2a.scheduleOverlap')}</span>
                                      <select
                                        class="iter-select"
                                        .value=${rule.overlapPolicy}
                                        @change=${(e: Event) => {
                                          rule.overlapPolicy = (e.target as HTMLSelectElement).value as 'skip' | 'coalesce';
                                          cb.onMutate(false);
                                        }}
                                      >
                                        ${OPTION_VALUES.scheduleOverlap.map(
                                          (v) => html`<option value=${v}>${t(scheduleOverlapLabelKey(v))}</option>`,
                                        )}
                                      </select>
                                    </label>
                                  `
                                : ''}
                            </div>
                            ${prev === 'loading'
                              ? html`<p class="d2a-note">${t('d2a.schedulePreviewLoading')}</p>`
                              : prev
                                ? prev.valid
                                  ? html`
                                      <div>
                                        <p class="d2a-note">${t('d2a.schedulePreviewTitle', { tz: prev.timezone })}</p>
                                        <div class="d2a-preview-runs">
                                          ${prev.nextRuns.map((r) => html`<span class="d2a-run-chip">${r.formatted}</span>`)}
                                        </div>
                                      </div>
                                    `
                                  : renderNotice({
                                      tone: 'err',
                                      message: (isZh ? prev.errorZh : prev.error) || prev.error || '',
                                    })
                                : ''}
                          </div>
                        `;
                      })}
                    </div>
                  `
              : ''}
          </section>
        `
      : ''}
  `;
}

export function renderD2aComposableGroups(opts: {
  ui: FleetherdUI;
  t: (key: string, vars?: Record<string, string | number>) => string;
  extras: D2aExtrasState;
  workerDailyTokenLimit: number;
  managerDailyTokenLimit: number;
  onWorkerLimitChange: (v: number) => void;
  onManagerLimitChange: (v: number) => void;
  onMutate: (immediate?: boolean) => void;
}): UiTemplate {
  const {
    ui,
    t,
    extras,
    workerDailyTokenLimit,
    managerDailyTokenLimit,
    onWorkerLimitChange,
    onManagerLimitChange,
    onMutate,
  } = opts;
  const { html } = ui;

  return html`
    <section class="fh-card iter-create-section" data-section="composable">
      <h2 class="iter-create-section-title">${t('d2a.sectionComposable')}</h2>
      <div class="d2a-composable-grid">
        <div class="d2a-group-box">
          <h3 class="d2a-group-title">${t('d2a.groupSources')}</h3>
          <div class="d2a-check-group">
            <label class="d2a-check-row">
              <input
                type="checkbox"
                .checked=${extras.sources.manual}
                @change=${(e: Event) => {
                  extras.sources.manual = (e.target as HTMLInputElement).checked;
                  onMutate(true);
                }}
              />
              <span>${t('d2a.srcManual')}</span>
            </label>
            <label class="d2a-check-row">
              <input
                type="checkbox"
                .checked=${extras.sources.goalDecompose}
                @change=${(e: Event) => {
                  extras.sources.goalDecompose = (e.target as HTMLInputElement).checked;
                  onMutate(true);
                }}
              />
              <span>${t('d2a.srcGoal')}</span>
            </label>
            <label class="d2a-check-row">
              <input
                type="checkbox"
                .checked=${extras.sources.explore}
                @change=${(e: Event) => {
                  extras.sources.explore = (e.target as HTMLInputElement).checked;
                  onMutate(true);
                }}
              />
              <span>${t('d2a.srcExplore')}</span>
            </label>
            <label class="d2a-check-row">
              <input
                type="checkbox"
                .checked=${extras.sources.schedule}
                @change=${(e: Event) => {
                  extras.sources.schedule = (e.target as HTMLInputElement).checked;
                  onMutate(true);
                }}
              />
              <span>${t('d2a.srcSchedule')}</span>
            </label>
            <label class="d2a-check-row">
              <input
                type="checkbox"
                .checked=${extras.sources.external}
                @change=${(e: Event) => {
                  extras.sources.external = (e.target as HTMLInputElement).checked;
                  onMutate(true);
                }}
              />
              <span>${t('d2a.srcExternal')}</span>
            </label>
          </div>
        </div>

        <div class="d2a-group-box">
          <h3 class="d2a-group-title">${t('d2a.groupStop')}</h3>
          <div class="d2a-check-group">
            <label class="d2a-check-row">
              <input
                type="checkbox"
                .checked=${extras.stop.whenQueueDrained}
                @change=${(e: Event) => {
                  extras.stop.whenQueueDrained = (e.target as HTMLInputElement).checked;
                  onMutate(true);
                }}
              />
              <span>${t('d2a.stopDrained')}</span>
            </label>
            <label class="d2a-check-row">
              <input
                type="checkbox"
                .checked=${extras.stop.whenGoalAchieved}
                @change=${(e: Event) => {
                  extras.stop.whenGoalAchieved = (e.target as HTMLInputElement).checked;
                  onMutate(true);
                }}
              />
              <span>${t('d2a.stopGoal')}</span>
            </label>
            <label class="d2a-check-row">
              <input
                type="checkbox"
                .checked=${extras.stop.whenExploreExhausted}
                @change=${(e: Event) => {
                  extras.stop.whenExploreExhausted = (e.target as HTMLInputElement).checked;
                  onMutate(true);
                }}
              />
              <span>${t('d2a.stopExplore')}</span>
            </label>
            <label class="d2a-check-row">
              <input
                type="checkbox"
                .checked=${extras.stop.whenLimitsReached}
                @change=${(e: Event) => {
                  extras.stop.whenLimitsReached = (e.target as HTMLInputElement).checked;
                  onMutate(true);
                }}
              />
              <span>${t('d2a.stopLimits')}</span>
            </label>
            <label class="d2a-check-row">
              <input
                type="checkbox"
                .checked=${extras.stop.sleepWhenIdle}
                @change=${(e: Event) => {
                  extras.stop.sleepWhenIdle = (e.target as HTMLInputElement).checked;
                  onMutate(true);
                }}
              />
              <span>${t('d2a.stopSleep')}</span>
            </label>
          </div>
          <label class="iter-field">
            <span class="iter-field-label">${t('d2a.afterStopLabel')}</span>
            <select
              class="iter-select"
              .value=${extras.stop.onNewTaskAfterStop}
              @change=${(e: Event) => {
                extras.stop.onNewTaskAfterStop = (e.target as HTMLSelectElement).value as 'reject' | 'reopen' | 'queue_pending';
                onMutate(true);
              }}
            >
              ${OPTION_VALUES.afterStopPolicy.map(
                (v) => html`<option value=${v}>${t(afterStopLabelKey(v))}</option>`,
              )}
            </select>
          </label>
        </div>

        <div class="d2a-group-box">
          <h3 class="d2a-group-title">${t('d2a.groupLimits')}</h3>
          <label class="iter-field">
            <span class="iter-field-label">${t('d2a.fieldTimezone')}</span>
            <input
              class="iter-input"
              type="text"
              name="timezone"
              .value=${extras.timezone}
              @input=${(e: Event) => {
                extras.timezone = (e.target as HTMLInputElement).value;
                onMutate(false);
              }}
            />
            <span class="d2a-note">
              ${t('d2a.fieldTimezoneHint', { tz: extras.timezone.trim() || detectBrowserTimezone() })}
            </span>
          </label>
          <div class="iter-field" data-field="work-windows">
            <span class="iter-field-label">${t('d2a.fieldWorkWindows')}</span>
            <span class="d2a-note">${t('d2a.fieldWorkWindowsHint')}</span>
            ${extras.windows.map(
              (win, wIdx) => html`
                <div class="d2a-window-row" data-window-index=${wIdx} style="border:1px solid var(--fh-border);border-radius:8px;padding:8px;margin-top:6px;display:flex;flex-direction:column;gap:6px;">
                  <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                    <input
                      class="iter-input"
                      type="time"
                      name=${`windowStart_${wIdx}`}
                      aria-label=${t('d2a.windowStart')}
                      .value=${win.start}
                      @input=${(e: Event) => {
                        win.start = (e.target as HTMLInputElement).value;
                        onMutate(false);
                      }}
                    />
                    <span>–</span>
                    <input
                      class="iter-input"
                      type="time"
                      name=${`windowEnd_${wIdx}`}
                      aria-label=${t('d2a.windowEnd')}
                      .value=${win.end}
                      @input=${(e: Event) => {
                        win.end = (e.target as HTMLInputElement).value;
                        onMutate(false);
                      }}
                    />
                    <button
                      type="button"
                      class="fh-btn fh-btn--ghost"
                      @click=${() => {
                        extras.windows.splice(wIdx, 1);
                        onMutate(false);
                      }}
                    >
                      ${t('d2a.scheduleRemoveBtn')}
                    </button>
                  </div>
                  <div style="display:flex;gap:6px;flex-wrap:wrap;">
                    ${[1, 2, 3, 4, 5, 6, 0].map((day) => {
                      const checked = win.daysOfWeek.includes(day);
                      return html`
                        <label class="d2a-check-row" style="gap:4px;">
                          <input
                            type="checkbox"
                            .checked=${checked}
                            @change=${(e: Event) => {
                              const on = (e.target as HTMLInputElement).checked;
                              if (on && !win.daysOfWeek.includes(day)) {
                                win.daysOfWeek = [...win.daysOfWeek, day].sort((a, b) => a - b);
                              } else if (!on) {
                                win.daysOfWeek = win.daysOfWeek.filter((d) => d !== day);
                              }
                              onMutate(false);
                            }}
                          />
                          <span>${t(`d2a.weekday${day}`)}</span>
                        </label>
                      `;
                    })}
                  </div>
                </div>
              `,
            )}
            <div style="margin-top:6px;">
              <button
                type="button"
                class="fh-btn fh-btn--ghost"
                data-action="add-work-window"
                @click=${() => {
                  extras.windows.push({ daysOfWeek: [], start: '09:00', end: '18:00' });
                  onMutate(false);
                }}
              >
                + ${t('d2a.windowAddBtn')}
              </button>
            </div>
          </div>
          <label class="iter-field">
            <span class="iter-field-label">${t('d2a.fieldDeadline')}</span>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
              <input
                class="iter-input"
                type="datetime-local"
                name="deadlineLocal"
                .value=${extras.deadlineLocal}
                @input=${(e: Event) => {
                  extras.deadlineLocal = (e.target as HTMLInputElement).value;
                  onMutate(false);
                }}
              />
              ${extras.deadlineLocal
                ? html`
                    <button
                      type="button"
                      class="fh-btn fh-btn--ghost"
                      @click=${() => {
                        extras.deadlineLocal = '';
                        onMutate(false);
                      }}
                    >
                      ${t('d2a.deadlineClearBtn')}
                    </button>
                  `
                : ''}
            </div>
            <span class="d2a-note">
              ${t('d2a.fieldDeadlineHint', { tz: extras.timezone.trim() || detectBrowserTimezone() })}
            </span>
          </label>
          <label class="iter-field">
            <span class="iter-field-label">${t('d2a.fieldMaxTasks')}</span>
            <input
              class="iter-input"
              type="number"
              name="maxTasks"
              min="0"
              .value=${String(extras.maxTasks)}
              @input=${(e: Event) => {
                const n = Number.parseInt((e.target as HTMLInputElement).value, 10);
                extras.maxTasks = Number.isFinite(n) && n >= 0 ? n : 0;
                onMutate(false);
              }}
            />
          </label>
          <label class="iter-field">
            <span class="iter-field-label">${t('create.fieldWorkerLimit')}</span>
            <input
              class="iter-input"
              type="number"
              name="workerDailyTokenLimitTop"
              min="0"
              step="1000"
              .value=${String(workerDailyTokenLimit)}
              @input=${(e: Event) => {
                const n = Number.parseInt((e.target as HTMLInputElement).value, 10);
                onWorkerLimitChange(Number.isFinite(n) && n >= 0 ? n : 0);
              }}
            />
          </label>
          <label class="iter-field">
            <span class="iter-field-label">${t('d2a.fieldReviewerLimit')}</span>
            <input
              class="iter-input"
              type="number"
              name="reviewerDailyTokenLimit"
              min="0"
              step="1000"
              .value=${String(extras.reviewerDailyTokenLimit)}
              @input=${(e: Event) => {
                const n = Number.parseInt((e.target as HTMLInputElement).value, 10);
                extras.reviewerDailyTokenLimit = Number.isFinite(n) && n >= 0 ? n : 0;
                onMutate(false);
              }}
            />
          </label>
          <label class="iter-field">
            <span class="iter-field-label">${t('d2a.fieldManagerLimitSeparate')}</span>
            <input
              class="iter-input"
              type="number"
              name="managerDailyTokenLimitTop"
              min="0"
              step="1000"
              .value=${String(managerDailyTokenLimit)}
              @input=${(e: Event) => {
                const n = Number.parseInt((e.target as HTMLInputElement).value, 10);
                onManagerLimitChange(Number.isFinite(n) && n >= 0 ? n : 0);
              }}
            />
            <span class="d2a-note">${t('d2a.fieldManagerLimitHint')}</span>
          </label>
        </div>
      </div>
    </section>
  `;
}
