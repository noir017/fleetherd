import crypto from 'node:crypto';
import type { Socket } from 'node:net';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const WS_KEY_RE = /^[A-Za-z0-9+/]{22}==$/;

export const WS_OP_CONTINUATION = 0x0;
export const WS_OP_TEXT = 0x1;
export const WS_OP_BINARY = 0x2;
export const WS_OP_CLOSE = 0x8;
export const WS_OP_PING = 0x9;
export const WS_OP_PONG = 0xa;

export const MAX_WS_CONTROL_PAYLOAD_BYTES = 125;

export class WsProtocolError extends Error {
  readonly closeCode: number;

  constructor(closeCode: number, message: string) {
    super(message);
    this.name = 'WsProtocolError';
    this.closeCode = closeCode;
  }
}

export interface DecodedWsMessage {
  readonly opcode: number;
  readonly payload: Buffer;
}

export function computeWebSocketAccept(key: string): string {
  return crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
}

export function writeWebSocketUpgradeResponse(socket: Socket, key: string): void {
  const accept = computeWebSocketAccept(key);
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      '\r\n'
  );
}

/** Encodes one unmasked server-to-client RFC 6455 frame. */
export function encodeWsFrame(opcode: number, payload: Uint8Array): Buffer {
  const len = payload.byteLength;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) {
    headerLen = 4;
  } else if (len > 0xffff) {
    headerLen = 10;
  }
  const out = Buffer.allocUnsafe(headerLen + len);
  out[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    out[1] = len;
  } else if (len <= 0xffff) {
    out[1] = 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = 127;
    out.writeBigUInt64BE(BigInt(len), 2);
  }
  if (len > 0) {
    Buffer.from(payload.buffer, payload.byteOffset, len).copy(out, headerLen);
  }
  return out;
}

export function encodeWsCloseFrame(code: number, reason = ''): Buffer {
  const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 123);
  const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  return encodeWsFrame(WS_OP_CLOSE, payload);
}

function parseFrameHeader(
  buf: Buffer,
  offset: number,
  maxFrameBytes: number
):
  | {
      readonly fin: boolean;
      readonly opcode: number;
      readonly masked: boolean;
      readonly payloadLen: number;
      readonly headerLen: number;
    }
  | undefined {
  const avail = buf.length - offset;
  if (avail < 2) return undefined;
  const b0 = buf[offset]!;
  const b1 = buf[offset + 1]!;
  if ((b0 & 0x70) !== 0) {
    throw new WsProtocolError(1002, 'RSV bits must be 0');
  }
  const fin = (b0 & 0x80) !== 0;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let payloadLen = b1 & 0x7f;
  let headerLen = 2;

  if (payloadLen === 126) {
    if (avail < 4) return undefined;
    payloadLen = buf.readUInt16BE(offset + 2);
    headerLen = 4;
  } else if (payloadLen === 127) {
    if (avail < 10) return undefined;
    const bigLen = buf.readBigUInt64BE(offset + 2);
    if (bigLen > BigInt(maxFrameBytes)) {
      throw new WsProtocolError(1009, 'frame too large');
    }
    payloadLen = Number(bigLen);
    headerLen = 10;
  }

  if (payloadLen > maxFrameBytes) {
    throw new WsProtocolError(1009, `frame length ${payloadLen} exceeds max ${maxFrameBytes}`);
  }
  if (masked) headerLen += 4;
  return { fin, opcode, masked, payloadLen, headerLen };
}

/**
 * Incremental RFC 6455 frame decoder for client-to-server connections.
 * Enforces mandatory client masking (RFC 6455 §5.1) and bounded frame/message sizes.
 */
export class WsFrameDecoder {
  private readonly maxFrameBytes: number;
  private readonly requireMask: boolean;
  private buffer: Buffer = Buffer.alloc(0);
  private fragOpcode: number | undefined;
  private fragChunks: Buffer[] = [];
  private fragBytes = 0;

  constructor(maxFrameBytes: number, requireMask = true) {
    this.maxFrameBytes = maxFrameBytes;
    this.requireMask = requireMask;
  }

  push(chunk: Buffer): DecodedWsMessage[] {
    if (chunk.length > 0) {
      this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    }
    const messages: DecodedWsMessage[] = [];
    let offset = 0;

    while (offset < this.buffer.length) {
      const hdr = parseFrameHeader(this.buffer, offset, this.maxFrameBytes);
      if (!hdr) break;
      if (this.requireMask && !hdr.masked) {
        throw new WsProtocolError(1002, 'client WebSocket frames must be masked');
      }
      const isControl = (hdr.opcode & 0x08) !== 0;
      if (isControl && (!hdr.fin || hdr.payloadLen > MAX_WS_CONTROL_PAYLOAD_BYTES)) {
        throw new WsProtocolError(1002, 'invalid control frame');
      }
      const totalLen = hdr.headerLen + hdr.payloadLen;
      if (this.buffer.length - offset < totalLen) break;

      const payload = Buffer.allocUnsafe(hdr.payloadLen);
      const dataStart = offset + hdr.headerLen;
      if (hdr.masked) {
        const maskStart = dataStart - 4;
        for (let i = 0; i < hdr.payloadLen; i += 1) {
          payload[i] = this.buffer[dataStart + i]! ^ this.buffer[maskStart + (i & 3)]!;
        }
      } else {
        this.buffer.copy(payload, 0, dataStart, dataStart + hdr.payloadLen);
      }
      offset += totalLen;

      if (isControl) {
        messages.push({ opcode: hdr.opcode, payload });
        continue;
      }
      const completed = this.accumulateDataFrame(hdr.fin, hdr.opcode, payload);
      if (completed) messages.push(completed);
    }

    if (offset > 0) {
      this.buffer = offset >= this.buffer.length ? Buffer.alloc(0) : Buffer.from(this.buffer.subarray(offset));
    }
    return messages;
  }

  private accumulateDataFrame(
    fin: boolean,
    opcode: number,
    payload: Buffer
  ): DecodedWsMessage | undefined {
    if (opcode !== WS_OP_CONTINUATION) {
      if (this.fragOpcode !== undefined) {
        throw new WsProtocolError(1002, 'unexpected data opcode during fragmentation');
      }
      if (fin) {
        return { opcode, payload };
      }
      this.fragOpcode = opcode;
      this.fragChunks = [payload];
      this.fragBytes = payload.length;
      return undefined;
    }
    if (this.fragOpcode === undefined) {
      throw new WsProtocolError(1002, 'unexpected continuation frame');
    }
    this.fragBytes += payload.length;
    if (this.fragBytes > this.maxFrameBytes) {
      this.fragOpcode = undefined;
      this.fragChunks = [];
      this.fragBytes = 0;
      throw new WsProtocolError(1009, 'fragmented message exceeds limit');
    }
    this.fragChunks.push(payload);
    if (!fin) return undefined;
    const merged = Buffer.concat(this.fragChunks, this.fragBytes);
    const op = this.fragOpcode;
    this.fragOpcode = undefined;
    this.fragChunks = [];
    this.fragBytes = 0;
    return { opcode: op, payload: merged };
  }
}
