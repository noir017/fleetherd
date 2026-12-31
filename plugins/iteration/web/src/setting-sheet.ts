import type { FleetherdUI, UiBottomSheetController, UiDialogController } from 'fleetherd-webview-sdk';
import { failure } from './api.js';
import { extend, say, type Said, type T } from './i18n.js';

extend({
  zh: {
    'ss.save': '保存',
    'ss.saving': '保存中…',
    'ss.discardTitle': '放弃未保存的修改？',
    'ss.discardBody': '「{name}」里还有未保存的改动，关闭后会丢弃。',
    'ss.discardYes': '放弃',
    'ss.discardNo': '继续编辑',
    'ss.changedTitle': '这项设置已在别处修改',
    'ss.changedSaveAgain': '再按一次「保存」会用你的内容覆盖。',
    'ss.tapAgain': '已在别处改为「{now}」，再点一次会用你的选择。',
    'ss.takeTheirs': '改用最新值',
    'ss.issues': '先处理这些',
    'ss.saved': '已保存',
  },
  en: {
    'ss.save': 'Save',
    'ss.saving': 'Saving…',
    'ss.discardTitle': 'Discard unsaved changes?',
    'ss.discardBody': 'Changes to “{name}” have not been saved and will be lost.',
    'ss.discardYes': 'Discard',
    'ss.discardNo': 'Keep editing',
    'ss.changedTitle': 'Changed elsewhere',
    'ss.changedSaveAgain': 'Press Save again to overwrite with your edits.',
    'ss.tapAgain': 'Changed elsewhere to “{now}”. Tap again to use your choice.',
    'ss.takeTheirs': 'Use latest',
    'ss.issues': 'Fix these first',
    'ss.saved': 'Saved',
  },
});

export interface SettingChoice<TDraft> {
  readonly id: string;
  readonly label: string;
  readonly hint?: string;
  readonly warn?: true;
  readonly apply: (draft: TDraft) => TDraft;
  readonly fields?: (view: SheetFieldView<TDraft>) => unknown;
}

export interface SheetFieldView<TDraft> {
  readonly draft: TDraft;
  readonly busy: boolean;
  readonly update: (next: TDraft) => void;
}

export interface SettingItem<TState, TDraft> {
  readonly id: string;
  readonly label: string;
  readonly title?: string;
  readonly read: (state: TState) => TDraft;
  readonly same: (a: TDraft, b: TDraft) => boolean;
  readonly whole: (state: TState) => string;
  readonly choices?: (state: TState) => readonly SettingChoice<TDraft>[];
  readonly chosen?: (draft: TDraft) => string;
  readonly fields?: (view: SheetFieldView<TDraft>) => unknown;
  readonly foot?: (draft: TDraft, state: TState) => string;
  readonly validate?: (draft: TDraft, state: TState, choice?: string) => string | undefined;
  readonly patch: (draft: TDraft, state: TState) => Record<string, unknown>;
}

export interface SheetSaveResult<TState> {
  readonly ok: boolean;
  readonly state?: TState;
  readonly issues?: readonly Said[];
  readonly stale?: boolean;
  readonly error?: string;
}

export interface SettingSheetHost<TState> {
  state(): TState | undefined;
  readLatest(): Promise<{ readonly ok: true; readonly state: TState } | { readonly ok: false; readonly error: string }>;
  save(patch: Record<string, unknown>, revision: number): Promise<SheetSaveResult<TState>>;
  revisionOf(state: TState): number;
}

export interface SettingSheet {
  readonly el: HTMLElement;
  unsaved(): boolean;
  follow(): void;
  dispose(): void;
}

interface SaidOnTry {
  readonly text: string;
  readonly choice?: string;
}

function isNarrow(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(max-width: 639px)').matches
    : false;
}

