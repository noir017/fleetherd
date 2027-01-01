import v8 from 'node:v8';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

import { IDBFactory, message, open, saved, sync, within, withinAsync } from './page.dom.test-helpers.js';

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

describe('page test helpers: a reload that waits for its own copy', () => {
  it('resumes from the copy though the process was held for longer than the page gives the read', async () => {
    const url = 'http://localhost:8787/?t=a1b2c3d4';
    const first = await open({ url });
    first.live().onmessage?.({
      data: JSON.stringify(sync('a1b2c3d4', [message('m1', '<p>kept</p>')], ['a1b2c3d4'])),
      lastEventId: 'a1b2c3d4.1.5',
    });
    await saved(first, 'a1b2c3d4');

    const idb = new IDBFactory();
    let held = 0;
    idb.open = (...args) => {
      held++;
      stall(1000);
      return first.idb!.open(...args);
    };
    const again = await open({ url, idb, waitForCache: true });

    expect(held).toBeGreaterThan(0);
    expect(again.live().url).toContain('last=a1b2c3d4.1.5');
  });
});

describe('page test helpers: what a test leaves behind', () => {
  v8.setFlagsFromString('--expose-gc');
  const collect = vm.runInNewContext('gc') as () => void;
  const turns = async (until: () => boolean): Promise<void> => {
    for (let i = 0; i < 50 && !until(); i++) {
      await new Promise((r) => setTimeout(r, 10));
      collect();
    }
  };
  let page: WeakRef<object> | undefined;

  it('opens a page, which is closed when this test ends', async () => {
    page = new WeakRef((await open()).window);
    expect(page.deref()).toBeDefined();
  });

  it('is not that page: a file of a hundred of them would not fit in a small machine', async () => {
    await turns(() => !page?.deref());
    expect(page).toBeDefined();
    expect(page?.deref() === undefined).toBe(true);
  });

  it('is a timer that still runs, for the setup to stop after the file', async () => {
    let beats = 0;
    setInterval(() => beats++, 5);
    await turns(() => beats > 5);
    const { __fileTimers: held } = globalThis as unknown as { __fileTimers: Set<WeakRef<NodeJS.Timeout>> };
    const running = [...held].flatMap((t) => t.deref() ?? []).filter((t) => t.hasRef());
    expect(running.length).toBeGreaterThan(0);
    for (const timer of running) timer.close();
    const then = beats;
    await new Promise((r) => setTimeout(r, 30));
    expect([then > 0, beats]).toEqual([true, then]);
  });
});
