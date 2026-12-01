import { describe, expect, it } from 'vitest';
import { open, sync, type Harness } from './page.dom.test-helpers.js';

/**
 * The status area's live parts (AgentStatus.plan, .live, .context.compactAt), driven in the page as
 * the daemon sends them: the plan card above the status line, the turn's step and clock in it, and
 * the compaction tick on the context meter.
 */

const T = 'a1b2c3d4';
const CC = { agent: 'cc', model: 'claude-opus-5-5' };
const PLAN = [
  { content: 'Read the code', status: 'completed' },
  { content: 'Writing the fix', status: 'in_progress' },
  { content: 'Run the tests', status: 'pending' },
];

async function ready(): Promise<Harness> {
  const h = await open();
  await h.emit(sync(T, [], [T]));
  return h;
}

const card = (h: Harness): HTMLElement => h.el('plan');
const head = (h: Harness): HTMLButtonElement => card(h).querySelector('.plan-h') as HTMLButtonElement;
const flat = (el: Element | null | undefined): string => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();

describe('webui page: the plan card above the status line', () => {
  it('stays hidden with no plan, and folds a plan to one line: count and the step in progress', async () => {
    const h = await ready();
    await h.emit({ t: 'status', status: CC });
    expect(card(h).hidden).toBe(true);

    await h.emit({ t: 'status', status: { ...CC, plan: PLAN } });
    expect(card(h).hidden).toBe(false);
    expect(flat(head(h))).toBe('Plan · 1/3 · Writing the fix');
    expect(head(h).getAttribute('aria-expanded')).toBe('false');
    expect(card(h).querySelector('.plan-list')).toBeNull();
  });

  it('opens to every step, each marked by its state, and folds again', async () => {
    const h = await ready();
    await h.emit({ t: 'status', status: { ...CC, plan: PLAN } });
    await h.click('#plan .plan-h');
    expect(card(h).classList.contains('open')).toBe(true);
    expect(head(h).getAttribute('aria-expanded')).toBe('true');
    const items = [...card(h).querySelectorAll('.plan-i')];
    expect(items.map((i) => i.className)).toEqual(['plan-i is-completed', 'plan-i is-in_progress', 'plan-i is-pending']);
    expect(items.map((i) => i.querySelector('svg')?.classList[1])).toEqual(['ic-check', 'ic-circleDot', 'ic-circle']);
    // The state is said in words for a screen reader, the icon being aria-hidden.
    expect(flat(items[0])).toBe('Completed: Read the code');
    // Open, the header does not repeat the step the list already shows.
    expect(head(h).querySelector('.plan-cur')).toBeNull();

    // A new plan replaces the old one, still open.
    await h.emit({ t: 'status', status: { ...CC, plan: [...PLAN, { content: 'Ship it', status: 'pending' }] } });
    expect(card(h).querySelectorAll('.plan-i')).toHaveLength(4);

    await h.click('#plan .plan-h');
    expect(card(h).classList.contains('open')).toBe(false);
    expect(card(h).querySelector('.plan-list')).toBeNull();
  });

  it('fades once every step is done, and goes when the status carries no plan (/new)', async () => {
    const h = await ready();
    const done = PLAN.map((s) => ({ ...s, status: 'completed' }));
    await h.emit({ t: 'status', status: { ...CC, plan: done } });
    expect(card(h).classList.contains('done')).toBe(true);
    expect(flat(head(h))).toBe('Plan · 3/3 · All done');

    await h.emit({ t: 'status' });
    expect(card(h).hidden).toBe(true);
  });

  it('comes back with the status a sync carries', async () => {
    const h = await open();
    await h.emit(sync(T, [], [T], { status: { ...CC, plan: PLAN } }));
    expect(flat(head(h))).toBe('Plan · 1/3 · Writing the fix');
  });
});

describe('webui page: the turn in flight on the status line', () => {
  it('shows the step and the last tool with its clock, counts it here, and goes with the turn', async () => {
    const h = await ready();
    let now = 1_800_000_000_000;
    const origNow = h.window.Date.now;
    h.window.Date.now = () => now;
    try {
      const live = { startedAt: now - 20_000, steps: 12, tool: 'Bash', detail: 'npm run lint', toolAt: now - 8_000 };
      await h.emit({ t: 'status', status: { ...CC, live } });
      const seg = () => h.el('status').querySelector('.st-live');
      expect(flat(seg())).toBe('Step 12 · Bash (8s)');
      expect(seg()?.getAttribute('title')).toBe('Turn running for 20s\nBash: npm run lint');

      // The page's own one-second tick moves the clock without the daemon saying anything.
      now += 65_000;
      await new Promise((r) => h.window.setTimeout(r, 1_100));
      expect(flat(seg())).toBe('Step 12 · Bash (1m 13s)');

      await h.emit({ t: 'status', status: { ...CC, live: { startedAt: now - 3_000, steps: 0 } } });
      expect(flat(seg())).toBe('Working (3s)');

      await h.emit({ t: 'status', status: CC });
      expect(seg()).toBeNull();
    } finally {
      h.window.Date.now = origNow;
    }
  });
});

describe('webui page: the compaction tick on the context meter', () => {
  const ctxSeg = (h: Harness) => h.el('status').querySelector('.st-meter')?.closest('.st') as HTMLElement | null;

  it('marks where the harness compacts, and measures warn and bad against it', async () => {
    const h = await ready();
    await h.emit({ t: 'status', status: { ...CC, context: { used: 100_000, size: 1_000_000, compactAt: 167_000 } } });
    const tick = h.el('status').querySelector('.st-meter .st-tick') as HTMLElement | null;
    expect(tick?.style.left).toBe('16.7%');
    // 10% of the window, but 60% of the way to compacting.
    expect(flat(ctxSeg(h))).toContain('10%');
    expect(ctxSeg(h)?.className).toBe('st warn');
    expect(ctxSeg(h)?.getAttribute('title')).toContain('Compacts automatically at about 167,000 tokens');

    await h.emit({ t: 'status', status: { ...CC, context: { used: 140_000, size: 1_000_000, compactAt: 167_000 } } });
    expect(ctxSeg(h)?.className).toBe('st bad');
  });

  it('draws no tick without a point inside the window, and keeps the window as the base', async () => {
    const h = await ready();
    await h.emit({ t: 'status', status: { ...CC, context: { used: 100_000, size: 1_000_000 } } });
    expect(h.el('status').querySelector('.st-tick')).toBeNull();
    expect(ctxSeg(h)?.className).toBe('st');

    await h.emit({ t: 'status', status: { ...CC, context: { used: 100_000, size: 1_000_000, compactAt: 1_000_000 } } });
    expect(h.el('status').querySelector('.st-tick')).toBeNull();
    expect(ctxSeg(h)?.className).toBe('st');
  });
});
