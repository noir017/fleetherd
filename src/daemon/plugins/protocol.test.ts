import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  CAPABILITY_RE,
  CancelParamsSchema,
  GATEWAY_PLUGIN_API_VERSION,
  InitializeParamsSchema,
  InitializeResultSchema,
  InitializedParamsSchema,
  MAX_FRAME_BYTES,
  METHOD_NAME_RE,
  PLUGIN_ID_RE,
  PROTOCOL_ERROR_CODES,
  PROTOCOL_ERROR_SPECS,
  PROTOCOL_METHODS,
  PROTOCOL_TIMEOUTS_MS,
  PingParamsSchema,
  REQUEST_ID_BOUNDS,
  RequestIdSchema,
  ShutdownParamsSchema,
  parseProtocolMessage,
  type JsonRpcMessage,
  type RequestId,
} from './protocol.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../..');
const FIXTURE_DIR = path.join(REPO_ROOT, 'protocol/gateway-plugins/v1');
const CASES_DIR = path.join(FIXTURE_DIR, 'cases');

interface ConstantsFixture {
  apiVersion: number;
  framing: {
    format: string;
    encoding: string;
    delimiter: string;
    maxFrameBytes: number;
  };
  requestId: {
    maxStringBytes: number;
    minInt: number;
    maxInt: number;
  };
  timeoutsMs: {
    handshake: number;
    defaultRequest: number;
    shutdown: number;
    exitGrace: number;
  };
  patterns: {
    pluginId: string;
    capability: string;
    method: string;
  };
  methods: Record<string, string>;
  errorCodes: Record<string, { code: number; retryable: string }>;
}

type Direction = 'gateway->plugin' | 'plugin->gateway';

type FixtureStep =
  | { action: 'receive_line'; direction: Direction; raw: string }
  | { action: 'receive_chunk'; direction: Direction; raw: string }
  | {
      action: 'receive_generated_frame';
      direction: Direction;
      generator: { type: 'repeat_payload'; id: RequestId; method: string; targetBytes: number };
    }
  | {
      action: 'send_request';
      direction: Direction;
      id: RequestId;
      method: string;
      params?: Record<string, unknown>;
      timeoutMs?: number;
    }
  | { action: 'send_cancel'; direction: Direction; id: RequestId; reason?: string }
  | { action: 'complete_handler'; id: RequestId; result: unknown }
  | { action: 'advance_clock'; ms: number }
  | { action: 'eof'; direction: Direction };

interface ExpectedOutcome {
  id: RequestId;
  status: 'resolved' | 'rejected';
  result?: unknown;
  errorCode?: number;
}

interface FixtureCase {
  id: string;
  description: string;
  role: 'gateway' | 'plugin';
  initialized: boolean;
  expectedPluginId: string;
  pluginVersion?: string;
  availableCapabilities?: string[];
  pluginCapabilities?: { required: string[]; optional: string[] };
  steps: FixtureStep[];
  expect: {
    connection: 'open' | 'closed';
    sentFrames: Record<string, unknown>[];
    outcomes?: ExpectedOutcome[];
    handshakeErrorCode?: number;
    grantedCapabilities?: string[];
  };
}

interface PendingOutgoing {
  id: RequestId;
  method: string;
  deadlineMs: number;
}

/**
 * Minimal test-only protocol state machine used solely to execute the shared v1 fixtures.
 * Production stream I/O, correlation, and handshake live in A04-A06.
 */
class ReferenceEndpoint {
  connection: 'open' | 'closed' = 'open';
  initialized: boolean;
  nowMs = 0;
  readonly sentFrames: Record<string, unknown>[] = [];
  readonly outcomes: ExpectedOutcome[] = [];
  handshakeErrorCode: number | undefined;
  grantedCapabilities: string[] | undefined;

  private readonly pendingOutgoing = new Map<string, PendingOutgoing>();
  private readonly pendingIncoming = new Map<string, RequestId>();
  private readonly availableCapabilities: ReadonlySet<string>;
  private readonly pluginVersion: string;
  private readonly pluginCapabilities: { required: string[]; optional: string[] };
  private readonly expectedPluginId: string;
  private readonly role: 'gateway' | 'plugin';
  private initializeAnswered: boolean;
  private partialChunk = Buffer.alloc(0);

