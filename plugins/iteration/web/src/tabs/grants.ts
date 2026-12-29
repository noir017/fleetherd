import {
  COLLAB_LEVELS,
  formatShortTime,
  summarizeScopeCommands,
  type CollabGrantView,
  type CollabLevel,
  type ScopeGrantView,
} from '../core/d2c-state.js';
import { ensureD2cStyles } from '../core/d2c-styles.js';
import { withLocale } from '../core/i18n.js';
import { registerTab } from '../core/registry.js';
import type { TabContext, TabHandle } from '../core/types.js';

interface GrantsGetResponse {
  readonly iterationId: string;
  readonly scopeAvailable: boolean;
  readonly scopeGrants: readonly ScopeGrantView[];
  readonly collabGrants: readonly CollabGrantView[];
  readonly defaultCollabLevel: CollabLevel;
  readonly revision: number;
  readonly latestSeq: number;
}

function openAddCollabDialog(ctx: TabContext, onSaved: () => void): void {
  const { ui, t, sdk, iterationId } = ctx;
  let pluginId = '';
  let level: CollabLevel = 'assist';
  let saving = false;

  const bodyHost = document.createElement('div');
  const dlg = ui.openDialog({
    title: t('grants.collabAddBtn'),
    body: bodyHost,
    confirmLabel: t('mem.save'),
    cancelLabel: t('mem.cancel'),
    onConfirm: async () => {
      if (saving) return false;
      const trimmed = pluginId.trim();
      if (!trimmed) {
        dlg.setError(t('grants.collabPluginId'));
        return false;
      }
      saving = true;
      dlg.setError(null);
      try {
        await sdk.call('collab.grants.set', {
          iterationId,
          callerPluginId: trimmed,
          level,
        });
        ui.showToast(t('grants.collabSavedToast'), { tone: 'ok' });
        onSaved();
        return true;
      } catch (err) {
        dlg.setError(err instanceof Error ? err.message : String(err));
        return false;
      } finally {
        saving = false;
      }
    },
  });

  const renderForm = (): void => {
    ui.render(
      ui.html`
        <div class="d2c-form">
          <div class="d2c-field">
            <label>${t('grants.collabPluginId')}</label>
            <input
              class="d2c-input"
              type="text"
              placeholder=${t('grants.collabPluginPlaceholder')}
              .value=${pluginId}
              @input=${(e: Event) => {
                pluginId = (e.target as HTMLInputElement).value;
              }}
            />
          </div>
          <div class="d2c-field">
            <select
              class="d2c-select"
              .value=${level}
              @change=${(e: Event) => {
                level = (e.target as HTMLSelectElement).value as CollabLevel;
                renderForm();
              }}
            >
              ${COLLAB_LEVELS.map(
                (lv) => ui.html`<option value=${lv} ?selected=${level === lv}>${t(`grants.level.${lv}`)}</option>`,
              )}
            </select>
            <span class="d2c-kv-label">${t(`grants.level.${level}Desc`)}</span>
          </div>
        </div>
      `,
      bodyHost,
    );
  };
  renderForm();
}

