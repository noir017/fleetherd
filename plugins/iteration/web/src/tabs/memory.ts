import {
  extractVersionConflictLatest,
  formatShortTime,
  MEMORY_CATEGORIES,
  type MemoryCategory,
  type MemoryNote,
  type MemoryRevision,
} from '../core/d2c-state.js';
import { ensureD2cStyles } from '../core/d2c-styles.js';
import { withLocale } from '../core/i18n.js';
import { registerTab } from '../core/registry.js';
import type { TabContext, TabHandle } from '../core/types.js';

interface MemoryListResponse {
  readonly iterationId: string;
  readonly notes: readonly MemoryNote[];
  readonly total: number;
  readonly countsByCategory: Readonly<Record<string, number>>;
  readonly revision: number;
  readonly latestSeq: number;
}

interface MemoryGetResponse {
  readonly note: MemoryNote;
  readonly revisions: readonly MemoryRevision[];
  readonly revision: number;
  readonly latestSeq: number;
}

function sourceLabel(note: MemoryNote, t: TabContext['t']): string {
  const kind = note.source?.kind || (note.updatedBy === 'human' ? 'human' : 'message');
  const ref = note.source?.ref || '';
  if (kind === 'human') return t('mem.source.human');
  const key = `mem.source.${kind}`;
  return ref ? t(key, { ref }) : t('mem.sourceLabel');
}

function openMemoryEditor(
  ctx: TabContext,
  existing: MemoryNote | null,
  onSaved: () => void,
): void {
  const { ui, t, sdk, iterationId } = ctx;
  let keyVal = existing?.key ?? '';
  let titleVal = existing?.title ?? '';
  let catVal: MemoryCategory = (existing?.category as MemoryCategory) || 'constraint';
  let contentVal = existing?.content ?? '';
  let pinnedVal = existing?.pinned ?? false;
  let unlockVal = false;
  let expectedVersion = existing?.version;
  let conflictLatest: MemoryNote | null = null;
  let saving = false;

  const bodyHost = document.createElement('div');
  const dlg = ui.openDialog({
    title: existing ? t('mem.dialogEditTitle') : t('mem.dialogAddTitle'),
    body: bodyHost,
    confirmLabel: t('mem.save'),
    cancelLabel: t('mem.cancel'),
    onConfirm: async () => {
      if (saving) return false;
      const trimmedKey = keyVal.trim();
      const trimmedContent = contentVal.trim();
      if (!trimmedKey || !trimmedContent) {
        dlg.setError(t('mem.fieldContent'));
        return false;
      }
      saving = true;
      dlg.setError(null);
      try {
        await sdk.call('ui.iteration.memory.put', {
          iterationId,
          key: trimmedKey,
          title: titleVal.trim(),
          category: catVal,
          content: trimmedContent,
          pinned: pinnedVal,
          expectedVersion: existing ? expectedVersion : undefined,
          unlockForAgent: existing ? unlockVal : false,
        });
        ui.showToast(t('mem.savedToast'), { tone: 'ok' });
        onSaved();
        return true;
      } catch (err) {
        const latest = extractVersionConflictLatest(err);
        if (latest) {
          conflictLatest = latest;
          renderForm();
          return false;
        }
        dlg.setError(err instanceof Error ? err.message : String(err));
        return false;
      } finally {
        saving = false;
      }
    },
  });

  const renderForm = (): void => {
    const editableCats: readonly MemoryCategory[] = [
      'constraint',
      'decision',
      'experience',
      'rejection',
      'open_issue',
      'note',
    ];
    ui.render(
      ui.html`
        <div class="d2c-form">
          ${conflictLatest
            ? ui.html`
                <div class="d2c-conflict-box" data-testid="memory-conflict-box">
                  <strong>${t('mem.conflictTitle')}</strong>
                  <p class="d2c-card-body">${t('mem.conflictBody')}</p>
                  <div class="d2c-kv-label">${t('mem.conflictLatestLabel')} (v${conflictLatest.version})</div>
                  <div class="d2c-diff-pane">${conflictLatest.content}</div>
                  <div class="d2c-kv-label">${t('mem.conflictMineLabel')}</div>
                  <div class="d2c-diff-pane">${contentVal}</div>
                  <div class="d2c-actions">
                    <button
                      type="button"
                      class="fh-btn fh-btn--secondary"
                      @click=${() => {
                        if (!conflictLatest) return;
                        titleVal = conflictLatest.title ?? '';
                        catVal = (conflictLatest.category as MemoryCategory) || 'note';
                        contentVal = conflictLatest.content;
                        pinnedVal = conflictLatest.pinned;
                        expectedVersion = conflictLatest.version;
                        conflictLatest = null;
                        renderForm();
                      }}
                    >
                      ${t('mem.conflictReload')}
                    </button>
                    <button
                      type="button"
                      class="fh-btn fh-btn--primary"
                      @click=${() => {
                        if (!conflictLatest) return;
                        expectedVersion = conflictLatest.version;
                        conflictLatest = null;
                        renderForm();
                      }}
                    >
                      ${t('mem.conflictOverwrite')}
                    </button>
                  </div>
                </div>
              `
            : ui.nothing}

          <div class="d2c-field">
            <label>${t('mem.fieldKey')}</label>
            <input
              class="d2c-input"
              type="text"
              .value=${keyVal}
              ?disabled=${existing !== null}
              @input=${(e: Event) => {
                keyVal = (e.target as HTMLInputElement).value;
              }}
            />
          </div>

          <div class="d2c-field">
            <label>${t('mem.fieldTitle')}</label>
            <input
              class="d2c-input"
              type="text"
              .value=${titleVal}
              @input=${(e: Event) => {
                titleVal = (e.target as HTMLInputElement).value;
              }}
            />
          </div>

          <div class="d2c-field">
            <label>${t('mem.fieldCategory')}</label>
            <select
              class="d2c-select"
              .value=${catVal}
              @change=${(e: Event) => {
                catVal = (e.target as HTMLSelectElement).value as MemoryCategory;
              }}
            >
              ${editableCats.map(
                (c) => ui.html`<option value=${c} ?selected=${catVal === c}>${t(`mem.cat.${c}`)}</option>`,
              )}
            </select>
          </div>

          <div class="d2c-field">
            <label>${t('mem.fieldContent')}</label>
            <textarea
              class="d2c-textarea"
              .value=${contentVal}
              @input=${(e: Event) => {
                contentVal = (e.target as HTMLTextAreaElement).value;
              }}
            ></textarea>
          </div>

          <label class="d2c-checkbox">
            <input
              type="checkbox"
              .checked=${pinnedVal}
              @change=${(e: Event) => {
                pinnedVal = (e.target as HTMLInputElement).checked;
              }}
            />
            <span>${t('mem.fieldPinned')}</span>
          </label>

          ${existing?.humanProtected
            ? ui.html`
                <label class="d2c-checkbox">
                  <input
                    type="checkbox"
                    .checked=${unlockVal}
                    @change=${(e: Event) => {
                      unlockVal = (e.target as HTMLInputElement).checked;
                    }}
                  />
                  <span>${t('mem.fieldUnlock')}</span>
                </label>
              `
            : ui.nothing}
        </div>
      `,
      bodyHost,
    );
  };

  renderForm();
}

