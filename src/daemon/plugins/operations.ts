import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { configDir } from '../../config/load.js';
import { secrets } from '../../config/redact.js';
import {
  defineCapabilityMethod,
  type PluginCapabilityRegistry,
  type PluginCapabilitySpec,
  type PluginOperationRunInput,
  type PluginOperationRunner,
} from './capabilities.js';
import { PLUGIN_ID_RE, PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import {
  HEX_SHA256_RE,
  PluginStorageSymlinkError,
  TEMP_FILE_PREFIX,
  atomicWriteNoFollow,
  checkExistingSafePluginDir,
  cleanupTempFilesInDir,
  ensureSafePluginDir,
  errnoCode,
  makeTempFileName,
  readFileNoFollow,
  readFileNoFollowSync,
  sha256Hex,
} from './storage.js';

export const OPERATIONS_QUERY_CAPABILITY = 'operations.query' as const;

export const MAX_OPERATION_ID_BYTES = 128;
export const MAX_OPERATION_RESULT_BYTES = 256 * 1024; // 256 KiB
export const MAX_OPERATIONS_PER_PLUGIN = 10_000;
export const OPERATION_RESULT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const OPERATION_UNKNOWN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

const RESULT_OMITTED_REASON = 'result exceeds 256 KiB limit and was not saved';
const MAX_REDACT_DEPTH = 16;

export type OperationStatus = 'running' | 'succeeded' | 'failed' | 'unknown' | 'not_found';

export interface OperationErrorInfo {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface OperationQueryResult {
  readonly status: OperationStatus;
  readonly method?: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly result?: unknown;
  readonly resultOmitted?: boolean;
  readonly resultOmittedReason?: string;
  readonly error?: OperationErrorInfo;
}

export interface OperationClock {
  now(): number;
}

export interface PluginOperationLedgerOptions {
  readonly baseDir?: string;
  readonly clock?: OperationClock;
  readonly redact?: (text: string) => string;
  readonly maxOperations?: number;
  readonly maxResultBytes?: number;
  readonly resultTtlMs?: number;
  readonly unknownTtlMs?: number;
  readonly onLog?: (message: string) => void;
}

export class OperationNotStartedError extends PluginRpcError {
  constructor(
    message: string,
    code: number = PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
    data?: Record<string, unknown>
  ) {
    super(code, message, { ...data, notStarted: true });
    this.name = 'OperationNotStartedError';
  }
}

export class OperationOutcomeUnknownError extends PluginRpcError {
  constructor(message: string, data?: unknown) {
    super(PROTOCOL_ERROR_CODES.OUTCOME_UNKNOWN, message, data);
    this.name = 'OperationOutcomeUnknownError';
  }
}

type PersistedOperationStatus = 'running' | 'succeeded' | 'failed' | 'unknown';

interface StoredOperationRecord {
  readonly version: 1;
  readonly operationId: string;
  readonly method: string;
  readonly paramsHash: string;
  readonly status: PersistedOperationStatus;
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly result?: unknown;
  readonly resultOmitted?: boolean;
  readonly resultOmittedReason?: string;
  readonly error?: OperationErrorInfo;
}

interface IndexedOperation {
  readonly status: PersistedOperationStatus | 'corrupted';
  readonly timestampMs: number;
}

interface PluginOperationState {
  readonly entries: Map<string, IndexedOperation>;
  reservedCount: number;
}

interface InFlightOperation {
  readonly method: string;
  readonly paramsHash: string;
  readonly startedAt: string;
  readonly promise: Promise<unknown>;
}

const DEFAULT_CLOCK: OperationClock = {
  now: () => Date.now(),
};

const StoredErrorSchema = z
  .object({
    code: z.number().int(),
    message: z.string(),
    data: z.unknown().optional(),
  })
  .passthrough();

const StoredRecordSchema = z
  .object({
    version: z.literal(1),
    operationId: z.string().min(1),
    method: z.string().min(1),
    paramsHash: z.string().regex(HEX_SHA256_RE),
    status: z.enum(['running', 'succeeded', 'failed', 'unknown']),
    startedAt: z.string().min(1),
    finishedAt: z.string().min(1).optional(),
    result: z.unknown().optional(),
    resultOmitted: z.boolean().optional(),
    resultOmittedReason: z.string().optional(),
    error: StoredErrorSchema.optional(),
  })
  .passthrough();

function assertValidPluginId(pluginId: string): void {
  if (!PLUGIN_ID_RE.test(pluginId)) {
    throw new PluginRpcError(PROTOCOL_ERROR_CODES.INTERNAL_ERROR, `invalid pluginId: ${pluginId}`);
  }
}

export function validateOperationId(operationId: string): void {
  const bytes = Buffer.byteLength(operationId, 'utf8');
  if (bytes < 1 || bytes > MAX_OPERATION_ID_BYTES) {
    throw new PluginRpcError(
      PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      `operationId must be 1 to ${MAX_OPERATION_ID_BYTES} UTF-8 bytes`,
      { reason: 'invalid_operation_id', maxBytes: MAX_OPERATION_ID_BYTES }
    );
  }
}

export function hashCanonicalParams(params: Record<string, unknown>): string {
  let serialized: string;
  try {
    serialized = JSON.stringify(params, (_key, value: unknown) => {
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        return Object.fromEntries(
          Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
            a < b ? -1 : a > b ? 1 : 0
          )
        );
      }
      return value;
    });
  } catch {
    throw new PluginRpcError(
      PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      'operation params must be valid JSON',
      { reason: 'invalid_params' }
    );
  }
  return sha256Hex(serialized ?? '{}');
}

