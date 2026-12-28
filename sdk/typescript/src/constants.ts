/** Major API version of the Fleetherd Gateway Plugin v1 wire protocol. */
export const API_VERSION = 1 as const;

/** NDJSON wire framing parameters shared across v1 implementations. */
export const FRAMING = {
  format: 'ndjson',
  encoding: 'utf-8',
  delimiter: '\n',
  maxFrameBytes: 1 << 20,
} as const;

/** Maximum UTF-8 byte length of a single frame excluding the trailing LF and optional CR. */
export const MAX_FRAME_BYTES = FRAMING.maxFrameBytes;

/** Default upper bound in bytes for buffered outgoing data before treating a stalled peer as disconnected. */
export const DEFAULT_MAX_WRITE_BUFFER_BYTES = 4 * 1024 * 1024;

/** Bounds for valid JSON-RPC request identifiers. */
export const REQUEST_ID_BOUNDS = {
  maxStringBytes: 128,
  minInt: 0,
  maxInt: 9_007_199_254_740_991,
} as const;

/** Protocol timeout defaults in milliseconds. */
export const TIMEOUTS_MS = {
  handshake: 10_000,
  defaultRequest: 30_000,
  shutdown: 5_000,
  exitGrace: 2_000,
} as const;

/** Regular expression source patterns for protocol identifiers. */
export const PATTERNS = {
  pluginId: '^[a-z][a-z0-9-]{1,40}$',
  capability: '^[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*)*$',
  method: '^[a-z][a-z0-9-]*(\\.[a-z][a-z0-9-]*)+$',
} as const;

/** Compiled regular expression matching a valid gateway plugin identifier. */
export const PLUGIN_ID_RE = new RegExp(PATTERNS.pluginId);

/** Compiled regular expression matching a valid lowercase dot-separated capability name. */
export const CAPABILITY_RE = new RegExp(PATTERNS.capability);

/** Compiled regular expression matching a valid lowercase dot-separated RPC method or notification name. */
export const METHOD_NAME_RE = new RegExp(PATTERNS.method);

/** Built-in v1 wire-control method and notification names. */
export const METHODS = {
  initialize: 'protocol.initialize',
  initialized: 'protocol.initialized',
  ping: 'protocol.ping',
  cancel: 'protocol.cancel',
  shutdown: 'protocol.shutdown',
  exit: 'protocol.exit',
} as const;

/** Retryability policy for a protocol error code. */
export type ErrorRetryability = 'no' | 'yes' | 'idempotent_only' | 'reconcile_first';

/** Specification pairing a protocol error code with its retryability policy. */
export interface ErrorSpec {
  readonly code: number;
  readonly retryable: ErrorRetryability;
}

/** Canonical table of all 15 JSON-RPC 2.0 and Gateway Plugin v1 error specifications. */
export const ERROR_SPECS = {
  PARSE_ERROR: { code: -32700, retryable: 'no' },
  INVALID_REQUEST: { code: -32600, retryable: 'no' },
  METHOD_NOT_FOUND: { code: -32601, retryable: 'no' },
  INVALID_PARAMS: { code: -32602, retryable: 'no' },
  INTERNAL_ERROR: { code: -32603, retryable: 'idempotent_only' },
  REQUEST_CANCELLED: { code: -32800, retryable: 'no' },
  NOT_INITIALIZED: { code: -32001, retryable: 'yes' },
  REQUEST_TIMEOUT: { code: -32002, retryable: 'idempotent_only' },
  OUTCOME_UNKNOWN: { code: -32003, retryable: 'reconcile_first' },
  CONNECTION_CLOSED: { code: -32004, retryable: 'reconcile_first' },
  CAPABILITY_UNAVAILABLE: { code: -32005, retryable: 'no' },
  UNSUPPORTED_API_VERSION: { code: -32006, retryable: 'no' },
  IDENTITY_MISMATCH: { code: -32007, retryable: 'no' },
  PERMISSION_DENIED: { code: -32008, retryable: 'no' },
  RATE_LIMITED: { code: -32009, retryable: 'yes' },
} as const satisfies Record<string, ErrorSpec>;

/** Canonical union of all v1 protocol error names. */
export type ErrorName = keyof typeof ERROR_SPECS;

/** Numeric error codes keyed by canonical error name. */
export const ERROR_CODES = {
  PARSE_ERROR: ERROR_SPECS.PARSE_ERROR.code,
  INVALID_REQUEST: ERROR_SPECS.INVALID_REQUEST.code,
  METHOD_NOT_FOUND: ERROR_SPECS.METHOD_NOT_FOUND.code,
  INVALID_PARAMS: ERROR_SPECS.INVALID_PARAMS.code,
  INTERNAL_ERROR: ERROR_SPECS.INTERNAL_ERROR.code,
  REQUEST_CANCELLED: ERROR_SPECS.REQUEST_CANCELLED.code,
  NOT_INITIALIZED: ERROR_SPECS.NOT_INITIALIZED.code,
  REQUEST_TIMEOUT: ERROR_SPECS.REQUEST_TIMEOUT.code,
  OUTCOME_UNKNOWN: ERROR_SPECS.OUTCOME_UNKNOWN.code,
  CONNECTION_CLOSED: ERROR_SPECS.CONNECTION_CLOSED.code,
  CAPABILITY_UNAVAILABLE: ERROR_SPECS.CAPABILITY_UNAVAILABLE.code,
  UNSUPPORTED_API_VERSION: ERROR_SPECS.UNSUPPORTED_API_VERSION.code,
  IDENTITY_MISMATCH: ERROR_SPECS.IDENTITY_MISMATCH.code,
  PERMISSION_DENIED: ERROR_SPECS.PERMISSION_DENIED.code,
  RATE_LIMITED: ERROR_SPECS.RATE_LIMITED.code,
} as const;

/** Numeric union of all v1 protocol error codes. */
export type ErrorCode = (typeof ERROR_CODES)[ErrorName];