registerTab({
  id: 'grants',
  order: 70,
  labelKey: 'grants.tabTitle',
  icon: 'shield',
  mount(ctx: TabContext): TabHandle {
    ensureD2cStyles();
    let currentCtx = ctx;
    let scopeGrants: readonly ScopeGrantView[] = [];
    let collabGrants: readonly CollabGrantView[] = [];
    let loading = true;
    let loadError: string | null = null;
    let loadSeq = 0;
    let reauthorizing = false;
    let disposed = false;

    const root = document.createElement('div');
    root.className = 'd2c-stack';
    root.setAttribute('data-testid', 'd2c-grants-tab');
    ctx.container.replaceChildren(root);

    const load = async (): Promise<void> => {
      const seq = ++loadSeq;
      const targetIterId = currentCtx.iterationId;
      loading = true;
      loadError = null;
      render();
      try {
        const res = (await currentCtx.sdk.call('ui.iteration.grants.get', {
          iterationId: targetIterId,
        })) as GrantsGetResponse;
        if (disposed || seq !== loadSeq || targetIterId !== currentCtx.iterationId) return;
        scopeGrants = res.scopeGrants ?? [];
        collabGrants = res.collabGrants ?? [];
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

    const revokeScope = async (grant: ScopeGrantView): Promise<void> => {
      const ok = await currentCtx.ui.openConfirmDialog({
        title: currentCtx.t('grants.revokeTitle'),
        body: currentCtx.t('grants.revokeImpact'),
        confirmLabel: currentCtx.t('grants.revokeConfirm'),
        cancelLabel: currentCtx.t('mem.cancel'),
        danger: true,
      });
      if (!ok) return;
      try {
        await currentCtx.sdk.call('ui.iteration.grants.revoke-scope', {
          iterationId: currentCtx.iterationId,
          grantId: grant.grantId,
        });
        currentCtx.ui.showToast(currentCtx.t('grants.revokedToast'), { tone: 'ok' });
        void load();
      } catch (err) {
        currentCtx.ui.showToast(err instanceof Error ? err.message : String(err), { tone: 'err' });
      }
    };

    const reauthorizeScope = async (): Promise<void> => {
      if (reauthorizing) return;
      reauthorizing = true;
      render();
      try {
        await currentCtx.sdk.call('ui.iteration.grants.reauthorize', {
          iterationId: currentCtx.iterationId,
        });
        currentCtx.ui.showToast(currentCtx.t('grants.reauthorizedToast'), { tone: 'ok' });
        void load();
      } catch (err) {
        currentCtx.ui.showToast(err instanceof Error ? err.message : String(err), { tone: 'err' });
      } finally {
        if (!disposed) {
          reauthorizing = false;
          render();
        }
      }
    };

    const setCollabLevel = async (grant: CollabGrantView, nextLevel: CollabLevel): Promise<void> => {
      if (grant.level === nextLevel) return;
      try {
        await currentCtx.sdk.call('collab.grants.set', {
          iterationId: currentCtx.iterationId,
          callerPluginId: grant.callerPluginId,
          level: nextLevel,
          expectedVersion: grant.version,
        });
        currentCtx.ui.showToast(currentCtx.t('grants.collabSavedToast'), { tone: 'ok' });
        void load();
      } catch (err) {
        currentCtx.ui.showToast(err instanceof Error ? err.message : String(err), { tone: 'err' });
      }
    };

    const renderScopeCard = (g: ScopeGrantView) => {
      const { ui, t, locale } = currentCtx;
      const cmds = summarizeScopeCommands(g);
      return ui.html`
        <article class="fh-card d2c-card" data-grant-id=${g.grantId}>
          <div class="d2c-card-head">
            <div class="d2c-card-title-row">
              ${ui.renderTag({
                label: g.active ? t('grants.statusActive') : t('grants.statusRevoked'),
                tone: g.active ? 'ok' : 'err',
              })}
              <span class="d2c-kv-label">${t('grants.approvedAt', { time: formatShortTime(g.createdAt, locale) })}</span>
              ${g.revokedAt
                ? ui.html`<span class="d2c-kv-label">${t('grants.revokedAt', { time: formatShortTime(g.revokedAt, locale) })}</span>`
                : ui.nothing}
            </div>
            ${g.active
              ? ui.html`
                  <button
                    type="button"
                    class="fh-btn fh-btn--danger"
                    data-testid="d2c-revoke-scope"
                    @click=${() => void revokeScope(g)}
                  >
                    ${t('grants.revokeBtn')}
                  </button>
                `
              : ui.nothing}
          </div>

          <div class="d2c-kv-grid">
            <div class="d2c-kv-item">
              <span class="d2c-kv-label">${t('grants.agents')}</span>
              <span class="d2c-kv-val">${g.agents.length > 0 ? g.agents.join(', ') : t('grants.none')}</span>
            </div>
            <div class="d2c-kv-item">
              <span class="d2c-kv-label">${t('grants.roots')}</span>
              <span class="d2c-kv-val">${g.roots.length > 0 ? g.roots.join(', ') : t('grants.none')}</span>
            </div>
            <div class="d2c-kv-item">
              <span class="d2c-kv-label">${t('grants.purposes')}</span>
              <span class="d2c-kv-val">${
                g.purposes.length > 0
                  ? g.purposes
                      .map((p) => {
                        const k = `grants.purpose.${p.trim().toLowerCase()}`;
                        const tr = t(k);
                        return tr === k ? p : tr;
                      })
                      .join(t('grants.purpose.sep'))
                  : t('grants.none')
              }</span>
            </div>
            <div class="d2c-kv-item">
              <span class="d2c-kv-label">${t('grants.commands')}</span>
              <span class="d2c-kv-val">${cmds.length > 0 ? cmds.join(', ') : t('grants.none')}</span>
            </div>
            <div class="d2c-kv-item">
              <span class="d2c-kv-label">${t('grants.gitPolicy')}</span>
              <span class="d2c-kv-val">
                ${g.git?.allowPush ? t('grants.gitAllowPush') : t('grants.gitNoPush')}
              </span>
            </div>
          </div>
        </article>
      `;
    };

    const render = (): void => {
      const { ui, t, locale } = currentCtx;
      const hasActiveScope = scopeGrants.some((g) => g.active);
      ui.render(
        ui.html`
          <section class="d2c-stack">
            <div class="d2c-toolbar">
              <div>
                <h2 class="d2c-section-title">${t('grants.scopeHeading')}</h2>
                <p class="d2c-section-sub">${t('grants.scopeSubtitle')}</p>
              </div>
              ${!loading && !hasActiveScope
                ? ui.html`
                    <button
                      type="button"
                      class="fh-btn fh-btn--primary"
                      data-testid="d2c-reauthorize-scope"
                      ?disabled=${reauthorizing}
                      @click=${() => void reauthorizeScope()}
                    >
                      ${t('grants.reauthorizeBtn')}
                    </button>
                  `
                : ui.nothing}
            </div>

            ${loadError
              ? ui.html`<div class="fh-card d2c-card">${loadError}</div>`
              : loading && scopeGrants.length === 0 && collabGrants.length === 0
                ? ui.html`<div class="d2c-section-sub">...</div>`
                : scopeGrants.length === 0
                  ? ui.html`<div class="fh-card d2c-card"><p class="d2c-section-sub">${t('grants.scopeEmpty')}</p></div>`
                  : ui.html`<div class="d2c-list">${scopeGrants.map(renderScopeCard)}</div>`}
          </section>

          <section class="d2c-stack">
            <div class="d2c-toolbar">
              <div>
                <h2 class="d2c-section-title">${t('grants.collabHeading')}</h2>
                <p class="d2c-section-sub">${t('grants.collabSubtitle')}</p>
              </div>
              <button
                type="button"
                class="fh-btn fh-btn--secondary"
                data-testid="d2c-add-collab-grant"
                @click=${() => openAddCollabDialog(currentCtx, () => void load())}
              >
                ${t('grants.collabAddBtn')}
              </button>
            </div>

            ${collabGrants.length === 0
              ? ui.html`<div class="fh-card d2c-card"><p class="d2c-section-sub">${t('grants.collabEmpty')}</p></div>`
              : ui.html`
                  <div class="d2c-list">
                    ${collabGrants.map(
                      (cg) => ui.html`
                        <article class="fh-card d2c-card" data-collab-plugin=${cg.callerPluginId}>
                          <div class="d2c-card-head">
                            <div class="d2c-card-title-row">
                              <h3 class="d2c-card-title">${cg.callerPluginId}</h3>
                              ${ui.renderTag({
                                label: t(`grants.level.${cg.level}`),
                                tone: cg.level === 'none' ? 'err' : cg.level === 'manage' ? 'warn' : 'accent',
                              })}
                            </div>
                            <span class="d2c-kv-label">${formatShortTime(cg.updatedAt, locale)}</span>
                          </div>
                          <p class="d2c-section-sub">${t(`grants.level.${cg.level}Desc`)}</p>
                          <div class="d2c-level-row">
                            ${COLLAB_LEVELS.map(
                              (lv) => ui.html`
                                <button
                                  type="button"
                                  class=${cg.level === lv ? 'fh-btn fh-btn--primary' : 'fh-btn fh-btn--secondary'}
                                  @click=${() => void setCollabLevel(cg, lv)}
                                >
                                  ${t(`grants.level.${lv}`)}
                                </button>
                              `,
                            )}
                          </div>
                        </article>
                      `,
                    )}
                  </div>
                `}
          </section>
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
          scopeGrants = [];
          collabGrants = [];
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
