import { MAX_FRAME_BYTES, METHOD_NAME_RE, REQUEST_ID_BOUNDS } from './constants.js';

/** Valid JSON-RPC 2.0 request identifier (non-empty UTF-8 string <= 128 bytes or safe non-negative integer). */
export type RequestId = string | number;

/** JSON-RPC 2.0 error object carried inside an error response, allowing unknown fields for forward compatibility. */
export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
  readonly [key: string]: unknown;
}

/** Validated JSON-RPC 2.0 request message expecting a response. */
export interface JsonRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id: RequestId;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

/** Validated JSON-RPC 2.0 notification message without an id. */
export interface JsonRpcNotification {
  readonly jsonrpc: '2.0';
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

/** Validated JSON-RPC 2.0 success response carrying a defined result value. */
export interface JsonRpcSuccessResponse {
  readonly jsonrpc: '2.0';
  readonly id: RequestId;
  readonly result: unknown;
}

/** Validated JSON-RPC 2.0 error response (id may be null for -32700 and -32600 errors). */
export interface JsonRpcErrorResponse {
  readonly jsonrpc: '2.0';
  readonly id: RequestId | null;
  readonly error: JsonRpcErrorObject;
}

/** Union of JSON-RPC 2.0 response messages. */
export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

/** Union of all valid JSON-RPC 2.0 wire messages. */
export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

/** Classified valid JSON-RPC 2.0 message delivered by the framing layer to upper layers. */
export type ClassifiedMessage =
  | { readonly kind: 'request'; readonly message: JsonRpcRequest }
  | { readonly kind: 'notification'; readonly message: JsonRpcNotification }
  | { readonly kind: 'success'; readonly message: JsonRpcSuccessResponse }
  | { readonly kind: 'error'; readonly message: JsonRpcErrorResponse };

/** Result of validating an already-parsed JSON value against the v1 JSON-RPC 2.0 envelope. */
export type ParsedProtocolMessage =
  | ClassifiedMessage
  | { readonly kind: 'invalid'; readonly id: RequestId | null; readonly reason: string };

/** Failure reason when validating or serializing an outgoing wire frame. */
export type EncodeFailureReason = 'invalid_message' | 'encode_error' | 'frame_too_large';

/** Outcome of encoding a JSON-RPC message into a single LF-terminated UTF-8 NDJSON frame. */
export type EncodeFrameResult =
  | { readonly ok: true; readonly buffer: Buffer; readonly payloadBytes: number }
  | { readonly ok: false; readonly reason: EncodeFailureReason; readonly message: string; readonly error?: Error };

const REQUEST_KEYS = new Set(['jsonrpc', 'id', 'method', 'params']);
const NOTIFICATION_KEYS = new Set(['jsonrpc', 'method', 'params']);
const SUCCESS_KEYS = new Set(['jsonrpc', 'id', 'result']);
const ERROR_KEYS = new Set(['jsonrpc', 'id', 'error']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function findUnknownKey(record: Record<string, unknown>, allowed: ReadonlySet<string>): string | null {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      return key;
    }
  }
  return null;
}

function isValidErrorObject(value: unknown): value is JsonRpcErrorObject {
  if (!isPlainRecord(value)) {
    return false;
  }
  return typeof value.code === 'number' && Number.isInteger(value.code) && typeof value.message === 'string';
}

/** Reports whether a value is a valid v1 request ID (non-empty <= 128 UTF-8 byte string or safe integer >= 0). */
export function isValidRequestId(value: unknown): value is RequestId {
  if (typeof value === 'string') {
    return value.length >= 1 && Buffer.byteLength(value, 'utf8') <= REQUEST_ID_BOUNDS.maxStringBytes;
  }
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= REQUEST_ID_BOUNDS.minInt && value <= REQUEST_ID_BOUNDS.maxInt;
  }
  return false;
}

/** Reports whether a value is a valid lowercase dot-separated RPC method or notification name. */
export function isValidMethodName(value: unknown): value is string {
  return typeof value === 'string' && METHOD_NAME_RE.test(value);
}

function parseMethodMessage(record: Record<string, unknown>, echoId: RequestId | null): ParsedProtocolMessage {
  if (Object.hasOwn(record, 'result') || Object.hasOwn(record, 'error')) {
    return { kind: 'invalid', id: echoId, reason: 'message cannot have both method and result/error' };
  }

  const hasId = Object.hasOwn(record, 'id');
  const unknownKey = findUnknownKey(record, hasId ? REQUEST_KEYS : NOTIFICATION_KEYS);
  if (unknownKey !== null) {
    return { kind: 'invalid', id: hasId ? echoId : null, reason: `unrecognized top-level key "${unknownKey}"` };
  }

  if (hasId && !isValidRequestId(record.id)) {
    return { kind: 'invalid', id: echoId, reason: 'invalid request id' };
  }
  if (!isValidMethodName(record.method)) {
    return {
      kind: 'invalid',
      id: hasId ? echoId : null,
      reason: 'method must be lowercase dot-separated <namespace>.<action>',
    };
  }
  if (Object.hasOwn(record, 'params') && !isPlainRecord(record.params)) {
    return { kind: 'invalid', id: hasId ? echoId : null, reason: 'params must be a JSON object' };
  }

  const params = Object.hasOwn(record, 'params') ? (record.params as Record<string, unknown>) : undefined;
  if (hasId) {
    const message: JsonRpcRequest = params === undefined
      ? { jsonrpc: '2.0', id: record.id as RequestId, method: record.method }
      : { jsonrpc: '2.0', id: record.id as RequestId, method: record.method, params };
    return { kind: 'request', message };
  }
  const message: JsonRpcNotification = params === undefined
    ? { jsonrpc: '2.0', method: record.method }
    : { jsonrpc: '2.0', method: record.method, params };
  return { kind: 'notification', message };
}

