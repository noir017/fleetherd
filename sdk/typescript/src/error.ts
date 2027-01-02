import { ERROR_CODES } from './constants.js';

/** Structured error.data.reason returned when the gateway refuses a call while draining for a restart. */
export const GATEWAY_RESTARTING_REASON = 'gateway_restarting' as const;

/** JSON-RPC 2.0 / Gateway Plugin v1 protocol error carrying a numeric code, message, and optional data. */
export class ProtocolError extends Error {
  /** Integer JSON-RPC 2.0 or Gateway Plugin v1 error code. */
  readonly code: number;
  /** Optional structured error data attached to the error response. */
  readonly data?: unknown;

  /** Creates a ProtocolError with an integer error code, message, and optional data payload. */
  constructor(code: number, message: string, data?: unknown) {
    if (!Number.isInteger(code)) {
      throw new RangeError('ProtocolError code must be an integer');
    }
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
    if (data !== undefined) {
      this.data = data;
    }
  }
}

/** Returns true when err is a retryable gateway-restarting ProtocolError (-32603 with data.reason === 'gateway_restarting'). */
export function isGatewayRestartingError(err: unknown): boolean {
  if (!(err instanceof ProtocolError) || err.code !== ERROR_CODES.INTERNAL_ERROR) {
    return false;
  }
  if (typeof err.data !== 'object' || err.data === null || Array.isArray(err.data)) {
    return false;
  }
  return (err.data as Record<string, unknown>).reason === GATEWAY_RESTARTING_REASON;
}
