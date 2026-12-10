import { samePath } from './helpers.js';

/** What the window remembers per machine, in this browser (plugin storage, so localStorage). */
export interface MachineMemoryEntry {
  readonly last?: string;
  readonly expanded?: readonly string[];
  readonly recent?: readonly string[];
}

export interface PinnedLocation {
  readonly host: string;
  readonly dir: string;
}

interface PersistedMemory {
  readonly v: 1;
  readonly hosts: Record<string, MachineMemoryEntry>;
  readonly pin?: PinnedLocation;
}

export interface MemoryStorage {
  get<T>(k: string): T | undefined;
  set(k: string, v: unknown): void;
}

export const MEMORY_KEY = 'location';
export const MAX_RECENT = 10;
const MAX_EXPANDED = 100;
const MAX_HOSTS = 32;

function strings(raw: unknown, max: number): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === 'string' && v.length > 0 && v.length <= 4096).slice(0, max);
}

function parse(raw: unknown): PersistedMemory {
  const out: Record<string, MachineMemoryEntry> = {};
  if (!raw || typeof raw !== 'object') return { v: 1, hosts: out };
  const rec = raw as Record<string, unknown>;
  const hosts = rec.hosts && typeof rec.hosts === 'object' ? (rec.hosts as Record<string, unknown>) : {};
  for (const [host, entry] of Object.entries(hosts).slice(0, MAX_HOSTS)) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    out[host] = {
      ...(typeof e.last === 'string' && e.last ? { last: e.last } : {}),
      expanded: strings(e.expanded, MAX_EXPANDED),
      recent: strings(e.recent, MAX_RECENT),
    };
  }
  const pin = rec.pin as Record<string, unknown> | undefined;
  const pinOk = pin && typeof pin.host === 'string' && pin.host && typeof pin.dir === 'string' && pin.dir;
  return { v: 1, hosts: out, ...(pinOk ? { pin: { host: pin.host as string, dir: pin.dir as string } } : {}) };
}

export class MachineMemory {
  private _data: PersistedMemory;

  constructor(private readonly storage: MemoryStorage) {
    this._data = parse(storage.get<unknown>(MEMORY_KEY));
  }

  get(host: string): MachineMemoryEntry {
    return this._data.hosts[host] ?? {};
  }

  pin(): PinnedLocation | undefined {
    return this._data.pin;
  }

  setPin(pin: PinnedLocation | undefined): void {
    const { pin: _old, ...rest } = this._data;
    this._data = pin ? { ...rest, pin } : rest;
    this._save();
  }

  visit(host: string, dir: string, recent: boolean): void {
    const cur = this.get(host);
    const nextRecent = recent
      ? [dir, ...(cur.recent ?? []).filter((d) => !samePath(d, dir))].slice(0, MAX_RECENT)
      : cur.recent;
    this._put(host, { ...cur, last: dir, ...(nextRecent ? { recent: nextRecent } : {}) });
  }

  setExpanded(host: string, dir: string, on: boolean): void {
    const cur = this.get(host);
    const list = (cur.expanded ?? []).filter((d) => !samePath(d, dir));
    if (on) list.push(dir);
    this._put(host, { ...cur, expanded: list.slice(-MAX_EXPANDED) });
  }

  private _put(host: string, entry: MachineMemoryEntry): void {
    const hosts = { ...this._data.hosts, [host]: entry };
    const names = Object.keys(hosts);
    if (names.length > MAX_HOSTS) delete hosts[names[0]!];
    this._data = { ...this._data, hosts };
    this._save();
  }

  private _save(): void {
    try {
      this.storage.set(MEMORY_KEY, this._data);
    } catch {
      // A full or blocked localStorage only costs the memory across reloads.
    }
  }
}
