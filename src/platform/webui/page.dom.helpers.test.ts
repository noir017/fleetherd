import { describe, expect, it } from 'vitest';

import { within, withinAsync } from './page.dom.test-helpers.js';

/** Hold the thread, as a busy machine does to a test process: no timer fires and no promise settles. */
function stall(ms: number): void {
  const end = Date.now() + ms;
  while (Date.now() < end);
}

/** Something that comes true a few turns after a stall longer than the whole wait. */
function afterStall(ms: number): () => boolean {
  let ok = false;
  setTimeout(() => {
    stall(ms);
    setTimeout(() => setTimeout(() => (ok = true), 0), 0);
  }, 0);
  return () => ok;
}

describe('page test helpers: waiting by the clock', () => {
  it('does not count a stall of the whole process as time the page was given', async () => {
    await within('a stalled condition', 100, afterStall(200));
    const ok = afterStall(200);
    await withinAsync('a stalled read', 100, () => Promise.resolve(ok()));
  });

  it('still gives up on what never happens, and says what it was', async () => {
    const start = Date.now();
    await expect(within('nothing', 100, () => false)).rejects.toThrow('never happened within 100 ms: nothing');
    await expect(withinAsync('no read', 100, () => Promise.resolve(false))).rejects.toThrow('never happened within 100 ms: no read');
    expect(Date.now() - start).toBeGreaterThanOrEqual(190);
  });
});