export function openSettingSheet<TState, TDraft>(
  item: SettingItem<TState, TDraft>,
  host: SettingSheetHost<TState>,
  deps: {
    readonly ui: FleetherdUI;
    readonly t: T;
    readonly narrow?: boolean;
    readonly onClosed: () => void;
  },
): SettingSheet | null {
  const initial = host.state();
  if (!initial) return null;

  const { ui, t } = deps;
  const narrow = deps.narrow ?? isNarrow();
  const sheetTitle = item.title ?? item.label;
  const bodyEl = document.createElement('div');
  bodyEl.className = 'itp-set-host';

  let state: TState = initial;
  let baseRevision = host.revisionOf(initial);
  let told = item.read(initial);
  let read = told;
  let draft = told;
  let choice = item.chosen?.(draft);
  let trying: string | undefined;
  let busy = false;
  let asking = false;
  let closed = false;
  let problem = '';
  let failed: SaidOnTry | null = null;
  let issues: readonly Said[] = [];
  let theirs: SaidOnTry | null = null;

  const unsaved = (): boolean => !closed && !item.same(draft, read);

  function gone(): void {
    if (closed) return;
    closed = true;
    deps.onClosed();
  }

  function mayClose(): boolean {
    if (busy || asking) return false;
    if (!unsaved()) return true;
    asking = true;
    const prev = document.activeElement as HTMLElement | null;
    void ui
      .openConfirmDialog({
        title: t('ss.discardTitle'),
        body: t('ss.discardBody', { name: sheetTitle }),
        confirmLabel: t('ss.discardYes'),
        cancelLabel: t('ss.discardNo'),
        danger: true,
      })
      .then((yes) => {
        asking = false;
        if (closed) return;
        if (yes) ctl.close();
        else (prev?.isConnected ? prev : bodyEl.querySelector<HTMLElement>('input, textarea, select, button'))?.focus();
      });
    return false;
  }

  function take(opt: SettingChoice<TDraft>): void {
    if (busy) return;
    problem = '';
    failed = null;
    issues = [];
    const next = opt.apply(draft);
    if (!opt.fields) {
      void saveDraft(next, opt.id);
      return;
    }
    theirs = null;
    choice = opt.id;
    draft = next;
    paint();
  }

  async function saveDraft(nextDraft: TDraft, pickedChoice?: string): Promise<void> {
    if (busy || closed) return;
    const validation = item.validate?.(nextDraft, state, pickedChoice ?? choice);
    if (validation) {
      problem = validation;
      failed = null;
      issues = [];
      paint();
      return;
    }
    problem = '';
    failed = null;
    issues = [];
    theirs = null;
    trying = pickedChoice;
    busy = true;
    paint();

    const fail = (msg: string): void => {
      busy = false;
      trying = undefined;
      failed = { text: msg, choice: pickedChoice };
      paint();
    };

    try {
      let res = await host.save(item.patch(nextDraft, state), baseRevision);
      if (closed) return;

      if (res.stale) {
        const latest = await host.readLatest();
        if (closed) return;
        if (!latest.ok) {
          fail(latest.error);
          return;
        }
        state = latest.state;
        baseRevision = host.revisionOf(latest.state);
        const latestVal = item.read(latest.state);

        if (item.same(latestVal, nextDraft)) {
          ui.showToast(t('ss.saved'), { tone: 'ok' });
          busy = false;
          trying = undefined;
          ctl.close();
          return;
        }

        if (item.same(latestVal, told)) {
          // Another unrelated setting changed; retry once with the fresh revision.
          res = await host.save(item.patch(nextDraft, state), baseRevision);
          if (closed) return;
        } else {
          // This item itself changed elsewhere: preserve user's draft and show current value first.
          told = latestVal;
          read = latestVal;
          if (!unsaved()) {
            draft = latestVal;
            choice = item.chosen?.(latestVal);
          }
          busy = false;
          trying = undefined;
          theirs = { text: item.whole(latest.state), choice: pickedChoice };
          paint();
          return;
        }
      }

      if (res.stale) {
        const latest = await host.readLatest();
        if (closed) return;
        if (latest.ok) {
          state = latest.state;
          baseRevision = host.revisionOf(latest.state);
          const latestVal = item.read(latest.state);
          told = latestVal;
          read = latestVal;
          theirs = { text: item.whole(latest.state), choice: pickedChoice };
        } else {
          failed = { text: latest.error, choice: pickedChoice };
        }
        busy = false;
        trying = undefined;
        paint();
        return;
      }

      if (!res.ok) {
        busy = false;
        trying = undefined;
        if (res.issues?.length) {
          issues = res.issues;
          if (pickedChoice !== undefined) {
            failed = { text: res.issues.map((i) => say(t, i)).join('; '), choice: pickedChoice };
          }
        } else {
          failed = { text: res.error || t('ss.issues'), choice: pickedChoice };
        }
        paint();
        return;
      }

      if (res.state) {
        state = res.state;
        baseRevision = host.revisionOf(res.state);
        told = read = item.read(res.state);
      }
      ui.showToast(t('ss.saved'), { tone: 'ok' });
      busy = false;
      trying = undefined;
      ctl.close();
    } catch (err) {
      if (closed) return;
      fail(failure(err, t).message);
    }
  }

  function takeTheirs(): void {
    draft = read;
    choice = item.chosen?.(read);
    theirs = null;
    failed = null;
    issues = [];
    problem = '';
    paint();
  }

  function saidOfChoice(): { readonly choice: string; readonly text: string; readonly tone: 'warn' | 'err' } | undefined {
    if (failed?.choice !== undefined) return { choice: failed.choice, text: failed.text, tone: 'err' };
    if (theirs?.choice !== undefined) {
      return {
        choice: theirs.choice,
        text: t('ss.tapAgain', { now: theirs.text.replaceAll('\n', ', ') }),
        tone: 'warn',
      };
    }
    return undefined;
  }

  function paint(): void {
    if (closed) return;
    const choices = item.choices?.(state);
    const activeChoice = choices?.find((c) => c.id === choice);
    const fields = choices ? activeChoice?.fields : item.fields;
    const foot = item.foot?.(draft, state);
    const said = saidOfChoice();
    const formFailed = said ? null : failed;
    const formTheirs = said ? null : theirs;
    const formIssues = said ? [] : issues;

    const view: SheetFieldView<TDraft> = {
      draft,
      busy,
      update: (next) => {
        draft = next;
        problem = '';
        paint();
      },
    };

    const onSubmit = (ev: Event): void => {
      ev.preventDefault();
      if (!busy) void saveDraft(draft);
    };

    ui.render(
      ui.html`<form class="itp-set" novalidate aria-busy=${busy ? 'true' : ui.nothing} @submit=${onSubmit}>
        ${choices
          ? ui.renderRadioGroup({
              className: 'itp-set-choices',
              ariaLabel: sheetTitle,
              value: trying ?? choice ?? '',
              disabled: busy,
              options: choices.map((c) =>
                said?.choice === c.id
                  ? { value: c.id, label: c.label, description: said.text, tone: said.tone }
                  : { value: c.id, label: c.label, ...(c.hint ? { description: c.hint } : {}), ...(c.warn ? { tone: 'warn' as const } : {}) },
              ),
              onChange: (id) => {
                const picked = choices.find((c) => c.id === id);
                if (picked) take(picked);
              },
            })
          : ui.nothing}
        ${fields ? ui.html`<div class="itp-set-fields">${fields(view)}</div>` : ui.nothing}
        ${problem ? ui.html`<p class="itp-set-bad" role="alert">${problem}</p>` : ui.nothing}
        ${foot ? ui.html`<p class="itp-set-say">${foot}</p>` : ui.nothing}
        ${formFailed ? ui.html`<div role="alert">${ui.renderNotice({ tone: 'err', message: formFailed.text })}</div>` : ui.nothing}
        ${formIssues.length
          ? ui.html`<div role="alert">${ui.renderNotice({
              tone: 'warn',
              title: t('ss.issues'),
              message: ui.html`<ul class="itp-issues">${formIssues.map((i) => ui.html`<li>${say(t, i)}</li>`)}</ul>`,
            })}</div>`
          : ui.nothing}
        ${formTheirs
          ? ui.html`<div role="alert">${ui.renderNotice({
              tone: 'warn',
              title: t('ss.changedTitle'),
              message: ui.html`<div class="itp-set-theirs">${formTheirs.text}</div><div>${t('ss.changedSaveAgain')}</div>`,
              actions: ui.html`<button type="button" class="fh-btn fh-btn--secondary" data-itp-act="reload" ?disabled=${busy} @click=${takeTheirs}>${t('ss.takeTheirs')}</button>`,
            })}</div>`
          : ui.nothing}
        ${fields
          ? ui.html`<div class="itp-set-foot"><button type="submit" class="fh-btn fh-btn--primary" data-itp-act="save" ?disabled=${busy}>${busy ? t('ss.saving') : t('ss.save')}</button></div>`
          : ui.nothing}
      </form>`,
      bodyEl,
    );
  }

  paint();
  const common = {
    title: sheetTitle,
    body: ui.html`${bodyEl}`,
    className: 'itp-set-over',
    mayClose,
    onClose: gone,
  };
  const ctl: UiDialogController | UiBottomSheetController = narrow
    ? ui.openBottomSheet(common)
    : ui.openDialog({ ...common, showFoot: false, closeIcon: ui.icon('cross') });

  return {
    get el() {
      return ctl.el;
    },
    unsaved,
    follow() {
      const next = host.state();
      if (!next || busy || closed) return;
      state = next;
      const latestVal = item.read(next);
      if (!unsaved()) {
        baseRevision = host.revisionOf(next);
        told = read = draft = latestVal;
        choice = item.chosen?.(latestVal);
      }
      paint();
    },
    dispose() {
      if (!closed) ctl.close();
    },
  };
}