function parseStoredRecord(raw: string): StoredOperationRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const validated = StoredRecordSchema.safeParse(parsed);
  if (!validated.success) return undefined;
  return validated.data as StoredOperationRecord;
}

function parseIsoTimestampMs(iso: string | undefined, fallbackMs: number): number {
  if (!iso) return fallbackMs;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : fallbackMs;
}

function redactUnknown(
  value: unknown,
  redact: (text: string) => string,
  depth = 0
): unknown {
  if (typeof value === 'string') return redact(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_REDACT_DEPTH) return '[redacted]';
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item, redact, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (v !== undefined) {
      out[k] = redactUnknown(v, redact, depth + 1);
    }
  }
  return out;
}

function safeJsonByteLength(value: unknown): number | undefined {
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) return undefined;
    return Buffer.byteLength(serialized, 'utf8');
  } catch {
    return undefined;
  }
}

function buildRedactedError(
  err: unknown,
  redact: (text: string) => string,
  maxBytes: number
): { readonly status: 'failed' | 'unknown'; readonly info: OperationErrorInfo } {
  const isUnknown =
    err instanceof OperationOutcomeUnknownError ||
    (err instanceof PluginRpcError &&
      (err.code === PROTOCOL_ERROR_CODES.OUTCOME_UNKNOWN ||
        err.code === PROTOCOL_ERROR_CODES.CONNECTION_CLOSED));

  const code = isUnknown
    ? PROTOCOL_ERROR_CODES.OUTCOME_UNKNOWN
    : err instanceof PluginRpcError
      ? err.code
      : PROTOCOL_ERROR_CODES.INTERNAL_ERROR;

  const rawMessage = err instanceof Error ? err.message : String(err);
  const message = redact(rawMessage);

  let data: unknown;
  if (err instanceof PluginRpcError && err.data !== undefined) {
    const redactedData = redactUnknown(err.data, redact);
    const bytes = safeJsonByteLength(redactedData);
    if (bytes !== undefined && bytes <= maxBytes) {
      data = redactedData;
    }
  }

  return {
    status: isUnknown ? 'unknown' : 'failed',
    info: data !== undefined ? { code, message, data } : { code, message },
  };
}

function recordTimestampMs(record: StoredOperationRecord, fallbackMs: number): number {
  if (record.status === 'succeeded' || record.status === 'failed') {
    return parseIsoTimestampMs(record.finishedAt ?? record.startedAt, fallbackMs);
  }
  return parseIsoTimestampMs(record.startedAt, fallbackMs);
}