  constructor(cfg: FixtureCase) {
    this.role = cfg.role;
    this.initialized = cfg.initialized;
    this.initializeAnswered = cfg.initialized;
    this.expectedPluginId = cfg.expectedPluginId;
    this.pluginVersion = cfg.pluginVersion ?? '0.1.0';
    this.availableCapabilities = new Set(cfg.availableCapabilities ?? []);
    this.pluginCapabilities = cfg.pluginCapabilities ?? { required: [], optional: [] };
  }

  private idKey(id: RequestId): string {
    return `${typeof id}:${String(id)}`;
  }

  private emit(frame: JsonRpcMessage | Record<string, unknown>): void {
    this.sentFrames.push(frame as Record<string, unknown>);
  }

  private close(): void {
    if (this.connection === 'closed') return;
    this.connection = 'closed';
    for (const pending of this.pendingOutgoing.values()) {
      this.outcomes.push({
        id: pending.id,
        status: 'rejected',
        errorCode: PROTOCOL_ERROR_CODES.CONNECTION_CLOSED,
      });
    }
    this.pendingOutgoing.clear();
    this.pendingIncoming.clear();
    this.partialChunk = Buffer.alloc(0);
  }

  sendRequest(id: RequestId, method: string, params?: Record<string, unknown>, timeoutMs?: number): void {
    if (this.connection === 'closed') return;
    const effectiveTimeout =
      timeoutMs ??
      (method === PROTOCOL_METHODS.initialize
        ? PROTOCOL_TIMEOUTS_MS.handshake
        : method === PROTOCOL_METHODS.shutdown
          ? PROTOCOL_TIMEOUTS_MS.shutdown
          : PROTOCOL_TIMEOUTS_MS.defaultRequest);
    this.pendingOutgoing.set(this.idKey(id), {
      id,
      method,
      deadlineMs: this.nowMs + effectiveTimeout,
    });
    const frame: Record<string, unknown> = { jsonrpc: '2.0', id, method };
    if (params !== undefined) frame.params = params;
    this.emit(frame);
  }

  sendCancel(id: RequestId, reason?: string): void {
    if (this.connection === 'closed') return;
    const key = this.idKey(id);
    if (this.pendingOutgoing.delete(key)) {
      this.outcomes.push({ id, status: 'rejected', errorCode: PROTOCOL_ERROR_CODES.REQUEST_CANCELLED });
    }
    const params: Record<string, unknown> = { id };
    if (reason !== undefined) params.reason = reason;
    this.emit({ jsonrpc: '2.0', method: PROTOCOL_METHODS.cancel, params });
  }

  advanceClock(ms: number): void {
    this.nowMs += ms;
    if (this.connection === 'closed') return;
    for (const [key, pending] of [...this.pendingOutgoing.entries()]) {
      if (this.nowMs < pending.deadlineMs) continue;
      this.pendingOutgoing.delete(key);
      this.outcomes.push({
        id: pending.id,
        status: 'rejected',
        errorCode: PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT,
      });
      if (pending.method === PROTOCOL_METHODS.initialize) {
        this.handshakeErrorCode = PROTOCOL_ERROR_CODES.REQUEST_TIMEOUT;
        this.close();
        return;
      }
      if (pending.method === PROTOCOL_METHODS.shutdown) {
        this.emit({ jsonrpc: '2.0', method: PROTOCOL_METHODS.exit, params: {} });
        this.close();
        return;
      }
      this.emit({
        jsonrpc: '2.0',
        method: PROTOCOL_METHODS.cancel,
        params: { id: pending.id, reason: 'timeout' },
      });
    }
  }

  receiveChunk(raw: string): void {
    if (this.connection === 'closed') return;
    this.partialChunk = Buffer.concat([this.partialChunk, Buffer.from(raw, 'utf8')]);
    if (this.partialChunk.byteLength > MAX_FRAME_BYTES) {
      this.close();
    }
  }

