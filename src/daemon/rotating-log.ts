import fs from 'node:fs';
import path from 'node:path';

/** Bytes in one file before it rotates. */
const MAX_BYTES = 10 * 1024 * 1024;
/** Files kept, the current one included: daemon.log, daemon.log.1 … daemon.log.4. */
const MAX_FILES = 5;

export interface LogSink {
  /** One line, without its newline. */
  append(line: string): void;
}

/**
 * Append-only log with size rotation: `file`, then `file.1` … `file.<maxFiles-1>`.
 *
 * Synchronous on purpose. Log volume is a few lines per message, and a write that is still in a
 * stream buffer when the process is killed is exactly the line a crash investigation wants. A
 * failed write or rotation disables the file (loudly, once) rather than throwing into the daemon's
 * logging — and rather than leaving a size counter that no longer matches the file.
 */
export class RotatingLog implements LogSink {
  private size: number;
  private broken = false;

  constructor(
    private readonly file: string,
    private readonly maxBytes = MAX_BYTES,
    private readonly maxFiles = MAX_FILES,
    private readonly now: () => Date = () => new Date()
  ) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // A file created by an older build (or by hand) is not necessarily 0600; the log can hold
    // whatever the daemon printed, including a path or a host name.
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // Not there yet — appendFileSync creates it with the mode below.
    }
    try {
      this.size = fs.statSync(file).size;
    } catch {
      this.size = 0;
    }
  }

  append(line: string): void {
    this.appendText(`[${this.now().toISOString()}] ${line}\n`);
  }

  private appendText(text: string): void {
    if (this.broken) return;
    const bytes = Buffer.byteLength(text);
    try {
      if (this.size > 0 && this.size + bytes > this.maxBytes && !this.rotate()) return;
      fs.appendFileSync(this.file, text, { mode: 0o600 });
      this.size += bytes;
    } catch (e) {
      this.fail(e);
    }
  }

  /** True when the files now start empty at `file`; false when a rename failed and writing stops. */
  private rotate(): boolean {
    for (let i = this.maxFiles - 1; i >= 1; i--) {
      const from = i === 1 ? this.file : `${this.file}.${i - 1}`;
      const to = `${this.file}.${i}`;
      try {
        fs.renameSync(from, to);
      } catch (e) {
        // Missing is the normal case for the older slots on the first rotations.
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
        this.fail(e);
        return false;
      }
    }
    this.size = 0;
    return true;
  }

  private fail(e: unknown): void {
    if (this.broken) return;
    this.broken = true;
    // console.error writes to the stream this file is teeing, but append() returns at once now
    // that `broken` is set, and the stream itself still gets the line.
    console.error(`[log] ${this.file}: ${e instanceof Error ? e.message : e} — the daemon's log file is off`);
  }
}
