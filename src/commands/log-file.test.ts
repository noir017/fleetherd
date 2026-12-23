import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { RotatingLog, teeStream, installDaemonLog, type WritableLike } from './log-file.js';
import { SecretTable } from '../config/redact.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';

const makeTempDir = useTempDirs();

const tmp = (): string => makeTempDir('fleetherd-log-');
const at = new Date('2026-11-13T09:00:00.000Z');
const fakeStream = (): WritableLike & { seen: string[] } => {
  const seen: string[] = [];
  return {
    seen,
    write(chunk: string | Uint8Array): boolean {
      seen.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    },
  };
};

describe('RotatingLog', () => {
  it('timestamps every line it is given', () => {
    const dir = tmp();
    const log = new RotatingLog(path.join(dir, 'daemon.log'), 1_000, 3, () => at);
    log.append('[turn] a starting turn');
    log.append('[turn] b starting turn');

    expect(fs.readFileSync(path.join(dir, 'daemon.log'), 'utf8')).toBe(
      '[2026-11-13T09:00:00.000Z] [turn] a starting turn\n' +
        '[2026-11-13T09:00:00.000Z] [turn] b starting turn\n'
    );
  });

  it('rotates by size, keeps the newest files and drops the oldest', () => {
    const dir = tmp();
    const file = path.join(dir, 'daemon.log');
    // Each stamped line is 31 bytes: two fit in 70, so every third line rotates.
    const log = new RotatingLog(file, 70, 3, () => at);
    for (const n of ['one', 'two', 'three', 'four', 'five']) log.append(n);

    expect(fs.readdirSync(dir).sort()).toEqual(['daemon.log', 'daemon.log.1', 'daemon.log.2']);
    expect(fs.readFileSync(`${file}.2`, 'utf8')).toContain('one');
    expect(fs.readFileSync(`${file}.1`, 'utf8')).toContain('three');
    expect(fs.readFileSync(file, 'utf8')).toContain('five');
  });

  it('appends to an existing file, counts its size and makes it 0600', () => {
    const dir = tmp();
    const file = path.join(dir, 'daemon.log');
    fs.writeFileSync(file, 'x'.repeat(140), { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    const log = new RotatingLog(file, 150, 2, () => at);
    log.append('one');

    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(`${file}.1`, 'utf8')).toBe('x'.repeat(140));
  });

  it('stops writing when a rotation cannot rename, instead of growing the file forever', () => {
    const dir = tmp();
    const file = path.join(dir, 'daemon.log');
    fs.writeFileSync(file, 'x'.repeat(140));
    // The slot the rename targets is a non-empty directory: rename fails even for root.
    fs.mkdirSync(`${file}.1`);
    fs.writeFileSync(path.join(`${file}.1`, 'keep'), '');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const log = new RotatingLog(file, 150, 2, () => at);
      log.append('one'); // would rotate
      log.append('two'); // must be a no-op now
      expect(fs.readFileSync(file, 'utf8')).toBe('x'.repeat(140));
      expect(errors).toHaveBeenCalledWith(expect.stringContaining("the daemon's log file is off"));
    } finally {
      errors.mockRestore();
    }
  });
});

describe('teeStream', () => {
  it('keeps stdout and stderr half-lines apart', () => {
    const lines: string[] = [];
    const sink = { append: (line: string) => lines.push(line) };
    const out = fakeStream();
    const err = fakeStream();
    const restoreOut = teeStream(out, sink);
    const restoreErr = teeStream(err, sink);
    out.write('a');
    err.write('b');
    out.write('1\n');
    err.write('2\n');
    restoreOut();
    restoreErr();

    expect(lines).toEqual(['a1', 'b2']);
  });

  it('decodes a multi-byte character split across Buffer chunks', () => {
    const lines: string[] = [];
    const out = fakeStream();
    const restore = teeStream(out, { append: (line: string) => lines.push(line) });
    const bytes = Buffer.from('你好\n');
    out.write(bytes.subarray(0, 2)); // the first character is three bytes
    out.write(bytes.subarray(2));
    restore();

    expect(lines).toEqual(['你好']);
  });

  it('flushes a final line that never got its newline', () => {
    const lines: string[] = [];
    const out = fakeStream();
    const restore = teeStream(out, { append: (line: string) => lines.push(line) });
    out.write('tail');
    restore();
    expect(lines).toEqual(['tail']);
  });

  it('a failing sink never breaks the stream', () => {
    const stream = fakeStream();
    const restore = teeStream(stream, {
      append() {
        throw new Error('disk full');
      },
    });
    expect(() => stream.write('still here\n')).not.toThrow();
    restore();
    expect(stream.seen).toEqual(['still here\n']);
  });
});