  receiveLine(raw: string): void {
    if (this.connection === 'closed') return;
    const combined = Buffer.concat([this.partialChunk, Buffer.from(raw, 'utf8')]);
    this.partialChunk = Buffer.alloc(0);

    const trimmedCr =
      combined.byteLength > 0 && combined[combined.byteLength - 1] === 0x0d
        ? combined.subarray(0, combined.byteLength - 1)
        : combined;

    if (trimmedCr.byteLength > MAX_FRAME_BYTES) {
      this.close();
      return;
    }

    const line = trimmedCr.toString('utf8');
    if (line.trim().length === 0) return;

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(line);
    } catch {
      this.emit({
        jsonrpc: '2.0',
        id: null,
        error: { code: PROTOCOL_ERROR_CODES.PARSE_ERROR, message: 'Parse error' },
      });
      this.close();
      return;
    }

    const msg = parseProtocolMessage(parsedJson);
    if (msg.kind === 'invalid') {
      this.emit({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: PROTOCOL_ERROR_CODES.INVALID_REQUEST, message: msg.reason },
      });
      return;
    }
    if (msg.kind === 'request') {
      this.handleRequest(msg.message.id, msg.message.method, msg.message.params);
      return;
    }
    if (msg.kind === 'notification') {
      this.handleNotification(msg.message.method, msg.message.params);
      return;
    }
    if (msg.kind === 'success') {
      this.handleSuccessResponse(msg.message.id, msg.message.result);
      return;
    }
    this.handleErrorResponse(msg.message.id, msg.message.error.code);
  }

  eof(): void {
    this.close();
  }

  completeHandler(id: RequestId, result: unknown): void {
    if (this.connection === 'closed') return;
    const key = this.idKey(id);
    if (!this.pendingIncoming.delete(key)) return;
    this.emit({ jsonrpc: '2.0', id, result });
  }

  private handleRequest(id: RequestId, method: string, params?: Record<string, unknown>): void {
    const key = this.idKey(id);
    if (this.pendingIncoming.has(key)) {
      this.emit({
        jsonrpc: '2.0',
        id,
        error: { code: PROTOCOL_ERROR_CODES.INVALID_REQUEST, message: 'duplicate in-flight request id' },
      });
      return;
    }

    if (!this.initialized && !(this.role === 'plugin' && method === PROTOCOL_METHODS.initialize)) {
      this.emit({
        jsonrpc: '2.0',
        id,
        error: { code: PROTOCOL_ERROR_CODES.NOT_INITIALIZED, message: 'handshake not complete' },
      });
      return;
    }

    if (method === PROTOCOL_METHODS.initialize && this.role === 'plugin') {
      this.handlePluginInitialize(id, params);
      return;
    }

    if (method === PROTOCOL_METHODS.ping) {
      const parsed = PingParamsSchema.safeParse(params ?? {});
      if (!parsed.success) {
        this.emit({
          jsonrpc: '2.0',
          id,
          error: { code: PROTOCOL_ERROR_CODES.INVALID_PARAMS, message: 'invalid ping params' },
        });
        return;
      }
      if (parsed.data.defer === true) {
        this.pendingIncoming.set(key, id);
        return;
      }
      const result: Record<string, unknown> = { ok: true };
      if (parsed.data.payload !== undefined) result.echo = parsed.data.payload;
      this.emit({ jsonrpc: '2.0', id, result });
      return;
    }

    if (method === PROTOCOL_METHODS.shutdown && this.role === 'plugin') {
      const parsed = ShutdownParamsSchema.safeParse(params ?? {});
      if (!parsed.success) {
        this.emit({
          jsonrpc: '2.0',
          id,
          error: { code: PROTOCOL_ERROR_CODES.INVALID_PARAMS, message: 'invalid shutdown params' },
        });
        return;
      }
      this.emit({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    this.emit({
      jsonrpc: '2.0',
      id,
      error: { code: PROTOCOL_ERROR_CODES.METHOD_NOT_FOUND, message: `unknown method: ${method}` },
    });
  }

  private handleNotification(method: string, params?: Record<string, unknown>): void {
    if (method === PROTOCOL_METHODS.cancel) {
      const parsed = CancelParamsSchema.safeParse(params ?? {});
      if (!parsed.success) return;
      const key = this.idKey(parsed.data.id);
      if (this.pendingIncoming.delete(key)) {
        this.emit({
          jsonrpc: '2.0',
          id: parsed.data.id,
          error: { code: PROTOCOL_ERROR_CODES.REQUEST_CANCELLED, message: 'Request cancelled' },
        });
      }
      return;
    }

    if (method === PROTOCOL_METHODS.initialized && this.role === 'plugin') {
      if (!this.initialized && this.initializeAnswered) {
        const parsed = InitializedParamsSchema.safeParse(params ?? {});
        if (parsed.success) {
          this.initialized = true;
          this.grantedCapabilities = [...parsed.data.grantedCapabilities].sort();
        }
      }
      return;
    }

    if (method === PROTOCOL_METHODS.exit && this.role === 'plugin') {
      this.close();
      return;
    }
    // Unknown notifications are silently ignored.
  }

  private handlePluginInitialize(id: RequestId, params?: Record<string, unknown>): void {
    if (this.initialized || this.initializeAnswered) {
      this.emit({
        jsonrpc: '2.0',
        id,
        error: { code: PROTOCOL_ERROR_CODES.INVALID_REQUEST, message: 'duplicate initialize' },
      });
      return;
    }
    const parsed = InitializeParamsSchema.safeParse(params ?? {});
    if (!parsed.success) {
      this.emit({
        jsonrpc: '2.0',
        id,
        error: { code: PROTOCOL_ERROR_CODES.INVALID_PARAMS, message: 'invalid initialize params' },
      });
      return;
    }
    if (parsed.data.apiVersion !== GATEWAY_PLUGIN_API_VERSION) {
      this.emit({
        jsonrpc: '2.0',
        id,
        error: { code: PROTOCOL_ERROR_CODES.UNSUPPORTED_API_VERSION, message: 'unsupported apiVersion' },
      });
      this.close();
      return;
    }
    this.initializeAnswered = true;
    this.emit({
      jsonrpc: '2.0',
      id,
      result: {
        apiVersion: GATEWAY_PLUGIN_API_VERSION,
        pluginId: this.expectedPluginId,
        pluginVersion: this.pluginVersion,
        capabilities: {
          required: [...this.pluginCapabilities.required],
          optional: [...this.pluginCapabilities.optional],
        },
      },
    });
  }

  private handleSuccessResponse(id: RequestId, result: unknown): void {
    const key = this.idKey(id);
    const pending = this.pendingOutgoing.get(key);
    if (!pending) return; // Unmatched / duplicate / late response: silently ignored.
    this.pendingOutgoing.delete(key);

    if (pending.method === PROTOCOL_METHODS.initialize && this.role === 'gateway') {
      this.finishGatewayHandshake(id, result);
      return;
    }
    this.outcomes.push({ id, status: 'resolved', result });
  }

  private handleErrorResponse(id: RequestId | null, code: number): void {
    if (id === null) return;
    const key = this.idKey(id);
    const pending = this.pendingOutgoing.get(key);
    if (!pending) return;
    this.pendingOutgoing.delete(key);
    this.outcomes.push({ id, status: 'rejected', errorCode: code });
  }

  private finishGatewayHandshake(id: RequestId, rawResult: unknown): void {
    const parsed = InitializeResultSchema.safeParse(rawResult);
    if (!parsed.success) {
      this.handshakeErrorCode = PROTOCOL_ERROR_CODES.INVALID_PARAMS;
      this.outcomes.push({ id, status: 'rejected', errorCode: PROTOCOL_ERROR_CODES.INVALID_PARAMS });
      this.close();
      return;
    }
    const res = parsed.data;
    if (res.apiVersion !== GATEWAY_PLUGIN_API_VERSION) {
      this.handshakeErrorCode = PROTOCOL_ERROR_CODES.UNSUPPORTED_API_VERSION;
      this.outcomes.push({ id, status: 'rejected', errorCode: PROTOCOL_ERROR_CODES.UNSUPPORTED_API_VERSION });
      this.close();
      return;
    }
    if (res.pluginId !== this.expectedPluginId) {
      this.handshakeErrorCode = PROTOCOL_ERROR_CODES.IDENTITY_MISMATCH;
      this.outcomes.push({ id, status: 'rejected', errorCode: PROTOCOL_ERROR_CODES.IDENTITY_MISMATCH });
      this.close();
      return;
    }
    const missingRequired = res.capabilities.required.filter((cap) => !this.availableCapabilities.has(cap));
    if (missingRequired.length > 0) {
      this.handshakeErrorCode = PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE;
      this.outcomes.push({ id, status: 'rejected', errorCode: PROTOCOL_ERROR_CODES.CAPABILITY_UNAVAILABLE });
      this.close();
      return;
    }
    const granted = [...new Set([...res.capabilities.required, ...res.capabilities.optional])]
      .filter((cap) => this.availableCapabilities.has(cap))
      .sort();
    this.initialized = true;
    this.grantedCapabilities = granted;
    this.outcomes.push({ id, status: 'resolved', result: res });
    this.emit({
      jsonrpc: '2.0',
      method: PROTOCOL_METHODS.initialized,
      params: { grantedCapabilities: granted },
    });
  }
}

function generateRepeatPayloadFrame(id: RequestId, method: string, targetBytes: number): string {
  const base = JSON.stringify({ jsonrpc: '2.0', id, method, params: { payload: '' } });
  const padLen = Math.max(0, targetBytes - Buffer.byteLength(base, 'utf8'));
  return JSON.stringify({ jsonrpc: '2.0', id, method, params: { payload: 'a'.repeat(padLen) } });
}

function assertFrameMatches(actual: Record<string, unknown>, expected: Record<string, unknown>): void {
  for (const [key, expVal] of Object.entries(expected)) {
    if (key === 'error' && typeof expVal === 'object' && expVal !== null) {
      expect(actual.error).toBeTypeOf('object');
      const actualErr = actual.error as Record<string, unknown>;
      for (const [ek, ev] of Object.entries(expVal as Record<string, unknown>)) {
        expect(actualErr[ek]).toEqual(ev);
      }
    } else {
      expect(actual[key]).toEqual(expVal);
    }
  }
}

describe('gateway plugin v1 constants parity', () => {
  it('matches protocol/gateway-plugins/v1/constants.json exactly', () => {
    const raw = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, 'constants.json'), 'utf8')) as ConstantsFixture;

    expect(GATEWAY_PLUGIN_API_VERSION).toBe(raw.apiVersion);
    expect(MAX_FRAME_BYTES).toBe(raw.framing.maxFrameBytes);
    expect(REQUEST_ID_BOUNDS).toEqual(raw.requestId);
    expect(PROTOCOL_TIMEOUTS_MS).toEqual(raw.timeoutsMs);
    expect(PLUGIN_ID_RE.source).toBe(raw.patterns.pluginId);
    expect(CAPABILITY_RE.source).toBe(raw.patterns.capability);
    expect(METHOD_NAME_RE.source).toBe(raw.patterns.method);
    expect(PROTOCOL_METHODS).toEqual(raw.methods);
    expect(PROTOCOL_ERROR_SPECS).toEqual(raw.errorCodes);

    for (const [name, spec] of Object.entries(PROTOCOL_ERROR_SPECS)) {
      expect(PROTOCOL_ERROR_CODES[name as keyof typeof PROTOCOL_ERROR_CODES]).toBe(spec.code);
    }
  });
});

