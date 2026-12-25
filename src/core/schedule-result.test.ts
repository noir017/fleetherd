import { describe, expect, it } from 'vitest';
import type { BashOutcome } from './schedule.js';
import { commandResult, replyResult, RESULT_CHARS } from './schedule-result.js';

/** What a run brings to an iteration's list: the end of what a command wrote, the beginning of what an agent answered. */

const ran = (tail: string, more: Partial<BashOutcome> = {}): BashOutcome => ({ exitCode: 0, timedOut: false, aborted: false, tail, bytes: Buffer.byteLength(tail), durationMs: 1, ...more });
/** No half of a character. */
const WHOLE = /^(?:[^\uD800-\uDFFF]|[\uD800-\uDBFF][\uDC00-\uDFFF])*$/;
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
    expect(replyResult(whole, undefined, 'en')).toMatch(WHOLE);
    expect(command(ran(`${'字'.repeat(5_000)}`), 'zh-CN')).toMatch(/^\[前面还有 \d+ 字节，没有带来\]\n字+$/);
  });
});

describe('what an agent’s turn brings', () => {
  it('is its reply, and nothing where there is none', () => {
    expect(replyResult('All is well.\n', undefined, 'en')).toBe('All is well.');
    expect([replyResult(undefined, undefined, 'en'), replyResult(' \n', 'the turn failed', 'en')]).toEqual([undefined, undefined]);
    expect(replyResult('Half of it', 'reported by the agent: no data\nat all', 'en')).toBe('[this run did not succeed: reported by the agent: no data at all]\nHalf of it');
  });

  it('is the beginning of a long one, and says how much comes after', () => {
    const whole = Array.from({ length: 5_000 }, (_, i) => `line ${String(i).padStart(4, '0')}`).join('\n');
    const text = replyResult(whole, undefined, 'en')!;
    expect(text.length).toBeLessThanOrEqual(RESULT_CHARS);
    const at = text.lastIndexOf('\n');
    expect(whole.startsWith(text.slice(0, at))).toBe(true);
    expect(text.slice(at + 1)).toBe(`[${whole.length - at} characters after this were left out]`);
    expect(replyResult('x'.repeat(RESULT_CHARS), undefined, 'en')).toBe('x'.repeat(RESULT_CHARS));
  });
});
