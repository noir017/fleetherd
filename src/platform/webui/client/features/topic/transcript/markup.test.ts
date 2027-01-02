import { describe, expect, it } from 'vitest';
import { workdirPickerHtml } from '../../../components/workdirpicker/index.js';
import {
  allToggle,
  clock,
  failedActions,
  foldLines,
  labelWidth,
  lineOpen,
  navLabel,
  reactionMark,
  renderMenu,
  renderMsgMarkup,
  stuck,
  TASK_LINES,
  turnChangeRow,
  workdirPicker,
} from './markup.js';
import type { TranscriptIcons, TranscriptMessage } from './types.js';

const ICONS: TranscriptIcons = {
  icon: {
    chevronLeft: '<L>',
    chevronRight: '<R>',
    diff: '<D>',
    folder: '<F>',
    home: '<H>',
    arrowUp: '<U>',
    check: '<C>',
    search: '<S>',
  },
  mark: { '●': '<DOT>', '☑': '<CHK>' },
  reaction: { '👀': '<EYE>' },
};

describe('markup helpers', () => {
  it('computes CJK-aware labelWidth and formats navLabel / reactionMark', () => {
    expect(labelWidth('abc')).toBe(3);
    expect(labelWidth('中文a')).toBe(5);
    expect(navLabel('◀ Back', ICONS)).toBe('<L> Back');
    expect(navLabel('Next ▶', ICONS)).toBe('Next <R>');
    expect(navLabel('Plain', ICONS)).toBe('Plain');
    expect(reactionMark('👀️', ICONS)).toBe('<EYE>');
    expect(reactionMark('🎉', ICONS)).toBe('🎉');
    expect(clock(new Date(2026, 0, 1, 9, 5).getTime())).toBe('09:05');
  });

  it('handles tool line folding and allToggle', () => {
    const opened = { '1:t1': { all: false, lines: { '1': true } } };
    expect(lineOpen(undefined, 0)).toBe(false);
    expect(lineOpen(opened['1:t1'], 0)).toBe(false);
    expect(lineOpen(opened['1:t1'], 1)).toBe(true);
    const folded = foldLines('1:t1', '<div class="tl">a</div><div class="tl">b</div>', opened);
    expect(folded).toBe('<div class="tl" data-i="0">a</div><div class="tl open" data-i="1">b</div>');
    expect(allToggle('1:t1', opened)).toContain('data-tl-all="1:t1"');
  });

  it('renders menu grid with nav separation and column width cap', () => {
    const msg: TranscriptMessage = {
      id: 'm1',
      html: '',
      at: 0,
      buttons: [
        { id: 'b1', label: '● Current' },
        { id: 'b2', label: 'a'.repeat(60) },
        { id: 'b3', label: '◀ Back' },
      ],
    };
    const html = renderMenu(msg, ICONS);
    expect(html).toContain('--cw:40ch;--mk:1');
    expect(html).toContain('class="on"><span class="mk"><DOT></span> Current');
    expect(html).toContain('<div class="nav"><button type="button" data-msg="m1" data-btn="b3"><L> Back</button></div>');
  });

  it('renders turnChangeRow only when git window is available', () => {
    const msg: TranscriptMessage = {
      id: 'm1',
      html: '<p>done</p>',
      at: 0,
      turnChanges: { turn: 3, files: 2, additions: 10, deletions: 4, truncated: true },
    };
    expect(turnChangeRow(msg, ICONS, false)).toBe('');
    const html = turnChangeRow(msg, ICONS, true);
    expect(html).toContain('data-turns="3"');
    expect(html).toContain('+10');
    expect(html).toContain('-4+');
  });

  it('renders workdirPicker with filter when >= 6 entries', () => {
    const entries = Array.from({ length: 6 }, (_, i) => ({
      name: `dir-${i}`,
      path: `/ws/dir-${i}`,
      enterId: `e${i}`,
      pickId: `p${i}`,
      current: i === 0,
    }));
    const msg: TranscriptMessage = {
      id: 'm2',
      html: '',
      at: 0,
      workdir: {
        agentId: 'claude',
        host: 'devbox',
        browsing: '/ws',
        breadcrumbs: [
          { name: '/', path: '/', buttonId: 'c0' },
          { name: 'ws', path: '/ws', buttonId: 'c1' },
        ],
        parent: { path: '/', buttonId: 'up' },
        home: { path: '/ws', buttonId: 'home' },
        refreshId: 'wdf:r1:0',
        selectCurrent: { path: '/ws', buttonId: 'cur', current: true, root: true },
        entries,
        truncated: 2,
      },
    };
    const html = workdirPicker(msg, ICONS);
    expect(html).toContain('class="wd-picker"');
    expect(html).not.toContain('wd-cur');
    expect(html).not.toContain('wd-pick-cur');
    expect(html).toContain('class="wd-choose wd-pick-bar on" data-msg="m2" data-btn="cur"');
    expect(html).toContain('class="wd-act wd-refresh" data-msg="m2" data-btn="wdf:r1:0"');
    expect(html).toContain('class="wd-q"');
    expect(html).toContain('class="wd-more"');
    expect(html).toContain('devbox');

    const launchOpen = workdirPickerHtml(
      { ...msg.workdir!, selectCurrent: { path: '/home/me/projects', buttonId: 'wdr:0', current: false, root: false } },
      ICONS,
      { kind: 'launch' },
    );
    expect(launchOpen).not.toContain('wd-cur');
    expect(launchOpen).toContain('class="wd-choose wd-pick-bar" data-wd-pick="/home/me/projects"');
    expect(launchOpen).toContain('class="wd-act wd-refresh" data-wd-refresh="/ws"');
    expect(launchOpen).toContain('data-launch-unfold="workdir" hidden');

    const launchFolded = workdirPickerHtml(
      { ...msg.workdir!, selectCurrent: { path: '/home/me/projects', buttonId: 'wdr:0', current: true, root: false } },
      ICONS,
      { kind: 'launch', folded: true, selectedPath: '/home/me/projects' },
    );
    expect(launchFolded).toContain('class="wd-picker folded"');
    expect(launchFolded).toContain('class="wd-body" hidden');
    expect(launchFolded).toContain('class="wd-hint" hidden');
    expect(launchFolded).toContain('<div class="wd-selected"><code class="wd-path" title="/home/me/projects">/home/me/projects</code></div>');
    expect(launchFolded).toContain('data-launch-unfold="workdir">');
  });

  it('links the URLs in the words a person sent, and changes nothing else about them', () => {
    const ctx = { icons: ICONS, opened: {}, canOpenGit: false, hasOutbox: () => false, isBtwHeld: () => false, btwLineMarkup: () => ({ cls: '', h: '' }), showMessageActions: false };
    const typed = '看 https://e.com/a?x=1&amp;y=2，&lt;b&gt;\n  - *not* a list  httpx';
    const html = `<div class="raw">${typed}</div><div class="files"><span class="chip">https://e.com/n.txt</span></div>`;
    const own: TranscriptMessage = { id: 'm1', own: true, html, at: 0 };
    const h = renderMsgMarkup('1:m1', own, false, ctx).h;
    const link = '<a href="https://e.com/a?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">https://e.com/a?x=1&amp;y=2</a>';
    expect(h.match(/<a /g)).toHaveLength(1);
    expect(h).toContain(link);
    expect(h.replace(/<a [^>]*>|<\/a>/g, '')).toContain(html);
    // What copy, quote and rewind read is untouched.
    expect(own.html).toBe(html);
    expect(renderMsgMarkup('1:m2', { ...own, own: false }, false, ctx).h).not.toContain('<a ');
  });

  it('renders stuck failedActions, drops buttons on history messages, and keeps a view the server restored', () => {
    const failed: TranscriptMessage = {
      id: 'p:n1',
      own: true,
      html: '<div class="raw">hi</div>',
      at: 0,
      _local: true,
      _state: 'failed',
      _nonce: 'n1',
    };
    expect(stuck(failed)).toBe(true);
    expect(failedActions(failed, true)).toContain('data-retry="n1"');
    expect(failedActions(failed, false)).not.toContain('data-retry=');

    const fileMsg: TranscriptMessage = {
      id: 'm3',
      html: '<p>log</p>',
      at: 0,
      file: { name: 'a.png', url: '/f/a.png', image: true, view: '/v/a.png' },
      buttons: [{ id: 'ok', label: 'OK' }],
    };
    const live = renderMsgMarkup('1:m3', fileMsg, false, {
      icons: ICONS,
      opened: {},
      canOpenGit: false,
      hasOutbox: () => false,
      isBtwHeld: () => false,
      btwLineMarkup: () => ({ cls: '', h: '' }),
    });
    expect(live.h).toContain('data-view="/v/a.png"');
    expect(live.h).toContain('data-btn="ok"');

    const hist = renderMsgMarkup('1:m3', fileMsg, true, {
      icons: ICONS,
      opened: {},
      canOpenGit: false,
      hasOutbox: () => false,
      isBtwHeld: () => false,
      btwLineMarkup: () => ({ cls: '', h: '' }),
    });
    expect(hist.cls).toContain('hist');
    // `view` on an earlier run's message means its file survived the restart (WebRoom.useDownloads).
    expect(hist.h).toContain('data-view="/v/a.png"');
    expect(hist.h).not.toContain('data-btn=');
  });

  it('draws a compaction as a line across the transcript: its words and the time, no actions', () => {
    const m: TranscriptMessage = { id: 'm4', kind: 'compaction', html: '<p>Compacting the context…</p>', at: 0 };
    const ctx = { icons: ICONS, opened: {}, canOpenGit: false, hasOutbox: () => false, isBtwHeld: () => false, btwLineMarkup: () => ({ cls: '', h: '' }) };
    expect(renderMsgMarkup('1:m4', m, false, ctx)).toEqual({
      cls: 'm compaction',
      h: `<div class="b"><p>Compacting the context…</p></div><div class="t">${clock(0)}</div>`,
    });
    expect(renderMsgMarkup('1:m4', m, true, ctx).cls).toBe('m compaction hist');
  });

  it('folds a long task handed to an agent, never one a person is asked to start', () => {
    const lines = (n: number): string => Array.from({ length: n }, (_, i) => `<p>line ${i}</p>`).join('');
    const ctx = { icons: ICONS, opened: {}, canOpenGit: false, hasOutbox: () => false, isBtwHeld: () => false, btwLineMarkup: () => ({ cls: '', h: '' }) };
    const draw = (over: Partial<TranscriptMessage>, opened = {}): string =>
      renderMsgMarkup('1:m5', { id: 'm5', kind: 'dispatch', html: lines(TASK_LINES + 1), at: 0, ...over }, false, { ...ctx, opened }).h;
    expect(draw({})).toContain('<div class="b cut">');
    expect(draw({})).toContain('data-tl-all="1:m5"');
    expect(draw({ html: `<p>${'word '.repeat(300)}</p>` })).toContain('class="b cut"');
    expect(draw({}, { '1:m5': { all: true, lines: {} } })).toMatch(/<div class="b">.*data-tl-all/s);
    for (const whole of [{ html: lines(TASK_LINES) }, { kind: undefined }, { buttons: [{ id: 'start', label: 'Start' }] }]) {
      expect(draw(whole)).not.toMatch(/b cut|data-tl-all/);
    }
  });

  it('renders live elapsed timer without clock time while running, and completion time + duration once done', () => {
    const ctx = { icons: ICONS, opened: {}, canOpenGit: false, hasOutbox: () => false, isBtwHeld: () => false, btwLineMarkup: () => ({ cls: '', h: '' }) };
    const startAt = new Date(2027, 0, 1, 10, 0, 0).getTime();
    const endAt = new Date(2027, 0, 1, 10, 2, 15).getTime();
    const twoRows = '<div class="tools"><div class="tl">Read: a.ts<span class="tl-s">✓</span></div><div class="tl">Bash: ls</div></div>';
    const oneRow = '<div class="tools"><div class="tl">Bash: ls</div></div>';

    const liveFolded = renderMsgMarkup('1:t1', { id: 't1', kind: 'tools', html: twoRows, at: startAt, endedAt: endAt }, false, {
      ...ctx,
      liveSteps: () => true,
    });
    expect(liveFolded.h).toContain('class="sa-spin"');
    expect(liveFolded.h).toContain(`data-steps-since="${startAt}"`);
    expect(liveFolded.h).not.toContain(clock(startAt));
    expect(liveFolded.h).not.toContain(clock(endAt));

    const liveOne = renderMsgMarkup('1:t2', { id: 't2', kind: 'tools', html: oneRow, at: startAt, endedAt: endAt }, false, {
      ...ctx,
      liveSteps: () => true,
    });
    expect(liveOne.cls).toContain('one');
    expect(liveOne.h).toContain('class="sa-spin"');
    expect(liveOne.h).toContain(`data-steps-since="${startAt}"`);
    expect(liveOne.h).not.toContain(clock(startAt));

    const doneFolded = renderMsgMarkup('1:t1', { id: 't1', kind: 'tools', html: twoRows, at: startAt, endedAt: endAt }, false, {
      ...ctx,
      liveSteps: () => false,
    });
    expect(doneFolded.h).not.toContain('sa-spin');
    expect(doneFolded.h).toContain('2m 15s');
    expect(doneFolded.h).toContain(clock(endAt));
    expect(doneFolded.h).not.toContain(clock(startAt));

    const doneOne = renderMsgMarkup('1:t2', { id: 't2', kind: 'tools', html: oneRow, at: startAt, endedAt: endAt }, false, {
      ...ctx,
      liveSteps: () => false,
    });
    expect(doneOne.h).not.toContain('sa-spin');
    expect(doneOne.h).toContain(clock(endAt));
    expect(doneOne.h).not.toContain(clock(startAt));

    // Legacy tool message without endedAt keeps m.at and does not fabricate a duration.
    const legacy = renderMsgMarkup('1:t3', { id: 't3', kind: 'tools', html: twoRows, at: startAt }, false, {
      ...ctx,
      liveSteps: () => false,
    });
    expect(legacy.h).toContain(clock(startAt));
    expect(legacy.h).not.toContain('steps-dur');
  });
});
