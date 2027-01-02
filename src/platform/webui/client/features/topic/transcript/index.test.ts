// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '../../../i18n/index.js';
import { createTranscriptController, type TurnDiffOutcome } from './index.js';
import type { TranscriptIcons, TranscriptMessage, TranscriptTopicLike } from './types.js';

const ICONS: TranscriptIcons = {
  icon: {
    chevronLeft: '<L>',
    chevronRight: '<R>',
    diff: '<D>',
    folder: '<F>',
    home: '<H>',
    arrowUp: '<U>',
    check: '<C>',
    cross: '<X>',
    copy: '<CP>',
    undo: '<UN>',
    chat: '<CH>',
    more: '<MR>',
    search: '<S>',
    offline: '<O>',
    fork: '<FK>',
  },
  mark: {},
  reaction: {},
};

function makeHarness() {
  const log = document.createElement('div');
  const btwBox = document.createElement('div');
  btwBox.hidden = true;
  const btwQ = document.createElement('div');
  const btwBody = document.createElement('div');
  const btwClose = document.createElement('button');
  const machineNoteEl = document.createElement('div');
  machineNoteEl.hidden = true;
  const forkNote = document.createElement('button');
  forkNote.hidden = true;
  document.body.append(log, btwBox, machineNoteEl, forkNote);

  let data: Record<string, TranscriptMessage | undefined> = {};
  let els: Record<string, HTMLElement | undefined> = {};
  const historyMsgs: Record<string, TranscriptMessage | undefined> = {};
  const topics: TranscriptTopicLike[] = [
    { id: 't1', title: 'Topic 1' },
    { id: 't2', title: 'Topic 2' },
  ];
  let epoch = 2;
  let synced = true;
  let entering = false;

  const repaintHistoryMessage = vi.fn();
  const switchTopic = vi.fn();
  const openGone = vi.fn();
  const openShot = vi.fn();
  const sendCommand = vi.fn();
  const openReader = vi.fn();
  const deliverLocal = vi.fn();
  const copyLocal = vi.fn();
  const discardLocal = vi.fn();
  const copied: string[] = [];
  const quoteToComposer = vi.fn();
  const openMessageMenu = vi.fn();
  const openTurnDiffSideBySide = vi.fn(async (_turn: number): Promise<TurnDiffOutcome | void> => {});

  const controller = createTranscriptController({
    log,
    btwBox,
    btwQ,
    btwBody,
    btwClose,
    machineNoteEl,
    forkNote,
    getExtraCodeRoots: () => [],
    getData: () => data,
    getEls: () => els,
    getTopic: () => 't1',
    getTopics: () => topics,
    topicById: (id) => topics.find((t) => t.id === id),
    getEpoch: () => epoch,
    isSynced: () => synced,
    isStale: () => false,
    isEntering: () => entering,
    getLaunch: () => null,
    keyOf: (m) => (m._local ? m.id : `${m._g || epoch}:${m.id}`),
    isHistory: (m) => Boolean(m && !m._local && epoch !== 0 && m._g !== epoch),
    getIcons: () => ICONS,
    formatStatusClock: () => '12:00',
    codeView: () => Promise.resolve(null),
    copyText: (s, cb) => {
      copied.push(s);
      cb(true);
    },
    hasOutbox: () => true,
    claim: () => {},
    adoptLegacy: () => false,
    showUnsent: () => {},
    cacheSave: () => {},
    getHistoryMessage: (k) => historyMsgs[k],
    repaintHistoryMessage,
    paintTopics: () => {},
    paintStatus: () => {},
    switchTopic,
    openGone,
    isNarrow: () => false,
    setSidebar: () => {},
    openShot,
    sendCommand,
    openReader,
    deliverLocal,
    copyLocal,
    discardLocal,
    quoteToComposer,
    openMessageMenu,
    openTurnDiffSideBySide,
  });

  return {
    log,
    btwBox,
    controller,
    topics,
    data,
    els,
    historyMsgs,
    setEpoch: (n: number) => {
      epoch = n;
    },
    setSynced: (v: boolean) => {
      synced = v;
    },
    setEntering: (v: boolean) => {
      entering = v;
    },
    resetMaps: () => {
      data = {};
      els = {};
    },
    spies: {
      repaintHistoryMessage,
      switchTopic,
      openGone,
      openShot,
      sendCommand,
      openReader,
      deliverLocal,
      copyLocal,
      discardLocal,
      copied,
      quoteToComposer,
      openMessageMenu,
      openTurnDiffSideBySide,
    },
  };
}

