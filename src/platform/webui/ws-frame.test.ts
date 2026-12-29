import { describe, expect, it } from 'vitest';
import {
  computeWebSocketAccept,
  encodeWsCloseFrame,
  encodeWsFrame,
  WS_OP_BINARY,
  WS_OP_CLOSE,
  WS_OP_CONTINUATION,
  WS_OP_PING,
  WsFrameDecoder,
  WsProtocolError,
} from './ws-frame.js';

function maskClientFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  const len = payload.length;
  let hdrLen = 2;
  if (len >= 126 && len <= 0xffff) hdrLen = 4;
  else if (len > 0xffff) hdrLen = 10;
  const out = Buffer.alloc(hdrLen + 4 + len);
  out[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
  if (len < 126) {
    out[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    out[1] = 0x80 | 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = 0x80 | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
  }
  mask.copy(out, hdrLen);
  for (let i = 0; i < len; i += 1) {
    out[hdrLen + 4 + i] = payload[i]! ^ mask[i & 3]!;
  }
  return out;
}

describe('ws-frame RFC 6455 codec', () => {
  it('computes RFC 6455 Sec-WebSocket-Accept', () => {
    expect(computeWebSocketAccept('dGhlIHNhbXBsZSBub25jZQ==')).toBe('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
  });

  it('encodes and decodes masked binary frames including 16-bit extended length and fragmentation', () => {
    const dec = new WsFrameDecoder(1024 * 1024, true);
    const big = Buffer.alloc(300, 0xab);
    const frame = maskClientFrame(WS_OP_BINARY, big);
    // Feed in tiny slices to exercise incremental parsing
    const out1 = dec.push(frame.subarray(0, 3));
    const out2 = dec.push(frame.subarray(3));
    expect(out1).toEqual([]);
    expect(out2.length).toBe(1);
    expect(out2[0]!.opcode).toBe(WS_OP_BINARY);
    expect(out2[0]!.payload.equals(big)).toBe(true);

    // Fragmented message with interleaved ping
    const frag1 = maskClientFrame(WS_OP_BINARY, Buffer.from('hello '), false);
    const ping = maskClientFrame(WS_OP_PING, Buffer.from('p'), true);
    const frag2 = maskClientFrame(WS_OP_CONTINUATION, Buffer.from('world'), true);
    const res = dec.push(Buffer.concat([frag1, ping, frag2]));
    expect(res.length).toBe(2);
    expect(res[0]!.opcode).toBe(WS_OP_PING);
    expect(res[1]!.payload.toString('utf8')).toBe('hello world');
  });

  it('rejects unmasked client frames and oversized frames', () => {
    const dec = new WsFrameDecoder(64, true);
    const unmasked = encodeWsFrame(WS_OP_BINARY, Buffer.from('hi'));
    expect(() => dec.push(unmasked)).toThrow(WsProtocolError);

    const dec2 = new WsFrameDecoder(64, true);
    const tooBig = maskClientFrame(WS_OP_BINARY, Buffer.alloc(65));
    expect(() => dec2.push(tooBig)).toThrow(WsProtocolError);

    const closeFrame = encodeWsCloseFrame(1000, 'bye');
    const serverDec = new WsFrameDecoder(128, false);
    const decoded = serverDec.push(closeFrame);
    expect(decoded[0]!.opcode).toBe(WS_OP_CLOSE);
  });
});
