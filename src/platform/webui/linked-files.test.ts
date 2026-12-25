import { describe, expect, it } from 'vitest';
import { linkedTokens, withoutLinks } from './linked-files.js';

const A = 'a1'.repeat(16);
const B = 'b2'.repeat(16);
const names = new Map([[A, '说明.md'], [B, 'q3 [final].csv']]);
const read = (text: string): string => withoutLinks(text, (token) => names.get(token));

describe('a message without the links to files that go with it', () => {
  it('loses a link that has a line to itself, and the gap it leaves', () => {
    expect(read(`https://gw.example/f/${A}\n\n这个项目能部署吗`)).toBe('这个项目能部署吗');
    expect(read(`看看\n\n  https://gw.example/f/${A}  \n\n能部署吗\n`)).toBe('看看\n\n能部署吗');
    expect(read(`第一行\nhttps://gw.example/f/${A}\n第二行`)).toBe('第一行\n第二行');
    expect(read(`https://gw.example/f/${A} https://gw.example/f/${B}\n比一比`)).toBe('比一比');
    expect(read(`https://gw.example/f/${A}`)).toBe('');
    expect(read(`f/${A}\n看\n\n\n吧`)).toBe('看\n\n\n吧');
  });

  it('has the name where a link stood in a sentence', () => {
    expect(read(`对比 https://gw.example/f/${A} 和 https://gw.example/f/${B}，哪个新`)).toBe('对比 说明.md 和 q3 [final].csv，哪个新');
    expect(read(`看https://gw.example/f/${A}。`)).toBe('看说明.md。');
    expect(read(`/review https://gw.example/f/${A}`)).toBe('/review 说明.md');
  });

  it('takes the whole address, wherever the page was opened', () => {
    for (const at of ['https://gw.example/', 'http://127.0.0.1:8787/', 'http://localhost:1/sub/path/', 'http://[fd00::1]:8787/', 'HTTPS://GW.example/', 'gw.example:8787/', '/', ''])
      for (const route of ['f', 'view']) expect(read(`see ${at}${route}/${A} now`)).toBe('see 说明.md now');
    expect(read(`see https://gw.example/f/${A}?x=1&y=2#top now`)).toBe('see 说明.md now');
    expect(read(`is it https://gw.example/f/${A}?`)).toBe('is it 说明.md?');
    expect(read(`(https://gw.example/f/${A}), note:https://gw.example/f/${A}.`)).toBe('(说明.md), note:说明.md.');
  });

  it('keeps the words of a Markdown link', () => {
    expect(read(`看 [部署文档](https://gw.example/f/${A}) 吧`)).toBe('看 部署文档 吧');
    expect(read(`[部署文档](https://gw.example/f/${A})`)).toBe('部署文档');
    expect(read(`和 ![](https://gw.example/view/${A}) <https://gw.example/f/${B}>`)).toBe('和 说明.md q3 [final].csv');
  });

  it('leaves alone what brings no file', () => {
    const text = ` https://gw.example/f/${'0'.repeat(32)}\n\n\n  https://example.org/f/plan  https://gw.example/xf/${A} f/${A}0 `;
    expect(read(text)).toBe(text);
    expect(read(`f/${'0'.repeat(32)} f/${A}`)).toBe(`f/${'0'.repeat(32)} 说明.md`);
  });

  it('takes a long text without links, or full of slashes, in no time', () => {
    const began = performance.now();
    read(`${'a/'.repeat(50_000)} ${'https://'.repeat(20_000)} ${'x'.repeat(200_000)} f/${A}`);
    expect(performance.now() - began).toBeLessThan(500);
  });

  it('names each file once, in the order of the links', () => {
    expect(linkedTokens(`f/${B} https://gw.example/view/${A} f/${B}`)).toEqual([B, A]);
  });
});
