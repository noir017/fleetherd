import { describe, expect, it } from 'vitest';

import {
  isSoloWindow,
  openSoloWindow,
  soloWindowName,
  soloWindowTitle,
  soloWindowUrl,
} from './solo-window.js';

interface FakeOpened {
  href: string;
  replaced: string[];
  focused: number;
  unreadable?: boolean;
}

function fakeWindow(opened: FakeOpened | null, href = 'https://gw.example/chat/?t=main&m=42#m=7') {
  const calls: Array<[string, string, string]> = [];
  const win = {
    location: { href },
    screen: { availHeight: 800 },
    open: (url: string, name: string, features: string) => {
      calls.push([url, name, features]);
      if (!opened) return null;
      return {
        location: {
          get href() {
            if (opened.unreadable) throw new DOMException('Blocked a frame', 'SecurityError');
            return opened.href;
          },
          replace: (to: string) => {
            opened.replaced.push(to);
          },
        },
        focus: () => {
          opened.focused++;
        },
      };
    },
  };
  return { win: win as unknown as Window, calls };
}

describe('workbench/solo-window', () => {
  it('reads and writes the address of a topic window, keeping the path the page is served under', () => {
    expect(isSoloWindow('?t=abc&solo=1')).toBe(true);
    expect(isSoloWindow('?t=abc')).toBe(false);
    expect(isSoloWindow('?t=abc&solo=0')).toBe(false);
    const url = soloWindowUrl('https://gw.example/chat/?t=other&m=42&v=term#m=7', 'a b');
    expect(url).toBe('https://gw.example/chat/?t=a+b&solo=1');
    expect(isSoloWindow(new URL(url).search)).toBe(true);
    expect(soloWindowName('abc')).toBe('fh-topic-abc');
  });

  it('names the window after its topic first', () => {
    expect(soloWindowTitle('Fix the build', 'Chat')).toBe('Fix the build · Chat');
    expect(soloWindowTitle('  ', 'Chat')).toBe('Chat');
  });

  it('sends a fresh pop-up to the topic and focuses it', () => {
    const opened: FakeOpened = { href: 'about:blank', replaced: [], focused: 0 };
    const { win, calls } = fakeWindow(opened);
    expect(openSoloWindow(win, 'abc')).toBe(true);
    expect(calls).toHaveLength(1);
    const [url, name, features] = calls[0]!;
    expect(url).toBe('');
    expect(name).toBe('fh-topic-abc');
    expect(features).toMatch(/^popup,width=\d+,height=720$/);
    expect(opened.replaced).toEqual(['https://gw.example/chat/?t=abc&solo=1']);
    expect(opened.focused).toBe(1);
  });

  it('brings forward the window already showing the topic without reloading it', () => {
    const opened: FakeOpened = { href: 'https://gw.example/chat/?t=abc&solo=1', replaced: [], focused: 0 };
    const { win } = fakeWindow(opened);
    expect(openSoloWindow(win, 'abc')).toBe(true);
    expect(opened.replaced).toEqual([]);
    expect(opened.focused).toBe(1);
  });

  it('sends the window back to its topic when it moved to another, or to somewhere it cannot read', () => {
    const moved: FakeOpened = { href: 'https://gw.example/chat/?t=xyz&solo=1', replaced: [], focused: 0 };
    expect(openSoloWindow(fakeWindow(moved).win, 'abc')).toBe(true);
    expect(moved.replaced).toEqual(['https://gw.example/chat/?t=abc&solo=1']);

    const away: FakeOpened = { href: '', replaced: [], focused: 0, unreadable: true };
    expect(openSoloWindow(fakeWindow(away).win, 'abc')).toBe(true);
    expect(away.replaced).toEqual(['https://gw.example/chat/?t=abc&solo=1']);
  });

  it('says so when the browser blocks the pop-up', () => {
    const { win, calls } = fakeWindow(null);
    expect(openSoloWindow(win, 'abc')).toBe(false);
    expect(calls).toHaveLength(1);
  });
});