function parseResponseMessage(record: Record<string, unknown>, echoId: RequestId | null): ParsedProtocolMessage {
  const hasResult = Object.hasOwn(record, 'result');
  const hasError = Object.hasOwn(record, 'error');
  if (hasResult && hasError) {
    return { kind: 'invalid', id: echoId, reason: 'response cannot have both result and error' };
  }
  if (hasResult) {
    const unknownKey = findUnknownKey(record, SUCCESS_KEYS);
    if (unknownKey !== null) {
      return { kind: 'invalid', id: echoId, reason: `unrecognized top-level key "${unknownKey}"` };
    }
    if (!Object.hasOwn(record, 'id') || !isValidRequestId(record.id)) {
      return { kind: 'invalid', id: echoId, reason: 'success response requires a valid request id' };
    }
    if (record.result === undefined) {
      return { kind: 'invalid', id: echoId, reason: 'result must be present' };
    }
    return {
      kind: 'success',
      message: { jsonrpc: '2.0', id: record.id, result: record.result },
    };
  }
  if (hasError) {
    const unknownKey = findUnknownKey(record, ERROR_KEYS);
    if (unknownKey !== null) {
      return { kind: 'invalid', id: echoId, reason: `unrecognized top-level key "${unknownKey}"` };
    }
    if (!Object.hasOwn(record, 'id') || (record.id !== null && !isValidRequestId(record.id))) {
      return { kind: 'invalid', id: echoId, reason: 'error response requires a valid request id or null' };
    }
    if (!isValidErrorObject(record.error)) {
      return { kind: 'invalid', id: echoId, reason: 'error must be an object with integer code and string message' };
    }
    return {
      kind: 'error',
      message: { jsonrpc: '2.0', id: record.id, error: record.error },
    };
  }
  return { kind: 'invalid', id: echoId, reason: 'message must contain method, result, or error' };
}

/** Classifies and validates an already-parsed JSON value against the v1 JSON-RPC 2.0 envelope without performing I/O. */
export function parseProtocolMessage(raw: unknown): ParsedProtocolMessage {
  if (Array.isArray(raw)) {
    return { kind: 'invalid', id: null, reason: 'batch requests are not supported' };
  }
  if (!isPlainRecord(raw)) {
    return { kind: 'invalid', id: null, reason: 'message must be a JSON object' };
  }

  const echoId: RequestId | null = isValidRequestId(raw.id) ? raw.id : null;
  if (raw.jsonrpc !== '2.0') {
    return { kind: 'invalid', id: echoId, reason: 'jsonrpc must be "2.0"' };
  }

  return Object.hasOwn(raw, 'method')
    ? parseMethodMessage(raw, echoId)
    : parseResponseMessage(raw, echoId);
}

function normalizeOutgoingMessage(message: JsonRpcMessage): Record<string, unknown> | null {
  if (!isPlainRecord(message)) {
    return null;
  }
  const normalized: Record<string, unknown> = {};
  for (const key of Object.keys(message)) {
    const value = message[key];
    // Preserve explicit undefined on `result` so validation rejects it rather than silently dropping it.
    if (value === undefined && key === 'params') {
      continue;
    }
    normalized[key] = value;
  }
  return normalized;
}

/** Validates and encodes a JSON-RPC 2.0 message into a single LF-terminated UTF-8 NDJSON frame buffer. */
export function encodeFrame(message: JsonRpcMessage, maxFrameBytes: number = MAX_FRAME_BYTES): EncodeFrameResult {
  const normalized = normalizeOutgoingMessage(message);
  if (normalized === null) {
    return { ok: false, reason: 'invalid_message', message: 'message must be a JSON object' };
  }

  const parsed = parseProtocolMessage(normalized);
  if (parsed.kind === 'invalid') {
    return { ok: false, reason: 'invalid_message', message: parsed.reason };
  }

  let json: string;
  try {
    const serialized = JSON.stringify(normalized);
    if (typeof serialized !== 'string') {
      return { ok: false, reason: 'encode_error', message: 'JSON.stringify did not return a string' };
    }
    json = serialized;
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    return { ok: false, reason: 'encode_error', message: error.message, error };
  }

  const payloadBytes = Buffer.byteLength(json, 'utf8');
  if (payloadBytes > maxFrameBytes) {
    return {
      ok: false,
      reason: 'frame_too_large',
      message: `encoded frame is ${payloadBytes} bytes, exceeding limit of ${maxFrameBytes} bytes`,
    };
  }

  // Re-validate the serialized JSON so values like functions, Symbols, Date, or custom toJSON()
  // cannot silently drop required fields or turn params into a non-object on the wire.
  let reparsed: unknown;
  try {
    reparsed = JSON.parse(json);
  } catch (err) {
    const error = err instanceof Error ? err : new Error(String(err));
    return { ok: false, reason: 'encode_error', message: error.message, error };
  }
  const reparsedMsg = parseProtocolMessage(reparsed);
  if (reparsedMsg.kind === 'invalid') {
    return { ok: false, reason: 'encode_error', message: reparsedMsg.reason };
  }
  if (reparsedMsg.kind !== parsed.kind) {
    return { ok: false, reason: 'encode_error', message: 'serialized message changed protocol kind' };
  }
  if (Object.hasOwn(normalized, 'params') && !Object.hasOwn(reparsed as Record<string, unknown>, 'params')) {
    return { ok: false, reason: 'encode_error', message: 'params serialized to undefined' };
  }

  const buffer = Buffer.allocUnsafe(payloadBytes + 1);
  buffer.write(json, 0, payloadBytes, 'utf8');
  buffer[payloadBytes] = 0x0a;
  return { ok: true, buffer, payloadBytes };
}
