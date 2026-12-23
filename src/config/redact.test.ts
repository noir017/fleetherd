import { describe, expect, it } from 'vitest';
import { SecretTable, isSecretValue, recordingReads } from './redact.js';

function table(...values: string[]): SecretTable {
  const t = new SecretTable();
  t.add(values);
  return t;
}

describe('isSecretValue', () => {
  it.each([
    'AAE-secret_token',
    '123456:AAE-secret_token',
    'MTk4NjIyNDgz.Cl2FMQ.ZnCjm1XVW7vRze4b7Cq4se7kKWs',
    'eyJhbGciOi.eyJzdWIi.SflKxwRJ_adQssw5c',
    '/9j4AAQSkZJRgABAQAA/x+w==',
    'correct horse battery',
    'hunter2-hunter2',
  ])('masks %s', (v) => expect(isSecretValue(v)).toBe(true));

  it.each([
    'short',
    'true',
    '8787,9090',
    '-1001234567890',
    '192.0.2.10',
    '192.0.2.10:8787',
    'gw.example.com',
    'gw.example.com:8443',
    'me@gw.example.com',
    'localhost:8787',
    'telegram:123456789',
    'https://api.example.com/v1',
    'socks5://proxy.example.com:1080',
    '/home/alice/projects',
    '~/projects/demo',
    'C:\\Users\\alice',
  ])('leaves %s readable', (v) => expect(isSecretValue(v)).toBe(false));
});

describe('SecretTable', () => {
  it('masks known values wherever they are, the longest first, and percent-encoded', () => {
    const t = table('abcdefgh', 'abcdefgh-ijkl', 'p@ss/word+1');
    expect(t.redact('a=abcdefgh-ijkl b=abcdefgh c')).toBe('a=*** b=*** c');
    expect(t.redact('x p@ss/word+1 y p%40ss%2Fword%2B1')).toBe('x *** y ***');
  });

  it('knows a value that spans lines by each of its lines', () => {
    for (const eol of ['\n', '\\n']) {
      const t = table(['-----BEGIN KEY-----', 'MIIEvQIBADANBg', 'kqhkiG9w0BAQEF', '-----END KEY-----'].join(eol));
      expect(t.redact('MIIEvQIBADANBg')).toBe('***');
      expect(t.redact('-----BEGIN KEY-----')).toBe('-----BEGIN KEY-----');
    }
  });

  it('keeps the old value after a reload brings a new one: the adapters still use it', () => {
    const t = table('old-token-1');
    t.add(['new-token-2']);
    expect(t.redact('old-token-1 new-token-2')).toBe('*** ***');
  });

  it('masks credentials in URLs nobody told it about', () => {
    const t = table();
    expect(t.redact('fetch https://api.telegram.org/bot123456:AAE-x_y/sendMessage failed')).toBe(
      'fetch https://api.telegram.org/bot<token>/sendMessage failed'
    );
    expect(t.redact('via http://alice:s3cr%40t@proxy.example.com:8080/')).toBe('via http://***@proxy.example.com:8080/');
    expect(t.redact('GET https://x.example/gettoken?corpid=ww1&corpsecret=abc-1&debug=1 "ok"')).toBe(
      'GET https://x.example/gettoken?corpid=ww1&corpsecret=***&debug=1 "ok"'
    );
    expect(t.redact('?access_token=a.b&key=k&appKey=z')).toBe('?access_token=***&key=***&appKey=***');
  });

  it('leaves ordinary lines alone', () => {
    const t = table();
    for (const line of [
      '[turn] web#main starting: 12 tokens, key=value',
      'http://localhost:8787/?t=3a9f0c12 opened by alice@example.com',
      'ssh://git@git.example.com:22/r.git answers again',
      'https://git.example.com/robots/bot12/readme',
    ]) {
      expect(t.redact(line)).toBe(line);
    }
  });

  it('stays linear on a long line that almost matches', () => {
    const t = table('abcdefgh');
    const started = performance.now();
    for (const unit of ['a', '://a:', '?token', '/bot1', ':', '&a.b']) t.redact(unit.repeat(400_000 / unit.length));
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe('recordingReads', () => {
  it('notes the values looked up, and only those', () => {
    const read = new Set<string | undefined>();
    const env = recordingReads({ A: 'one', B: 'two' }, read);
    expect(env.A).toBe('one');
    expect([...read]).toEqual(['one']);
  });
});
