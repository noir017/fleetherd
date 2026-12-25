import fs from 'node:fs';
import path from 'node:path';

/**
 * A JSON file the gateway reads once, at start, and replaces whole on every change: conversations.json,
 * schedules.json and the web UI's webui-downloads-<id>.json. What could not be read is never written
 * over: the original is set aside first, as `<file>.damaged-<time>`, and while it cannot be, nothing is
 * written. What is logged says which file and why, and quotes nothing it holds: that is what people
 * wrote, and commands.
 */
export class StateFile {
  /** Why the file on disk could not be read, for as long as it is still there: no write may go over it. */
  private damage: string | undefined;

  constructor(
    private readonly file: string,
    private readonly says: {
      /** Whose lines these are in the log. */
      tag: string;
      /** What is not saved while the original cannot be moved. */
      unsaved: string;
      /** What it means that not all of it could be read, and where repairing it is described. */
      lost: string;
    }
  ) {}

  /** The object in the file, or why there is none. A missing file is a first start. */
  read(): { data: Record<string, unknown> } | { damage: string } | { missing: true } {
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? { missing: true } : { damage: message(e) };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      // Never V8's own message: it quotes the text around the error.
      return { damage: text === '' ? 'it is empty' : 'it is not valid JSON' };
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { damage: 'it is not a JSON object' };
    return { data: raw as Record<string, unknown> };
  }

  /**
   * The file could not be read, or not all of it: `save` writes what could be. Now, not with the first
   * change: that takes the original's place, so the next start finds a good file.
   */
  recover(damage: string, save: () => void): void {
    this.damage = damage;
    save();
    if (this.damage === undefined) return;
    console.error(
      `[${this.says.tag}] could not read ${this.file} (${damage}), nor set it aside (the line above says why): it is left as it is, ` +
        `and ${this.says.unsaved} until it can be moved`
    );
  }

  /**
   * Replace the file, atomically: temp file, then rename over the old one, so a kill at any point
   * leaves either the previous file or this one. 0600. A file that could not be read is moved out of
   * the way in between, or not written over at all. Throws when nothing was written.
   */
  write(text: string): void {
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(tmp, text, { mode: 0o600 });
      if (this.damage !== undefined) this.setAside(this.damage);
      fs.renameSync(tmp, this.file);
    } catch (e) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* nothing more to do about a temp file we cannot remove */
      }
      throw e;
    }
  }

  /** Whether an original set aside, by this start or an earlier one, is still beside the file. */
  hasCopy(): boolean {
    try {
      return fs.readdirSync(path.dirname(this.file)).some((name) => name.startsWith(`${path.basename(this.file)}${DAMAGED}`));
    } catch (e) {
      // It cannot be told, and what asks deletes on a no.
      return (e as NodeJS.ErrnoException).code !== 'ENOENT';
    }
  }

  /** Move the file that could not be read out of the way of the write under way. Throws when it stays. */
  private setAside(damage: string): void {
    const kept = `${this.file}${DAMAGED}${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try {
      fs.renameSync(this.file, kept);
    } catch (e) {
      // Taken away by hand since the start: there is nothing left to protect.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      this.damage = undefined;
      return;
    }
    this.damage = undefined;
    let open = '';
    try {
      ownerOnly(kept);
    } catch (e) {
      open = ` Others may be able to read it, and its mode could not be changed: ${message(e)}.`;
    }
    console.error(`[${this.says.tag}] could not read ${this.file} (${damage}); kept it as ${kept}.${open} ${this.says.lost}`);
  }
}

const DAMAGED = '.damaged-';

/** At most 0600. Another user's file cannot be chmodded, but one we can read can be replaced by a copy of our own. */
function ownerOnly(file: string): void {
  const mode = fs.statSync(file).mode & 0o777;
  if ((mode & ~0o600) === 0) return;
  try {
    fs.chmodSync(file, mode & 0o600);
  } catch {
    const copy = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(copy, fs.readFileSync(file), { mode: 0o600 });
      fs.renameSync(copy, file);
    } catch (e) {
      fs.rmSync(copy, { force: true });
      throw e;
    }
  }
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
