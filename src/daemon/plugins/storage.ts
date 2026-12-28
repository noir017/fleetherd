import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { configDir } from '../../config/load.js';
import {
  defineCapabilityMethod,
  type PluginCapabilityRegistry,
  type PluginCapabilitySpec,
} from './capabilities.js';
import { PLUGIN_ID_RE, PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';

export const STORAGE_KV_CAPABILITY = 'storage.kv' as const;
export const PLUGIN_DATA_DIR_NAME = 'plugin-data' as const;

export const MAX_KV_KEY_BYTES = 256;
export const MAX_KV_VALUE_BYTES = 256 * 1024; // 256 KiB
export const MAX_KV_PLUGIN_BYTES = 64 * 1024 * 1024; // 64 MiB
export const MAX_KV_KEYS_PER_PLUGIN = 10_000;
export const MAX_KV_LIST_LIMIT = 200;

const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
export const HEX_SHA256_RE = /^[0-9a-f]{64}$/;
export const TEMP_FILE_PREFIX = '.tmp-';

export type PluginDataLeaf = 'kv' | 'files' | 'log' | 'operations';

export class PluginStorageSymlinkError extends Error {
  readonly code = 'ELOOP';

  constructor(targetPath: string) {
    super(`symlink refused in plugin data path: ${targetPath}`);
    this.name = 'PluginStorageSymlinkError';
  }
}

export interface PluginKvStoreOptions {
  readonly baseDir?: string;
  readonly maxValueBytes?: number;
  readonly maxPluginBytes?: number;
  readonly maxKeys?: number;
  readonly onLog?: (message: string) => void;
}

export interface KvGetResult {
  readonly found: boolean;
  readonly value?: unknown;
}

export interface KvDeleteResult {
  readonly deleted: boolean;
}

export interface KvListOptions {
  readonly prefix?: string;
  readonly after?: string;
  readonly limit?: number;
}

export interface KvListResult {
  readonly keys: string[];
  readonly next?: string;
}

interface StoredKvRecord {
  readonly key: string;
  readonly value: unknown;
}

interface IndexedEntry {
  readonly key: string | null;
  readonly bytes: number;
}

interface PluginKvState {
  readonly entries: Map<string, IndexedEntry>;
  totalBytes: number;
  reservedBytes: number;
  reservedKeys: number;
}

function assertValidPluginId(pluginId: string): void {
  if (!PLUGIN_ID_RE.test(pluginId)) {
    throw new PluginRpcError(PROTOCOL_ERROR_CODES.INTERNAL_ERROR, `invalid pluginId: ${pluginId}`);
  }
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function makeTempFileName(seq: number): string {
  return `${TEMP_FILE_PREFIX}${process.pid}-${seq}-${randomBytes(4).toString('hex')}`;
}

function validateKey(key: string): void {
  const bytes = Buffer.byteLength(key, 'utf8');
  if (bytes < 1 || bytes > MAX_KV_KEY_BYTES) {
    throw new PluginRpcError(
      PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      `key must be 1 to ${MAX_KV_KEY_BYTES} UTF-8 bytes`,
      { reason: 'invalid_key', maxBytes: MAX_KV_KEY_BYTES }
    );
  }
}

export function errnoCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

/**
 * Ensures `<baseDir>/plugin-data/<pluginId>/<leaf>` exists with mode 0700 and refuses any symlink
 * at `plugin-data`, `<pluginId>`, or `<leaf>`.
 */
export function ensureSafePluginDir(
  baseDir: string,
  pluginId: string,
  leaf: PluginDataLeaf
): string {
  assertValidPluginId(pluginId);
  fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  let current = baseDir;
  for (const segment of [PLUGIN_DATA_DIR_NAME, pluginId, leaf]) {
    current = path.join(current, segment);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      if (errnoCode(err) !== 'ENOENT') throw err;
      fs.mkdirSync(current, { mode: 0o700 });
      try {
        fs.chmodSync(current, 0o700);
      } catch {
        // Best-effort on platforms where chmod is a no-op.
      }
      stat = fs.lstatSync(current);
    }
    if (stat.isSymbolicLink()) {
      throw new PluginStorageSymlinkError(current);
    }
    if (!stat.isDirectory()) {
      throw new Error(`expected directory at plugin data path: ${current}`);
    }
    if ((stat.mode & 0o077) !== 0) {
      try {
        fs.chmodSync(current, stat.mode & 0o700);
      } catch {
        // Best-effort permission tightening.
      }
    }
  }
  return current;
}

/** Ensures `<baseDir>/plugin-data/<pluginId>/files` exists (0700, no symlinks) for `dataDir`. */
export function ensurePluginFilesDir(baseDir: string, pluginId: string): string {
  return ensureSafePluginDir(baseDir, pluginId, 'files');
}

/**
 * Verifies that any existing segment among `plugin-data`, `<pluginId>`, `<leaf>` is a real
 * directory and never a symlink. Returns the resolved target path and whether `<leaf>` exists.
 */
export function checkExistingSafePluginDir(
  baseDir: string,
  pluginId: string,
  leaf: PluginDataLeaf
): { readonly dir: string; readonly exists: boolean } {
  assertValidPluginId(pluginId);
  let current = baseDir;
  for (const segment of [PLUGIN_DATA_DIR_NAME, pluginId, leaf]) {
    current = path.join(current, segment);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (err) {
      if (errnoCode(err) === 'ENOENT') {
        return { dir: path.join(baseDir, PLUGIN_DATA_DIR_NAME, pluginId, leaf), exists: false };
      }
      throw err;
    }
    if (stat.isSymbolicLink()) {
      throw new PluginStorageSymlinkError(current);
    }
    if (!stat.isDirectory()) {
      throw new Error(`expected directory at plugin data path: ${current}`);
    }
  }
  return { dir: current, exists: true };
}

/** Reads a UTF-8 file with `O_NOFOLLOW`, returning `undefined` on ENOENT. */
export async function readFileNoFollow(filePath: string): Promise<string | undefined> {
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
  } catch (err) {
    const code = errnoCode(err);
    if (code === 'ENOENT') return undefined;
    if (code === 'ELOOP') throw new PluginStorageSymlinkError(filePath);
    throw err;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error(`expected regular file: ${filePath}`);
    }
    return await handle.readFile({ encoding: 'utf8' });
  } finally {
    await handle.close();
  }
}

