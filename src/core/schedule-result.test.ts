import { describe, expect, it } from 'vitest';
import type { BashOutcome } from './schedule.js';
import { commandResult, replyResult, RESULT_CHARS } from './schedule-result.js';

/** What a run brings to an iteration's list: the end of what a command wrote, the beginning of what an agent answered. */

const ran = (tail: string, more: Partial<BashOutcome> = {}): BashOutcome => ({ exitCode: 0, timedOut: false, aborted: false, tail, bytes: Buffer.byteLength(tail), durationMs: 1, ...more });
/** As a run keeps it: the last 16 KB, of bytes that may be no text at all. */
const wrote = (all: Buffer, more: Partial<BashOutcome> = {}): BashOutcome => {
  const raw = all.subarray(-16_384);
  return ran(raw.toString('utf8'), { raw, bytes: all.length, ...more });
};
/** No half of a character. */
const WHOLE = /^(?:[^\uD800-\uDFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF])*$/;
const OK = { status: 'ok' } as const;
const command = (o: BashOutcome, locale: 'en' | 'zh-CN' = 'en'): string | undefined => commandResult(o, 600_000, locale);

describe('what a command brings', () => {
  it('is its output, and nothing where that is blank, however it ended', () => {
    expect(command(ran('\n\n  2 errors\n  in a.ts\n\n'))).toBe('  2 errors\n  in a.ts');
    for (const o of [ran(''), ran(' \n\t\n'), ran(' \n', { exitCode: 1 }), ran('', { exitCode: null, timedOut: true }), ran('', { exitCode: null, spawnError: 'working directory /x does not exist' })]) expect(command(o)).toBeUndefined();
  });

  it('says first that it did not go well, and how', () => {
    expect(command(ran('2 errors\n', { exitCode: 1 }))).toBe('[this run did not succeed: exit 1]\n2 errors');
    expect(command(ran('half\n', { exitCode: null, timedOut: true }))).toMatch(/^\[this run did not succeed: timed out[^\]]*10m\]\nhalf$/);
    expect(command(ran('2 errors\n', { exitCode: 1 }), 'zh-CN')).toBe('[这一轮没有成功：exit 1]\n2 errors');
  });

  it('is the end of a long one, and says how much went before', () => {
    const whole = `${Array.from({ length: 5_000 }, (_, i) => `line ${String(i).padStart(4, '0')}`).join('\n')}\n`;
    expect(whole).toHaveLength(50_000);
    // As a run keeps it: the last 16 KB.
    const text = command(ran(whole.slice(-16_384), { bytes: 50_000, exitCode: 1 }))!;
    expect(text.length).toBeLessThanOrEqual(RESULT_CHARS);
    expect(text.length).toBeGreaterThan(RESULT_CHARS - 40);
    const [head, note, ...rest] = text.split('\n');
    expect(head).toBe('[this run did not succeed: exit 1]');
    const out = rest.join('\n');
    expect(whole.trimEnd().endsWith(out)).toBe(true);
    expect(note).toBe(`[${49_999 - out.length} bytes before this were left out]`);
  });

  it('does not cut a character in two, whatever it takes to write one', () => {
    const whole = '😀'.repeat(4_000);
    const text = command(ran(whole))!;
    expect(text).toMatch(WHOLE);
    const out = text.split('\n')[1]!;
    expect(text.split('\n')[0]).toBe(`[${16_000 - Buffer.byteLength(out)} bytes before this were left out]`);
    expect(replyResult(whole, OK, 'en')).toMatch(WHOLE);
    expect(command(ran(`${'字'.repeat(5_000)}`), 'zh-CN')).toMatch(/^\[前面还有 \d+ 字节，没有带来\]\n字+$/);
  });
});