describe('protocol.ts schema validation', () => {
  it('validates RequestId bounds', () => {
    expect(RequestIdSchema.safeParse(0).success).toBe(true);
    expect(RequestIdSchema.safeParse(Number.MAX_SAFE_INTEGER).success).toBe(true);
    expect(RequestIdSchema.safeParse('req-1').success).toBe(true);
    expect(RequestIdSchema.safeParse('a'.repeat(128)).success).toBe(true);

    expect(RequestIdSchema.safeParse(-1).success).toBe(false);
    expect(RequestIdSchema.safeParse(1.5).success).toBe(false);
    expect(RequestIdSchema.safeParse('').success).toBe(false);
    expect(RequestIdSchema.safeParse('a'.repeat(129)).success).toBe(false);
    expect(RequestIdSchema.safeParse(null).success).toBe(false);
  });

  it('rejects unknown top-level envelope keys while ignoring unknown fields inside params', () => {
    expect(
      parseProtocolMessage({ jsonrpc: '2.0', id: 1, method: 'protocol.ping', extraTop: true }).kind
    ).toBe('invalid');
    expect(
      parseProtocolMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'protocol.ping',
        params: { payload: 'hi', futureField: 123 },
      }).kind
    ).toBe('request');
  });

  it('validates initialize params with capability and pluginId regexes', () => {
    expect(
      InitializeParamsSchema.safeParse({
        apiVersion: 1,
        pluginId: 'super-agent',
        gatewayVersion: '4.1.1',
        capabilities: { available: ['events.topics', 'storage'] },
      }).success
    ).toBe(true);

    expect(
      InitializeParamsSchema.safeParse({
        apiVersion: 1,
        pluginId: 'Bad_Id',
        gatewayVersion: '4.1.1',
        capabilities: { available: [] },
      }).success
    ).toBe(false);

    expect(
      InitializeParamsSchema.safeParse({
        apiVersion: 1,
        pluginId: 'super-agent',
        gatewayVersion: '4.1.1',
        capabilities: { available: ['Events.Upper'] },
      }).success
    ).toBe(false);
  });
});

