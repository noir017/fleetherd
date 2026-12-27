// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '../../../i18n/index.js';
import { createAskBarController } from './ask-bar.js';

function rect(top: number, height: number): DOMRect {
  return {
    x: 0,
    y: top,
    top,
    bottom: top + height,
    left: 0,
    right: 360,
    width: 360,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

function setup() {
  const log = document.createElement('div');
  const el = document.createElement('button');
  el.type = 'button';
  el.hidden = true;
  log.getBoundingClientRect = () => rect(0, 400);

  const cards = new Map<string, HTMLElement>();
  const jumped: string[] = [];
  const onJump = vi.fn(async (id: string) => {
    jumped.push(id);
  });

  const ctrl = createAskBarController({
    el,
    log,
    findMessageEl: (id) => cards.get(id) ?? null,
    onJump,
  });
  const sub = ctrl.attach();

  function putCard(id: string, top: number, height = 80): HTMLElement {
    const node = document.createElement('div');
    node.getBoundingClientRect = () => rect(top, height);
    cards.set(id, node);
    return node;
  }

  return { log, el, cards, jumped, onJump, ctrl, sub, putCard };
}

describe('features/topic/status/ask-bar', () => {
  beforeEach(() => {
    setLocale('zh-CN');
  });

  it('hides when empty or when all unanswered cards are visible in the viewport', () => {
    const { el, ctrl, sub, putCard } = setup();
    ctrl.setItems([]);
    expect(el.hidden).toBe(true);

    putCard('w1', 120, 80);
    ctrl.setItems([{ id: 'w1', line: '是否部署？' }]);
    expect(el.hidden).toBe(true);

    // Partially visible with >= 24px overlap still counts as visible.
    putCard('w1', 370, 80);
    ctrl.refresh();
    expect(el.hidden).toBe(true);
    sub.dispose();
  });

  it('shows when a card is off-screen or unloaded, with localized zh-CN and en copy', () => {
    const { el, ctrl, sub, putCard } = setup();
    // Unloaded card (not in DOM yet).
    ctrl.setItems([{ id: 'w1', line: '是否继续？' }]);
    expect(el.hidden).toBe(false);
    expect(el.textContent).toBe('有 1 件事等你定：是否继续？');

    // Empty line omits the colon.
    ctrl.setItems([{ id: 'w1', line: '' }]);
    expect(el.textContent).toBe('有 1 件事等你定');

    // English locale.
    setLocale('en');
    ctrl.repaint();
    expect(el.textContent).toBe('1 item for you to decide');

    putCard('w1', -200, 80);
    putCard('w2', -100, 80);
    ctrl.setItems([
      { id: 'w1', line: 'Approve command?' },
      { id: 'w2', line: 'Pick env' },
    ]);
    expect(el.hidden).toBe(false);
    expect(el.textContent).toBe('2 items for you to decide: Approve command?');

    setLocale('zh-CN');
    ctrl.repaint();
    expect(el.textContent).toBe('有 2 件事等你定：Approve command?');
    sub.dispose();
  });

  it('renders angle brackets as literal text, never HTML', () => {
    const { el, ctrl, sub } = setup();
    ctrl.setItems([{ id: 'w1', line: 'Run <script>alert(1)</script> & <b>now</b>' }]);
    expect(el.hidden).toBe(false);
    expect(el.querySelector('script')).toBeNull();
    expect(el.querySelector('b')).toBeNull();
    expect(el.textContent).toContain('<script>alert(1)</script> & <b>now</b>');
    sub.dispose();
  });

  it('cycles oldest-first across multiple unanswered cards and updates on scroll', async () => {
    const { log, el, ctrl, sub, putCard, jumped } = setup();
    putCard('w1', -300, 80);
    putCard('w2', -150, 80);
    ctrl.setItems([
      { id: 'w1', line: 'First question' },
      { id: 'w2', line: 'Second question' },
    ]);
    expect(el.textContent).toBe('有 2 件事等你定：First question');

    // First click jumps to oldest (w1), cursor advances to w2.
    el.click();
    await Promise.resolve();
    expect(jumped).toEqual(['w1']);
    expect(el.textContent).toBe('有 2 件事等你定：Second question');

    // Second click jumps to w2, cursor wraps to w1.
    el.click();
    await Promise.resolve();
    expect(jumped).toEqual(['w1', 'w2']);

    // Answering w1 leaves only w2.
    ctrl.setItems([{ id: 'w2', line: 'Second question' }]);
    expect(el.textContent).toBe('有 1 件事等你定：Second question');

    // Scrolling w2 into view hides the bar; scrolling it back out shows it again.
    putCard('w2', 100, 80);
    log.dispatchEvent(new Event('scroll'));
    expect(el.hidden).toBe(true);

    putCard('w2', -120, 80);
    log.dispatchEvent(new Event('scroll'));
    expect(el.hidden).toBe(false);

    // Answering all hides the bar.
    ctrl.setItems([]);
    expect(el.hidden).toBe(true);
    sub.dispose();
  });

  it('starts from the oldest ask after cache resume lands at bottom even if oldest was briefly visible at top', async () => {
    const { log, el, ctrl, sub, putCard, jumped } = setup();
    // Simulate cached transcript hydrated at scroll top before `resumed` scrolls to bottom:
    // oldest card (w1) is briefly visible while w2 is below the viewport.
    putCard('w1', 40, 80);
    putCard('w2', 520, 80);
    ctrl.setItems([
      { id: 'w1', line: 'Oldest command' },
      { id: 'w2', line: 'Newer confirm' },
    ]);
    expect(el.hidden).toBe(false);
    expect(el.textContent).toBe('有 2 件事等你定：Newer confirm');

    // Now the transcript lands at bottom so both cards are above the viewport.
    putCard('w1', -900, 80);
    putCard('w2', -500, 80);
    ctrl.refresh();
    log.dispatchEvent(new Event('scroll'));

    expect(el.hidden).toBe(false);
    expect(el.textContent).toBe('有 2 件事等你定：Oldest command');

    el.click();
    await Promise.resolve();
    expect(jumped).toEqual(['w1']);
    expect(el.textContent).toBe('有 2 件事等你定：Newer confirm');
    sub.dispose();
  });
});