function toQueryResult(record: StoredOperationRecord): OperationQueryResult {
  if (record.status === 'running') {
    return {
      status: 'unknown',
      method: record.method,
      startedAt: record.startedAt,
    };
  }
  const base: OperationQueryResult = {
    status: record.status,
    method: record.method,
    startedAt: record.startedAt,
    ...(record.finishedAt !== undefined ? { finishedAt: record.finishedAt } : {}),
  };
  if (record.status === 'succeeded') {
    if (record.resultOmitted) {
      return {
        ...base,
        resultOmitted: true,
        ...(record.resultOmittedReason !== undefined
          ? { resultOmittedReason: record.resultOmittedReason }
          : {}),
      };
    }
    return { ...base, result: record.result };
  }
  return record.error !== undefined ? { ...base, error: record.error } : base;
}

function isResultStatus(status: PersistedOperationStatus | 'corrupted'): boolean {
  return status === 'succeeded' || status === 'failed';
}

function unlinkNoFollowSync(filePath: string): boolean {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) return false;
    fs.unlinkSync(filePath);
    return true;
  } catch (err) {
    return errnoCode(err) === 'ENOENT';
  }
}

export class PluginOperationLedger implements PluginOperationRunner {
  private readonly baseDir: string;
  private readonly clock: OperationClock;
  private readonly redact: (text: string) => string;
  private readonly maxOperations: number;
  private readonly maxResultBytes: number;
  private readonly resultTtlMs: number;
  private readonly unknownTtlMs: number;
  private readonly onLog: (message: string) => void;

  private readonly states = new Map<string, PluginOperationState>();
  private readonly inFlight = new Map<string, InFlightOperation>();
  private readonly keyGates = new Map<string, Promise<unknown>>();
  private tempSeq = 0;

  constructor(options: PluginOperationLedgerOptions = {}) {
    this.baseDir = options.baseDir ?? configDir();
    this.clock = options.clock ?? DEFAULT_CLOCK;
    this.redact = options.redact ?? secrets.redact;
    this.maxOperations = options.maxOperations ?? MAX_OPERATIONS_PER_PLUGIN;
    this.maxResultBytes = options.maxResultBytes ?? MAX_OPERATION_RESULT_BYTES;
    this.resultTtlMs = options.resultTtlMs ?? OPERATION_RESULT_TTL_MS;
    this.unknownTtlMs = options.unknownTtlMs ?? OPERATION_UNKNOWN_TTL_MS;
    this.onLog = options.onLog ?? ((msg) => console.error(msg));
  }

  cleanupTempFiles(pluginId: string): void {
    const check = checkExistingSafePluginDir(this.baseDir, pluginId, 'operations');
    if (!check.exists) return;
    cleanupTempFilesInDir(check.dir);
  }

  async get(pluginId: string, operationId: string): Promise<OperationQueryResult> {
    assertValidPluginId(pluginId);
    validateOperationId(operationId);

    const hash = sha256Hex(operationId);
    const opKey = `${pluginId}\0${hash}`;
    const active = this.inFlight.get(opKey);
    if (active) {
      return {
        status: 'running',
        method: active.method,
        startedAt: active.startedAt,
      };
    }

    const check = this.safeCheckDir(pluginId);
    if (!check.exists) return { status: 'not_found' };

    const filePath = path.join(check.dir, hash);
    let raw: string | undefined;
    try {
      raw = await readFileNoFollow(filePath);
    } catch (err) {
      throw this.toLedgerRpcError(pluginId, 'get', err);
    }
    if (raw === undefined) return { status: 'not_found' };

    const record = parseStoredRecord(raw);
    if (!record || record.operationId !== operationId) {
      this.safeLog(`[plugin:${pluginId}] corrupted operation record for hash ${hash}`);
      return { status: 'unknown' };
    }

    const nowMs = this.clock.now();
    if (this.isRecordExpired(record, nowMs)) {
      this.deleteIndexedFile(pluginId, check.dir, hash);
      return { status: 'not_found' };
    }

    return toQueryResult(record);
  }

