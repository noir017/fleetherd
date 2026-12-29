import type { GatewayPluginListItem } from '../../../../workbench.js';
import { Emitter, type Event } from '../../base/event.js';
import type { Disposable } from '../../base/lifecycle.js';

export interface GatewayPluginsShellApi {
  get<T>(path: string): Promise<T>;
}

/**
 * Lightweight list + attention-badge state kept in the main page bundle so the left activity
 * entry and alert badge stay accurate without loading the `workbench-extras` chunk.
 */
export class GatewayPluginsShellState implements Disposable {
  private readonly _onDidChange = new Emitter<void>();
  private _plugins: readonly GatewayPluginListItem[] = [];
  private _loaded = false;
  private _loading = false;
  private _error = false;
  private _seq = 0;
  private _disposed = false;

  readonly onDidChange: Event<void> = this._onDidChange.event;

  plugins(): readonly GatewayPluginListItem[] {
    return this._plugins;
  }

  loaded(): boolean {
    return this._loaded;
  }

  loading(): boolean {
    return this._loading;
  }

  hasError(): boolean {
    return this._error;
  }

  hasPlugins(): boolean {
    return this._plugins.length > 0;
  }

  hasDeclaredEntries(): boolean {
    return this._plugins.some((p) => (p.entries?.length ?? 0) > 0);
  }

  attentionCount(): number | null {
    let count = 0;
    for (const p of this._plugins) {
      if (p.needsAttention) count++;
    }
    return count > 0 ? count : null;
  }

  setPlugins(items: readonly GatewayPluginListItem[]): void {
    if (this._disposed) return;
    this._plugins = items;
    this._loaded = true;
    this._error = false;
    this._onDidChange.fire();
  }

  async refresh(api: GatewayPluginsShellApi): Promise<readonly GatewayPluginListItem[] | null> {
    if (this._disposed) return null;
    const seq = ++this._seq;
    this._loading = true;
    try {
      const res = await api.get<{ ok?: boolean; plugins?: readonly GatewayPluginListItem[] }>('/api/gateway-plugins');
      if (this._disposed || seq !== this._seq) return null;
      this._loading = false;
      const list = Array.isArray(res?.plugins) ? res.plugins : [];
      this._plugins = list;
      this._loaded = true;
      this._error = false;
      this._onDidChange.fire();
      return list;
    } catch {
      if (this._disposed || seq !== this._seq) return null;
      this._loading = false;
      this._error = true;
      this._onDidChange.fire();
      return null;
    }
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._onDidChange.dispose();
  }
}
