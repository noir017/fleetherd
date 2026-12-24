import type { Disposable } from '../../base/lifecycle.js';
import type { WorkdirScreen } from '../../components/workdirpicker/index.js';
import { t as tr } from '../../i18n/index.js';
import type { PluginContext } from '../../plugins/api.js';
import { failureText } from '../../services/agent-models.js';

interface Dir {
  readonly path: string;
  readonly detail?: string;
}

/**
 * The folders a project is chosen from: one listing at a time for the picker, and what to suggest for
 * a path being typed: the ones topics on that machine work in, most recent first, then what the folder
 * typed so far holds. Both read the listing a new topic's launcher does.
 */
export class ProjectDirs implements Disposable {
  private readonly _held = new Map<string, Promise<WorkdirScreen>>();
  private _suggested: { readonly key: string; readonly dirs: readonly Dir[] } = { key: '', dirs: [] };
  private _disposed = false;

  constructor(
    private readonly _ctx: PluginContext,
    private readonly _changed: () => void,
  ) {}

  /** `folder` as `agent` sees it, `''` for where that agent starts. Listed once, unless it failed or `refresh`. */
  screen(agent: string | undefined, folder: string, refresh = false): Promise<WorkdirScreen> {
    if (!agent) return Promise.reject(new Error(tr('iterate.needAgent', { role: tr('iterate.role.main') })));
    const key = `${agent}\n${folder}`;
    const held = this._held.get(key);
    if (held && !refresh) return held;
    const at = `${folder ? `&dir=${encodeURIComponent(folder)}` : '&root=1'}${refresh ? '&refresh=1' : ''}`;
    const asked = this._ctx.api.get<WorkdirScreen>(`/api/topics/workdirs?agent=${encodeURIComponent(agent)}${at}`).then(
      (screen) => {
        if (screen.error) this._held.delete(key);
        return screen;
      },
      (err: unknown) => {
        this._held.delete(key);
        throw new Error(failureText(err));
      },
    );
    this._held.set(key, asked);
    return asked;
  }

  list(host: string): readonly Dir[] {
    const used = this._ctx.topics
      .list()
      .filter((t) => t.dir && (t.dir.host ?? '') === host && !(t as { iterate?: unknown }).iterate)
      .map((t) => ({ path: t.dir!.path }));
    const seen = new Set<string>();
    const typed = this._suggested.key.startsWith(`${host}\n`) ? this._suggested.dirs : [];
    return [...used, ...typed].filter((d) => !seen.has(d.path) && Boolean(seen.add(d.path)));
  }

  /** Suggest what the folder `typed` is in holds, as `agent` sees it; its root for an empty field. */
  want(host: string, agent: string | undefined, typed: string, arrived: () => void): void {
    const folder = typed.includes('/') ? typed.slice(0, typed.lastIndexOf('/')) || '/' : '';
    const key = `${host}\n${folder}`;
    if (this._suggested.key === key || !agent) return;
    this._suggested = { key, dirs: [] };
    void this.screen(agent, folder).then(
      (screen) => {
        if (this._disposed || this._suggested.key !== key) return;
        this._suggested = { key, dirs: (screen.entries ?? []).map((e) => ({ path: e.path })) };
        this._changed();
        arrived();
      },
      // A folder that cannot be listed suggests nothing; what is typed is still what is sent.
      () => undefined,
    );
  }

  dispose(): void {
    this._disposed = true;
  }
}