async function openRevisionsDialog(ctx: TabContext, note: MemoryNote): Promise<void> {
  const { ui, t, sdk, iterationId, locale } = ctx;
  const bodyHost = document.createElement('div');
  ui.openDialog({
    title: `${t('mem.revisionsTitle')} · ${note.title || note.key}`,
    body: bodyHost,
    confirmLabel: t('mem.cancel'),
    showCancel: false,
    onConfirm: () => true,
  });

  try {
    const res = (await sdk.call('ui.iteration.memory.get', {
      iterationId,
      key: note.key,
    })) as MemoryGetResponse;
    const revs = res.revisions ?? [];
    if (revs.length === 0) {
      ui.render(ui.html`<p class="d2c-section-sub">${t('mem.revisionsEmpty')}</p>`, bodyHost);
      return;
    }
    ui.render(
      ui.html`
        <div class="d2c-list">
          ${revs.map(
            (r) => ui.html`
              <div class="fh-card d2c-card">
                <div class="d2c-card-head">
                  <div class="d2c-card-title-row">
                    <strong>v${r.version}</strong>
                    ${ui.renderTag({
                      label: r.author === 'human' ? t('mem.revByHuman') : t('mem.revByAgent'),
                      tone: r.author === 'human' ? 'accent' : 'neutral',
                    })}
                  </div>
                  <span class="d2c-kv-label">${formatShortTime(r.createdAt, locale)}</span>
                </div>
                <p class="d2c-card-body">${r.content}</p>
              </div>
            `,
          )}
        </div>
      `,
      bodyHost,
    );
  } catch (err) {
    ui.render(
      ui.html`<p class="d2c-section-sub">${err instanceof Error ? err.message : String(err)}</p>`,
      bodyHost,
    );
  }
}