  async run<T>(input: PluginOperationRunInput, execute: () => T | Promise<T>): Promise<T> {
    assertValidPluginId(input.pluginId);
    validateOperationId(input.operationId);
    const paramsHash = hashCanonicalParams(input.params);
    const hash = sha256Hex(input.operationId);
    const opKey = `${input.pluginId}\0${hash}`;

    const activeNow = this.inFlight.get(opKey);
    if (activeNow) {
      return this.joinInFlight<T>(activeNow, input.method, paramsHash);
    }

    const outcome = await this.enqueueGate(opKey, () =>
      this.startOrResolveOperation<T>(input, paramsHash, hash, opKey, execute)
    );
    return outcome.kind === 'immediate' ? outcome.value : (outcome.promise as Promise<T>);
  }

  prune(pluginId: string): number {
    assertValidPluginId(pluginId);
    const check = this.safeCheckDir(pluginId);
    if (!check.exists) return 0;
    const state = this.loadState(pluginId, check.dir);
    return this.evictExpired(pluginId, check.dir, state, this.clock.now());
  }

  private async startOrResolveOperation<T>(
    input: PluginOperationRunInput,
    paramsHash: string,
    hash: string,
    opKey: string,
    execute: () => T | Promise<T>
  ): Promise<
    | { readonly kind: 'immediate'; readonly value: T }
    | { readonly kind: 'promise'; readonly promise: Promise<T> }
  > {
    const existingActive = this.inFlight.get(opKey);
    if (existingActive) {
      return {
        kind: 'promise',
        promise: this.joinInFlight<T>(existingActive, input.method, paramsHash),
      };
    }

    const existingDecision = await this.checkExistingOnDisk<T>(
      input.pluginId,
      input.operationId,
      input.method,
      paramsHash,
      hash
    );
    if (existingDecision) {
      return { kind: 'immediate', value: existingDecision.value };
    }

    const opsDir = this.safeEnsureDir(input.pluginId);
    const state = this.loadState(input.pluginId, opsDir);
    this.ensureCapacity(input.pluginId, opsDir, state);

    const startedAtMs = this.clock.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const startRecord: StoredOperationRecord = {
      version: 1,
      operationId: input.operationId,
      method: input.method,
      paramsHash,
      status: 'running',
      startedAt,
    };

    state.reservedCount += 1;
    try {
      await this.writeRecord(opsDir, hash, startRecord);
      state.entries.set(hash, { status: 'running', timestampMs: startedAtMs });
    } catch (err) {
      throw this.toLedgerRpcError(input.pluginId, 'start', err);
    } finally {
      state.reservedCount -= 1;
    }

    const promise = this.executeAndPersist(
      input,
      paramsHash,
      hash,
      opKey,
      opsDir,
      state,
      startedAt,
      execute
    );
    // Prevent unhandledRejection when a caller cancels/disconnects before the action finishes.
    promise.catch(() => {});

    this.inFlight.set(opKey, {
      method: input.method,
      paramsHash,
      startedAt,
      promise,
    });

    return { kind: 'promise', promise };
  }

  private async checkExistingOnDisk<T>(
    pluginId: string,
    operationId: string,
    method: string,
    paramsHash: string,
    hash: string
  ): Promise<{ readonly value: T } | undefined> {
    const check = this.safeCheckDir(pluginId);
    if (!check.exists) return undefined;

    const filePath = path.join(check.dir, hash);
    let raw: string | undefined;
    try {
      raw = await readFileNoFollow(filePath);
    } catch (err) {
      throw this.toLedgerRpcError(pluginId, 'read', err);
    }
    if (raw === undefined) return undefined;

    const record = parseStoredRecord(raw);
    if (!record || record.operationId !== operationId) {
      this.safeLog(`[plugin:${pluginId}] corrupted operation record for hash ${hash}`);
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.OUTCOME_UNKNOWN,
        'corrupted operation record; outcome is unknown',
        { reason: 'corrupted_record' }
      );
    }

    if (this.isRecordExpired(record, this.clock.now())) {
      this.deleteIndexedFile(pluginId, check.dir, hash);
      return undefined;
    }

