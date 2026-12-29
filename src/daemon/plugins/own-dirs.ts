import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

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
  private dirs: OwnDir[] = [];

  constructor(baseDir: string) {
    this.file = path.join(baseDir, 'plugin-data', '_workspace', 'own-dirs.json');
    try {
      const kept = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { version?: number; dirs?: OwnDir[] };
      const whole = (d: OwnDir): boolean => [d?.pluginId, d?.host, d?.path, d?.inode].every((v) => typeof v === 'string');
      if (kept.version === 1 && Array.isArray(kept.dirs)) this.dirs = kept.dirs.filter(whole);
    } catch {
      // None yet. One that cannot be read owns nothing: what is in there is then not deleted.
    }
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
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, dirs: this.dirs }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