describe('protocol/gateway-plugins/v1 shared fixtures', () => {
  const caseFiles = fs
    .readdirSync(CASES_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort();

  it('contains all expected fixture files', () => {
    expect(caseFiles.length).toBeGreaterThanOrEqual(13);
  });

  for (const file of caseFiles) {
    const fixture = JSON.parse(fs.readFileSync(path.join(CASES_DIR, file), 'utf8')) as FixtureCase;

    it(`${fixture.id}: ${fixture.description}`, () => {
      expect(`${fixture.id}.json`).toBe(file);

      const sut = new ReferenceEndpoint(fixture);

      for (const step of fixture.steps) {
        switch (step.action) {
          case 'receive_line':
            sut.receiveLine(step.raw);
            break;
          case 'receive_chunk':
            sut.receiveChunk(step.raw);
            break;
          case 'receive_generated_frame': {
            const generated = generateRepeatPayloadFrame(
              step.generator.id,
              step.generator.method,
              step.generator.targetBytes
            );
            expect(Buffer.byteLength(generated, 'utf8')).toBe(step.generator.targetBytes);
            sut.receiveLine(generated);
            break;
          }
          case 'send_request':
            sut.sendRequest(step.id, step.method, step.params, step.timeoutMs);
            break;
          case 'send_cancel':
            sut.sendCancel(step.id, step.reason);
            break;
          case 'complete_handler':
            sut.completeHandler(step.id, step.result);
            break;
          case 'advance_clock':
            sut.advanceClock(step.ms);
            break;
          case 'eof':
            sut.eof();
            break;
        }
      }

      expect(sut.connection).toBe(fixture.expect.connection);
      expect(sut.sentFrames).toHaveLength(fixture.expect.sentFrames.length);
      for (let i = 0; i < fixture.expect.sentFrames.length; i++) {
        assertFrameMatches(sut.sentFrames[i]!, fixture.expect.sentFrames[i]!);
      }

      if (fixture.expect.outcomes !== undefined) {
        expect(sut.outcomes).toEqual(fixture.expect.outcomes);
      }
      if (fixture.expect.handshakeErrorCode !== undefined) {
        expect(sut.handshakeErrorCode).toBe(fixture.expect.handshakeErrorCode);
      }
      if (fixture.expect.grantedCapabilities !== undefined) {
        expect(sut.grantedCapabilities).toEqual(fixture.expect.grantedCapabilities);
      }
    });
  }
});
