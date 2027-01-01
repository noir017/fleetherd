import { describe, expect, it } from 'vitest';
import { message, open, sync, tick, type Harness } from './page.dom.test-helpers.js';

const T = 'a1b2c3d4';
const row = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ id: T, title: 'Release', lastAt: 1000, running: false, msgCount: 1, ...extra });
const web = { id: 'gt', harness: 'custom', reconnect: true };
/** The desktop draws it at the end of the tab strip, a phone in the topic header. */
const button = (h: Harness): HTMLButtonElement | null => h.doc.querySelector<HTMLButtonElement>('.wb-group-action[data-action-id="topic-reconnect"]');
const onPhone = (h: Harness): HTMLButtonElement | null => h.doc.querySelector<HTMLButtonElement>('.wb-topic-tools [data-tool-id="topic-reconnect"]');
const sends = (h: Harness): unknown[] => h.calls.filter((c) => c.path.endsWith('api/send')).map((c) => c.body);

async function at(topic: Record<string, unknown>, opts: Parameters<typeof open>[0] = {}): Promise<Harness> {
  const h = await open(opts);
  await h.emit(sync(T, [message('w1', '<p>hi</p>')], [T], { topics: [topic] }));
  return h;
}

describe('webui page: Reconnect in the topic toolbar', () => {
  it('is there while nothing runs, whatever the last turn came to, and asks for /reconnect once per click', async () => {
    const h = await at(row({ agent: web }));
    const b = button(h)!;
    expect(b.getAttribute('aria-label')).toBe('Reconnect');
    expect(b.getAttribute('aria-disabled')).toBeNull();
    expect(b.title).toBe('Reconnect · Follow the turn the agent was last given again; nothing is sent to it');
    b.click();
    b.click();
    await tick();
    expect(sends(h)).toEqual([{ topic: T, text: '/reconnect', nonce: expect.any(String) }]);
  });

  it('is greyed while a turn runs: a click sends nothing and says why', async () => {
    const h = await at(row({ agent: web }));
    await h.emit({ t: 'typing', topic: T, on: true });
    const b = button(h)!;
    expect(b.getAttribute('aria-disabled')).toBe('true');
    expect(b.classList.contains('is-disabled')).toBe(true);
    expect(b.title).toBe('Reconnect · A turn is running here — reconnect once it has ended');
    b.click();
    await tick();
    expect(sends(h)).toEqual([]);
    expect(h.doc.body.textContent).toContain('A turn is running here — reconnect once it has ended');
    await h.emit({ t: 'typing', topic: T, on: false });
    expect(button(h)!.classList.contains('is-disabled')).toBe(false);
  });

  it('is on a phone too, greyed the same way', async () => {
    const h = await at(row({ agent: web }), { width: 390, height: 844 });
    expect(onPhone(h)?.getAttribute('aria-label')).toBe('Reconnect');
    expect(onPhone(h)?.getAttribute('aria-disabled')).toBe('false');
    await h.emit({ t: 'typing', topic: T, on: true });
    expect(onPhone(h)?.getAttribute('aria-disabled')).toBe('true');
    onPhone(h)!.click();
    await tick();
    expect(sends(h)).toEqual([]);
  });

  it('is not there for an agent that cannot, or with nothing to follow yet', async () => {
    expect(button(await at(row({ agent: { id: 'cc', harness: 'claude' } })))).toBeNull();
    expect(button(await at(row()))).toBeNull();
  });
});
