import net from 'node:net';
import type { Duplex } from 'node:stream';
import type { RequestOptions } from './plugin.js';

export const HOSTS_FORWARD_CAPABILITY = 'hosts.forward' as const;
export const HOSTS_OPEN_METHOD = 'hosts.open' as const;

const DEFAULT_HANDSHAKE_TIMEOUT_MS = 10_000;
const MAX_HANDSHAKE_LINE_BYTES = 16 * 1024;

export interface HostsOpenParams {
  readonly setting: string;
  readonly item: string;
}

export interface HostsOpenResult {
  readonly channel: string;
}

export interface DataChannelDialOptions {
  readonly signal?: AbortSignal;
  readonly handshakeTimeoutMs?: number;
}

export interface HostForwardClient {
  readonly dataSocket?: string;
  request<TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
    options?: RequestOptions
  ): Promise<TResult>;
}

export class DataChannelError extends Error {
  readonly code: string;

  constructor(code: string, message?: string) {
    super(message ?? `data channel error: ${code}`);
    this.name = 'DataChannelError';
    this.code = code;
  }
}

/**
 * Connects to a gateway plugin `dataSocket`, performs the single-line JSON channel handshake,
 * and resolves with a raw bidirectional Duplex stream once acknowledged.
 */
export function dialDataChannel(
  socketPath: string,
  channel: string,
  options: DataChannelDialOptions = {}
): Promise<Duplex> {
  if (!socketPath || socketPath.trim().length === 0) {
    return Promise.reject(new DataChannelError('data_socket_unavailable', 'dataSocket is not available'));
  }
  if (!channel || channel.trim().length === 0) {
    return Promise.reject(new DataChannelError('invalid_channel', 'channel token must not be empty'));
  }
  if (options.signal?.aborted) {
    return Promise.reject(
      options.signal.reason instanceof Error
        ? options.signal.reason
        : new DataChannelError('aborted', 'data channel dial aborted')
    );
  }

  const timeoutMs = options.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;

  return new Promise<Duplex>((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let settled = false;
    let buf: Buffer = Buffer.alloc(0);

    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off('connect', onConnect);
      socket.off('readable', onReadable);
      socket.off('error', onError);
      socket.off('close', onClose);
      options.signal?.removeEventListener('abort', onAbort);
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(err);
    };

    const onAbort = (): void => {
      const reason = options.signal?.reason;
      fail(reason instanceof Error ? reason : new DataChannelError('aborted', 'data channel dial aborted'));
    };

    const timer = setTimeout(() => {
      fail(new DataChannelError('handshake_timeout', 'data channel handshake timed out'));
    }, timeoutMs);
    timer.unref?.();

    const onConnect = (): void => {
      socket.write(`${JSON.stringify({ channel })}\n`);
    };

    const onError = (err: Error): void => {
      fail(err);
    };

    const onClose = (): void => {
      fail(new DataChannelError('closed_before_ack', 'data channel closed before handshake ack'));
    };

    const onReadable = (): void => {
      while (!settled) {
        const chunk = socket.read() as Buffer | null;
        if (chunk === null) return;
        buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
        const nl = buf.indexOf(0x0a);
        if (nl < 0) {
          if (buf.length > MAX_HANDSHAKE_LINE_BYTES) {
            fail(new DataChannelError('handshake_too_large', 'data channel handshake ack exceeded limit'));
            return;
          }
          continue;
        }
        const line = buf.subarray(0, nl).toString('utf8').trim();
        const remainder = buf.subarray(nl + 1);

        let ack: { ok?: unknown; error?: unknown };
        try {
          ack = JSON.parse(line) as { ok?: unknown; error?: unknown };
        } catch {
          fail(new DataChannelError('invalid_handshake_ack', 'invalid JSON in data channel handshake ack'));
          return;
        }
        if (ack.ok !== true) {
          const code = typeof ack.error === 'string' && ack.error.length > 0 ? ack.error : 'handshake_rejected';
          fail(new DataChannelError(code, `data channel handshake rejected: ${code}`));
          return;
        }

        settled = true;
        cleanup();
        if (remainder.length > 0) {
          socket.unshift(remainder);
        }
        resolve(socket);
        return;
      }
    };

    options.signal?.addEventListener('abort', onAbort, { once: true });
    socket.once('connect', onConnect);
    socket.on('readable', onReadable);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

/**
 * Calls `hosts.open` for an operator-configured list setting item and dials the returned
 * single-use channel on the plugin's `dataSocket`, returning a raw bidirectional Duplex stream.
 */
export async function openHostForward(
  client: HostForwardClient,
  params: HostsOpenParams,
  options: RequestOptions & DataChannelDialOptions = {}
): Promise<Duplex> {
  const socketPath = client.dataSocket;
  if (!socketPath) {
    throw new DataChannelError('data_socket_unavailable', 'dataSocket is not available');
  }
  const result = await client.request<HostsOpenResult>(
    HOSTS_OPEN_METHOD,
    { setting: params.setting, item: params.item },
    options
  );
  if (!result || typeof result.channel !== 'string' || result.channel.length === 0) {
    throw new DataChannelError('invalid_channel', 'gateway returned an empty channel token');
  }
  return dialDataChannel(socketPath, result.channel, options);
}
