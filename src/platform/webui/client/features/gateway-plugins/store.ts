import type {
  GatewayPluginDetail,
  GatewayPluginListItem,
  GatewayPluginLogsResult,
  GatewayPluginSettingsUpdateResult,
} from '../../../../workbench.js';
import { Emitter, type Event } from '../../base/event.js';
import { type Disposable, DisposableStore } from '../../base/lifecycle.js';
import { getLocale } from '../../i18n/index.js';
import type { PluginContext } from '../../plugins/api.js';
import { GatewayPluginsShellState } from './shell-state.js';
import type { GatewayPluginsPluginDeps } from './types.js';

export type GatewayPluginSaveOutcome =
  | GatewayPluginSettingsUpdateResult
  | { readonly ok: false; readonly code: 'network_error'; readonly error: string };

export interface GatewayPluginSettingsPayload {
  readonly id: string;
  readonly revision: number;
  readonly set?: Record<string, unknown>;
  readonly unset?: readonly string[];
}

export class GatewayPluginsStore implements Disposable {
  private readonly _ctx: PluginContext;
  private readonly _deps: GatewayPluginsPluginDeps;
  private readonly _shell: GatewayPluginsShellState;
  private readonly _ownsShell: boolean;
  private readonly _disposables = new DisposableStore();
  private readonly _onDidChange = new Emitter<void>();
  private readonly _onDidRemoteUpdate = new Emitter<void>();
  private _disposed = false;

  readonly onDidChange: Event<void> = this._onDidChange.event;
  readonly onDidRemoteUpdate: Event<void> = this._onDidRemoteUpdate.event;

  constructor(ctx: PluginContext, deps: GatewayPluginsPluginDeps = {}) {
    this._ctx = ctx;
    this._deps = deps;
    if (deps.shellState) {
      this._shell = deps.shellState;
      this._ownsShell = false;
    } else {
      this._shell = new GatewayPluginsShellState();
      this._ownsShell = true;
      this._disposables.add(this._shell);
    }

    this._disposables.add(
      this._shell.onDidChange(() => {
        this._deps.onBadgeChange?.();
        this._onDidChange.fire();
      }),
    );

    this._disposables.add(
      ctx.events.on('gatewayPlugins.changed', () => {
        void this.refreshList().then(() => {
          if (!this._disposed) this._onDidRemoteUpdate.fire();
        });
      }),
    );

    if (this._ownsShell) {
      this._disposables.add(
        ctx.events.on('stream.state', ({ state }) => {
          if (state === 'open') void this.refreshList();
        }),
      );
    }
  }

  plugins(): readonly GatewayPluginListItem[] {
    return this._shell.plugins();
  }

  loaded(): boolean {
    return this._shell.loaded();
  }

  loading(): boolean {
    return this._shell.loading();
  }

  hasError(): boolean {
    return this._shell.hasError();
  }

  attentionCount(): number | null {
    return this._shell.attentionCount();
  }

  async refreshList(): Promise<readonly GatewayPluginListItem[] | null> {
    if (this._disposed) return null;
    return this._shell.refresh(this._ctx.api);
  }

  async fetchDetail(id: string): Promise<GatewayPluginDetail> {
    const q = encodeURIComponent(id);
    const res = await this._ctx.api.get<{
      ok: boolean;
      plugin: GatewayPluginListItem;
      settings?: GatewayPluginDetail['settings'];
      services?: GatewayPluginDetail['services'];
      cli?: GatewayPluginDetail['cli'];
    }>(
      `/api/gateway-plugins/detail?id=${q}`,
    );
    return {
      plugin: res.plugin,
      ...(res.settings ? { settings: res.settings } : {}),
      ...(res.services ? { services: res.services } : {}),
      ...(res.cli ? { cli: res.cli } : {}),
    };
  }

  async fetchLogs(id: string, limit = 200): Promise<GatewayPluginLogsResult> {
    const q = encodeURIComponent(id);
    const res = await this._ctx.api.get<{ ok: boolean; pluginId: string; entries: GatewayPluginLogsResult['entries'] }>(
      `/api/gateway-plugins/logs?id=${q}&limit=${limit}`,
    );
    return {
      pluginId: res.pluginId,
      entries: Array.isArray(res.entries) ? res.entries : [],
    };
  }

  async saveSettings(payload: GatewayPluginSettingsPayload): Promise<GatewayPluginSaveOutcome> {
    const fetchFn = this._deps.fetchFn ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
    try {
      const res = await fetchFn('/api/gateway-plugins/settings', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-Fleetherd-Locale': getLocale(),
        },
        body: JSON.stringify(payload),
      });
      const body = await parseJsonSafe(res);
      if (res.ok && body && body.ok === true) {
        return body as unknown as GatewayPluginSettingsUpdateResult;
      }
      if (body && body.ok === false && typeof body.code === 'string') {
        return body as unknown as GatewayPluginSettingsUpdateResult;
      }
      const msg = typeof body?.error === 'string' && body.error ? body.error : `HTTP ${res.status}`;
      return { ok: false, code: 'network_error', error: msg };
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : '';
      return { ok: false, code: 'network_error', error: msg };
    }
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this._disposables.dispose();
    this._onDidChange.dispose();
    this._onDidRemoteUpdate.dispose();
  }
}

async function parseJsonSafe(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const raw: unknown = await res.json();
    return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