/** Synchronously reads a UTF-8 file with `O_NOFOLLOW`, returning `undefined` on ENOENT. */
export function readFileNoFollowSync(filePath: string): string | undefined {
  let fd: number;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
  } catch (err) {
    const code = errnoCode(err);
    if (code === 'ENOENT') return undefined;
    if (code === 'ELOOP') throw new PluginStorageSymlinkError(filePath);
    throw err;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`expected regular file: ${filePath}`);
    }
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function parseKvRecord(raw: string): StoredKvRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.key !== 'string' || !('value' in obj)) {
    return undefined;
  }
  return { key: obj.key, value: obj.value };
}

/**
 * Atomically writes `content` to `targetPath` via a `0600` temp file in `dir`, `fsync`, and rename,
 * refusing symlinks on both temp and target paths.
 */
export async function atomicWriteNoFollow(
  dir: string,
  targetPath: string,
  content: Buffer,
  tmpName: string
): Promise<void> {
  const tmpPath = path.join(dir, tmpName);
  let handle: fsp.FileHandle | undefined;
  try {
    handle = await fsp.open(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW,
      0o600
    );
    await handle.writeFile(content);
    await handle.sync();
    await handle.close();
    handle = undefined;

    try {
      const targetStat = await fsp.lstat(targetPath);
      if (targetStat.isSymbolicLink()) {
        throw new PluginStorageSymlinkError(targetPath);
      }
    } catch (err) {
      if (errnoCode(err) !== 'ENOENT') throw err;
    }

    await fsp.rename(tmpPath, targetPath);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => {});
    }
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}

/** Removes leftover `.tmp-*` files in `dir` without following symlinks. */
export function cleanupTempFilesInDir(dir: string): void {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(TEMP_FILE_PREFIX)) continue;
    const fullPath = path.join(dir, name);
    try {
      const stat = fs.lstatSync(fullPath);
      if (stat.isFile()) {
        fs.unlinkSync(fullPath);
      }
    } catch {
      // Best-effort cleanup of stale temp files.
    }
  }
}

