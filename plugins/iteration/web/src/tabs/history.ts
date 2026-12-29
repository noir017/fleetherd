import {
  formatActorLabel,
  formatHistoryResult,
  formatShortTime,
  groupHistoryEventsByTask,
  localizeHistoryToken,
  type HistoryEventRow,
  type ManagerCallRow,
  type RetrospectiveReportRow,
} from '../core/d2c-state.js';
import { ensureD2cStyles } from '../core/d2c-styles.js';
import { formatTokens } from '../core/format.js';
import { withLocale } from '../core/i18n.js';
import { registerTab } from '../core/registry.js';
import type { TabContext, TabHandle } from '../core/types.js';

interface HistoryTaskOpt {
  readonly id: string;
  readonly title: string;
}

interface HistoryListResponse {
  readonly iterationId: string;
  readonly events: readonly HistoryEventRow[];
  readonly managerCalls: readonly ManagerCallRow[];
  readonly managerTotalTokens: number;
  readonly retrospectives: readonly RetrospectiveReportRow[];
  readonly filterOptions: {
    readonly tasks: readonly HistoryTaskOpt[];
    readonly actors: readonly string[];
  };
  readonly revision: number;
  readonly latestSeq: number;
}

type HistorySubView = 'timeline' | 'manager' | 'retro';

function kindLabel(kind: string, t: TabContext['t']): string {
  const key = `hist.kind.${kind}`;
  const translated = t(key);
  return translated === key ? t('hist.kind.default') : translated;
}

