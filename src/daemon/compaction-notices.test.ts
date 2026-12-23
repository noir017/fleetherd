import { describe, expect, it } from 'vitest';
import type { PlatformAdapter, SendOptions } from '../platform/adapter.js';
import type { ContextCompaction, MessageRef } from '../types.js';
import { compactionLine, CompactionNotices, type PlaceNotice } from './compaction-notices.js';

const ADDRESS = { channel: 'c1' };
const TOKENS = { before: 369_089, after: 16_670, trigger: 'automatic' } as const;
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

function rig(opts: { edits?: boolean; editFails?: boolean } = {}) {
  const ops: string[] = [];
  const kinds: Array<string | undefined> = [];
  let seq = 0;
  const platform = {
    capabilities: { editMessage: opts.edits ?? true },
    sendMessage: async (address: typeof ADDRESS, text: string, o?: SendOptions): Promise<MessageRef> => {
      kinds.push(o?.kind);
      const messageId = `m${++seq}`;
      ops.push(`send ${messageId}: ${text}`);
      return { address, messageId };
    },
    editMessage: async (ref: MessageRef, text: string): Promise<void> => {
      if (opts.editFails) throw new Error('too old');
      ops.push(`edit ${ref.messageId}: ${text}`);
    },
  } as unknown as PlatformAdapter;
  const notices = new CompactionNotices(() => 'en');
  const place: PlaceNotice = (send) => send();
  const show = (c: ContextCompaction, conversation = 'conv'): void => notices.show(conversation, platform, ADDRESS, c, place);
  return { ops, kinds, show };
}

const RUNNING = 'Compacting the context…';
const DONE = 'Context compacted; what came earlier is kept only as a summary';
const DONE_TOKENS = 'Context compacted automatically: 369k → 17k; what came earlier is kept only as a summary';

describe('CompactionNotices', () => {
  it('is one line per compaction, edited into how it ended', async () => {
    const r = rig();
    r.show({ id: 'a', status: 'in_progress' });
    r.show({ id: 'a', status: 'completed' });
    r.show({ id: 'a', status: 'completed', tokens: TOKENS });
    // The end repeated without the numbers, which must not take them off again.
    r.show({ id: 'a', status: 'completed' });
    await settle();
    r.show({ id: 'b', status: 'in_progress' });
    await settle();
    expect(r.ops).toEqual([`send m1: ${RUNNING}`, `edit m1: ${DONE}`, `edit m1: ${DONE_TOKENS}`, `send m2: ${RUNNING}`]);
    expect(r.kinds).toEqual(['compaction', 'compaction']);
  });

  it('keeps two conversations apart', async () => {
    const r = rig();
    r.show({ id: 'a', status: 'in_progress' }, 'one');
    r.show({ id: 'a', status: 'in_progress' }, 'two');
    r.show({ id: 'a', status: 'cancelled' }, 'one');
    await settle();
    expect(r.ops).toEqual([`send m1: ${RUNNING}`, `send m2: ${RUNNING}`, 'edit m1: Compacting the context was cancelled']);
  });

  it('says the end in a message of its own where nothing can be edited, once', async () => {
    const r = rig({ edits: false });
    r.show({ id: 'a', status: 'in_progress' });
    r.show({ id: 'a', status: 'completed' });
    r.show({ id: 'a', status: 'completed', tokens: TOKENS });
    await settle();
    expect(r.ops).toEqual([`send m1: ${RUNNING}`, `send m2: ${DONE}`]);
  });

  it('sends another line when the edit is refused', async () => {
    const r = rig({ editFails: true });
    r.show({ id: 'a', status: 'in_progress' });
    r.show({ id: 'a', status: 'completed', tokens: TOKENS });
    await settle();
    expect(r.ops).toEqual([`send m1: ${RUNNING}`, `send m2: ${DONE_TOKENS}`]);
  });
});

describe('compactionLine', () => {
  it('tells an automatic one from a /compact, and says no number it was not given', () => {
    expect(compactionLine({ id: 'a', status: 'completed', tokens: TOKENS }, 'zh-CN')).toBe(
      '上下文已自动压缩：369k → 17k，较早的内容只保留摘要'
    );
    expect(compactionLine({ id: 'a', status: 'completed', tokens: { ...TOKENS, trigger: 'manual' } }, 'zh-CN')).toBe(
      '上下文已压缩：369k → 17k，较早的内容只保留摘要'
    );
    expect(compactionLine({ id: 'a', status: 'completed', tokens: { ...TOKENS, trigger: 'idle' } }, 'zh-CN')).toBe(
      '上下文已在闲置时自动压缩：369k → 17k，较早的内容只保留摘要'
    );
    expect(compactionLine({ id: 'a', status: 'completed', tokens: { before: 5000, trigger: 'automatic' } }, 'en')).toBe(DONE);
  });

  it('keeps a failure to one bounded line', () => {
    const line = compactionLine({ id: 'a', status: 'failed', error: `no\n\nroom ${'x'.repeat(500)}` }, 'en');
    expect(line.startsWith('The context could not be compacted: no room xxx')).toBe(true);
    expect(line.length).toBeLessThan(250);
    expect(compactionLine({ id: 'a', status: 'failed' }, 'en')).toBe('The context could not be compacted');
  });
});