registerTab({
  id: 'memory',
  order: 50,
  labelKey: 'mem.tabTitle',
  icon: 'book',
  mount(ctx: TabContext): TabHandle {
    ensureD2cStyles();
    let currentCtx = ctx;
    let activeCategory: 'all' | MemoryCategory = 'all';
    let searchQuery = '';
    let notes: readonly MemoryNote[] = [];
    let counts: Readonly<Record<string, number>> = {};
    let loading = true;
    let loadError: string | null = null;
    let loadSeq = 0;
    let disposed = false;

    const root = document.createElement('div');
    root.className = 'd2c-stack';
    root.setAttribute('data-testid', 'd2c-memory-tab');
    ctx.container.replaceChildren(root);

    const load = async (): Promise<void> => {
      const seq = ++loadSeq;
      const targetIterId = currentCtx.iterationId;
      loading = true;
      loadError = null;
      render();
      try {
        const res = (await currentCtx.sdk.call('ui.iteration.memory.list', {
          iterationId: targetIterId,
          category: activeCategory === 'all' ? undefined : activeCategory,
          query: searchQuery.trim() || undefined,
        })) as MemoryListResponse;
        if (disposed || seq !== loadSeq || targetIterId !== currentCtx.iterationId) return;
        notes = res.notes ?? [];
        counts = res.countsByCategory ?? {};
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

    const handleDelete = async (note: MemoryNote): Promise<void> => {
      const ok = await currentCtx.ui.openConfirmDialog({
        title: currentCtx.t('mem.deleteConfirmTitle'),
        body: currentCtx.t('mem.deleteConfirmBody'),
        confirmLabel: currentCtx.t('mem.delete'),
        cancelLabel: currentCtx.t('mem.cancel'),
        danger: true,
      });
      if (!ok) return;
      try {
        await currentCtx.sdk.call('ui.iteration.memory.delete', {
          iterationId: currentCtx.iterationId,
          key: note.key,
          expectedVersion: note.version,
        });
        currentCtx.ui.showToast(currentCtx.t('mem.deletedToast'), { tone: 'ok' });
        void load();
      } catch (err) {
        currentCtx.ui.showToast(err instanceof Error ? err.message : String(err), { tone: 'err' });
      }
    };

    const render = (): void => {
      const { ui, t, locale } = currentCtx;
      ui.render(
        ui.html`
          <div class="d2c-toolbar">
            <div>
              <h2 class="d2c-section-title">${t('mem.title')}</h2>
              <p class="d2c-section-sub">${t('mem.subtitle')}</p>
            </div>
            <button
              type="button"
              class="fh-btn fh-btn--primary"
              data-testid="d2c-memory-add"
              @click=${() => openMemoryEditor(currentCtx, null, () => void load())}
            >
              ${t('mem.addButton')}
            </button>
          </div>

          <div class="d2c-filters">
            <input
              class="d2c-input"
              type="search"
              placeholder=${t('mem.searchPlaceholder')}
              .value=${searchQuery}
              @input=${(e: Event) => {
                searchQuery = (e.target as HTMLInputElement).value;
                void load();
              }}
            />
          </div>

          <div class="d2c-chips">
            ${MEMORY_CATEGORIES.map(
              (cat) => ui.html`
                <button
                  type="button"
                  class="d2c-chip"
                  aria-pressed=${activeCategory === cat ? 'true' : 'false'}
                  @click=${() => {
                    activeCategory = cat;
                    void load();
                  }}
                >
                  <span>${t(`mem.cat.${cat}`)}</span>
                  <span class="d2c-chip-count">${counts[cat] ?? 0}</span>
                </button>
              `,
            )}
          </div>

          ${loadError
            ? ui.html`<div class="fh-card d2c-card">${loadError}</div>`
            : loading && notes.length === 0
              ? ui.html`<div class="d2c-section-sub">...</div>`
              : notes.length === 0
                ? ui.html`
                    <div class="fh-card d2c-card">
                      <strong>${t('mem.emptyTitle')}</strong>
                      <p class="d2c-section-sub">${t('mem.emptyBody')}</p>
                    </div>
                  `
                : ui.html`
                    <div class="d2c-list">
                      ${notes.map(
                        (n) => ui.html`
                          <article class="fh-card d2c-card" data-memory-key=${n.key}>
                            <div class="d2c-card-head">
                              <div class="d2c-card-title-row">
                                <h3 class="d2c-card-title">${n.title || n.key}</h3>
                                ${ui.renderTag({
                                  label: t(`mem.cat.${n.category || 'note'}`),
                                  tone: 'neutral',
                                })}
                                ${n.pinned ? ui.renderTag({ label: t('mem.pinned'), tone: 'accent' }) : ui.nothing}
                                ${n.humanProtected
                                  ? ui.renderTag({ label: t('mem.humanProtected'), tone: 'ok' })
                                  : ui.renderTag({ label: t('mem.agentAuthored'), tone: 'neutral' })}
                              </div>
                              <div class="d2c-actions">
                                <button
                                  type="button"
                                  class="fh-btn fh-btn--secondary"
                                  @click=${() => openMemoryEditor(currentCtx, n, () => void load())}
                                >
                                  ${t('mem.edit')}
                                </button>
                                <button
                                  type="button"
                                  class="fh-btn fh-btn--ghost"
                                  @click=${() => void openRevisionsDialog(currentCtx, n)}
                                >
                                  ${t('mem.history')}
                                </button>
                                <button
                                  type="button"
                                  class="fh-btn fh-btn--danger"
                                  @click=${() => void handleDelete(n)}
                                >
                                  ${t('mem.delete')}
                                </button>
                              </div>
                            </div>
                            <p class="d2c-card-body">${n.content}</p>
                            <div class="d2c-meta">
                              <span>${t('mem.sourceLabel')}: ${sourceLabel(n, t)}</span>
                              <span>v${n.version}</span>
                              <span>${formatShortTime(n.updatedAt, locale)}</span>
                            </div>
                          </article>
                        `,
                      )}
                    </div>
                  `}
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
          notes = [];
          counts = {};
          activeCategory = 'all';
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
