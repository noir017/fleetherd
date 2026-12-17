import { addDisposableListener } from '../../base/dom.js';
import type { Disposable } from '../../base/lifecycle.js';
import { html, nothing, render } from '../../base/html.js';
import { renderFieldRow, renderSwitch, renderTextInput } from '../../components/index.js';
import { t as tr } from '../../i18n/index.js';
import type { PluginContext, SettingsSectionContribution } from '../../plugins/api.js';

/**
 * The Scheduled sessions list folds the tasks whose priority is below a threshold. It is a way of
 * looking, not a fact about a task, so it is kept per device like the theme: in the schedules
 * plugin's own storage, which the lazy shell and the plugin it loads share (same plugin id).
 *
 * The settings section runs in the page script and the list in the extras chunk, each with its own
 * copy of this module, so a change is announced on the document rather than by a module emitter.
 */
export const FOLD_PREF_STORAGE_KEY = 'sess_fold_below';
export const FOLD_SECTION_ID = 'schedule-sessions';
export const DEFAULT_FOLD_BELOW = 0;

type Storage = PluginContext['storage'];

const FOLD_PREF_EVENT = 'fh:sched-fold-pref';

/** Calls back when this page changes the threshold, so an open list refolds without a reload. */
export function onDidChangeFoldPref(doc: Document, cb: () => void): Disposable {
  return addDisposableListener(doc, FOLD_PREF_EVENT, cb);
}

/** The threshold, or null when nothing folds. Stored as the number, or `false` for off. */
export function readFoldBelow(storage: Storage): number | null {
  const raw = storage.get<unknown>(FOLD_PREF_STORAGE_KEY);
  if (raw === false) return null;
  return typeof raw === 'number' && Number.isSafeInteger(raw) ? raw : DEFAULT_FOLD_BELOW;
}

export function writeFoldBelow(storage: Storage, below: number | null, doc: Document = document): void {
  storage.set(FOLD_PREF_STORAGE_KEY, below === null ? false : below);
  doc.dispatchEvent(new CustomEvent(FOLD_PREF_EVENT));
}

/** `"-2"` → -2; anything that is not a whole number → null. */
export function parseFoldBelow(raw: string): number | null {
  const s = raw.trim();
  if (!/^[-+]?\d+$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) ? n : null;
}

export function createFoldPrefSection(ctx: Pick<PluginContext, 'storage'>, doc: Document = document): SettingsSectionContribution {
  return {
    id: FOLD_SECTION_ID,
    title: tr('sideTasks.sessionsTitle'),
    scope: 'device',
    // After the page's own preferences (theme, language), which are 0.
    order: 10,
    component() {
      const element = doc.createElement('section');
      element.className = 'fh-device-prefs fh-sched-fold-pref';
      let draft: string | null = null;
      let invalid = false;
      let sub: { dispose(): void } | null = null;
      const paint = (): void => {
        const below = readFoldBelow(ctx.storage);
        const on = below !== null;
        const value = draft ?? String(below ?? DEFAULT_FOLD_BELOW);
        const commit = (raw: string): void => {
          const n = parseFoldBelow(raw);
          if (n === null) {
            draft = raw;
            invalid = true;
            paint();
            return;
          }
          draft = null;
          invalid = false;
          writeFoldBelow(ctx.storage, n, doc);
        };
        render(
          html`<div class="fh-device-prefs-head">
              <h3 class="fh-device-prefs-title">${tr('sideTasks.sessionsTitle')}</h3>
            </div>
            <div class="fh-device-prefs-list fh-device-prefs-card">
            ${renderFieldRow({
              id: 'fh-pref-sched-fold',
              label: tr('sched.foldPref'),
              hint: tr('sched.foldPrefHint'),
              inline: true,
              error: invalid ? tr('sched.foldPrefErr') : null,
              control: html`<span class="fh-sched-fold-ctl">
                ${renderSwitch({
                  id: 'fh-pref-sched-fold',
                  checked: on,
                  label: on ? tr('common.onCap') : tr('common.offCap'),
                  ariaLabel: tr('sched.foldPref'),
                  onChange: (checked) => {
                    draft = null;
                    invalid = false;
                    writeFoldBelow(ctx.storage, checked ? (parseFoldBelow(value) ?? DEFAULT_FOLD_BELOW) : null, doc);
                  },
                })}
                <span class="fh-sched-fold-below">${tr('sched.foldBelow')}</span>
                ${renderTextInput({
                  id: 'fh-pref-sched-fold-below',
                  type: 'text',
                  value,
                  ariaLabel: tr('sched.foldBelowAria'),
                  disabled: !on,
                  invalid,
                  className: 'fh-sched-fold-input',
                  onChange: commit,
                })}
              </span>`,
            })}
          </div>`,
          element,
        );
      };
      return {
        element,
        init(): void {
          paint();
          sub = onDidChangeFoldPref(doc, paint);
        },
        dispose(): void {
          sub?.dispose();
          sub = null;
          render(nothing, element);
        },
      };
    },
  };
}
