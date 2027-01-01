import { describe, expect, it } from 'vitest';

import { message, open, sync, until, type Harness } from './page.dom.test-helpers.js';
import { UsageBatchSchema, type UsageBatch, type UsageEvent } from './usage.js';

/** The recorder on the page as served; what each part of it keeps is in client/services/usage.test.ts. */
describe('webui page: recording how it is used', () => {
  const A = 'a1b2c3d4';
  const B = 'b2c3d4e5';
  const batches = (h: Harness): UsageBatch[] => h.calls.filter((c) => c.path === 'api/usage').map((c) => c.body as unknown as UsageBatch);
  const events = (h: Harness): UsageEvent[] => batches(h).flatMap((b) => b.events);
  const hide = (h: Harness): void => {
    Object.defineProperty(h.doc, 'visibilityState', { configurable: true, get: () => 'hidden' });
    h.doc.dispatchEvent(new h.window.Event('visibilitychange'));
  };
  const use = async (h: Harness): Promise<void> => {
    await h.emit(sync(A, [message('1', 'zebra-said')], [A, B]));
    (h.el('input') as HTMLTextAreaElement).value = 'zebra-typed';
    await h.click('#composer button[type="submit"]');
    await h.click(`[data-topic="${B}"]`);
    await h.emit(sync(B, [message('2', 'zebra-said')], [A, B]));
    await new Promise((r) => setTimeout(r, 60));
    hide(h);
  };

  it('sends nothing at all unless the gateway asks for it', async () => {
    const h = await open();
    await use(h);
    expect(batches(h)).toEqual([]);
  });

  it('keeps the load, the send, the switch and the views, and no word of any of them', async () => {
    const h = await open({ usage: true });
    await use(h);
    await until('a batch', () => batches(h).length > 0);
    for (const b of batches(h)) expect(UsageBatchSchema.safeParse(b).error?.message).toBeUndefined();
    const kept = events(h);
    expect(kept.filter((e) => e.kind === 'page').map((e) => e.op)).toEqual(['load', 'hide']);
    expect(kept.filter((e) => e.kind === 'send')).toMatchObject([{ ok: true, topic: A }]);
    expect(kept.filter((e) => e.kind === 'switch')).toMatchObject([{ ok: true, topic: B }]);
    expect(kept.some((e) => e.kind === 'view' && e.op === 'open' && e.name === 'editor:topic')).toBe(true);
    expect(JSON.stringify(batches(h))).not.toContain('zebra');
  });
});