export class PluginKvStore {
  private readonly baseDir: string;
  private readonly maxValueBytes: number;
  private readonly maxPluginBytes: number;
  private readonly maxKeys: number;
  private readonly onLog: (message: string) => void;
  private readonly states = new Map<string, PluginKvState>();
  private readonly keyQueues = new Map<string, Promise<unknown>>();
  private tempSeq = 0;

  constructor(options: PluginKvStoreOptions = {}) {
    this.baseDir = options.baseDir ?? configDir();
    this.maxValueBytes = options.maxValueBytes ?? MAX_KV_VALUE_BYTES;
    this.maxPluginBytes = options.maxPluginBytes ?? MAX_KV_PLUGIN_BYTES;
    this.maxKeys = options.maxKeys ?? MAX_KV_KEYS_PER_PLUGIN;
    this.onLog = options.onLog ?? ((msg) => console.error(msg));
  }

  /** Removes leftover `.tmp-*` files from a previous crash without following symlinks. */
  cleanupTempFiles(pluginId: string): void {
    const check = checkExistingSafePluginDir(this.baseDir, pluginId, 'kv');
    if (!check.exists) return;
    cleanupTempFilesInDir(check.dir);
  }

  async get(pluginId: string, key: string): Promise<KvGetResult> {
    assertValidPluginId(pluginId);
    validateKey(key);
    const check = this.safeCheckKvDir(pluginId);
    if (!check.exists) return { found: false };

    const filePath = path.join(check.dir, sha256Hex(key));
    let raw: string | undefined;
    try {
      raw = await readFileNoFollow(filePath);
    } catch (err) {
      throw this.toStorageRpcError(pluginId, 'get', err);
    }
    if (raw === undefined) return { found: false };

    const record = parseKvRecord(raw);
    if (!record || record.key !== key) {
      this.safeLog(`[plugin:${pluginId}] corrupted storage entry for hash ${sha256Hex(key)}`);
      throw new PluginRpcError(PROTOCOL_ERROR_CODES.INTERNAL_ERROR, 'corrupted storage entry');
    }
    return { found: true, value: record.value };
  }

  async set(pluginId: string, key: string, value: unknown): Promise<Record<string, never>> {
    assertValidPluginId(pluginId);
    validateKey(key);

    let valueJson: string;
    try {
      const serialized = JSON.stringify(value);
      if (serialized === undefined) {
        throw new Error('value is not JSON-serializable');
      }
      valueJson = serialized;
    } catch {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        'value must be valid JSON',
        { reason: 'invalid_value' }
      );
    }

