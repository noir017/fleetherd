export type WebviewBridgeErrorCode =
  | 'connect_timeout'
  | 'closed'
  | 'aborted'
  | 'timeout'
  | 'protocol'
  | (string & {});

export interface WebviewBridgeErrorOptions {
  readonly status?: number;
  readonly rpcCode?: number;
  readonly data?: unknown;
}

export class WebviewBridgeError extends Error {
  readonly code: WebviewBridgeErrorCode;
  readonly status?: number;
  readonly rpcCode?: number;
  readonly data?: unknown;

  constructor(code: WebviewBridgeErrorCode, message: string, options: WebviewBridgeErrorOptions = {}) {
    super(message);
    this.name = 'WebviewBridgeError';
    this.code = code;
    if (options.status !== undefined) this.status = options.status;
    if (options.rpcCode !== undefined) this.rpcCode = options.rpcCode;
    if (options.data !== undefined) this.data = options.data;
  }
}
