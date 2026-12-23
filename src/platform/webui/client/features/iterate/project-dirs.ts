import type { WorkdirScreen } from '../../../../../types.js';
import type { Disposable } from '../../base/lifecycle.js';
import type { PluginContext } from '../../plugins/api.js';

interface Dir {
  readonly path: string;
  readonly detail?: string;
}

/**
 * Directories to suggest for a project: the ones topics on that machine work in, most recent first,
 * then what the folder typed so far holds (the listing a new topic's folder picker uses).
 */
export class ProjectDirs implements Disposable {
  private readonly _held = new Map<string, readonly Dir[]>();
  private _shown = '';
  private _disposed = false;

  constructor(
    private readonly _ctx: PluginContext,
    private readonly _changed: () => void,
  ) {}

  list(host: string): readonly Dir[] {
    const used = this._ctx.topics
      .list()
      .filter((t) => t.dir && (t.dir.host ?? '') === host && !(t as { iterate?: unknown }).iterate)
      .map((t) => ({ path: t.dir!.path }));
    const seen = new Set<string>();
    return [...used, ...((this._shown.startsWith(`${host}\n`) && this._held.get(this._shown)) || [])].filter((d) => !seen.has(d.path) && Boolean(seen.add(d.path)));
  }

  /** List the folder `typed` is in, as `agent` sees it; its root for an empty field. */
  want(host: string, agent: string | undefined, typed: string, arrived: () => void): void {
    const folder = typed.includes('/') ? typed.slice(0, typed.lastIndexOf('/')) || '/' : '';
    const key = `${host}\n${folder}`;
    if (this._shown === key || !agent) return;
    this._shown = key;
    if (this._held.has(key)) {
      this._changed();
      return;
    }
    this._held.set(key, []);
    const at = folder ? `&dir=${encodeURIComponent(folder)}` : '&root=1';
    void this._ctx.api.get<WorkdirScreen>(`/api/topics/workdirs?agent=${encodeURIComponent(agent)}${at}`).then(
      (screen) => {
        if (this._disposed) return;
        this._held.set(key, screen.entries.map((e) => ({ path: e.path })));
        if (this._shown !== key) return;
        this._changed();
        arrived();
      },
      // A folder that cannot be listed suggests nothing; what is typed is still what is sent.
      () => this._held.delete(key),
    );
  }

  dispose(): void {
    this._disposed = true;
  }
}
