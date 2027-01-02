// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { Emitter } from '../../base/event.js';
import type { TopicInfo } from '../../plugins/api.js';
import {
  buildTopicEditorDom,
  createTopicEditorPanel,
  DEFAULT_TOPIC_EDITOR_ICONS,
  type TopicPanelInitContext,
  type TopicPanelRef,
} from './editor/index.js';
import { statusSegments } from './status/format.js';
import { createTopicStatusController } from './status/index.js';
import { launchHtml } from './transcript/banners.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const STYLES_DIR = path.resolve(THIS_DIR, '../../styles');

function makeInitContext(id: string): TopicPanelInitContext {
  const vis = new Emitter<boolean>();
  const dims = new Emitter<{ readonly width: number; readonly height: number }>();
  const api: TopicPanelRef = {
    id,
    group: 'main',
    params: undefined,
    onDidVisibilityChange: vis.event,
    onDidDimensionsChange: dims.event,
    setTitle: vi.fn(),
    setBadge: vi.fn(),
    focus: vi.fn(),
    close: vi.fn(),
  };
  return { id, api };
}

describe('wb2-chat topic editor alignment', () => {
  it('builds status row with dir, power button, model sheet grab handle, and responsive send/stop icons', () => {
    const els = buildTopicEditorDom(document, DEFAULT_TOPIC_EDITOR_ICONS);
    expect(els.statusRowEl.contains(els.statusEl)).toBe(true);
    expect(els.statusRowEl.contains(els.dirEl)).toBe(true);
    expect(els.statusRowEl.contains(els.powerBtn)).toBe(true);
    expect(els.modelPop.querySelector('.mp-grab')).not.toBeNull();
    expect(els.sendBtn.querySelector('.wb-send-label')).not.toBeNull();
    expect(els.sendBtn.querySelector('.wb-send-icon svg')).not.toBeNull();
    expect(els.stopBtn.querySelector('.wb-send-label')).not.toBeNull();
    expect(els.stopBtn.querySelector('.wb-send-icon svg')).not.toBeNull();
  });

  it('updates statusRow harness, dir label, power button visibility, and sends /kill on power click', () => {
    const command = vi.fn();
    let topic: TopicInfo = {
      id: 't1',
      title: 'Refactor webui panels',
      lastAt: Date.now(),
      live: true,
      running: true,
      dir: { name: 'fleetherd', path: '~/work/fleetherd' },
      agent: { id: 'claude', harness: 'claude' },
    };

    const panel = createTopicEditorPanel({
      getTopicInfo: () => topic,
      controllers: {
        createComposer: () =>
          ({
            stashDraft: vi.fn(),
            loadDraft: vi.fn(),
            grow: vi.fn(),
            suggest: vi.fn(),
            command,
            copyTopicRef: vi.fn(),
            dispose: vi.fn(),
          }) as unknown as NonNullable<ReturnType<typeof createTopicEditorPanel>['composer']>,
      },
    });
    panel.init('t1', makeInitContext('p1'));

    expect(panel.els.statusRowEl.dataset.harness).toBe('claude');
    expect(panel.els.dirEl.hidden).toBe(false);
    // The chip shows the last folder; the whole path is the title and what a screen reader hears.
    expect(panel.els.dirNameEl.textContent).toBe('fleetherd');
    expect(panel.els.dirEl.style.getPropertyValue('--n')).toBe('9');
    expect(panel.els.dirNameEl.getAttribute('aria-hidden')).toBe('true');
    expect(panel.els.dirEl.title).toBe('~/work/fleetherd');
    expect(panel.els.dirFullEl.textContent).toBe('Working directory: ~/work/fleetherd');
    expect(panel.els.dirFullEl.className).toBe('wb-sr-only');
    expect(panel.els.dirEl.querySelector('svg.ic-folder')).not.toBeNull();
    expect(panel.els.powerBtn.hidden).toBe(false);
    expect(panel.els.composerForm.classList.contains('is-running')).toBe(true);

    panel.els.powerBtn.click();
    expect(command).toHaveBeenCalledWith('/kill');

    // A directory without a short name is cut to its last folder here; one with none stays whole.
    topic = { ...topic, dir: { name: '', path: '/srv/apps/web-store/' } };
    panel.refreshHeader();
    expect(panel.els.dirNameEl.textContent).toBe('web-store');
    expect(panel.els.dirEl.title).toBe('/srv/apps/web-store/');
    topic = { ...topic, dir: { name: '', path: '/' } };
    panel.refreshHeader();
    expect(panel.els.dirNameEl.textContent).toBe('/');

    topic = { ...topic, live: false, running: false, dir: undefined, agent: undefined };
    panel.refreshHeader();
    expect(panel.els.powerBtn.hidden).toBe(true);
    expect(panel.els.dirEl.hidden).toBe(true);
    expect(panel.els.dirFullEl.textContent).toBe('');
    expect(panel.els.statusRowEl.dataset.harness).toBeUndefined();
    expect(panel.els.composerForm.classList.contains('is-running')).toBe(false);
    panel.dispose();
  });

  it('wraps agent name and middot separators in statusSegments for desktop/mobile styling', () => {
    const html = statusSegments(
      { agent: 'claude', model: 'sonnet-5.5', effort: 'high' },
      Date.now(),
      false,
      { fallbackOptions: [], openModel: false, openOptId: null },
    );
    // Its length rides along, for the phone's shrink floor (composer.css).
    expect(html).toContain('<span class="st-agent" style="--n:6">claude</span>');
    expect(html).toContain('<span class="st-sep"> · </span>');
    expect(html).toContain('<button type="button" class="st-model st-opt st-eff" data-effort="1"');
    expect(html).toContain('<span class="st-mtext">high</span>');
  });

  it('renders harness badge and mobile checkmark in new-topic launchHtml', () => {
    const html = launchHtml(
      {
        current: 'claude',
        groups: [
          {
            name: 'gateway',
            agents: [
              { id: 'claude', harness: 'claude', kind: 'Claude Code', model: 'sonnet-5.5' },
              { id: 'custom-a', harness: 'custom', kind: 'node' },
            ],
          },
        ],
      },
      { icon: { check: '<svg class="chk"/>', offline: '<svg class="off"/>' }, mark: {}, reaction: {} },
      { offSince: () => 0, offWhen: () => '', offTitle: () => '' },
    );
    expect(html).toContain('<span class="ac-hc h-claude">claude</span>');
    expect(html).toContain('<span class="ac-check" aria-hidden="true"><svg class="chk"/></span>');
    expect(html).toContain('Claude Code</span><span class="ac-sep" aria-hidden="true"> · </span><span class="ac-model"');
    expect(html).not.toContain('h-custom');
  });

  it('keeps where both phone lines were scrolled when the status repaints', () => {
    const els = buildTopicEditorDom(document, DEFAULT_TOPIC_EDITOR_ICONS);
    document.body.append(els.root);
    const status = createTopicStatusController({
      statusEl: els.statusEl,
      pendingQueueEl: els.pendingQueueEl,
      modelPopEls: els,
      getTopic: () => 't1',
      isSynced: () => true,
      hasLauncher: () => false,
      hasMessages: () => true,
      narrow: () => true,
      getIcons: () => ({ check: '' }) as never,
      inl: (s) => s,
      setNote: vi.fn(),
      onRetireLocalNonce: vi.fn(),
      onRecallContent: vi.fn(),
      now: () => 1_700_000_000_000,
    });
    const base = {
      agent: 'cc',
      model: 'opus',
      context: { used: 50_000, size: 200_000 },
      cost: { amount: 0.25, currency: 'USD' },
    };
    status.setStatus(base);
    const who = els.statusEl.querySelector<HTMLElement>('.st-who')!;
    who.scrollLeft = 120;
    els.statusEl.querySelector<HTMLElement>('.st-info')!.scrollLeft = 40;

    status.setStatus({ ...base, cost: { amount: 0.5, currency: 'USD' } });
    // Repainted: new elements, put back where the reader had them.
    expect(els.statusEl.querySelector('.st-who')).not.toBe(who);
    expect(els.statusEl.querySelector<HTMLElement>('.st-who')!.scrollLeft).toBe(120);
    expect(els.statusEl.querySelector<HTMLElement>('.st-info')!.scrollLeft).toBe(40);
    expect(els.statusEl.textContent).toContain('$0.50');
    status.dispose();
    els.root.remove();
  });

  it('includes mobile duplicate-header suppression, own bubble, and model sheet rules in CSS', () => {
    const transcriptCss = fs.readFileSync(path.join(STYLES_DIR, 'transcript.css'), 'utf8');
    const composerCss = fs.readFileSync(path.join(STYLES_DIR, 'composer.css'), 'utf8');
    const workbenchCss = fs.readFileSync(path.join(STYLES_DIR, 'workbench.css'), 'utf8');
    expect(workbenchCss).toContain('.wb-root[data-wb-mode="mobile"] .wb-shell.is-single-topic .wb-group-head');
    expect(transcriptCss).toContain('border-radius:18px 18px 4px 18px');
    expect(composerCss).toContain('.wb-topic-editor .mp-grab');
    expect(composerCss).toContain('.wb-topic-editor .wb-topic-status-row .st-sep{display:none}');
  });

  it('hides touch message action bars by default, reveals on .actions-open/focus-within, and reserves own-bubble spacing only when shown', () => {
    const transcriptCss = fs.readFileSync(path.join(STYLES_DIR, 'transcript.css'), 'utf8');
    const hoverNoneIdx = transcriptCss.indexOf('@media(hover:none){.msg-actions{');
    const mobileStart = transcriptCss.indexOf('@media (max-width: 640px) {');
    expect(hoverNoneIdx).toBeGreaterThan(-1);
    expect(mobileStart).toBeGreaterThan(hoverNoneIdx);

    const hoverNoneLine = transcriptCss.slice(hoverNoneIdx, transcriptCss.indexOf('\n', hoverNoneIdx));
    expect(hoverNoneLine).toContain('opacity:0;pointer-events:none');
    // Filling in a form is no sign of wanting the bar, which would push down what is under the card.
    expect(hoverNoneLine).toContain('.m.actions-open>.msg-actions,.m:not(:has(.ask-form)):focus-within>.msg-actions,.msg-actions:focus-within{');

    const mobileBlock = transcriptCss.slice(mobileStart, transcriptCss.indexOf('\n}', mobileStart));
    expect(mobileBlock).toContain(
      '.wb-topic-editor .m.own>.msg-actions{position:absolute;top:calc(100% + 24px);right:0;left:auto;margin-top:0;width:max-content}',
    );
    expect(mobileBlock).not.toContain('.wb-topic-editor .m.own:has(>.msg-actions){margin-bottom:');
    expect(mobileBlock).toContain('.wb-topic-editor .m.own.actions-open:has(>.msg-actions)');
    expect(mobileBlock).toContain('.wb-topic-editor .m.own:focus-within:has(>.msg-actions){margin-bottom:74px}');
    expect(transcriptCss).toContain('.wb-topic-editor .m.own>.t{position:absolute;top:100%;');
    expect(mobileBlock).toContain('flex-wrap:nowrap;white-space:nowrap');
    expect(mobileBlock).toContain('.wb-topic-editor .msg-act-btn{flex:none;width:28px;height:26px}');
    expect(transcriptCss).toContain('.wb-topic-editor .b>.tools{border:1px solid var(--fh-line);');
  });

  it('keeps the phone status strip to two sideways-scrolling lines, the way to end the agent on the first', () => {
    const composerCss = fs.readFileSync(path.join(STYLES_DIR, 'composer.css'), 'utf8');
    const mobileStart = composerCss.indexOf('@media (max-width: 640px) {');
    expect(mobileStart).toBeGreaterThan(-1);
    const mobileBlock = composerCss.slice(mobileStart);
    const desktop = composerCss.slice(0, mobileStart);

    const lines = /\.wb-topic-editor :is\(\.st-who,\.st-info\)\{([^}]*)\}/.exec(mobileBlock)?.[1] ?? '';
    expect(lines).toContain('flex-wrap:nowrap');
    expect(lines).toContain('overflow-x:auto');
    expect(lines).toContain('scrollbar-width:none');
    expect(mobileBlock).toContain('.wb-topic-editor .wb-topic-power{order:3;');
    expect(mobileBlock).toContain('.wb-topic-editor .st-info{order:4;flex:1 0 100%;');
    expect(mobileBlock).toContain('.wb-topic-editor .st-info>.st-cost{order:1}');
    // None of it leaks onto the desktop row, which wraps.
    expect(desktop).not.toContain('overflow-x:auto');
    expect(desktop).toMatch(/\.wb-topic-editor \.wb-topic-status-row\{display:flex;flex-wrap:wrap;/);
  });

  it('gives the text a row of its own where the composer is narrow, whatever the window', () => {
    const composerCss = fs.readFileSync(path.join(STYLES_DIR, 'composer.css'), 'utf8');
    expect(composerCss).toMatch(/#composer,\.wb-topic-composer\{[^}]*container-type:inline-size/);
    const narrow = composerCss.slice(composerCss.indexOf('@container (max-width:620px){'));
    expect(narrow).toMatch(/#row\{flex-wrap:wrap;/);
    expect(narrow).toMatch(/#input\{order:-2;flex:0 0 100%;/);
  });
});
