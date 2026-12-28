import path from 'node:path';
import { configDir } from '../../config/load.js';
import { secrets } from '../../config/redact.js';
import { RotatingLog } from '../rotating-log.js';
import { MAX_LOG_LINE_BYTES, type PluginLogLine } from './frames.js';
import { PLUGIN_ID_RE } from './protocol.js';
import {
  checkExistingSafePluginDir,
  ensureSafePluginDir,
  readFileNoFollowSync,
} from './storage.js';

export const PLUGIN_LOG_MAX_LINES = 1000;
export const PLUGIN_LOG_MAX_MEMORY_BYTES = 1 << 20; // 1 MiB
export const PLUGIN_LOG_FILE_MAX_BYTES = 1 << 20; // 1 MiB
export const PLUGIN_LOG_MAX_FILES = 3;
export const PLUGIN_LOG_GATEWAY_RATE_LIMIT = 200;
export const PLUGIN_LOG_RATE_WINDOW_MS = 60_000;

const PLUGIN_LOG_FILENAME = 'plugin.log';
const DEFAULT_DISK_LINES_PER_SEC = 10_000;
const DEFAULT_DISK_BYTES_PER_SEC = 4 << 20; // 4 MiB
const MASK = '***';

// Plugin-log-only redaction rules (do not alter global config/redact.ts PATTERNS).
// Bounded key prefix length ({0,32}) keeps matching linear-time on adversarial log lines.
const PLUGIN_LOG_REDACT_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /((?:proxy-)?authorization\s*[:=]\s*["']?(?:(?:bearer|basic|token)\s+)?["']?)[^\s"',;}\])>]+/gi,
    `$1${MASK}`,
  ],
  [/(\bbearer\s+)[^\s"',;}\])>]+/gi, `$1${MASK}`],
  [
    /((?:["']?[a-z0-9_.-]{0,32}(?:password|passwd|passphrase|token|api[_-]?key|secret|private[_-]?key)["']?)\s*[:=]\s*")((?:\\.|[^"\\])+)(")/gi,
    `$1${MASK}$3`,
  ],
  [
    /((?:["']?[a-z0-9_.-]{0,32}(?:password|passwd|passphrase|token|api[_-]?key|secret|private[_-]?key)["']?)\s*[:=]\s*')((?:\\.|[^'\\])+)(')/gi,
    `$1${MASK}$3`,
  ],
  [
    /(\b[a-z0-9_.-]{0,32}(?:password|passwd|passphrase|token|api[_-]?key|secret|private[_-]?key)\s*[:=]\s*)([^\s"',;}\])>]+)/gi,
    `$1${MASK}`,
  ],
];

const TIMESTAMP_PREFIX_RE = /^\[([^\]]+)\] (.*)$/;

export interface PluginLogEntry {
  readonly ts: number;
  readonly line: string;
  readonly truncated: boolean;
}

export interface PluginLogClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(timer: ReturnType<typeof setTimeout>): void;
}

export interface PluginLogStoreOptions {
  readonly baseDir?: string;
  readonly maxLines?: number;
  readonly maxMemoryBytes?: number;
  readonly maxLineBytes?: number;
  readonly maxFileBytes?: number;
  readonly maxFiles?: number;
  readonly gatewayRateLimitPerMin?: number;
  readonly rateWindowMs?: number;
  readonly maxDiskLinesPerSec?: number;
  readonly maxDiskBytesPerSec?: number;
  readonly persist?: boolean;
  readonly redact?: (text: string) => string;
  readonly onGatewayLog?: (message: string) => void;
  readonly clock?: PluginLogClock;
}

const DEFAULT_CLOCK: PluginLogClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (timer) => clearTimeout(timer),
};

function unrefTimer(timer: ReturnType<typeof setTimeout>): ReturnType<typeof setTimeout> {
  if (timer && typeof (timer as { unref?: () => void }).unref === 'function') {
    (timer as { unref: () => void }).unref();
  }
  return timer;
}

/**
 * Redacts known gateway secrets first, then applies plugin-log-specific patterns for
 * Bearer tokens, passwords, tokens, API keys, and JSON/quoted credential fields.
 */
export function redactPluginLog(
  text: string,
  baseRedact: (value: string) => string = secrets.redact
): string {
  let out = baseRedact(text);
  for (const [pattern, replacement] of PLUGIN_LOG_REDACT_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/** Truncates a UTF-8 string to at most `maxBytes` without splitting multi-byte code points. */
export function truncateUtf8(
  text: string,
  maxBytes: number
): { readonly text: string; readonly truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) {
    return { text, truncated: false };
  }
  let end = maxBytes;
  // Walk back past UTF-8 continuation bytes (10xxxxxx) so we cut on a code-point boundary.
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  return {
    text: buf.subarray(0, end).toString('utf8'),
    truncated: true,
  };
}

interface StoredLogLine {
  readonly entry: PluginLogEntry;
  readonly bytes: number;
}

class PluginLogRing {
  private items: StoredLogLine[] = [];
  private head = 0;
  private totalBytes = 0;

  constructor(
    private readonly maxLines: number,
    private readonly maxBytes: number
  ) {}

  get length(): number {
    return this.items.length - this.head;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  push(entry: PluginLogEntry): void {
    const bytes = Buffer.byteLength(entry.line, 'utf8');
    this.items.push({ entry, bytes });
    this.totalBytes += bytes;

    while (this.length > this.maxLines || (this.length > 1 && this.totalBytes > this.maxBytes)) {
      const removed = this.items[this.head]!;
      this.head += 1;
      this.totalBytes -= removed.bytes;
    }

    if (this.head >= 512 && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
  }

  recent(limit: number): PluginLogEntry[] {
    if (limit <= 0 || this.length === 0) return [];
    const count = Math.min(limit, this.length);
    const start = this.items.length - count;
    const out: PluginLogEntry[] = [];
    for (let i = start; i < this.items.length; i++) {
      out.push(this.items[i]!.entry);
    }
    return out;
  }
}

interface PluginLogBucket {
  readonly pluginId: string;
  readonly ring: PluginLogRing;
  diskLog: RotatingLog | null | undefined; // undefined = not opened, null = disabled/failed
  windowStartMs: number;
  emittedInWindow: number;
  suppressedInWindow: number;
  flushTimer: ReturnType<typeof setTimeout> | undefined;
  diskSecStartMs: number;
  diskLinesInSec: number;
  diskBytesInSec: number;
  diskSuppressedInSec: number;
}

function parsePersistedLine(rawLine: string): PluginLogEntry | undefined {
  if (!rawLine) return undefined;
  const match = TIMESTAMP_PREFIX_RE.exec(rawLine);
  const isoTs = match ? Date.parse(match[1]!) : Number.NaN;
  const body = match ? match[2]! : rawLine;
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof parsed.line === 'string' &&
      typeof parsed.truncated === 'boolean' &&
      typeof parsed.ts === 'number'
    ) {
      return { ts: parsed.ts, line: parsed.line, truncated: parsed.truncated };
    }
  } catch {
    // Fallback for plain text log lines.
  }
  return {
    ts: Number.isFinite(isoTs) ? isoTs : 0,
    line: body,
    truncated: false,
  };
}

export class PluginLogStore {
  private readonly baseDir: string;
  private readonly maxLines: number;
  private readonly maxMemoryBytes: number;
  private readonly maxLineBytes: number;
  private readonly maxFileBytes: number;
  private readonly maxFiles: number;
  private readonly gatewayRateLimitPerMin: number;
  private readonly rateWindowMs: number;
  private readonly maxDiskLinesPerSec: number;
  private readonly maxDiskBytesPerSec: number;
  private readonly persist: boolean;
  private readonly baseRedact: (text: string) => string;
  private readonly onGatewayLog: (message: string) => void;
  private readonly clock: PluginLogClock;
  private readonly buckets = new Map<string, PluginLogBucket>();

  constructor(options: PluginLogStoreOptions = {}) {
    this.baseDir = options.baseDir ?? configDir();
    this.maxLines = options.maxLines ?? PLUGIN_LOG_MAX_LINES;
    this.maxMemoryBytes = options.maxMemoryBytes ?? PLUGIN_LOG_MAX_MEMORY_BYTES;
    this.maxLineBytes = options.maxLineBytes ?? MAX_LOG_LINE_BYTES;
    this.maxFileBytes = options.maxFileBytes ?? PLUGIN_LOG_FILE_MAX_BYTES;
    this.maxFiles = options.maxFiles ?? PLUGIN_LOG_MAX_FILES;
    this.gatewayRateLimitPerMin = options.gatewayRateLimitPerMin ?? PLUGIN_LOG_GATEWAY_RATE_LIMIT;
    this.rateWindowMs = options.rateWindowMs ?? PLUGIN_LOG_RATE_WINDOW_MS;
    this.maxDiskLinesPerSec = options.maxDiskLinesPerSec ?? DEFAULT_DISK_LINES_PER_SEC;
    this.maxDiskBytesPerSec = options.maxDiskBytesPerSec ?? DEFAULT_DISK_BYTES_PER_SEC;
    this.persist = options.persist ?? true;
    this.baseRedact = options.redact ?? secrets.redact;
    this.onGatewayLog = options.onGatewayLog ?? ((msg) => console.log(msg));
    this.clock = options.clock ?? DEFAULT_CLOCK;
  }

  /**
   * Records a stderr line for `pluginId`: redacts secrets BEFORE truncating to `maxLineBytes`,
   * stores in the per-plugin memory ring and rotating disk log, and forwards to the gateway log
   * under the per-plugin rate limit.
   */
  append(pluginId: string, raw: PluginLogLine | string): PluginLogEntry | undefined {
    if (!PLUGIN_ID_RE.test(pluginId)) return undefined;
    const rawLine = typeof raw === 'string' ? raw : raw.line;
    const alreadyTruncated = typeof raw === 'string' ? false : raw.truncated;

    // Redact before truncating so a secret straddling the line-length boundary cannot leak half-masked.
    const redacted = redactPluginLog(rawLine, this.baseRedact);
    const clipped = truncateUtf8(redacted, this.maxLineBytes);
    const ts = this.clock.now();
    const entry: PluginLogEntry = {
      ts,
      line: clipped.text,
      truncated: alreadyTruncated || clipped.truncated,
    };

    const bucket = this.getOrCreateBucket(pluginId, ts);
    bucket.ring.push(entry);
    if (this.persist) {
      this.writeDiskEntry(bucket, entry, ts);
    }
    this.forwardToGatewayLog(bucket, entry, ts);
    return entry;
  }

  /** Returns up to `limit` most recent log entries for `pluginId` (oldest to newest). */
  recent(pluginId: string, limit = this.maxLines): readonly PluginLogEntry[] {
    if (!PLUGIN_ID_RE.test(pluginId) || limit <= 0) return [];
    const existing = this.buckets.get(pluginId);
    if (existing) {
      return existing.ring.recent(limit);
    }
    if (!this.persist) return [];
    const bucket = this.getOrCreateBucket(pluginId, this.clock.now());
    return bucket.ring.recent(limit);
  }

  /** Flushes any pending suppressed-line summaries and cancels scheduled timers. */
  flush(): void {
    for (const bucket of this.buckets.values()) {
      this.clearFlushTimer(bucket);
      if (bucket.suppressedInWindow > 0) {
        const count = bucket.suppressedInWindow;
        bucket.suppressedInWindow = 0;
        this.emitGatewayLog(`[plugin:${bucket.pluginId}] 省略 ${count} 行`);
      }
      if (bucket.diskSuppressedInSec > 0 && bucket.diskLog) {
        const count = bucket.diskSuppressedInSec;
        bucket.diskSuppressedInSec = 0;
        bucket.diskLog.append(
          JSON.stringify({
            ts: this.clock.now(),
            line: `省略 ${count} 行`,
            truncated: false,
          })
        );
      }
    }
  }

  private getOrCreateBucket(pluginId: string, nowMs: number): PluginLogBucket {
    const existing = this.buckets.get(pluginId);
    if (existing) return existing;

    const ring = new PluginLogRing(this.maxLines, this.maxMemoryBytes);
    if (this.persist) {
      this.loadPersistedLogs(pluginId, ring);
    }

    const bucket: PluginLogBucket = {
      pluginId,
      ring,
      diskLog: undefined,
      windowStartMs: nowMs,
      emittedInWindow: 0,
      suppressedInWindow: 0,
      flushTimer: undefined,
      diskSecStartMs: nowMs,
      diskLinesInSec: 0,
      diskBytesInSec: 0,
      diskSuppressedInSec: 0,
    };
    this.buckets.set(pluginId, bucket);
    return bucket;
  }

  private loadPersistedLogs(pluginId: string, ring: PluginLogRing): void {
    let check: { readonly dir: string; readonly exists: boolean };
    try {
      check = checkExistingSafePluginDir(this.baseDir, pluginId, 'log');
    } catch {
      return;
    }
    if (!check.exists) return;

    const baseFile = path.join(check.dir, PLUGIN_LOG_FILENAME);
    const files: string[] = [];
    for (let i = this.maxFiles - 1; i >= 1; i--) {
      files.push(`${baseFile}.${i}`);
    }
    files.push(baseFile);

    for (const file of files) {
      let content: string | undefined;
      try {
        content = readFileNoFollowSync(file);
      } catch {
        continue;
      }
      if (!content) continue;
      for (const rawLine of content.split('\n')) {
        if (!rawLine) continue;
        const parsed = parsePersistedLine(rawLine);
        if (parsed) ring.push(parsed);
      }
    }
  }

  private ensureDiskLog(bucket: PluginLogBucket): RotatingLog | null {
    if (bucket.diskLog !== undefined) return bucket.diskLog;
    try {
      const logDir = ensureSafePluginDir(this.baseDir, bucket.pluginId, 'log');
      const file = path.join(logDir, PLUGIN_LOG_FILENAME);
      bucket.diskLog = new RotatingLog(
        file,
        this.maxFileBytes,
        this.maxFiles,
        () => new Date(this.clock.now())
      );
    } catch (err) {
      bucket.diskLog = null;
      const detail = err instanceof Error ? err.message : String(err);
      this.emitGatewayLog(
        `[plugin:${bucket.pluginId}] plugin log file disabled: ${redactPluginLog(detail, this.baseRedact)}`
      );
    }
    return bucket.diskLog;
  }

  private writeDiskEntry(bucket: PluginLogBucket, entry: PluginLogEntry, nowMs: number): void {
    const disk = this.ensureDiskLog(bucket);
    if (!disk) return;

    if (nowMs - bucket.diskSecStartMs >= 1000) {
      if (bucket.diskSuppressedInSec > 0) {
        const suppressed = bucket.diskSuppressedInSec;
        bucket.diskSuppressedInSec = 0;
        disk.append(JSON.stringify({ ts: nowMs, line: `省略 ${suppressed} 行`, truncated: false }));
      }
      bucket.diskSecStartMs = nowMs;
      bucket.diskLinesInSec = 0;
      bucket.diskBytesInSec = 0;
    }

    const serialized = JSON.stringify(entry);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (
      bucket.diskLinesInSec >= this.maxDiskLinesPerSec ||
      bucket.diskBytesInSec + bytes > this.maxDiskBytesPerSec
    ) {
      bucket.diskSuppressedInSec += 1;
      return;
    }

    bucket.diskLinesInSec += 1;
    bucket.diskBytesInSec += bytes;
    disk.append(serialized);
  }

  private forwardToGatewayLog(bucket: PluginLogBucket, entry: PluginLogEntry, nowMs: number): void {
    if (nowMs - bucket.windowStartMs >= this.rateWindowMs) {
      this.clearFlushTimer(bucket);
      if (bucket.suppressedInWindow > 0) {
        const count = bucket.suppressedInWindow;
        bucket.suppressedInWindow = 0;
        this.emitGatewayLog(`[plugin:${bucket.pluginId}] 省略 ${count} 行`);
      }
      bucket.windowStartMs = nowMs;
      bucket.emittedInWindow = 0;
    }

    if (bucket.emittedInWindow < this.gatewayRateLimitPerMin) {
      bucket.emittedInWindow += 1;
      this.emitGatewayLog(
        `[plugin:${bucket.pluginId}] ${entry.line}${entry.truncated ? ' [truncated]' : ''}`
      );
      return;
    }

    bucket.suppressedInWindow += 1;
    if (bucket.flushTimer === undefined) {
      const remaining = Math.max(1, bucket.windowStartMs + this.rateWindowMs - nowMs);
      bucket.flushTimer = unrefTimer(
        this.clock.setTimeout(() => {
          bucket.flushTimer = undefined;
          if (bucket.suppressedInWindow > 0) {
            const count = bucket.suppressedInWindow;
            bucket.suppressedInWindow = 0;
            this.emitGatewayLog(`[plugin:${bucket.pluginId}] 省略 ${count} 行`);
          }
          bucket.windowStartMs = this.clock.now();
          bucket.emittedInWindow = 0;
        }, remaining)
      );
    }
  }

  private clearFlushTimer(bucket: PluginLogBucket): void {
    if (bucket.flushTimer !== undefined) {
      this.clock.clearTimeout(bucket.flushTimer);
      bucket.flushTimer = undefined;
    }
  }

  private emitGatewayLog(message: string): void {
    try {
      this.onGatewayLog(message);
    } catch {
      // Gateway log callback errors must never crash plugin logging.
    }
  }
}