describe('teeStream masks secrets', () => {
  const TOKEN = '123456:AAE-secret_token';
  const table = new SecretTable();
  table.add(['s3cret-value']);

  it('in a failed send, wherever the chunk boundary falls, on the stream and in the file alike', () => {
    for (const method of ['sendMessage', 'editMessageText', 'deleteMessage', 'setMessageReaction', 'sendDocument']) {
      const line = `[turn] fetch https://api.telegram.org/bot${TOKEN}/${method} failed with s3cret-value\n`;
      const clean = `[turn] fetch https://api.telegram.org/bot<token>/${method} failed with ***`;
      for (let at = 0; at <= line.length; at++) {
        const out = fakeStream();
        const lines: string[] = [];
        const restore = teeStream(out, { append: (l) => lines.push(l) }, table.redact);
        out.write(line.slice(0, at));
        out.write(Buffer.from(line.slice(at)));
        restore();
        expect(out.seen.join('')).toBe(`${clean}\n`);
        expect(lines).toEqual([clean]);
      }
    }
  });

  it('in a line too long to hold, which is cut only where no secret can be', () => {
    const out = fakeStream();
    const restore = teeStream(out, undefined, table.redact);
    const filler = '"x"'.repeat(22_000);
    // The part that overflows ends inside the token; the rest of it comes with the next chunk.
    out.write(`${filler}https://api.telegram.org/bot${TOKEN.slice(0, 12)}`);
    expect(out.seen.join('')).toBe(filler);
    out.write(`${TOKEN.slice(12)}/getMe"\n`);
    restore();
    expect(out.seen.join('')).toBe(`${filler}https://api.telegram.org/bot<token>/getMe"\n`);
  });

  it('and still answers a write it is holding back', async () => {
    const out = fakeStream();
    const restore = teeStream(out, undefined, table.redact);
    await new Promise<void>((done) => expect(out.write('no newline yet', done)).toBe(true));
    expect(out.seen).toEqual([]);
    restore();
    expect(out.seen).toEqual(['no newline yet']);
  });
});

describe('installDaemonLog', () => {
  it('writes what the process prints and flushes when restored', () => {
    const dir = tmp();
    const restore = installDaemonLog(dir);
    try {
      // console.log is captured by the test runner; the tee sits under process.stdout itself.
      process.stdout.write('to both\n');
      process.stdout.write('no newline');
    } finally {
      restore();
    }
    const log = fs.readFileSync(path.join(dir, 'daemon.log'), 'utf8');
    expect(log).toContain('to both');
    expect(log).toContain('no newline');
  });

  it('masks what goes to stdout even when the file cannot be created', () => {
    const file = path.join(tmp(), 'not-a-dir');
    fs.writeFileSync(file, '');
    const printed: string[] = [];
    const write = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => printed.push(String(chunk)) > 0);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const restore = installDaemonLog(path.join(file, 'logs'));
      process.stdout.write('GET https://x.example/?access_token=abc failed\n');
      restore();
      expect(error).toHaveBeenCalledWith(expect.stringContaining('logging to stdout only'));
    } finally {
      write.mockRestore();
      error.mockRestore();
    }
    expect(printed).toEqual(['GET https://x.example/?access_token=*** failed\n']);
  });
});