    const valueBytes = Buffer.byteLength(valueJson, 'utf8');
    if (valueBytes > this.maxValueBytes) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        `value exceeds limit of ${this.maxValueBytes} bytes`,
        { reason: 'value_too_large', maxBytes: this.maxValueBytes }
      );
    }

    const hash = sha256Hex(key);
    return this.enqueueKey(pluginId, hash, async () => {
      const kvDir = this.safeEnsureKvDir(pluginId);
      const state = this.loadState(pluginId, kvDir);
      const existing = state.entries.get(hash);
      const isNewKey = existing === undefined;

      if (isNewKey && state.entries.size + state.reservedKeys + 1 > this.maxKeys) {
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.INVALID_PARAMS,
          `plugin key count exceeds limit of ${this.maxKeys}`,
          { reason: 'max_keys_exceeded', maxKeys: this.maxKeys }
        );
      }

      const payload = Buffer.from(JSON.stringify({ key, value }), 'utf8');
      const oldBytes = existing?.bytes ?? 0;
      const deltaBytes = payload.length - oldBytes;
      const projectedBytes = state.totalBytes + state.reservedBytes + deltaBytes;
      if (projectedBytes > this.maxPluginBytes) {
        throw new PluginRpcError(
          PROTOCOL_ERROR_CODES.INVALID_PARAMS,
          `plugin storage quota exceeds limit of ${this.maxPluginBytes} bytes`,
          { reason: 'plugin_quota_exceeded', maxBytes: this.maxPluginBytes }
        );
      }

      const deltaKeys = isNewKey ? 1 : 0;
      state.reservedKeys += deltaKeys;
      state.reservedBytes += deltaBytes;
      try {
        const tmpName = makeTempFileName(++this.tempSeq);
        const targetPath = path.join(kvDir, hash);
        await atomicWriteNoFollow(kvDir, targetPath, payload, tmpName);
        state.entries.set(hash, { key, bytes: payload.length });
        state.totalBytes += deltaBytes;
      } catch (err) {
        throw this.toStorageRpcError(pluginId, 'set', err);
      } finally {
        state.reservedKeys -= deltaKeys;
        state.reservedBytes -= deltaBytes;
      }
      return {};
    });
  }

  async delete(pluginId: string, key: string): Promise<KvDeleteResult> {
    assertValidPluginId(pluginId);
    validateKey(key);
    const hash = sha256Hex(key);
    return this.enqueueKey(pluginId, hash, async () => {
      const check = this.safeCheckKvDir(pluginId);
      if (!check.exists) return { deleted: false };
      const state = this.loadState(pluginId, check.dir);
      const targetPath = path.join(check.dir, hash);
      try {
        const stat = await fsp.lstat(targetPath);
        if (stat.isSymbolicLink()) {
          throw new PluginStorageSymlinkError(targetPath);
        }
        await fsp.unlink(targetPath);
      } catch (err) {
        if (errnoCode(err) === 'ENOENT') {
          const prev = state.entries.get(hash);
          if (prev) {
            state.entries.delete(hash);
            state.totalBytes = Math.max(0, state.totalBytes - prev.bytes);
          }
          return { deleted: false };
        }
        throw this.toStorageRpcError(pluginId, 'delete', err);
      }
      const prev = state.entries.get(hash);
      if (prev) {
        state.entries.delete(hash);
        state.totalBytes = Math.max(0, state.totalBytes - prev.bytes);
      }
      return { deleted: true };
    });
  }

  async list(pluginId: string, opts: KvListOptions = {}): Promise<KvListResult> {
    assertValidPluginId(pluginId);
    const limit = opts.limit ?? MAX_KV_LIST_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_KV_LIST_LIMIT) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        `limit must be an integer between 1 and ${MAX_KV_LIST_LIMIT}`,
        { reason: 'invalid_limit', maxLimit: MAX_KV_LIST_LIMIT }
      );
    }

    const check = this.safeCheckKvDir(pluginId);
    if (!check.exists) return { keys: [] };

    const state = this.loadState(pluginId, check.dir);
    const prefix = opts.prefix;
    const after = opts.after;
    const matched: string[] = [];

    for (const entry of state.entries.values()) {
      if (entry.key === null) continue;
      if (prefix !== undefined && !entry.key.startsWith(prefix)) continue;
      if (after !== undefined && !(entry.key > after)) continue;
      matched.push(entry.key);
    }

    matched.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (matched.length <= limit) {
      return { keys: matched };
    }
    const page = matched.slice(0, limit);
    return { keys: page, next: page[page.length - 1]! };
  }

  private safeCheckKvDir(pluginId: string): { readonly dir: string; readonly exists: boolean } {
    try {
      return checkExistingSafePluginDir(this.baseDir, pluginId, 'kv');
    } catch (err) {
      throw this.toStorageRpcError(pluginId, 'access', err);
    }
  }

  private safeEnsureKvDir(pluginId: string): string {
    try {
      return ensureSafePluginDir(this.baseDir, pluginId, 'kv');
    } catch (err) {
      throw this.toStorageRpcError(pluginId, 'access', err);
    }
  }

  private loadState(pluginId: string, kvDir: string): PluginKvState {
    const existing = this.states.get(pluginId);
    if (existing) return existing;

    const entries = new Map<string, IndexedEntry>();
    let totalBytes = 0;

    let names: string[];
    try {
      names = fs.readdirSync(kvDir);
    } catch (err) {
      throw this.toStorageRpcError(pluginId, 'scan', err);
    }

    for (const name of names) {
      const fullPath = path.join(kvDir, name);
      if (name.startsWith(TEMP_FILE_PREFIX)) {
        try {
          const st = fs.lstatSync(fullPath);
          if (st.isFile()) fs.unlinkSync(fullPath);
        } catch {
          // Best-effort stale temp file cleanup.
        }
        continue;
      }
      if (!HEX_SHA256_RE.test(name)) continue;

      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.isSymbolicLink()) continue;

      let parsedKey: string | null = null;
      try {
        const raw = readFileNoFollowSync(fullPath);
        const rec = raw !== undefined ? parseKvRecord(raw) : undefined;
        if (rec && sha256Hex(rec.key) === name) {
          parsedKey = rec.key;
        } else {
          this.safeLog(`[plugin:${pluginId}] corrupted storage entry ignored during scan: ${name}`);
        }
      } catch {
        this.safeLog(`[plugin:${pluginId}] unreadable storage entry ignored during scan: ${name}`);
      }

      entries.set(name, { key: parsedKey, bytes: stat.size });
      totalBytes += stat.size;
    }

    const state: PluginKvState = { entries, totalBytes, reservedBytes: 0, reservedKeys: 0 };
    this.states.set(pluginId, state);
    return state;
  }

  private enqueueKey<T>(pluginId: string, hash: string, task: () => Promise<T>): Promise<T> {
    const queueKey = `${pluginId}\0${hash}`;
    const prev = this.keyQueues.get(queueKey) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    const tail = next.then(
      () => undefined,
      () => undefined
    );
    this.keyQueues.set(queueKey, tail);
    void tail.finally(() => {
      if (this.keyQueues.get(queueKey) === tail) {
        this.keyQueues.delete(queueKey);
      }
    });
    return next;
  }

  private toStorageRpcError(pluginId: string, op: string, err: unknown): PluginRpcError {
    if (err instanceof PluginRpcError) return err;
    const message = err instanceof Error ? err.message : String(err);
    this.safeLog(`[plugin:${pluginId}] storage.${op} failed: ${message}`);
    if (err instanceof PluginStorageSymlinkError) {
      return new PluginRpcError(
        PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
        'symlink refused in plugin storage'
      );
    }
    return new PluginRpcError(PROTOCOL_ERROR_CODES.INTERNAL_ERROR, `storage.${op} failed`);
  }

  private safeLog(message: string): void {
    try {
      this.onLog(message);
    } catch {
      // Log callback errors must never break storage operations.
    }
  }
}

