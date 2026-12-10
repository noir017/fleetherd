import type { FilesPanelHost } from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { renderStatusDot, type ActionItem, type FhDropdownElement, type MenuEntry } from '../../components/index.js';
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
  openMore(anchor: HTMLElement): void;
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

/** The machine selector: the view's first row, all of it, so a real host id is readable. */
export function renderFilesMachine(m: FilesHeadModel, cb: FilesHeadCallbacks): TemplateResult {
  return m.host || m.hosts.length > 0 ? renderMachine(m, cb) : html`<span class="fh-files-machine-wrap"></span>`;
}

/**
 * What the view puts in its part's title bar (or, without one, beside the machine): pin, places
 * and refresh always; new file, new folder and the terminal behind ⋯.
 */
export function buildFilesHeadActions(m: FilesHeadModel, cb: FilesHeadCallbacks): ActionItem[] {
  const t = cb.t;
  const pinned = m.mode === 'pinned';
  return [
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
    { id: 'refresh', icon: icon('refresh'), title: t('common.refresh'), disabled: m.loading, onClick: () => cb.refresh() },
    {
      id: 'more',
      icon: icon('more'),
      title: t('files.moreActions'),
      disabled: !m.dir,
      onClick: (ev) => cb.openMore(ev.currentTarget as HTMLElement),
    },
  ];
}

/** The ⋯ menu: what is done at the location, less often than moving it. */
export function buildFilesMoreEntries(m: FilesHeadModel, cb: FilesHeadCallbacks): MenuEntry[] {
  const t = cb.t;
  const entries: MenuEntry[] = [
    { id: 'new-file', label: t('files.newFile'), icon: icon('note'), disabled: !m.dir, onSelect: () => cb.newEntry(false) },
    { id: 'new-dir', label: t('files.newFolder'), icon: icon('folderPlus'), disabled: !m.dir, onSelect: () => cb.newEntry(true) },
  ];
  if (m.canTerminal) {
    entries.push({
      id: 'open-terminal',
      label: t('files.openInTerminal'),
      icon: icon('terminal'),
      disabled: !m.dir,
      onSelect: () => cb.openTerminal(),
    });
  }
  return entries;
}