    if (record.method !== method || record.paramsHash !== paramsHash) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        'operationId already used with different method or params',
        { reason: 'operation_conflict' }
      );
    }

    return this.resolvePersistedRecord<T>(record);
  }

  private resolvePersistedRecord<T>(record: StoredOperationRecord): { readonly value: T } {
    if (record.status === 'succeeded') {
      if (record.resultOmitted) {
        return {
          value: {
            resultOmitted: true,
            ...(record.resultOmittedReason !== undefined
              ? { resultOmittedReason: record.resultOmittedReason }
              : {}),
          } as T,
        };
      }
      return { value: record.result as T };
    }

    if (record.status === 'failed') {
      const errInfo = record.error;
      throw new PluginRpcError(
        errInfo?.code ?? PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
        errInfo?.message ?? 'operation failed',
        errInfo?.data
      );
    }

    throw new PluginRpcError(
      PROTOCOL_ERROR_CODES.OUTCOME_UNKNOWN,
      'operation outcome is unknown; query operations.get before taking action',
      { reason: 'outcome_unknown', operationId: record.operationId }
    );
  }

  private async executeAndPersist<T>(
    input: PluginOperationRunInput,
    paramsHash: string,
    hash: string,
    opKey: string,
    opsDir: string,
    state: PluginOperationState,
    startedAt: string,
    execute: () => T | Promise<T>
  ): Promise<T> {
    try {
      const value = await execute();
      const finishedAtMs = this.clock.now();
      const finalRecord = this.buildSuccessRecord(
        input.operationId,
        input.method,
        paramsHash,
        startedAt,
        new Date(finishedAtMs).toISOString(),
        value
      );
      await this.persistFinalRecord(input.pluginId, opsDir, hash, state, finalRecord, finishedAtMs);
      return value;
    } catch (err) {
      if (err instanceof PersistFinalError) {
        throw err.rpcError;
      }
      if (isGatewayRestartingRpcError(err)) {
        this.deleteIndexedFile(input.pluginId, opsDir, hash);
        throw err;
      }
      const finishedAtMs = this.clock.now();
      const { status, info } = buildRedactedError(err, this.redact, this.maxResultBytes);
      const finalRecord: StoredOperationRecord = {
        version: 1,
        operationId: input.operationId,
        method: input.method,
        paramsHash,
        status,
        startedAt,
        finishedAt: new Date(finishedAtMs).toISOString(),
        error: info,
      };
      await this.persistFinalRecord(input.pluginId, opsDir, hash, state, finalRecord, finishedAtMs);
      throw new PluginRpcError(info.code, info.message, info.data);
    } finally {
      this.inFlight.delete(opKey);
    }
  }

  private buildSuccessRecord(
    operationId: string,
    method: string,
    paramsHash: string,
    startedAt: string,
    finishedAt: string,
    value: unknown
  ): StoredOperationRecord {
    const normalized = value === undefined ? null : value;
    const bytes = safeJsonByteLength(normalized);
    if (bytes === undefined || bytes > this.maxResultBytes) {
      return {
        version: 1,
        operationId,
        method,
        paramsHash,
        status: 'succeeded',
        startedAt,
        finishedAt,
        resultOmitted: true,
        resultOmittedReason: RESULT_OMITTED_REASON,
      };
    }
    return {
      version: 1,
      operationId,
      method,
      paramsHash,
      status: 'succeeded',
      startedAt,
      finishedAt,
      result: normalized,
    };
  }

  private async persistFinalRecord(
    pluginId: string,
    opsDir: string,
    hash: string,
    state: PluginOperationState,
    record: StoredOperationRecord,
    finishedAtMs: number
  ): Promise<void> {
    try {
      await this.writeRecord(opsDir, hash, record);
      state.entries.set(hash, {
        status: record.status,
        timestampMs:
          record.status === 'unknown'
            ? parseIsoTimestampMs(record.startedAt, finishedAtMs)
            : finishedAtMs,
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.safeLog(`[plugin:${pluginId}] failed to persist final operation record: ${detail}`);
      throw new PersistFinalError(
        new PluginRpcError(
          PROTOCOL_ERROR_CODES.OUTCOME_UNKNOWN,
          'failed to persist operation outcome; status is unknown',
          { reason: 'outcome_persist_failed' }
        )
      );
    }
  }

  private joinInFlight<T>(
    active: InFlightOperation,
    method: string,
    paramsHash: string
  ): Promise<T> {
    if (active.method !== method || active.paramsHash !== paramsHash) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INVALID_PARAMS,
        'operationId already used with different method or params',
        { reason: 'operation_conflict' }
      );
    }
    return active.promise as Promise<T>;
  }

  private ensureCapacity(pluginId: string, opsDir: string, state: PluginOperationState): void {
    const nowMs = this.clock.now();
    this.evictExpired(pluginId, opsDir, state, nowMs);

    const needed = state.entries.size + state.reservedCount + 1 - this.maxOperations;
    if (needed <= 0) return;

    const evictable: Array<{ readonly hash: string; readonly timestampMs: number }> = [];
    for (const [hash, entry] of state.entries) {
      if (this.inFlight.has(`${pluginId}\0${hash}`)) continue;
      if (!isResultStatus(entry.status)) continue;
      evictable.push({ hash, timestampMs: entry.timestampMs });
    }

    if (evictable.length < needed) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
        `operation ledger is full of running or unknown operations (limit ${this.maxOperations})`,
        { reason: 'operation_ledger_full', maxOperations: this.maxOperations }
      );
    }

    evictable.sort((a, b) => a.timestampMs - b.timestampMs);
    for (let i = 0; i < needed; i += 1) {
      const target = evictable[i]!;
      this.deleteIndexedFile(pluginId, opsDir, target.hash);
    }
  }

  private evictExpired(
    pluginId: string,
    opsDir: string,
    state: PluginOperationState,
    nowMs: number
  ): number {
    let removed = 0;
    for (const [hash, entry] of [...state.entries]) {
      if (this.inFlight.has(`${pluginId}\0${hash}`)) continue;
      const ttl = isResultStatus(entry.status) ? this.resultTtlMs : this.unknownTtlMs;
      if (nowMs - entry.timestampMs >= ttl) {
        if (unlinkNoFollowSync(path.join(opsDir, hash))) {
          state.entries.delete(hash);
          removed += 1;
        }
      }
    }
    return removed;
  }

  private isRecordExpired(record: StoredOperationRecord, nowMs: number): boolean {
    const ttl = isResultStatus(record.status) ? this.resultTtlMs : this.unknownTtlMs;
    const ts = recordTimestampMs(record, nowMs);
    return nowMs - ts >= ttl;
  }

  private deleteIndexedFile(pluginId: string, opsDir: string, hash: string): void {
    unlinkNoFollowSync(path.join(opsDir, hash));
    this.states.get(pluginId)?.entries.delete(hash);
  }

  private async writeRecord(
    opsDir: string,
    hash: string,
    record: StoredOperationRecord
  ): Promise<void> {
    const payload = Buffer.from(JSON.stringify(record), 'utf8');
    const tmpName = makeTempFileName(++this.tempSeq);
    const targetPath = path.join(opsDir, hash);
    await atomicWriteNoFollow(opsDir, targetPath, payload, tmpName);
  }

  private loadState(pluginId: string, opsDir: string): PluginOperationState {
    const existing = this.states.get(pluginId);
    if (existing) return existing;

    const entries = new Map<string, IndexedOperation>();
    let names: string[];
    try {
      names = fs.readdirSync(opsDir);
    } catch (err) {
      throw this.toLedgerRpcError(pluginId, 'scan', err);
    }

    for (const name of names) {
      this.indexScannedFile(pluginId, opsDir, name, entries);
    }

    const state: PluginOperationState = { entries, reservedCount: 0 };
    this.states.set(pluginId, state);
    return state;
  }

  private indexScannedFile(
    pluginId: string,
    opsDir: string,
    name: string,
    entries: Map<string, IndexedOperation>
  ): void {
    const fullPath = path.join(opsDir, name);
    if (name.startsWith(TEMP_FILE_PREFIX)) {
      unlinkNoFollowSync(fullPath);
      return;
    }
    if (!HEX_SHA256_RE.test(name)) return;

    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(fullPath);
    } catch {
      return;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) return;

    try {
      const raw = readFileNoFollowSync(fullPath);
      const record = raw !== undefined ? parseStoredRecord(raw) : undefined;
      if (record && sha256Hex(record.operationId) === name) {
        const effectiveStatus: PersistedOperationStatus =
          record.status === 'running' && !this.inFlight.has(`${pluginId}\0${name}`)
            ? 'unknown'
            : record.status;
        entries.set(name, {
          status: effectiveStatus,
          timestampMs: recordTimestampMs(record, stat.mtimeMs),
        });
        return;
      }
      this.safeLog(`[plugin:${pluginId}] corrupted operation entry indexed as unknown: ${name}`);
    } catch {
      this.safeLog(`[plugin:${pluginId}] unreadable operation entry indexed as unknown: ${name}`);
    }
    entries.set(name, { status: 'corrupted', timestampMs: stat.mtimeMs });
  }

  private safeCheckDir(pluginId: string): { readonly dir: string; readonly exists: boolean } {
    try {
      return checkExistingSafePluginDir(this.baseDir, pluginId, 'operations');
    } catch (err) {
      throw this.toLedgerRpcError(pluginId, 'access', err);
    }
  }

  private safeEnsureDir(pluginId: string): string {
    try {
      return ensureSafePluginDir(this.baseDir, pluginId, 'operations');
    } catch (err) {
      throw this.toLedgerRpcError(pluginId, 'access', err);
    }
  }

  private enqueueGate<T>(opKey: string, task: () => Promise<T>): Promise<T> {
    const prev = this.keyGates.get(opKey) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    const tail = next.then(
      () => undefined,
      () => undefined
    );
    this.keyGates.set(opKey, tail);
    void tail.finally(() => {
      if (this.keyGates.get(opKey) === tail) {
        this.keyGates.delete(opKey);
      }
    });
    return next;
  }

  private toLedgerRpcError(pluginId: string, op: string, err: unknown): PluginRpcError {
    if (err instanceof PluginRpcError) return err;
    const detail = err instanceof Error ? err.message : String(err);
    this.safeLog(`[plugin:${pluginId}] operations.${op} failed: ${detail}`);
    if (err instanceof PluginStorageSymlinkError) {
      return new PluginRpcError(
        PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
        'symlink refused in plugin operations directory'
      );
    }
    return new PluginRpcError(PROTOCOL_ERROR_CODES.INTERNAL_ERROR, `operations.${op} failed`);
  }

  private safeLog(message: string): void {
    try {
      this.onLog(message);
    } catch {
      // Log callback errors must never break operation ledger calls.
    }
  }
}