describe('what a command brings that did not write UTF-8, or wrote for a terminal', () => {
  const GBK = Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x20, 0x6f, 0x6b, 0x0a]);

  it('says that something was left out only where it was', () => {
    expect(command(wrote(GBK))).toMatch(/^[^\n]* ok$/);
    expect(command(wrote(GBK))).not.toContain('left out');
    for (let i = 0; i < 50; i++) {
      const noise = Buffer.from(Array.from({ length: 300 }, (_, j) => (i * 7919 + j * j * 31 + j * 17) % 256));
      expect(command(wrote(noise)) ?? '').not.toContain('left out');
    }
  });

  it('counts the bytes that were written, whatever became of them as text', () => {
    for (const lines of [900, 9_000]) {
      const all = Buffer.concat(Array.from({ length: lines }, () => GBK));
      const text = command(wrote(all))!;
      expect(text.length).toBeLessThanOrEqual(RESULT_CHARS);
      const left = Number(/^\[(\d+) bytes before this were left out\]\n/.exec(text)![1]);
      // What is there reads as those bytes do from there on.
      expect(text.slice(text.indexOf('\n') + 1)).toBe(all.toString('utf8', left).trimEnd());
      expect(text.length).toBeGreaterThan(RESULT_CHARS - 40);
    }
  });

  it('is without the codes for colours and the like, and nothing where there is nothing else', () => {
    expect(command(ran('\u001b[31mERROR\u001b[0m a.ts\n\u001b[1;32mok\u001b[0m b.ts\u0007\n'))).toBe('ERROR a.ts\nok b.ts');
    expect(command(ran('\u001b]8;;https://example.com\u0007the log\u001b]8;;\u0007\u001b[K\n'))).toBe('the log');
    expect([command(ran('\u001b[0m\n')), command(ran('\u001b[?25l \u001b[2J\n', { exitCode: 1 }))]).toEqual([undefined, undefined]);
  });

  it('does not begin in the middle of such a code', () => {
    for (let pad = 0; pad < 14; pad++) {
      const all = Buffer.from(`${'x'.repeat(pad)}${'\u001b[1;31mred\u001b[0m '.repeat(2_000)}`);
      const text = command(wrote(all))!;
      expect(text.slice(text.indexOf('\n') + 1)).toMatch(/^(?:red|ed|d|) ?(?:red ?)+$/);
      expect(text).toMatch(/^\[\d+ bytes before this were left out\]\n/);
    }
  });
});

describe('what an agent’s turn brings', () => {
  it('is its reply, and nothing where there is none', () => {
    expect(replyResult('All is well.\n', OK, 'en')).toBe('All is well.');
    expect([replyResult(undefined, OK, 'en'), replyResult(' \n', { status: 'failed' }, 'en')]).toEqual([undefined, undefined]);
  });

  it('says first that the turn did not go well, in the language of the gateway, and how as far as anybody knows', () => {
    const both = (end: { status: 'failed' | 'refused'; reported?: string }): unknown[] => (['en', 'zh-CN'] as const).map((locale) => replyResult('Half of it', end, locale));
    expect(both({ status: 'failed' })).toEqual(['[this run did not succeed]\nHalf of it', '[这一轮没有成功]\nHalf of it']);
    expect(both({ status: 'refused' })).toEqual(['[this run did not succeed: the model refused to go on]\nHalf of it', '[这一轮没有成功：模型拒绝继续]\nHalf of it']);
    expect(both({ status: 'failed', reported: 'no data\nat all' })).toEqual(['[this run did not succeed: its agent reported: no data at all]\nHalf of it', '[这一轮没有成功：agent 报告：no data at all]\nHalf of it']);
  });

  it('is the beginning of a long one, and says how much comes after', () => {
    const whole = Array.from({ length: 5_000 }, (_, i) => `line ${String(i).padStart(4, '0')}`).join('\n');
    const text = replyResult(whole, OK, 'en')!;
    expect(text.length).toBeLessThanOrEqual(RESULT_CHARS);
    const at = text.lastIndexOf('\n');
    expect(whole.startsWith(text.slice(0, at))).toBe(true);
    expect(text.slice(at + 1)).toBe(`[${whole.length - at} characters after this were left out]`);
    expect(replyResult('x'.repeat(RESULT_CHARS), OK, 'en')).toBe('x'.repeat(RESULT_CHARS));
  });
});