describe('createTranscriptController', () => {
  it('preserves DOM nodes on unchanged repaint (incremental sig check) and routes repaintKey', () => {
    const h = makeHarness();
    h.controller.upsert({ id: 'm1', html: '<p>hello</p>', at: 100 });
    const el = h.els['2:m1']!;
    const child = el.querySelector('p')!;

    // Re-painting identical markup leaves the exact same child node untouched.
    h.controller.paint('2:m1');
    expect(el.querySelector('p')).toBe(child);

    // Updating markup replaces only the changed message.
    h.data['2:m1'] = { id: 'm1', html: '<p>updated</p>', at: 100, _g: 2 };
    h.controller.repaintKey('2:m1');
    expect(el.querySelector('p')?.textContent).toBe('updated');

    // History keys route to historyPanel.repaintMessage instead of painting in #log.
    h.historyMsgs['h:1'] = { id: 'h1', html: '<p>hist</p>', at: 50 };
    h.controller.repaintKey('h:1');
    expect(h.spies.repaintHistoryMessage).toHaveBeenCalledWith('h:1');

    h.controller.dispose();
  });

  it('reconciles messages, keeps history/local messages, and sinks locals to the bottom', () => {
    const h = makeHarness();
    // Pre-existing history message + local pending message + stale current-epoch message.
    h.data['1:old'] = { id: 'old', html: '<p>hist</p>', at: 10, _g: 1 };
    h.controller.paint('1:old');
    h.data['p:n1'] = { id: 'p:n1', own: true, html: '<div class="raw">pending</div>', at: 20, _local: true, _state: 'sending', _nonce: 'n1' };
    h.controller.paint('p:n1');
    h.data['2:gone'] = { id: 'gone', html: '<p>gone</p>', at: 30, _g: 2 };
    h.controller.paint('2:gone');

    h.controller.reconcile([{ id: 'm1', html: '<p>live</p>', at: 40 }]);
    const keys = Array.from(h.log.children).map((c) => c.getAttribute('data-k'));
    expect(keys).toEqual(['1:old', '2:m1', 'p:n1']);
    expect(h.els['2:gone']).toBeUndefined();

    // Transfer local key on claim.
    const localNode = h.els['p:n1']!;
    h.controller.transferLocalKey('p:n1', '2:m2');
    expect(h.els['2:m2']).toBe(localNode);
    expect(localNode.getAttribute('data-k')).toBe('2:m2');
    expect(h.els['p:n1']).toBeUndefined();

    h.controller.dispose();
  });

  it('keeps the step being taken in view until the turn moves on, then gives its reply copy and quote', () => {
    const h = makeHarness();
    h.controller.attachEvents(document);
    const row = (cmd: string, done = true): string => `<div class="tl"><span class="tl-c">Bash: ${cmd}</span>${done ? '<span class="tl-s"> ✓ 1.0s</span>' : ''}</div>`;
    const tools = (...rows: string[]) => h.controller.upsert({ id: 't1', kind: 'tools', html: `<div class="tools">${rows.join('')}</div>`, at: 100 });
    const shown = () => [...h.log.querySelectorAll('.tl-c')].map((el) => el.textContent);
    const said = () => h.log.querySelector('.steps-sum')?.textContent ?? null;
    const acts = () => h.log.querySelector('.reply-acts')?.closest('.m')?.getAttribute('data-k') ?? null;
    const running = (on: boolean) => {
      h.topics[0] = { id: 't1', title: 'Topic 1', running: on };
      h.controller.syncRewindButtons();
    };

    running(true);
    tools(row('a', false));
    expect([said(), shown()]).toEqual([null, ['Bash: a']]);
    tools(row('a'), row('b', false));
    expect([said(), shown()]).toEqual([expect.stringContaining('ran 1 command'), ['Bash: b']]);
    // Between two tools nothing runs: the last one stays, so the bubble does not blink shut.
    tools(row('a'), row('b'));
    expect(shown()).toEqual(['Bash: b']);

    h.controller.upsert({ id: 'm1', html: '<p>Fixed.</p>', at: 200 });
    expect([said(), shown()]).toEqual([expect.stringContaining('ran 2 commands'), []]);
    expect(acts()).toBeNull();

    running(false);
    expect(acts()).toBe('2:m1');
    h.log.querySelector<HTMLElement>('.reply-act[data-msg-act="copy"]')!.click();
    expect(h.spies.copied).toEqual(['Fixed.']);
    h.log.querySelector<HTMLElement>('.reply-act[data-msg-act="quote"]')!.click();
    expect(h.spies.quoteToComposer).toHaveBeenCalledWith('> Fixed.\n\n');

    const sum = h.log.querySelector<HTMLElement>('.steps-sum')!;
    for (const open of [2, 0]) {
      h.log.querySelector('.steps-sum')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      expect(shown()).toHaveLength(open);
    }
    expect(sum.getAttribute('role')).toBe('button');

    // A turn that ended in a tool: its changes hang on that bubble, which folds all the same.
    h.controller.upsert({ id: 't1', kind: 'tools', html: `<div class="tools">${row('a')}${row('b')}</div>`, at: 100, turnChanges: { turn: 1, files: 2, additions: 3, deletions: 1 } } as TranscriptMessage);
    expect(shown()).toEqual([]);
    expect(h.log.querySelector('.m.steps .tc')).not.toBeNull();

    // An edit of that reply keeps them; the next turn takes them away.
    h.controller.upsert({ id: 'm1', html: '<p>Fixed it.</p>', at: 200 });
    expect(acts()).toBe('2:m1');
    running(true);
    expect(acts()).toBeNull();
    h.controller.dispose();
  });

  it('toggles tool bubble lines and delegates #log click/input/error events', () => {
    const h = makeHarness();
    h.controller.attachEvents(document);

    h.controller.upsert({
      id: 't1',
      kind: 'tools',
      html: '<div class="tl">cmd 1</div><div class="tl">cmd 2</div>',
      at: 100,
    });
    h.log.querySelector<HTMLElement>('[data-steps="2:t1"]')!.click();
    const line0 = h.log.querySelector<HTMLElement>('.tl[data-i="0"]')!;
    line0.click();
    expect(h.log.querySelector('.tl[data-i="0"]')?.classList.contains('open')).toBe(true);

    const allBtn = h.log.querySelector<HTMLElement>('[data-tl-all="2:t1"]')!;
    allBtn.click();
    expect(h.log.querySelectorAll('.tl.open').length).toBe(2);

    // Goto link switches topic; agent card sends /agent command.
    h.controller.upsert({
      id: 'm2',
      html: '<a href="#" data-goto="t2">go</a><button data-agent="codex">codex</button>',
      at: 200,
    });
    h.log.querySelector<HTMLElement>('a[data-goto="t2"]')!.click();
    expect(h.spies.switchTopic).toHaveBeenCalledWith('t2');
    expect(h.spies.openGone).not.toHaveBeenCalled();
    h.controller.upsert({ id: 'm2b', html: '<a href="#" data-goto="t9">gone</a>', at: 201 });
    h.log.querySelector<HTMLElement>('a[data-goto="t9"]')!.click();
    expect(h.spies.openGone).toHaveBeenCalledWith('t9');
    expect(h.spies.switchTopic).toHaveBeenCalledTimes(1);
    h.log.querySelector<HTMLElement>('button[data-agent="codex"]')!.click();
    expect(h.spies.sendCommand).toHaveBeenCalledWith('/agent codex');

    // Broken shot image is hidden on capture-phase error event.
    h.controller.upsert({
      id: 'm3',
      html: '',
      file: { name: 'pic.png', url: '/pic.png', image: true },
      at: 300,
    });
    const img = h.log.querySelector<HTMLImageElement>('img.shot')!;
    img.dispatchEvent(new Event('error'));
    expect(img.style.display).toBe('none');

    h.controller.dispose();
  });

  it('handles message action bar copy, quote, /btw, more menu, and keyboard navigation', () => {
    const h = makeHarness();
    h.controller.attachEvents(document);
    h.controller.upsert({
      id: 'a1',
      html: '<p>Run <code>npm run lint</code> first.</p>',
      at: 100,
    });

    const toolbar = h.log.querySelector<HTMLElement>('[data-k="2:a1"] .msg-actions')!;
    expect(toolbar).not.toBeNull();
    expect(toolbar.getAttribute('role')).toBe('toolbar');

    const copyBtn = toolbar.querySelector<HTMLButtonElement>('[data-msg-act="copy"]')!;
    copyBtn.click();
    expect(h.spies.copied).toEqual(['Run `npm run lint` first.']);
    expect(copyBtn.classList.contains('is-done')).toBe(true);

    toolbar.querySelector<HTMLButtonElement>('[data-msg-act="quote"]')!.click();
    expect(h.spies.quoteToComposer).toHaveBeenCalledWith('> Run `npm run lint` first.\n\n');

    toolbar.querySelector<HTMLButtonElement>('[data-msg-act="btw"]')!.click();
    expect(h.spies.quoteToComposer).toHaveBeenCalledWith('/btw ');

    const moreBtn = toolbar.querySelector<HTMLButtonElement>('[data-msg-act="more"]')!;
    moreBtn.click();
    expect(h.spies.openMessageMenu).toHaveBeenCalledWith('2:a1', moreBtn);

    copyBtn.focus();
    copyBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(toolbar.querySelector('[data-msg-act="quote"]'));

    h.controller.dispose();
  });

  it('copies and quotes selected text from inline message action buttons when selection is inside the message', () => {
    const h = makeHarness();
    h.controller.attachEvents(document);
    h.controller.upsert({
      id: 'a2',
      html: '<p>Alpha beta gamma</p>',
      at: 100,
    });

    const msgEl = h.log.querySelector<HTMLElement>('[data-k="2:a2"]')!;
    const toolbar = msgEl.querySelector<HTMLElement>('.msg-actions')!;
    const copyBtn = toolbar.querySelector<HTMLButtonElement>('[data-msg-act="copy"]')!;
    const quoteBtn = toolbar.querySelector<HTMLButtonElement>('[data-msg-act="quote"]')!;

    const mdEv = new MouseEvent('mousedown', { bubbles: true, cancelable: true });
    copyBtn.dispatchEvent(mdEv);
    expect(mdEv.defaultPrevented).toBe(true);

    const textNode = msgEl.querySelector('p')!.firstChild!;
    const range = document.createRange();
    range.setStart(textNode, 6);
    range.setEnd(textNode, 10); // "beta"
    const sel = window.getSelection()!;
    sel.removeAllRanges();
    sel.addRange(range);

    copyBtn.click();
    expect(h.spies.copied).toEqual(['beta']);

    quoteBtn.click();
    expect(h.spies.quoteToComposer).toHaveBeenCalledWith('> beta\n\n');

    sel.removeAllRanges();
    h.controller.dispose();
  });

  it('renders turn-changes side-by-side diff button and toggles busy state on click', async () => {
    const h = makeHarness();
    let resolveDiff!: () => void;
    h.spies.openTurnDiffSideBySide.mockImplementationOnce(
      () =>
        new Promise<void>((r) => {
          resolveDiff = r;
        }),
    );
    h.controller.attachEvents(document);
    h.controller.upsert({
      id: 'tc1',
      html: '<p>Edited files</p>',
      turnChanges: { turn: 4, files: 2, additions: 9, deletions: 3 },
      at: 200,
    });

    const splitBtn = h.log.querySelector<HTMLButtonElement>('button[data-turns-split="4"]')!;
    expect(splitBtn).not.toBeNull();
    splitBtn.click();
    expect(h.spies.openTurnDiffSideBySide).toHaveBeenCalledWith(4);
    expect(splitBtn.disabled).toBe(true);
    expect(splitBtn.classList.contains('busy')).toBe(true);

    resolveDiff();
    await Promise.resolve();
    expect(splitBtn.disabled).toBe(false);
    expect(splitBtn.classList.contains('busy')).toBe(false);

    h.controller.dispose();
  });

  describe('the line under the side-by-side button', () => {
    afterEach(() => setLocale('en'));

    async function pressed(outcome: TurnDiffOutcome | undefined) {
      const h = makeHarness();
      h.controller.attachEvents(document);
      const reply: TranscriptMessage = {
        id: 'tc1',
        html: '<p>Edited files</p>',
        turnChanges: { turn: 4, files: 11, additions: 11, deletions: 0 },
        at: 200,
      };
      h.controller.upsert(reply);
      const button = () => h.log.querySelector<HTMLButtonElement>('button[data-turns-split="4"]')!;
      const press = async (next: TurnDiffOutcome | undefined) => {
        h.spies.openTurnDiffSideBySide.mockResolvedValueOnce(next);
        button().click();
        await new Promise((r) => setTimeout(r, 0));
      };
      const note = () => h.log.querySelector<HTMLElement>('[data-k="2:tc1"] .tc .tc-note');
      await press(outcome);
      return { h, reply, button, press, note };
    }

    it('says nothing was opened and why, and the button works again', async () => {
      const { h, button, press, note } = await pressed({ opened: 0, total: 0, reason: 'host <b>down</b>' });
      expect(note()?.textContent).toBe('Nothing was opened: host <b>down</b>');
      expect(note()?.classList.contains('err')).toBe(true);
      expect(button().disabled).toBe(false);
      expect(button().classList.contains('busy')).toBe(false);

      await press({ opened: 0, total: 0 });
      expect(note()?.textContent).toBe('Nothing was opened: the list of changed files could not be fetched.');
      await press({ opened: 3, total: 3 });
      expect(note()).toBeNull();
      expect(h.spies.openTurnDiffSideBySide).toHaveBeenCalledTimes(3);
      h.controller.dispose();
    });

    it('names the machine the turn ran on, in the language of the moment', async () => {
      const away = { host: 'dev<b>box', why: 'offline' } as const;
      const { h, reply, note } = await pressed({ opened: 0, total: 0, reason: 'the daemon’s own words', away });
      expect(note()?.textContent).toBe('Nothing was opened: This turn ran on dev<b>box, which does not answer right now.');
      setLocale('zh-CN');
      h.controller.upsert({ ...reply, html: '<p>Edited files, again</p>' });
      expect(note()?.textContent).toBe('没有打开：这一轮是在 dev<b>box 上跑的，这台机器现在没有回应。');
      h.controller.dispose();
    });

    it('says how many of how many were opened and where the rest are', async () => {
      const { h, press, note } = await pressed({ opened: 8, total: 11 });
      expect(note()?.textContent).toMatch(/^Opened 8 of 11 changed files\..*Changes/);
      expect(note()?.classList.contains('err')).toBe(false);
      await press({ opened: 8, total: 2000, truncated: true });
      expect(note()?.textContent).toMatch(/^Opened 8 of 2000\+ changed files\./);
      h.controller.dispose();
    });

    it('stays silent when every file was opened, or when nothing is known', async () => {
      for (const outcome of [{ opened: 8, total: 8 }, undefined]) {
        const { h, note } = await pressed(outcome);
        expect(note()).toBeNull();
        h.controller.dispose();
      }
    });

    it('outlives a repaint in the language of the moment, and goes with its message or its topic', async () => {
      const { h, reply, note } = await pressed({ opened: 8, total: 11 });
      setLocale('zh-CN');
      h.controller.upsert({ ...reply, html: '<p>Edited files, again</p>' });
      expect(note()?.textContent).toMatch(/11 个文件.*8 个.*更改/);
      h.controller.drop('2:tc1');
      h.controller.upsert(reply);
      expect(note()).toBeNull();
      h.controller.dispose();

      const other = await pressed({ opened: 8, total: 11 });
      other.h.controller.resetForTopicSwitch('t2');
      other.h.resetMaps();
      other.h.controller.upsert(other.reply);
      expect(other.note()).toBeNull();
      other.h.controller.dispose();
    });
  });

  it('preserves incremental rendering on long conversations (220+ messages) when updating only the tail', () => {
    const h = makeHarness();
    const total = 220;
    const initial: TranscriptMessage[] = Array.from({ length: total }, (_, i) => ({
      id: `m${i}`,
      own: i % 2 === 0,
      html: `<p>message ${i}</p>`,
      at: 1000 + i,
    }));
    h.controller.reconcile(initial);
    expect(h.log.children.length).toBe(total);

    const elRefs = initial.map((_, i) => h.els[`2:m${i}`]!);
    const pRefs = elRefs.map((el) => el.querySelector('p')!);

    const appendSpy = vi.spyOn(h.log, 'appendChild');
    const enhanceSpy = vi.spyOn(h.controller.codeBlocks, 'enhance');

    // Stream-update only the last message via upsert & repaintKey.
    h.controller.upsert({
      id: `m${total - 1}`,
      own: false,
      html: `<p>message ${total - 1} streaming…</p>`,
      at: 1000 + total - 1,
    });
    expect(enhanceSpy).toHaveBeenCalledTimes(1);
    expect(appendSpy).not.toHaveBeenCalled();
    expect(h.els[`2:m${total - 1}`]?.querySelector('p')?.textContent).toBe(`message ${total - 1} streaming…`);

    // Reconcile the entire 220-message list with only the final message updated.
    const nextList = initial.map((m, i) =>
      i === total - 1 ? { ...m, html: `<p>message ${total - 1} final</p>` } : m,
    );
    h.controller.reconcile(nextList);

    // Every earlier message (0..218) kept its exact DOM wrapper and inner <p> node without re-appending.
    for (let i = 0; i < total - 1; i++) {
      expect(h.els[`2:m${i}`]).toBe(elRefs[i]);
      expect(h.els[`2:m${i}`]?.querySelector('p')).toBe(pRefs[i]);
    }
    expect(enhanceSpy).toHaveBeenCalledTimes(2);
    expect(appendSpy).not.toHaveBeenCalled();
    expect(h.els[`2:m${total - 1}`]?.querySelector('p')?.textContent).toBe(`message ${total - 1} final`);

    h.controller.dispose();
  });

  it('posts api/click for permission button cards and removes buttons once resolved', async () => {
    const h = makeHarness();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 202 }));
    const origFetch = globalThis.fetch;
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    try {
      h.controller.attachEvents(document);
      h.controller.upsert({
        id: 'perm1',
        html: '<p>Allow running <code>rm -rf tmp</code>?</p>',
        buttons: [
          { id: 'allow', label: 'Allow' },
          { id: 'deny', label: 'Deny' },
        ],
        at: 100,
      });

      const allowBtn = h.log.querySelector<HTMLButtonElement>('button[data-msg="perm1"][data-btn="allow"]')!;
      expect(allowBtn).not.toBeNull();
      allowBtn.click();
      await Promise.resolve();

      expect(allowBtn.disabled).toBe(true);
      expect(allowBtn.classList.contains('busy')).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(url).toBe('api/click');
      expect(JSON.parse(String(init.body))).toEqual({
        topic: 't1',
        messageId: 'perm1',
        buttonId: 'allow',
      });

      // Server edits the message to retire buttons after decision is recorded.
      h.controller.upsert({
        id: 'perm1',
        html: '<p>Allowed.</p>',
        buttons: [],
        at: 100,
      });
      expect(h.log.querySelectorAll('button[data-msg="perm1"]')).toHaveLength(0);
      expect(h.els['2:perm1']?.textContent).toContain('Allowed.');
    } finally {
      globalThis.fetch = origFetch;
      h.controller.dispose();
    }
  });

  it('batches bulk reconcile DOM appends and defers off-screen code highlighting to sweep', async () => {
    const h = makeHarness();
    const codeHtml = (n: number) =>
      `<div class="cb"><div class="cb-h"><span>ts</span></div><pre><code class="language-ts">const v${n} = ${n};</code></pre></div>`;
    const list: TranscriptMessage[] = Array.from({ length: 20 }, (_, i) => ({
      id: `m${i}`,
      own: false,
      html: codeHtml(i),
      at: 1000 + i,
    }));
    const appendSpy = vi.spyOn(h.log, 'appendChild');
    const enhanceSpy = vi.spyOn(h.controller.codeBlocks, 'enhance');
    h.controller.reconcile(list);

    expect(appendSpy).toHaveBeenCalledTimes(1);
    expect(h.log.children.length).toBe(20);
    expect(enhanceSpy).toHaveBeenCalledWith(h.els['2:m0'], { defer: true, skipHighlight: true, liveEl: null });
    expect(enhanceSpy).toHaveBeenCalledWith(h.els['2:m19'], { defer: true, skipHighlight: false, liveEl: null });

    h.controller.dispose();
  });

  it('lazily highlights #log code blocks via IntersectionObserver only when intersecting', async () => {
    const origIO = globalThis.IntersectionObserver;
    const observed = new Set<Element>();
    let ioCallback: IntersectionObserverCallback | null = null;
    class FakeIntersectionObserver {
      readonly root: Element | Document | null = null;
      readonly rootMargin = '600px 0px';
      readonly thresholds = [0];
      constructor(cb: IntersectionObserverCallback) {
        ioCallback = cb;
      }
      observe(el: Element) {
        observed.add(el);
      }
      unobserve(el: Element) {
        observed.delete(el);
      }
      disconnect() {
        observed.clear();
      }
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }
    globalThis.IntersectionObserver = FakeIntersectionObserver as unknown as typeof IntersectionObserver;
    const hlSpy = vi.fn((src: string) => [[0, src.length, 'tok-kw'] as const]);
    try {
      const { createCodeBlocksController } = await import('./code-blocks.js');
      const log = document.createElement('div');
      document.body.append(log);
      log.innerHTML =
        '<div data-k="2:m0"><div class="cb"><pre><code class="language-ts">const a = 1;</code></pre></div></div>' +
        '<div data-k="2:m1"><div class="cb"><pre><code class="language-ts">const b = 2;</code></pre></div></div>';
      const ctrl = createCodeBlocksController({
        log,
        getExtraRoots: () => [],
        getTopic: () => 't1',
        getTopics: () => [{ id: 't1', title: 'T1' }],
        codeView: () => Promise.resolve({ highlighter: () => Promise.resolve(hlSpy) }),
        getIcons: () => ICONS,
        copyText: (_s, cb) => cb(true),
      });
      const codes = Array.from(log.querySelectorAll('code'));
      ctrl.sweep();
      expect(observed.size).toBe(2);
      expect(hlSpy).not.toHaveBeenCalled();

      // Simulate only the second code block entering the viewport.
      ioCallback!(
        [{ target: codes[1]!, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
      await new Promise((r) => setTimeout(r, 0));
      expect(codes[1]!.hasAttribute('data-hl')).toBe(true);
      expect(codes[0]!.hasAttribute('data-hl')).toBe(false);
      expect(observed.has(codes[1]!)).toBe(false);
      expect(observed.has(codes[0]!)).toBe(true);

      ctrl.dispose();
      log.remove();
    } finally {
      globalThis.IntersectionObserver = origIO;
    }
  });

  it('toggles message actions on touch tap, switches/dismisses cleanly, and ignores interactive targets, selections, and mouse clicks', () => {
    const h = makeHarness();
    const composer = document.createElement('textarea');
    const outside = document.createElement('div');
    document.body.append(composer, outside);
    h.controller.attachEvents(document);

    h.controller.upsert({
      id: 'm1',
      html:
        '<p>Hello <a href="https://example.com">link</a></p>' +
        '<div class="cb"><div class="cb-h"><button type="button" class="cb-b">Copy</button></div><pre><code>x</code></pre></div>' +
        '<input type="text" class="inline-in" value="abc">',
      file: { name: 'pic.png', url: '/f/pic.png', image: true },
      at: 100,
    });
    h.controller.upsert({
      id: 'm2',
      own: true,
      html: '<div class="raw">My reply</div>',
      at: 200,
    });
    h.controller.upsert({
      id: 't1',
      kind: 'tools',
      html: '<div class="tools"><div class="tl"><span class="tl-c">Bash: "ls"</span></div></div>',
      at: 300,
    });

    const m1 = h.els['2:m1']!;
    const m2 = h.els['2:m2']!;
    const t1 = h.els['2:t1']!;

    const tap = (el: Element, pointerType: 'touch' | 'mouse' = 'touch'): void => {
      const down = new Event('pointerdown', { bubbles: true });
      Object.defineProperty(down, 'pointerType', { value: pointerType });
      el.dispatchEvent(down);
      const click = new MouseEvent('click', { bubbles: true, cancelable: true });
      Object.defineProperty(click, 'pointerType', { value: pointerType });
      el.dispatchEvent(click);
    };

    // Default: no message has .actions-open.
    expect(m1.classList.contains('actions-open')).toBe(false);
    expect(m2.classList.contains('actions-open')).toBe(false);

    // Desktop mouse click does NOT set .actions-open.
    tap(m1.querySelector('p')!, 'mouse');
    expect(m1.classList.contains('actions-open')).toBe(false);

    // Touch tap on message 1 reveals its actions.
    tap(m1.querySelector('p')!, 'touch');
    expect(m1.classList.contains('actions-open')).toBe(true);
    expect(m2.classList.contains('actions-open')).toBe(false);

    // Repainting message 1 while open preserves .actions-open.
    h.controller.upsert({
      id: 'm1',
      html:
        '<p>Hello updated <a href="https://example.com">link</a></p>' +
        '<div class="cb"><div class="cb-h"><button type="button" class="cb-b">Copy</button></div><pre><code>x</code></pre></div>' +
        '<input type="text" class="inline-in" value="abc">',
      file: { name: 'pic.png', url: '/f/pic.png', image: true },
      at: 100,
    });
    expect(m1.classList.contains('actions-open')).toBe(true);

    // Tapping "more" button in revealed action bar opens message menu without hiding the bar.
    const moreBtn = m1.querySelector<HTMLButtonElement>('[data-msg-act="more"]')!;
    tap(moreBtn, 'touch');
    expect(h.spies.openMessageMenu).toHaveBeenCalledWith('2:m1', moreBtn);
    expect(m1.classList.contains('actions-open')).toBe(true);

    // Tapping excluded interactive elements inside message does NOT hide or show actions.
    tap(m1.querySelector('a[href="https://example.com"]')!, 'touch');
    expect(m1.classList.contains('actions-open')).toBe(true);
    tap(m1.querySelector('.cb-b')!, 'touch');
    expect(m1.classList.contains('actions-open')).toBe(true);
    tap(m1.querySelector('.inline-in')!, 'touch');
    expect(m1.classList.contains('actions-open')).toBe(true);
    tap(m1.querySelector('img.shot')!, 'touch');
    expect(m1.classList.contains('actions-open')).toBe(true);
    tap(m1.querySelector('.files a')!, 'touch');
    expect(m1.classList.contains('actions-open')).toBe(true);

    // Tapping a tool line toggles the tool line without switching message actions.
    tap(t1.querySelector('.tl')!, 'touch');
    expect(t1.querySelector('.tl')?.classList.contains('open')).toBe(true);
    expect(t1.classList.contains('actions-open')).toBe(false);
    expect(m1.classList.contains('actions-open')).toBe(true);

    // Non-empty text selection prevents toggling message actions.
    const sel = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(m1.querySelector('p')!);
    sel.removeAllRanges();
    sel.addRange(range);
    tap(m1.querySelector('p')!, 'touch');
    expect(m1.classList.contains('actions-open')).toBe(true);
    sel.removeAllRanges();

    // Tapping message 2 switches .actions-open from message 1 to message 2.
    tap(m2.querySelector('.raw')!, 'touch');
    expect(m1.classList.contains('actions-open')).toBe(false);
    expect(m2.classList.contains('actions-open')).toBe(true);

    // Tapping the same message again collapses its actions.
    tap(m2.querySelector('.raw')!, 'touch');
    expect(m2.classList.contains('actions-open')).toBe(false);

    // Open again, then tapping empty #log space collapses it.
    tap(m2.querySelector('.raw')!, 'touch');
    expect(m2.classList.contains('actions-open')).toBe(true);
    tap(h.log, 'touch');
    expect(m2.classList.contains('actions-open')).toBe(false);

    // Open again, then tapping composer input collapses it.
    tap(m1.querySelector('p')!, 'touch');
    expect(m1.classList.contains('actions-open')).toBe(true);
    tap(composer, 'touch');
    expect(m1.classList.contains('actions-open')).toBe(false);

    // Open again, then tapping outside page area collapses it.
    tap(m1.querySelector('p')!, 'touch');
    expect(m1.classList.contains('actions-open')).toBe(true);
    tap(outside, 'touch');
    expect(m1.classList.contains('actions-open')).toBe(false);

    // Topic switch clears open state.
    tap(m1.querySelector('p')!, 'touch');
    expect(m1.classList.contains('actions-open')).toBe(true);
    h.controller.resetForTopicSwitch('t2');
    expect(m1.classList.contains('actions-open')).toBe(false);

    h.controller.dispose();
    composer.remove();
    outside.remove();
  });

  it('invalidates _sig in syncRewindButtons so a later paint restores enabled state', () => {
    const h = makeHarness();
    h.controller.upsert({
      id: 'u1',
      own: true,
      rewindTurn: 1,
      html: '<div class="raw">retry me</div>',
      at: 100,
    });

    const btn = (): HTMLButtonElement => h.els['2:u1']!.querySelector<HTMLButtonElement>('[data-msg-act="rewind"]')!;
    expect(btn().disabled).toBe(false);

    h.controller.syncRewindButtons(true);
    expect(btn().disabled).toBe(true);

    // Topic is idle in harness; repainting must not skip DOM write due to stale _sig.
    h.controller.paint('2:u1');
    expect(btn().disabled).toBe(false);

    h.controller.dispose();
  });

  it('clears saved scroll view anchor and returns dropped count in truncateFrom', () => {
    const h = makeHarness();
    h.controller.upsert({ id: 'u1', own: true, rewindTurn: 1, html: '<div class="raw">one</div>', at: 100 });
    h.controller.upsert({ id: 'a1', html: '<p>reply</p>', at: 101 });

    // Simulate scrolled-up viewport so saveView records an anchor on the topic.
    Object.defineProperty(h.log, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(h.log, 'clientHeight', { value: 200, configurable: true });
    h.log.scrollTop = 100;
    h.els['2:u1']!.getBoundingClientRect = () =>
      ({ top: 10, bottom: 60, left: 0, right: 200, width: 200, height: 50, x: 0, y: 10, toJSON: () => ({}) }) as DOMRect;
    h.els['2:a1']!.getBoundingClientRect = () =>
      ({ top: 60, bottom: 120, left: 0, right: 200, width: 200, height: 60, x: 0, y: 60, toJSON: () => ({}) }) as DOMRect;
    h.controller.scroll.saveView('t1', false);
    expect(h.controller.scroll.getSavedView('t1')).toBeDefined();

    const dropped = h.controller.truncateFrom('2:u1');
    expect(dropped).toBe(2);
    expect(h.controller.scroll.getSavedView('t1')).toBeUndefined();

    h.controller.dispose();
  });

  it('ticks live step elapsed time in place without replacing other bubble DOM nodes, pauses when hidden, and settles on completion', () => {
    vi.useFakeTimers();
    const startAt = new Date(2027, 0, 1, 14, 0, 0).getTime();
    vi.setSystemTime(startAt);
    setLocale('zh-CN');
    const h = makeHarness();
    h.topics[0] = { id: 't1', title: 'Topic 1', running: true };
    h.controller.attachEvents(document);

    try {
      const twoRows =
        '<div class="tools"><div class="tl">Read: a.ts<span class="tl-s">✓</span></div><div class="tl">Bash: npm test</div></div>';
      h.controller.upsert({ id: 'm1', kind: 'tools', html: twoRows, at: startAt, endedAt: startAt });
      const bubble = h.els['2:m1']!;
      const sumBefore = bubble.querySelector('.steps-sum')!;
      const rowBefore = bubble.querySelector('.tl')!;
      const elSpan = bubble.querySelector('.steps-el')!;
      expect(bubble.querySelector('.sa-spin')).not.toBeNull();
      expect(sumBefore.textContent).toContain('处理中');
      expect(elSpan.textContent).toBe('0s');

      // Advance 3 seconds: only .steps-el textContent updates; other DOM nodes are NOT replaced.
      vi.advanceTimersByTime(3_000);
      expect(elSpan.textContent).toBe('3s');
      expect(bubble.querySelector('.steps-sum')).toBe(sumBefore);
      expect(bubble.querySelector('.tl')).toBe(rowBefore);
      expect(bubble.querySelector('.steps-el')).toBe(elSpan);

      // Hidden tab pauses ticking; returning visible catches up immediately.
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      vi.advanceTimersByTime(5_000);
      expect(elSpan.textContent).toBe('3s');

      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      expect(elSpan.textContent).toBe('8s');

      // Interrupted / finished turn stops spinning, shows duration and completion time.
      const endAt = startAt + 12_000;
      h.controller.upsert({ id: 'm1', kind: 'tools', html: twoRows, at: startAt, endedAt: endAt });
      h.topics[0] = { id: 't1', title: 'Topic 1', running: false };
      h.controller.syncRewindButtons(false);

      expect(bubble.querySelector('.sa-spin')).toBeNull();
      expect(bubble.querySelector('.steps-sum')?.textContent).toContain('已处理');
      expect(bubble.querySelector('.steps-dur')?.textContent).toBe('12s');
      expect(bubble.querySelector('.steps-el')).toBeNull();
      expect(bubble.querySelector('.t')?.textContent).toContain('14:00');
    } finally {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      h.controller.dispose();
      setLocale('en');
      vi.useRealTimers();
    }
  });

  it('handles single-step live spinner/timer and clock skew without negative elapsed', () => {
    vi.useFakeTimers();
    const startAt = new Date(2027, 0, 1, 14, 5, 0).getTime();
    // Browser clock 5s behind gateway clock.
    vi.setSystemTime(startAt - 5_000);
    const h = makeHarness();
    h.topics[0] = { id: 't1', title: 'Topic 1', running: true };
    h.controller.attachEvents(document);

    try {
      const oneRow = '<div class="tools"><div class="tl">Bash: sleep 5</div></div>';
      h.controller.upsert({ id: 'm1', kind: 'tools', html: oneRow, at: startAt, endedAt: startAt });
      const bubble = h.els['2:m1']!;
      expect(bubble.classList.contains('one')).toBe(true);
      expect(bubble.querySelector('.sa-spin')).not.toBeNull();
      expect(bubble.querySelector('.steps-el')?.textContent).toBe('0s');

      // Gateway revised at startAt + 4s while browser is still behind: floor is 4s, never 0s/negative.
      h.controller.upsert({ id: 'm1', kind: 'tools', html: oneRow, at: startAt, endedAt: startAt + 4_000 });
      expect(bubble.querySelector('.steps-el')?.textContent).toBe('4s');

      // Switching topics stops the ticker cleanly.
      const clearSpy = vi.spyOn(globalThis, 'clearInterval');
      h.controller.resetForTopicSwitch('t2');
      expect(clearSpy).toHaveBeenCalledTimes(1);
      clearSpy.mockRestore();
    } finally {
      h.controller.dispose();
      vi.useRealTimers();
    }
  });
});
