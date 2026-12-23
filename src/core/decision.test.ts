import { describe, expect, it } from 'vitest';
import { DECIDE_CHARS, decisionAsked } from './decision.js';

const WORDS = ['开工', '按推荐，开工'];
const asks = (reply: string, words: readonly string[] = WORDS): boolean => decisionAsked(reply, words) !== undefined;

describe('decisionAsked', () => {
  it.each([
    '方案如上，没问题就回「开工」。',
    '要我按这个方案做，请回复开工。',
    '同意的话说一声开工，我就动手。',
    '两处要你定；都按我建议的来就回「按推荐，开工」。',
    'Three files change. Reply 开工 and I start.',
  ])('hits a reply that ends by asking for the word: %s', (reply) => {
    expect(asks(reply)).toBe(true);
  });

  it.each([
    ['the word alone', '已经开工，预计半小时。'],
    ['nothing told to say it', '方案定了就能开工。'],
    ['not said yet', '你没说开工，所以我只写了方案。'],
    ['no need to say it', '这类小改动不用说开工，我直接做完了。'],
    ['no need to reply it', '这条只是汇报，不用回复开工。'],
    ['no need, said otherwise', '不需要回复「开工」，也不必说开工。'],
    ['someone told not to', '先别回「开工」，我再查一处。'],
    ['no need, words between', '改好了。不用跟我说开工，直接合并。'],
    ['no need, you reply', '已完成。无需你回个开工。'],
    ['told not to, again', '已完成。别再跟我说开工。'],
    ['the wait reported', '等你说开工再动手。'],
    ['the wait reported, longer', '你回开工后再动线上。'],
    ['already said', '你说开工了，我就按方案做。'],
    ['another sentence between', '有问题就说。开工前我会再跑一遍测试。'],
  ])('leaves alone %s', (_why, reply) => {
    expect(asks(reply)).toBe(false);
  });

  it('reads the end of the reply and nothing before it', () => {
    const early = '没问题就回「开工」。';
    expect(asks(early + '补'.repeat(DECIDE_CHARS - early.length))).toBe(true);
    expect(asks(early + '补'.repeat(DECIDE_CHARS))).toBe(false);
    expect(asks(`${early}\n\n  \n`)).toBe(true);
  });

  it('finds nothing without words', () => {
    expect(asks('没问题就回「开工」。', [])).toBe(false);
    expect(asks('没问题就回「开工」。', [''])).toBe(false);
  });

  it('takes a word literally, and a Latin one whole', () => {
    expect(asks('Looks right? Say go.', ['go'])).toBe(true);
    expect(asks('Looks right? Say good or bad.', ['go'])).toBe(false);
    expect(asks('就回 a.b 吧', ['a.b'])).toBe(true);
    expect(asks('就回 axb 吧', ['a.b'])).toBe(false);
    expect(asks('Just reply (OK)', ['(ok)'])).toBe(true);
  });

  describe('the line', () => {
    const line = (reply: string): string | undefined => decisionAsked(reply, WORDS)?.line;

    it('is the sentence before the one that asks', () => {
      expect(line('结算页可以加入口。\n\n改 4 个文件，改完要部署一次测试环境。\n\n要我按这个方案做，请回「开工」。')).toBe(
        '改 4 个文件，改完要部署一次测试环境。'
      );
      expect(line('先改 **A**。再改 `B`，约半天。没问题就回「开工」。')).toBe('再改 B，约半天。');
      expect(line('It touches 3 files. Reply 开工 to start.')).toBe('It touches 3 files.');
    });

    it('skips headings, tables, rules and code', () => {
      expect(line('只动网页这一侧。\n\n| 文件 | 改动 |\n|---|---|\n\n```\nnpm test\n```\n\n---\n## 下一步\n没问题就回「开工」。')).toBe('只动网页这一侧。');
    });

    it('does not read code whose fence opened before the part that is read', () => {
      const reply = `说明在前。\n\`\`\`\n${'x = 1\n'.repeat(60)}rm -rf build\n\`\`\`\n没问题就回「开工」。`;
      expect(line(reply)).toBe('没问题就回「开工」。');
    });

    it('is the asking sentence when nothing precedes it', () => {
      expect(line('把首页改成两栏，同意就回「开工」。')).toBe('把首页改成两栏，同意就回「开工」。');
    });
  });
});