class PersistFinalError extends Error {
  readonly rpcError: PluginRpcError;
  constructor(rpcError: PluginRpcError) {
    super(rpcError.message);
    this.rpcError = rpcError;
  }
}

function isGatewayRestartingRpcError(err: unknown): err is PluginRpcError {
  return (
    err instanceof PluginRpcError &&
    err.code === PROTOCOL_ERROR_CODES.INTERNAL_ERROR &&
    typeof err.data === 'object' &&
    err.data !== null &&
    !Array.isArray(err.data) &&
    (err.data as Record<string, unknown>).reason === 'gateway_restarting'
  );
}

const OperationGetParamsSchema = z.object({ operationId: z.string() }).passthrough();

export function createOperationsQueryCapability(
  ledger: PluginOperationLedger
): PluginCapabilitySpec {
  return {
    name: OPERATIONS_QUERY_CAPABILITY,
    methods: {
      'operations.get': defineCapabilityMethod({
        paramsSchema: OperationGetParamsSchema,
        handler: ({ operationId }, context) => ledger.get(context.pluginId, operationId),
      }),
    },
  };
}

export function registerOperationsQueryCapability(
  registry: PluginCapabilityRegistry,
  ledger: PluginOperationLedger
): void {
  registry.register(createOperationsQueryCapability(ledger));
}
