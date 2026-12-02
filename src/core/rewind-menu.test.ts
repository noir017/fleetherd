import { describe, expect, it } from 'vitest';
import {
  buildRewindMenu,
  formatRewindPreview,
  formatRewindReceipt,
  parseRewindButtonId,
  parseTurnArg,
  rewindButtonId,
  rewindCancelButtonId,
  rewindListText,
} from './rewind-menu.js';

describe('rewind-menu helpers', () => {
  it('parses strictly positive integer turn arguments', () => {
    expect(parseTurnArg('1')).toBe(1);
    expect(parseTurnArg(' 42 ')).toBe(42);
    expect(parseTurnArg('0')).toBeUndefined();
    expect(parseTurnArg('-3')).toBeUndefined();
    expect(parseTurnArg('1.5')).toBeUndefined();
    expect(parseTurnArg('abc')).toBeUndefined();
  });

  it('truncates previews to 60 characters on one line', () => {
    expect(formatRewindPreview('hello\n   world')).toBe('hello world');
    const long = 'a'.repeat(80);
    const preview = formatRewindPreview(long);
    expect(preview.length).toBe(60);
    expect(preview.endsWith('…')).toBe(true);
  });

  it('round-trips button ids and builds menus and IM receipts', () => {
    expect(parseRewindButtonId(rewindButtonId('abc12345', 3))).toEqual({ reqId: 'abc12345', kind: 'turn', turn: 3 });
    expect(parseRewindButtonId(rewindCancelButtonId('abc12345'))).toEqual({ reqId: 'abc12345', kind: 'cancel' });
    expect(parseRewindButtonId('other:abc:3')).toBeNull();

    const menu = buildRewindMenu({
      reqId: 'req1',
      turns: [{ turn: 2, at: Date.UTC(2026, 0, 1, 10, 30), text: 'second message' }],
      locale: 'zh-CN',
    });
    expect(menu.buttons).toHaveLength(2);
    expect(menu.buttons[0]?.id).toBe('rwd:req1:2');
    expect(menu.buttons[1]?.id).toBe('rwd:req1:cancel');

    const textList = rewindListText([{ turn: 2, at: Date.UTC(2026, 0, 1, 10, 30), text: 'second' }], 'zh-CN');
    expect(textList).toContain('#2');
    expect(textList).toContain('/rewind <轮次号>');

    const receipt = formatRewindReceipt(2, 'line one\nline two', 'zh-CN');
    expect(receipt).toContain('已回退到第 2 轮之前，磁盘文件和已发出的消息不受影响');
    expect(receipt).toContain('> line one\n> line two');
  });
});