registerTab({
  id: 'history',
  order: 60,
  labelKey: 'hist.tabTitle',
  icon: 'history',
  mount(ctx: TabContext): TabHandle {
    ensureD2cStyles();
    let currentCtx = ctx;
    let subView: HistorySubView = 'timeline';
    let filterTaskId = '';
    let filterActor = '';
    let searchQuery = '';
    let groupByTask = true;
    const expandedGroups = new Set<string>();
    let events: readonly HistoryEventRow[] = [];
    let managerCalls: readonly ManagerCallRow[] = [];
    let managerTotalTokens = 0;
    let retrospectives: readonly RetrospectiveReportRow[] = [];
    let taskOpts: readonly HistoryTaskOpt[] = [];
    let actorOpts: readonly string[] = [];
    let loading = true;
    let loadError: string | null = null;
    let loadSeq = 0;
    let disposed = false;

    const root = document.createElement('div');
    root.className = 'd2c-stack';
    root.setAttribute('data-testid', 'd2c-history-tab');
    ctx.container.replaceChildren(root);

    const load = async (): Promise<void> => {
      const seq = ++loadSeq;
      const targetIterId = currentCtx.iterationId;
      loading = true;
      loadError = null;
      render();
      try {
        const res = (await currentCtx.sdk.call('ui.iteration.history.list', {
          iterationId: targetIterId,
          taskId: filterTaskId || undefined,
          actor: filterActor || undefined,
          query: searchQuery.trim() || undefined,
        })) as HistoryListResponse;
        if (disposed || seq !== loadSeq || targetIterId !== currentCtx.iterationId) return;
        events = res.events ?? [];
        managerCalls = res.managerCalls ?? [];
        managerTotalTokens = res.managerTotalTokens ?? 0;
        retrospectives = res.retrospectives ?? [];
        taskOpts = res.filterOptions?.tasks ?? [];
        actorOpts = res.filterOptions?.actors ?? [];
        currentCtx.recordCursor(res.revision, res.latestSeq);
      } catch (err) {
        if (disposed || seq !== loadSeq) return;
        loadError = err instanceof Error ? err.message : String(err);
      } finally {
        if (!disposed && seq === loadSeq) {
          loading = false;
          render();
        }
      }
    };

    const renderTimeline = () => {
      const { ui, t, locale, sdk } = currentCtx;
      if (events.length === 0) {
        return ui.html`
          <div class="fh-card d2c-card">
            <strong>${t('hist.emptyTimeline')}</strong>
            <p class="d2c-section-sub">${t('hist.emptyTimelineBody')}</p>
          </div>
        `;
      }

      const renderEventRow = (ev: HistoryEventRow, compact = false) => {
        const resultText = formatHistoryResult(ev, locale);
        const targetLabel = ev.taskTitle || t('hist.targetIteration');
        return ui.html`
          <article class=${compact ? 'd2c-substep-row' : 'fh-card d2c-card'} style=${compact ? 'padding:8px 0;border-top:1px solid var(--fh-border);' : ''}>
            <div class="d2c-card-head">
              <div class="d2c-card-title-row">
                <strong>${formatActorLabel(ev.actor, locale)}</strong>
                <span class="d2c-kv-label">${targetLabel}</span>
                ${ui.renderTag({ label: kindLabel(ev.kind, t), tone: 'accent' })}
              </div>
              <div class="d2c-actions">
                <span class="d2c-kv-label">${formatShortTime(ev.createdAt, locale)}</span>
                ${ev.topicId
                  ? ui.html`
                      <button
                        type="button"
                        class="fh-btn fh-btn--secondary"
                        @click=${() => void sdk.openTopic(ev.topicId!)}
                      >
                        ${t('hist.openSession')}
                      </button>
                    `
                  : ui.nothing}
              </div>
            </div>
            ${resultText ? ui.html`<p class="d2c-card-body">${resultText}</p>` : ui.nothing}
          </article>
        `;
      };

      if (!groupByTask) {
        return ui.html`
          <div class="d2c-list">
            ${events.map((ev) => renderEventRow(ev, false))}
          </div>
        `;
      }

      const groups = groupHistoryEventsByTask(events);
      return ui.html`
        <div class="d2c-list">
          ${groups.map((grp) => {
            if (grp.events.length <= 1) {
              return renderEventRow(grp.events[0]!, false);
            }
            const latest = grp.events[0]!;
            const isOpen = expandedGroups.has(grp.key);
            const latestResult = formatHistoryResult(latest, locale);
            return ui.html`
              <article class="fh-card d2c-card" data-history-group=${grp.key}>
                <div class="d2c-card-head">
                  <div class="d2c-card-title-row">
                    <strong>${grp.taskTitle || t('hist.targetIteration')}</strong>
                    ${ui.renderTag({ label: kindLabel(latest.kind, t), tone: 'accent' })}
                    <span class="d2c-kv-label">${formatActorLabel(latest.actor, locale)}</span>
                  </div>
                  <div class="d2c-actions">
                    <span class="d2c-kv-label">${formatShortTime(latest.createdAt, locale)}</span>
                    <button
                      type="button"
                      class="fh-btn fh-btn--ghost"
                      @click=${() => {
                        if (isOpen) expandedGroups.delete(grp.key);
                        else expandedGroups.add(grp.key);
                        render();
                      }}
                    >
                      ${t(isOpen ? 'hist.groupCollapseSteps' : 'hist.groupExpandSteps', { count: grp.events.length })}
                    </button>
                  </div>
                </div>
                ${latestResult ? ui.html`<p class="d2c-card-body">${latestResult}</p>` : ui.nothing}
                ${isOpen
                  ? ui.html`<div style="margin-top:8px;">${grp.events.map((ev) => renderEventRow(ev, true))}</div>`
                  : ui.nothing}
              </article>
            `;
          })}
        </div>
      `;
    };

    const renderManager = () => {
      const { ui, t, locale, sdk } = currentCtx;
      if (managerCalls.length === 0) {
        return ui.html`
          <div class="fh-card d2c-card">
            <strong>${t('hist.emptyManager')}</strong>
            <p class="d2c-section-sub">${t('hist.emptyManagerBody')}</p>
          </div>
        `;
      }
      return ui.html`
        <div class="d2c-section-sub">
          ${t('hist.managerTotalCost', { tokens: formatTokens(managerTotalTokens) })}
        </div>
        <div class="d2c-list">
          ${managerCalls.map(
            (mc) => ui.html`
              <article class="fh-card d2c-card">
                <div class="d2c-card-head">
                  <div class="d2c-card-title-row">
                    ${ui.renderTag({ label: kindLabel(mc.kind, t), tone: 'accent' })}
                    ${mc.agentId ? ui.html`<strong>${formatActorLabel(mc.agentId, locale)}</strong>` : ui.nothing}
                  </div>
                  <div class="d2c-actions">
                    <span class="d2c-kv-label">${formatShortTime(mc.createdAt, locale)}</span>
                    ${mc.topicId
                      ? ui.html`
                          <button
                            type="button"
                            class="fh-btn fh-btn--secondary"
                            @click=${() => void sdk.openTopic(mc.topicId!)}
                          >
                            ${t('hist.openSession')}
                          </button>
                        `
                      : ui.nothing}
                  </div>
                </div>
                <p class="d2c-card-body">${localizeHistoryToken(mc.reason, locale) || kindLabel(mc.kind, t)}</p>
                ${mc.totalTokens > 0
                  ? ui.html`
                      <div class="d2c-meta">
                        <span>
                          ${t('hist.tokens', {
                            total: formatTokens(mc.totalTokens),
                            in: formatTokens(mc.inputTokens),
                            out: formatTokens(mc.outputTokens),
                          })}
                        </span>
                      </div>
                    `
                  : ui.nothing}
              </article>
            `,
          )}
        </div>
      `;
    };

    let triggeringRetro = false;

    const triggerRetro = async (): Promise<void> => {
      if (triggeringRetro || !currentCtx.iterationId) return;
      triggeringRetro = true;
      render();
      try {
        const res = (await currentCtx.sdk.call('ui.iteration.retrospective.trigger', {
          iterationId: currentCtx.iterationId,
        })) as {
          readonly result?: { readonly action?: string; readonly skipReason?: string };
          readonly revision: number;
          readonly latestSeq: number;
        };
        if (disposed) return;
        currentCtx.recordCursor(res.revision, res.latestSeq);
        const action = res.result?.action ?? '';
        const skipReason = res.result?.skipReason ?? '';
        if (action === 'opened') {
          currentCtx.ui.showToast(
            currentCtx.t('hist.retroStarted'),
            { tone: 'ok' },
          );
        } else {
          currentCtx.ui.showToast(
            currentCtx.t('hist.retroSkipped', {
              reason: skipReason || action || currentCtx.t('hist.retroNothingNew'),
            }),
            { tone: 'warn' },
          );
        }
        await load();
      } catch (err) {
        if (!disposed) {
          currentCtx.ui.showToast(err instanceof Error ? err.message : String(err), { tone: 'err' });
        }
      } finally {
        triggeringRetro = false;
        if (!disposed) render();
      }
    };

    const renderRetro = () => {
      const { ui, t, locale, sdk } = currentCtx;
      const triggerBar = ui.html`
        <div class="d2c-actions" style="margin-bottom:8px;">
          <button
            type="button"
            class="fh-btn fh-btn--primary"
            data-testid="d2c-retro-trigger"
            ?disabled=${triggeringRetro}
            @click=${() => void triggerRetro()}
          >
            ${triggeringRetro ? t('hist.retroTriggering') : t('hist.retroTrigger')}
          </button>
        </div>
      `;
      if (retrospectives.length === 0) {
        return ui.html`
          ${triggerBar}
          <div class="fh-card d2c-card">
            <strong>${t('hist.emptyRetro')}</strong>
            <p class="d2c-section-sub">${t('hist.emptyRetroBody')}</p>
          </div>
        `;
      }
      return ui.html`
        ${triggerBar}
        <div class="d2c-list">
          ${retrospectives.map(
            (rp) => ui.html`
              <article class="fh-card d2c-card">
                <div class="d2c-card-head">
                  <div class="d2c-card-title-row">
                    <h3 class="d2c-card-title">${t('hist.retroRun', { no: rp.runNo })}</h3>
                    ${(rp.triggerReasons ?? []).map((tr) =>
                      ui.renderTag({
                        label: t(`hist.retroTrigger.${tr}`) === `hist.retroTrigger.${tr}` ? tr : t(`hist.retroTrigger.${tr}`),
                        tone: 'neutral',
                      }),
                    )}
                  </div>
                  <div class="d2c-actions">
                    <span class="d2c-kv-label">${formatShortTime(rp.finishedAt || rp.startedAt, locale)}</span>
                    ${rp.topicId
                      ? ui.html`
                          <button
                            type="button"
                            class="fh-btn fh-btn--secondary"
                            @click=${() => void sdk.openTopic(rp.topicId!)}
                          >
                            ${t('hist.openSession')}
                          </button>
                        `
                      : ui.nothing}
                  </div>
                </div>
                ${rp.reportMarkdown ? ui.html`<div class="d2c-markdown">${rp.reportMarkdown}</div>` : ui.nothing}
                ${rp.totalTokens > 0
                  ? ui.html`
                      <div class="d2c-meta">
                        <span>
                          ${t('hist.tokens', {
                            total: formatTokens(rp.totalTokens),
                            in: formatTokens(rp.inputTokens),
                            out: formatTokens(rp.outputTokens),
                          })}
                        </span>
                      </div>
                    `
                  : ui.nothing}
              </article>
            `,
          )}
        </div>
      `;
    };

    const render = (): void => {
      const { ui, t, locale } = currentCtx;
      ui.render(
        ui.html`
          <div class="d2c-chips">
            <button
              type="button"
              class="d2c-chip"
              aria-pressed=${subView === 'timeline' ? 'true' : 'false'}
              @click=${() => {
                subView = 'timeline';
                render();
              }}
            >
              ${t('hist.segTimeline')}
              <span class="d2c-chip-count">${events.length}</span>
            </button>
            <button
              type="button"
              class="d2c-chip"
              aria-pressed=${subView === 'manager' ? 'true' : 'false'}
              @click=${() => {
                subView = 'manager';
                render();
              }}
            >
              ${t('hist.segManager')}
              <span class="d2c-chip-count">${managerCalls.length}</span>
            </button>
            <button
              type="button"
              class="d2c-chip"
              aria-pressed=${subView === 'retro' ? 'true' : 'false'}
              @click=${() => {
                subView = 'retro';
                render();
              }}
            >
              ${t('hist.segRetro')}
              <span class="d2c-chip-count">${retrospectives.length}</span>
            </button>
          </div>

          ${subView === 'timeline'
            ? ui.html`
                <div class="d2c-filters">
                  <select
                    class="d2c-select"
                    .value=${filterTaskId}
                    @change=${(e: Event) => {
                      filterTaskId = (e.target as HTMLSelectElement).value;
                      void load();
                    }}
                  >
                    <option value="">${t('hist.filterTask')}</option>
                    ${taskOpts.map(
                      (tk) => ui.html`<option value=${tk.id} ?selected=${filterTaskId === tk.id}>${tk.title}</option>`,
                    )}
                  </select>
                  <select
                    class="d2c-select"
                    .value=${filterActor}
                    @change=${(e: Event) => {
                      filterActor = (e.target as HTMLSelectElement).value;
                      void load();
                    }}
                  >
                    <option value="">${t('hist.filterActor')}</option>
                    ${actorOpts.map(
                      (ac) =>
                        ui.html`<option value=${ac} ?selected=${filterActor === ac}>${formatActorLabel(ac, locale)}</option>`,
                    )}
                  </select>
                  <input
                    class="d2c-input"
                    type="search"
                    placeholder=${t('hist.searchPlaceholder')}
                    .value=${searchQuery}
                    @input=${(e: Event) => {
                      searchQuery = (e.target as HTMLInputElement).value;
                      void load();
                    }}
                  />
                  <button
                    type="button"
                    class="fh-btn fh-btn--ghost"
                    data-action="toggle-history-grouping"
                    @click=${() => {
                      groupByTask = !groupByTask;
                      render();
                    }}
                  >
                    ${groupByTask ? t('hist.groupToggleGrouped') : t('hist.groupToggleFlat')}
                  </button>
                </div>
              `
            : ui.nothing}

          ${loadError
            ? ui.html`<div class="fh-card d2c-card">${loadError}</div>`
            : loading && events.length === 0 && managerCalls.length === 0
              ? ui.html`<div class="d2c-section-sub">...</div>`
              : subView === 'timeline'
                ? renderTimeline()
                : subView === 'manager'
                  ? renderManager()
                  : renderRetro()}
        `,
        root,
      );
    };

    const unsub = ctx.onPush(() => {
      void load();
    });
    void load();

    return {
      update(nextCtx: TabContext) {
        const changedIter = nextCtx.iterationId !== currentCtx.iterationId;
        currentCtx = nextCtx;
        if (changedIter) {
          events = [];
          managerCalls = [];
          retrospectives = [];
          filterTaskId = '';
          filterActor = '';
          searchQuery = '';
        }
        void load();
      },
      onLocaleChange(nextLocale) {
        currentCtx = withLocale(currentCtx, nextLocale);
        render();
      },
      dispose() {
        disposed = true;
        unsub();
      },
    };
  },
});
