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