const GetParamsSchema = z.object({ key: z.string() }).passthrough();
const SetParamsSchema = z
  .object({
    key: z.string(),
    value: z.unknown().refine((v) => v !== undefined, 'value is required'),
  })
  .passthrough();
const DeleteParamsSchema = z.object({ key: z.string() }).passthrough();
const ListParamsSchema = z
  .object({
    prefix: z.string().optional(),
    after: z.string().optional(),
    limit: z.number().optional(),
  })
  .passthrough();

export function createStorageKvCapability(store: PluginKvStore): PluginCapabilitySpec {
  return {
    name: STORAGE_KV_CAPABILITY,
    methods: {
      'storage.get': defineCapabilityMethod({
        paramsSchema: GetParamsSchema,
        handler: ({ key }, context) => store.get(context.pluginId, key),
      }),
      'storage.set': defineCapabilityMethod({
        paramsSchema: SetParamsSchema,
        handler: ({ key, value }, context) => store.set(context.pluginId, key, value),
      }),
      'storage.delete': defineCapabilityMethod({
        paramsSchema: DeleteParamsSchema,
        handler: ({ key }, context) => store.delete(context.pluginId, key),
      }),
      'storage.list': defineCapabilityMethod({
        paramsSchema: ListParamsSchema,
        handler: ({ prefix, after, limit }, context) =>
          store.list(context.pluginId, {
            ...(prefix !== undefined ? { prefix } : {}),
            ...(after !== undefined ? { after } : {}),
            ...(limit !== undefined ? { limit } : {}),
          }),
      }),
    },
  };
}

export function registerStorageKvCapability(
  registry: PluginCapabilityRegistry,
  store: PluginKvStore
): void {
  registry.register(createStorageKvCapability(store));
}
