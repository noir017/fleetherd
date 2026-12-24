import { t as tr } from '../../i18n/index.js';
import { syncWorkdirIndex } from './index-bars.js';

export interface WorkdirMkdirRequest {
  readonly picker: HTMLElement;
  readonly dir: string;
  readonly agentId: string;
  readonly name: string;
  readonly mode: 'launch' | 'msg';
}

/** What a press in a picker asks for. A message's buttons (`data-btn`) are not here: the daemon answers those. */
export interface WorkdirPickerActions {
  readonly browse: (dir: string) => void;
  /** `''` from a field that has no folder to show yet. */
  readonly refresh: (dir: string) => void;
  readonly pick: (dir: string) => void;
  readonly unfold: () => void;
  readonly createFolder?: (req: WorkdirMkdirRequest) => void;
}

export function filterWorkdirPicker(inputEl: HTMLInputElement): void {
  const box = inputEl.closest('.wd-picker');
  if (!box) return;
  const needle = String(inputEl.value || '')
    .trim()
    .toLowerCase();
  const rows = box.querySelectorAll<HTMLElement>('.wd-row');
  let shown = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    const match = !needle || String(row.getAttribute('data-wd-name') || '').indexOf(needle) !== -1;
    row.hidden = !match;
    if (match) shown++;
  }
  const empty = box.querySelector<HTMLElement>('.wd-filter-empty');
  if (empty) empty.hidden = shown > 0;
  syncWorkdirIndex(box);
}

function setMkdirBarOpen(picker: HTMLElement, open: boolean, restoreFocus = false): void {
  const bar = picker.querySelector<HTMLElement>('.wd-mkdir');
  const toggle = picker.querySelector<HTMLButtonElement>('button[data-wd-mkdir-toggle]');
  if (!bar) return;
  bar.hidden = !open;
  if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  const err = bar.querySelector<HTMLElement>('.wd-mkdir-err');
  if (err) {
    err.textContent = '';
    err.hidden = true;
  }
  const input = bar.querySelector<HTMLInputElement>('.wd-mkdir-input');
  if (open) {
    input?.focus();
  } else {
    if (input) input.value = '';
    if (restoreFocus) toggle?.focus();
  }
}

function submitWorkdirMkdir(picker: HTMLElement, actions: WorkdirPickerActions): void {
  const bar = picker.querySelector<HTMLElement>('.wd-mkdir');
  const input = bar?.querySelector<HTMLInputElement>('.wd-mkdir-input');
  const err = bar?.querySelector<HTMLElement>('.wd-mkdir-err');
  if (!bar || !input) return;
  const name = input.value.trim();
  if (!name) {
    if (err) {
      err.textContent = tr('workdir.nameRequired');
      err.hidden = false;
    }
    input.focus();
    return;
  }
  const dir = picker.getAttribute('data-browsing') || '';
  const agentId = picker.getAttribute('data-wd-agent') || '';
  const mode = picker.getAttribute('data-wd-mode') === 'msg' ? 'msg' : 'launch';
  if (!dir || !agentId) return;
  actions.createFolder?.({ picker, dir, agentId, name, mode });
}

function handleMkdirClick(target: Element, actions: WorkdirPickerActions): boolean {
  const button = target.closest('button[data-wd-mkdir-toggle],button[data-wd-mkdir-cancel],button[data-wd-mkdir-submit]');
  if (!button) return false;
  const picker = button.closest<HTMLElement>('.wd-picker');
  const bar = picker?.querySelector<HTMLElement>('.wd-mkdir');
  if (!picker || !bar) return true;
  if (button.hasAttribute('data-wd-mkdir-toggle')) setMkdirBarOpen(picker, bar.hidden);
  else if (button.hasAttribute('data-wd-mkdir-cancel')) setMkdirBarOpen(picker, false, true);
  else submitWorkdirMkdir(picker, actions);
  return true;
}

/** True when the press was the picker's to handle. */
export function handleWorkdirPickerClick(target: Element, actions: WorkdirPickerActions): boolean {
  if (target.closest('button[data-launch-unfold="workdir"]')) {
    actions.unfold();
    return true;
  }
  const named = (attr: string, run: (dir: string) => void): boolean => {
    const dir = target.closest(`button[${attr}]`)?.getAttribute(attr);
    if (dir === null || dir === undefined) return false;
    run(dir);
    return true;
  };
  return (
    named('data-wd-browse', actions.browse) ||
    named('data-wd-refresh', actions.refresh) ||
    named('data-wd-pick', actions.pick) ||
    handleMkdirClick(target, actions)
  );
}

/** Enter and Escape in the new folder's name. */
export function handleWorkdirPickerKeydown(target: Element, e: KeyboardEvent, actions: WorkdirPickerActions): void {
  if (!target.classList.contains('wd-mkdir-input')) return;
  const picker = target.closest<HTMLElement>('.wd-picker');
  if (!picker) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    submitWorkdirMkdir(picker, actions);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    setMkdirBarOpen(picker, false, true);
  }
}
