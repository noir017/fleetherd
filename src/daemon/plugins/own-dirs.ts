import path from 'node:path';
import { StateFile } from '../../platform/state-file.js';

interface OwnDir {
  readonly pluginId: string;
  readonly host: string;
  readonly path: string;
  readonly inode: string;
}

/**
 * Directories plugins had made for themselves, where nothing was before (`workspace.mkdirp` with `own`). Such a one may be
 * deleted whole, with the git directories agents made in there; by its inode, so that nothing put in its place counts.
 */
export class PluginOwnDirs {
  private readonly file: string;
  private readonly stateFile: StateFile;
  private dirs: OwnDir[] = [];

  constructor(baseDir: string) {
    this.file = path.join(baseDir, 'plugin-data', '_workspace', 'own-dirs.json');
    this.stateFile = new StateFile(this.file, {
      tag: 'plugin-workspace',
      unsaved: 'plugin-owned directory records will not be saved',
      lost: 'Plugin-owned directory records started empty.',
    });
    const res = this.stateFile.read();
    if ('missing' in res) return;
    if ('damage' in res) {
      this.stateFile.recover(res.damage, () => this.save());
      return;
    }
    const kept = res.data as { version?: number; dirs?: OwnDir[] };
    if (kept.version !== 1 || !Array.isArray(kept.dirs)) {
      this.stateFile.recover('it is not a version-1 own-dirs file', () => this.save());
      return;
    }
    const whole = (d: OwnDir): boolean => [d?.pluginId, d?.host, d?.path, d?.inode].every((v) => typeof v === 'string');
    this.dirs = kept.dirs.filter(whole);
  }

  inodeOf(pluginId: string, host: string, dir: string): string | undefined {
    return this.dirs.find((d) => d.pluginId === pluginId && d.host === host && d.path === dir)?.inode;
  }

  /** The innermost directory of a plugin's own that `p` is, or lies in. */
  around(host: string, p: string): string | undefined {
    const over = this.dirs.filter((d) => d.host === host && (p === d.path || p.startsWith(`${d.path}/`)));
    return over.sort((a, b) => b.path.length - a.path.length)[0]?.path;
  }

  add(own: OwnDir): void {
    this.dirs = [...this.dirs.filter((d) => d.host !== own.host || d.path !== own.path), own];
    this.save();
  }

  forget(host: string, dir: string): void {
    const kept = this.dirs.filter((d) => d.host !== host || (d.path !== dir && !d.path.startsWith(`${dir}/`)));
    if (kept.length === this.dirs.length) return;
    this.dirs = kept;
    this.save();
  }

  private save(): void {
    try {
      this.stateFile.write(JSON.stringify({ version: 1, dirs: this.dirs }, null, 2));
    } catch (e) {
      console.warn(`[plugin-workspace] could not save ${this.file}:`, e instanceof Error ? e.message : e);
    }
  }
}
