import { Emitter, type Event } from '../../base/event.js';
import { type Disposable, toDisposable } from '../../base/lifecycle.js';
import { keyOfInput, samePath } from './helpers.js';
import type { FeaturePanelRef, FileEditorInput, RevealInTreeRequest } from './types.js';

export interface FileTabRecord {
  key: string;
  readonly panelId: string;
  input: FileEditorInput;
  title: string;
  dirty: boolean;
  readonly panelApi: FeaturePanelRef | null;
  readonly focus: () => void;
  readonly requestClose: () => Promise<boolean>;
}

export interface OpenOrFocusResult {
  readonly reused: boolean;
  readonly key: string;
  readonly tab?: FileTabRecord;
}

/**
 * Open file tabs, one per (machine, absolute path): the same file opened from two topics on one
 * machine is one tab. A tab opened from a topic-relative path starts under a provisional key and
 * moves to its real one when the read says where the file is (`rekey`); the provisional key stays
 * as an alias so that caller's next open finds it.
 */
export class FileTabStore implements Disposable {
  private readonly _tabs = new Map<string, FileTabRecord>();
  private readonly _aliases = new Map<string, string>();
  private _activeKey: string | null = null;
  private _pendingReveal: RevealInTreeRequest | null = null;
  private _disposed = false;

  private readonly _onDidChange = new Emitter<void>();
  private readonly _onReveal = new Emitter<RevealInTreeRequest>();

  readonly onDidChange: Event<void> = this._onDidChange.event;
  readonly onReveal: Event<RevealInTreeRequest> = this._onReveal.event;

  register(record: FileTabRecord): Disposable {
    if (this._disposed) return toDisposable(() => undefined);
    this._tabs.set(record.key, record);
    this._activeKey = record.key;
    this._onDidChange.fire();
    return toDisposable(() => {
      if (this._tabs.get(record.key) !== record) return;
      this._tabs.delete(record.key);
      for (const [alias, target] of this._aliases) {
        if (target === record.key) this._aliases.delete(alias);
      }
      if (this._activeKey === record.key) {
        const remaining = [...this._tabs.keys()];
        this._activeKey = remaining[remaining.length - 1] ?? null;
      }
      this._onDidChange.fire();
    });
  }

  /**
   * Moves a tab to the key its read resolved. Returns the tab that already holds that key, if
   * another one does — the caller then gives way to it.
   */
  rekey(oldKey: string, newKey: string): FileTabRecord | undefined {
    if (oldKey === newKey) return undefined;
    const rec = this._tabs.get(oldKey);
    const holder = this._tabs.get(newKey);
    if (holder && holder !== rec) {
      this._aliases.set(oldKey, newKey);
      return holder;
    }
    if (!rec) return undefined;
    this._tabs.delete(oldKey);
    rec.key = newKey;
    this._tabs.set(newKey, rec);
    this._aliases.set(oldKey, newKey);
    if (this._activeKey === oldKey) this._activeKey = newKey;
    this._onDidChange.fire();
    return undefined;
  }

  get(key: string): FileTabRecord | undefined {
    return this._tabs.get(key) ?? this._tabs.get(this._aliases.get(key) ?? '');
  }

  getByInput(input: FileEditorInput): FileTabRecord | undefined {
    return this.get(keyOfInput(input));
  }

  list(): readonly FileTabRecord[] {
    return [...this._tabs.values()];
  }

  getActive(): FileTabRecord | undefined {
    if (!this._activeKey) return undefined;
    return this._tabs.get(this._activeKey);
  }

  setActive(key: string | null): void {
    if (this._disposed) return;
    if (key !== null && !this._tabs.has(key)) return;
    if (this._activeKey === key) return;
    this._activeKey = key;
    this._onDidChange.fire();
  }

  setDirty(key: string, dirty: boolean): void {
    if (this._disposed) return;
    const rec = this._tabs.get(key);
    if (!rec || rec.dirty === dirty) return;
    rec.dirty = dirty;
    this._onDidChange.fire();
  }

  hasDirtyTabs(): boolean {
    for (const tab of this._tabs.values()) {
      if (tab.dirty) return true;
    }
    return false;
  }

  openOrFocus(input: FileEditorInput, openNew: (input: FileEditorInput) => void): OpenOrFocusResult {
    const existing = this.getByInput(input);
    if (existing) {
      this._activeKey = existing.key;
      existing.focus();
      this._onDidChange.fire();
      return { reused: true, key: existing.key, tab: existing };
    }
    openNew(input);
    return { reused: false, key: keyOfInput(input) };
  }

  async requestClose(key: string): Promise<boolean> {
    const tab = this.get(key);
    if (!tab) return false;
    return tab.requestClose();
  }

  requestReveal(req: RevealInTreeRequest): void {
    if (this._disposed) return;
    this._pendingReveal = req;
    this._onReveal.fire(req);
  }

  consumePendingReveal(): RevealInTreeRequest | null {
    const pending = this._pendingReveal;
    this._pendingReveal = null;
    return pending;
  }

  clearPendingReveal(req: RevealInTreeRequest): void {
    const p = this._pendingReveal;
    if (p && p.host === req.host && samePath(p.path, req.path)) this._pendingReveal = null;
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._tabs.clear();
    this._aliases.clear();
    this._activeKey = null;
    this._pendingReveal = null;
    this._onDidChange.dispose();
    this._onReveal.dispose();
  }
}
