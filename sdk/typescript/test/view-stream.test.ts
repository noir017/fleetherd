import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PassThrough } from 'node:stream';
import {
  encodeViewStreamFrame,
  ViewStreamFrameDecoder,
  wrapFramedViewStream,
} from '../src/view-stream.js';

describe('sdk/typescript view-stream framing', () => {
  it('encodes and decodes 4-byte length-prefixed frames across arbitrary splits', () => {
    const f1 = encodeViewStreamFrame(Buffer.from('alpha'), 64);
    const f2 = encodeViewStreamFrame(Buffer.alloc(0), 64);
    const combined = Buffer.concat([f1, f2]);

    const dec = new ViewStreamFrameDecoder(64);
    const got: Buffer[] = [];
    for (let i = 0; i < combined.length; i += 2) {
      got.push(...dec.push(combined.subarray(i, i + 2)));
    }
    assert.equal(got.length, 2);
    assert.equal(got[0]!.toString('utf8'), 'alpha');
    assert.equal(got[1]!.length, 0);
  });

  it('rejects oversized frames on encode and decode', () => {
    assert.throws(() => encodeViewStreamFrame(Buffer.alloc(65), 64), RangeError);
    const dec = new ViewStreamFrameDecoder(64);
    const bad = Buffer.alloc(4);
    bad.writeUInt32BE(65, 0);
    assert.throws(() => dec.push(bad), RangeError);
  });

  it('wraps a Duplex stream for framed send/receive', async () => {
    const pt = new PassThrough();
    const wrapped = wrapFramedViewStream(pt, 128);
    const received: Buffer[] = [];
    wrapped.onFrame((f) => received.push(f));
    wrapped.sendFrame(Buffer.from('hello-stream'));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(received.length, 1);
    assert.equal(received[0]!.toString('utf8'), 'hello-stream');
    wrapped.end();
  });
});
