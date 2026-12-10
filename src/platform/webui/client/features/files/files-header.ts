import type { FilesPanelHost } from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import {
  renderActionBar,
  renderStatusDot,
  type ActionItem,
  type FhDropdownElement,
  type MenuEntry,
} from '../../components/index.js';
import '../../components/dropdown/index.js';
import type { FilesMode } from './location-store.js';

export interface FilesHeadModel {
  readonly host: string;
  readonly dir: string;
  readonly hosts: readonly FilesPanelHost[];
  readonly mode: FilesMode;
  readonly loading: boolean;
  readonly canTerminal: boolean;
}

export interface FilesHeadCallbacks {
  readonly t: (key: string, vars?: Record<string, unknown>) => string;
  switchHost(host: string): void;
  togglePin(): void;
  openPlaces(anchor: HTMLElement): void;
  openNew(anchor: HTMLElement): void;
  newEntry(dir: boolean): void;
  openTerminal(): void;
  refresh(): void;
}

/** Machines worth offering: each one with something in reach, plus the one on screen. */
export function listedHosts(hosts: readonly FilesPanelHost[], current: string): FilesPanelHost[] {
  const out = hosts.filter((h) => h.roots.length > 0 || h.id === current);
  if (current && !out.some((h) => h.id === current)) out.unshift({ id: current, label: current, up: true, roots: [] });
  return out;
}

function renderMachine(m: FilesHeadModel, cb: FilesHeadCallbacks): TemplateResult {
  const t = cb.t;
  const hosts = listedHosts(m.hosts, m.host);
  const cur = m.hosts.find((h) => h.id === m.host);
  const dot = cur
    ? renderStatusDot({
        status: cur.up ? 'ok' : 'err',
        label: t(cur.up ? 'files.machineUp' : 'files.machineDown', { name: cur.label || cur.id }),
        className: 'fh-files-machine-dot',
      })
    : nothing;
  return html`<span class="fh-files-machine-wrap">
    ${dot}
    <fh-dropdown
      class="fh-files-machine"
      aria-label=${t('files.machine')}
      title=${t('files.machine')}
      ?disabled=${hosts.length === 0 || (hosts.length === 1 && hosts[0]!.id === m.host)}
      .value=${m.host}
      @change=${(ev: Event) => {
        const next = (ev.currentTarget as FhDropdownElement).value;
        if (next && next !== m.host) cb.switchHost(next);
      }}
    >
      ${m.host ? nothing : html`<option value="" disabled selected>${t('files.machine')}</option>`}
      ${hosts.map(
        (h) => html`<option value=${h.id} ?selected=${h.id === m.host} title=${h.id}>
          ${h.up ? h.label || h.id : t('files.machineOffline', { name: h.label || h.id })}
        </option>`,
      )}
    </fh-dropdown>
  </span>`;
}

/**
 * The view's first row: the machine selector and, to its right, what moves the location — pin and
 * places. Kept out of the part's title bar, where with the part's own ⋯ and × they cut the title.
 */
export function renderFilesMachine(m: FilesHeadModel, cb: FilesHeadCallbacks): TemplateResult {
  const t = cb.t;
  const pinned = m.mode === 'pinned';
  const items: ActionItem[] = [
    {
      id: 'pin',
      icon: icon('pin'),
      title: pinned ? t('files.unpin') : t('files.pinHere'),
      active: pinned,
      disabled: !m.dir,
      onClick: () => cb.togglePin(),
    },
    {
      id: 'places',
      icon: icon('mapPin'),
      title: t('files.places'),
      onClick: (ev) => cb.openPlaces(ev.currentTarget as HTMLElement),
    },
  ];
  return html`${m.host || m.hosts.length > 0 ? renderMachine(m, cb) : html`<span class="fh-files-machine-wrap"></span>`}
    ${renderActionBar({ compact: true, items, className: 'fh-files-row-acts' })}`;
}

/**
 * What the view puts in its part's title bar (or, without one, at the end of the machine row): a
 * "+" for new file / new folder, the terminal when there is one, refresh. Not a ⋯: the part's own
 * ⋯ (move view) sits right beside it, and a view cannot add to that menu.
 */
export function buildFilesHeadActions(m: FilesHeadModel, cb: FilesHeadCallbacks): ActionItem[] {
  const t = cb.t;
  const items: ActionItem[] = [
    {
      id: 'new',
      icon: icon('plus'),
      title: t('files.newMenu'),
      disabled: !m.dir,
      onClick: (ev) => cb.openNew(ev.currentTarget as HTMLElement),
    },
  ];
  if (m.canTerminal) {
    items.push({
      id: 'open-terminal',
      icon: icon('terminal'),
      title: t('files.openInTerminal'),
      disabled: !m.dir,
      onClick: () => cb.openTerminal(),
    });
  }
  items.push({ id: 'refresh', icon: icon('refresh'), title: t('common.refresh'), disabled: m.loading, onClick: () => cb.refresh() });
  return items;
}

/** The "+" menu: what can be made at the location. */
export function buildFilesNewEntries(m: FilesHeadModel, cb: FilesHeadCallbacks): MenuEntry[] {
  const t = cb.t;
  return [
    { id: 'new-file', label: t('files.newFile'), icon: icon('note'), disabled: !m.dir, onSelect: () => cb.newEntry(false) },
    { id: 'new-dir', label: t('files.newFolder'), icon: icon('folderPlus'), disabled: !m.dir, onSelect: () => cb.newEntry(true) },
  ];
}
