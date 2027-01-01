import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import type { FleetherdUI, UiBottomSheetOptions, UiConfirmDialogOptions, UiDialogOptions, UiGroupedListOptions, UiRadioGroupOptions, WebviewClient } from 'fleetherd-webview-sdk';
import type { Board, Summary } from './api.js';

let settingsMod: typeof import('./settings.js');
let apiMod: typeof import('./api.js');
let i18nMod: typeof import('./i18n.js');
let lit: typeof import('lit-html');

before(async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<!doctype html><body></body>');
  const g = globalThis as Record<string, unknown>;
  for (const k of [
    'window',
    'document',
    'Node',
    'HTMLElement',
    'HTMLInputElement',
    'HTMLTextAreaElement',
    'HTMLSelectElement',
    'Event',
    'MouseEvent',
    'KeyboardEvent',
    'DocumentFragment',
    'Element',
    'Comment',
    'Text',
  ]) {
    g[k] = k === 'window' ? dom.window : (dom.window as unknown as Record<string, unknown>)[k];
  }
  lit = await import('lit-html');
  apiMod = await import('./api.js');
  i18nMod = await import('./i18n.js');
  settingsMod = await import('./settings.js');
});

interface OpenOverlay {
  readonly kind: 'dialog' | 'sheet';
  readonly el: HTMLElement;
  readonly mayClose?: () => boolean;
  readonly close: () => void;
  tryClose(): boolean;
}

function fakeUi(opts: {
  toasts: string[];
  confirmResult: () => boolean;
  confirmCalls: UiConfirmDialogOptions[];
  overlays: OpenOverlay[];
}): FleetherdUI {
  const { html, nothing, render } = lit;
  const openOverlay = (kind: 'dialog' | 'sheet', o: { title?: string; body?: unknown; className?: string; mayClose?: () => boolean; onClose?: (confirmed: boolean) => void }) => {
    const el = document.createElement('div');
    el.className = `${kind === 'dialog' ? 'fh-dialog' : 'fh-sheet'} ${o.className ?? ''}`.trim();
    document.body.append(el);
    render(html`<div class="fh-overlay-title">${o.title ?? ''}</div><div class="fh-overlay-body">${o.body ?? nothing}</div>`, el);
    let open = true;
    const close = () => {
      if (!open) return;
      open = false;
      el.remove();
      const idx = opts.overlays.indexOf(entry);
      if (idx >= 0) opts.overlays.splice(idx, 1);
      o.onClose?.(false);
    };
    const entry: OpenOverlay = {
      kind,
      el,
      mayClose: o.mayClose,
      close,
      tryClose() {
        if (o.mayClose && !o.mayClose()) return false;
        close();
        return true;
      },
    };
    opts.overlays.push(entry);
    return {
      el,
      isOpen: () => open,
      setLoading() {},
      setError() {},
      close,
      dispose: close,
    };
  };

  return {
    html,
    nothing,
    render,
    icon: (name: string) => `<span class="ic" data-ic="${name}"></span>`,
    renderNotice: (o: { tone?: string; title?: string; message: unknown; actions?: unknown }) =>
      html`<div class=${`fh-notice is-${o.tone ?? 'info'}`}>${o.title ? html`<strong class="fh-notice-title">${o.title}</strong>` : nothing}<div class="fh-notice-msg">${o.message}</div>${o.actions ?? nothing}</div>`,
    renderFieldRow: (o: { label: string; control: unknown; hint?: string }) =>
      html`<div class="fh-field"><label>${o.label}</label><div class="fh-ctrl">${o.control}</div>${o.hint ? html`<div class="fh-hint">${o.hint}</div>` : nothing}</div>`,
    renderSelect: (o: { value: string; options: readonly { value: string; label: string }[]; disabled?: boolean; onChange: (v: string) => void }) =>
      html`<select ?disabled=${!!o.disabled} @change=${(ev: Event) => o.onChange((ev.target as HTMLSelectElement).value)}>
        ${o.options.map((opt) => html`<option value=${opt.value} ?selected=${opt.value === o.value}>${opt.label}</option>`)}
      </select>`,
    renderGroupedList: (o: UiGroupedListOptions) =>
      html`<section class="fh-mgroup-section">
        ${o.header ? html`<div class="fh-mgroup-head">${o.header}</div>` : nothing}
        <div class="fh-mgroup">
          ${o.items.map((item) => {
            const cls = `fh-mgroup-item${item.onClick ? ' is-clickable' : ''}${item.className ? ` ${item.className}` : ''}`;
            const inner = html`
              <span class="fh-mgroup-main"><span class="fh-mgroup-label">${item.label}</span></span>
              ${item.value !== undefined ? html`<span class="fh-mgroup-val">${item.value}</span>` : nothing}
              ${item.chevron ? html`<span class="fh-mgroup-chev">&gt;</span>` : nothing}
              ${item.note ? html`<small class=${`fh-mgroup-note is-${item.note.tone}`}>${item.note.text}</small>` : nothing}
            `;
            return item.onClick
              ? html`<button type="button" class=${cls} data-group-item=${item.id} aria-haspopup=${item.dialog ? 'dialog' : nothing} @click=${item.onClick}>${inner}</button>`
              : html`<div class=${cls} data-group-item=${item.id}>${inner}</div>`;
          })}
        </div>
        ${o.footer ? html`<div class="fh-mgroup-foot">${o.footer}</div>` : nothing}
      </section>`,
    renderRadioGroup: (o: UiRadioGroupOptions) =>
      html`<div class=${`fh-mgroup fh-radio-group ${o.className ?? ''}`.trim()} role="radiogroup" aria-label=${o.ariaLabel ?? ''}>
        ${o.options.map((opt) => {
          const checked = opt.value === o.value;
          return html`<button type="button" class=${`fh-mgroup-item fh-radio-item${checked ? ' is-selected' : ''}`} role="radio" data-radio-value=${opt.value} aria-checked=${checked ? 'true' : 'false'} ?disabled=${Boolean(o.disabled || opt.disabled)} @click=${() => o.onChange(opt.value)}>
            <span class="fh-mgroup-main">
              <span class="fh-mgroup-label">${opt.label}</span>
              ${opt.description ? html`<small class=${`fh-mgroup-sub${opt.tone ? ` is-${opt.tone}` : ''}`}>${opt.description}</small>` : nothing}
            </span>
          </button>`;
        })}
      </div>`,
    openDialog: (o: UiDialogOptions) => openOverlay('dialog', o),
    openBottomSheet: (o: UiBottomSheetOptions) => openOverlay('sheet', o),
    openConfirmDialog: async (o: UiConfirmDialogOptions) => {
      opts.confirmCalls.push(o);
      return opts.confirmResult();
    },
    showToast: (m: string) => {
      opts.toasts.push(m);
      return { el: document.createElement('div'), dismiss() {}, dispose() {} };
    },
  } as unknown as FleetherdUI;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function makeSummary(state: string): Summary {
  return {
    id: 'i1',
    title: 'Initial Title',
    state,
    host: 'local',
    root: '/repo',
    workspace: 'worktree',
    targetBranch: 'main',
    concurrency: 2,
    verification: 'all',
    acceptance: 'auto',
    reworkLimit: 3,
    counts: { total: 2, working: 0, waiting: 0, queued: 2, done: 0 },
    createdAt: 0,
    updatedAt: 0,
    actions: state === 'terminated' ? [] : ['terminate', 'settings'],
  };
}

function makeBoard(state: string, seq = 1): Board {
  return { iteration: makeSummary(state), tasks: [], seq };
}

function setup(opts: {
  state?: string;
  narrow?: boolean;
  agents?: { agentId: string; host: string; availability?: string }[];
  configPatch?: Record<string, unknown>;
  saveHandler?: (params: Record<string, unknown>, state: { current: Record<string, unknown> }) => unknown;
} = {}) {
  (window as unknown as { matchMedia: (q: string) => { matches: boolean } }).matchMedia = (q: string) => ({
    matches: q.includes('639px') ? Boolean(opts.narrow) : false,
  });

  const toasts: string[] = [];
  const confirmCalls: UiConfirmDialogOptions[] = [];
  const overlays: OpenOverlay[] = [];
  let nextConfirm = true;
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let appliedCount = 0;

  const box = {
    current: {
      revision: 4,
      config: {
        title: 'Initial Title',
        direction: 'First line direction\nSecond line detail',
        method: 'Small PRs\nVerify each',
        workspace: 'worktree',
        host: 'local',
        root: '/repo',
        targetBranch: 'main',
        workers: [{ agent: 'worker-a', model: 'm1', effort: 'high' }],
        reviewers: [{ agent: 'rev-a' }],
        manager: { agent: 'mgr-a', model: 'm2', effort: 'medium', instructions: 'Keep moving\nLine two', wakeEveryMinutes: 15 },
        schedules: [{ cron: '0 9 * * 1-5', text: 'daily check' }],
        concurrency: 2,
        verification: 'all',
        acceptance: 'auto',
        reworkLimit: 3,
        planReview: 'first',
        commands: { check: ['go test ./...'] },
        ...opts.configPatch,
      },
      grant: { state: 'active', roots: ['/repo'], agents: ['worker-a', 'rev-a', 'mgr-a'], purposes: ['work', 'review', 'manager'] },
    } as Record<string, unknown>,
  };

  const client = {
    call: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params });
      if (method === 'ui.iteration.settings.get') return structuredClone(box.current);
      if (method === 'ui.create.meta') {
        return {
          agents: opts.agents ?? [
            { agentId: 'worker-a', host: 'local', availability: 'available' },
            { agentId: 'worker-b', host: 'local', availability: 'available' },
            { agentId: 'rev-a', host: 'local', availability: 'available' },
            { agentId: 'mgr-a', host: 'local', availability: 'available' },
          ],
          defaults: {},
        };
      }
      if (method === 'ui.iteration.settings') {
        if (opts.saveHandler) return opts.saveHandler(params, box);
        const cfg = box.current.config as Record<string, unknown>;
        const patch = { ...params };
        delete patch.iteration;
        delete patch.expectedRevision;
        const nextCfg = { ...cfg, ...patch };
        if (patch.manager === null) delete nextCfg.manager;
        box.current = { ...box.current, revision: (box.current.revision as number) + 1, config: nextCfg };
        return { ok: true, issues: [], changed: Object.keys(patch), ...structuredClone(box.current) };
      }
      throw new Error(`unexpected ${method}`);
    },
  } as unknown as WebviewClient;

  const host = document.createElement('div');
  document.body.replaceChildren(host);
  const ctx = {
    client,
    ui: fakeUi({ toasts, confirmResult: () => nextConfirm, confirmCalls, overlays }),
    api: new apiMod.Api(client),
    t: i18nMod.translator('en'),
    locale: 'en',
    openIteration() {},
    openCreate() {},
    openDecisions() {},
  };
  const part = settingsMod.mount(
    {
      ctx,
      iteration: 'i1',
      board: () => makeBoard(opts.state ?? 'running', 1),
      reload() {},
      applied() {
        appliedCount++;
      },
    },
    host,
  );
  part.update(makeBoard(opts.state ?? 'running', 1));
  return {
    host,
    part,
    calls,
    toasts,
    overlays,
    confirmCalls,
    setConfirm: (v: boolean) => {
      nextConfirm = v;
    },
    box,
    getApplied: () => appliedCount,
  };
}

const rowEl = (host: HTMLElement, id: string): HTMLElement => {
  const el = host.querySelector<HTMLElement>(`[data-group-item="${id}"]`);
  assert.ok(el, `row ${id} not found`);
  return el;
};

const setInput = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
};

test('grouped rows show default dim vs modified bright, single-line summary, and attention notes', async () => {
  const { host } = setup({
    agents: [
      { agentId: 'worker-a', host: 'local', availability: 'offline' },
      { agentId: 'rev-a', host: 'local', availability: 'available' },
      { agentId: 'mgr-a', host: 'local', availability: 'available' },
    ],
    configPatch: { verification: 'none', acceptance: 'auto' },
  });
  await flush();

  // Long text renders only first-line summary in the row
  assert.equal(rowEl(host, 'direction').querySelector('.fh-mgroup-val')?.textContent, 'First line direction');
  assert.equal(rowEl(host, 'method').querySelector('.fh-mgroup-val')?.textContent, 'Small PRs');
  assert.equal(rowEl(host, 'managerInstructions').querySelector('.fh-mgroup-val')?.textContent, 'Keep moving');

  // Default values stay dim (no is-own); modified values get is-own
  assert.equal(rowEl(host, 'acceptance').classList.contains('is-own'), false);
  assert.equal(rowEl(host, 'planReview').classList.contains('is-own'), false);
  assert.equal(rowEl(host, 'concurrency').classList.contains('is-own'), true);
  assert.equal(rowEl(host, 'verification').classList.contains('is-own'), true);

  // Reviewers row is idle when verification === 'none'
  assert.equal(rowEl(host, 'reviewers').classList.contains('is-idle'), true);

  // Row-level notes: unavailable worker agent & review-off + auto-accept warning
  assert.match(rowEl(host, 'workers').querySelector('.fh-mgroup-note')?.textContent ?? '', /worker-a/);
  assert.match(rowEl(host, 'verification').querySelector('.fh-mgroup-note')?.textContent ?? '', /second pair of eyes/i);

  // Collab tier row is removed from Settings
  assert.equal(host.querySelector('[data-group-item="collab"]'), null);
  assert.doesNotMatch(host.textContent ?? '', /Other plugins may|其他插件可以/);
});

test('choice setting saves immediately on click with per-option descriptions', async () => {
  const { host, calls, overlays, getApplied } = setup({ state: 'running', narrow: false });
  await flush();

  rowEl(host, 'acceptance').click();
  assert.equal(overlays.length, 1);
  assert.equal(overlays[0]!.kind, 'dialog');

  const radios = [...overlays[0]!.el.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
  assert.equal(radios.length, 3);
  for (const r of radios) {
    assert.ok((r.querySelector('.fh-mgroup-sub')?.textContent ?? '').length > 5, 'each choice should have a description');
  }

  // Click "all" -> immediately sends ui.iteration.settings without a Save button
  assert.equal(overlays[0]!.el.querySelector('[data-itp-act="save"]'), null);
  overlays[0]!.el.querySelector<HTMLButtonElement>('[data-radio-value="all"]')!.click();
  await flush();

  const saveCall = calls.find((c) => c.method === 'ui.iteration.settings');
  assert.ok(saveCall);
  assert.deepEqual(saveCall.params, { iteration: 'i1', expectedRevision: 4, acceptance: 'all' });
  assert.equal(overlays.length, 0);
  assert.equal(getApplied(), 1);
  assert.equal(rowEl(host, 'acceptance').classList.contains('is-own'), true);
});

test('text and multi-field settings save only on Save button and use bottom sheet on mobile', async () => {
  const { host, calls, overlays } = setup({ state: 'paused', narrow: true });
  await flush();

  rowEl(host, 'title').click();
  assert.equal(overlays.length, 1);
  assert.equal(overlays[0]!.kind, 'sheet');

  const input = overlays[0]!.el.querySelector<HTMLInputElement>('input[name="title"]')!;
  setInput(input, 'Renamed Iteration');
  await flush();
  assert.equal(calls.filter((c) => c.method === 'ui.iteration.settings').length, 0, 'typing alone must not save');

  overlays[0]!.el.querySelector<HTMLButtonElement>('[data-itp-act="save"]')!.click();
  await flush();

  const saveCall = calls.find((c) => c.method === 'ui.iteration.settings');
  assert.ok(saveCall);
  assert.deepEqual(saveCall.params, { iteration: 'i1', expectedRevision: 4, title: 'Renamed Iteration' });
  assert.equal(overlays.length, 0);
  assert.equal(rowEl(host, 'title').querySelector('.fh-mgroup-val')?.textContent, 'Renamed Iteration');
});

test('closing with unsaved edits asks confirmation first; clean close does not ask', async () => {
  const { host, overlays, confirmCalls, setConfirm } = setup();
  await flush();

  // Clean close: no confirmation dialog
  rowEl(host, 'method').click();
  assert.equal(overlays.length, 1);
  assert.equal(overlays[0]!.tryClose(), true);
  assert.equal(confirmCalls.length, 0);
  assert.equal(overlays.length, 0);

  // Dirty close: asks first; cancel keeps sheet and typed text intact
  rowEl(host, 'method').click();
  const ta = overlays[0]!.el.querySelector<HTMLTextAreaElement>('textarea[name="method"]')!;
  setInput(ta, 'Unsaved draft method');
  setConfirm(false);
  assert.equal(overlays[0]!.tryClose(), false);
  await flush();
  assert.equal(confirmCalls.length, 1);
  assert.equal(overlays.length, 1);
  assert.equal(overlays[0]!.el.querySelector<HTMLTextAreaElement>('textarea[name="method"]')?.value, 'Unsaved draft method');

  // Confirm discard: closes sheet
  setConfirm(true);
  assert.equal(overlays[0]!.tryClose(), false);
  await flush();
  assert.equal(confirmCalls.length, 2);
  assert.equal(overlays.length, 0);
});

test('concurrent edit shows latest server value first, keeps draft, and overwrites on second Save', async () => {
  let staleOnce = true;
  const { host, calls, overlays } = setup({
    saveHandler(params, box) {
      if (staleOnce) {
        staleOnce = false;
        box.current = {
          ...box.current,
          revision: 9,
          config: { ...(box.current.config as Record<string, unknown>), title: 'Changed By Agent' },
        };
        const err = new Error('stale_settings') as Error & { rpcCode?: number; data?: unknown };
        err.rpcCode = -32004;
        err.data = { code: 'stale_settings' };
        throw err;
      }
      box.current = {
        ...box.current,
        revision: (box.current.revision as number) + 1,
        config: { ...(box.current.config as Record<string, unknown>), title: params.title },
      };
      return { ok: true, issues: [], changed: ['title'], ...structuredClone(box.current) };
    },
  });
  await flush();

  rowEl(host, 'title').click();
  const input = overlays[0]!.el.querySelector<HTMLInputElement>('input[name="title"]')!;
  setInput(input, 'My Local Title');
  overlays[0]!.el.querySelector<HTMLButtonElement>('[data-itp-act="save"]')!.click();
  await flush();

  // Sheet stays open, shows server's current value, preserves user's input
  assert.equal(overlays.length, 1);
  assert.equal(overlays[0]!.el.querySelector<HTMLInputElement>('input[name="title"]')?.value, 'My Local Title');
  assert.match(overlays[0]!.el.querySelector('.itp-set-theirs')?.textContent ?? '', /Changed By Agent/);

  // Pressing Save a second time sends the fresh expectedRevision (9) and overwrites
  overlays[0]!.el.querySelector<HTMLButtonElement>('[data-itp-act="save"]')!.click();
  await flush();
  assert.equal(overlays.length, 0);
  const saveCalls = calls.filter((c) => c.method === 'ui.iteration.settings');
  assert.equal(saveCalls.length, 2);
  assert.equal(saveCalls[0]!.params.expectedRevision, 4);
  assert.equal(saveCalls[1]!.params.expectedRevision, 9);
  assert.equal(saveCalls[1]!.params.title, 'My Local Title');
  assert.equal(rowEl(host, 'title').querySelector('.fh-mgroup-val')?.textContent, 'My Local Title');
});

test('concurrent edit on instant-save choice warns inline first and saves on second tap', async () => {
  let staleOnce = true;
  const { host, calls, overlays } = setup({
    saveHandler(params, box) {
      if (staleOnce) {
        staleOnce = false;
        box.current = {
          ...box.current,
          revision: 7,
          config: { ...(box.current.config as Record<string, unknown>), planReview: 'each' },
        };
        const err = new Error('stale_settings') as Error & { rpcCode?: number; data?: unknown };
        err.rpcCode = -32004;
        err.data = { code: 'stale_settings' };
        throw err;
      }
      box.current = {
        ...box.current,
        revision: (box.current.revision as number) + 1,
        config: { ...(box.current.config as Record<string, unknown>), planReview: params.planReview },
      };
      return { ok: true, issues: [], changed: ['planReview'], ...structuredClone(box.current) };
    },
  });
  await flush();

  rowEl(host, 'planReview').click();
  overlays[0]!.el.querySelector<HTMLButtonElement>('[data-radio-value="auto"]')!.click();
  await flush();

  // Stays open and tells the user the current value ("Every time") inline under "Never"
  assert.equal(overlays.length, 1);
  const autoOpt = overlays[0]!.el.querySelector<HTMLButtonElement>('[data-radio-value="auto"]')!;
  assert.match(autoOpt.querySelector('.fh-mgroup-sub')?.textContent ?? '', /Every time/);

  // Tapping again overwrites with fresh expectedRevision (7)
  autoOpt.click();
  await flush();
  assert.equal(overlays.length, 0);
  const saveCalls = calls.filter((c) => c.method === 'ui.iteration.settings');
  assert.equal(saveCalls.length, 2);
  assert.equal(saveCalls[1]!.params.expectedRevision, 7);
  assert.equal(saveCalls[1]!.params.planReview, 'auto');
});

test('terminated iteration is read-only with notice; completed iteration remains editable', async () => {
  const comp = setup({ state: 'completed' });
  await flush();
  assert.equal(rowEl(comp.host, 'title').tagName, 'BUTTON');

  const term = setup({ state: 'terminated' });
  await flush();
  assert.equal(rowEl(term.host, 'title').tagName, 'DIV');
  assert.match(term.host.textContent ?? '', /terminated; settings are read-only/i);
});

test('settings edits and clears candidate followUpPrefix for workers and reviewers, not manager', async () => {
  const { host, calls, overlays } = setup();
  await flush();

  // Open workers editor: has followUpPrefix input + one-sentence hint
  rowEl(host, 'workers').click();
  assert.equal(overlays.length, 1);
  const wInput = overlays[0]!.el.querySelector<HTMLInputElement>('input[name="followUpPrefix"]');
  assert.ok(wInput, 'workers editor should have followUpPrefix input');
  assert.match(overlays[0]!.el.textContent ?? '', /existing session/i);

  setInput(wInput, '[worker-followup]');
  await flush();
  overlays[0]!.el.querySelector<HTMLButtonElement>('[data-itp-act="save"]')!.click();
  await flush();

  const setCall = calls.filter((c) => c.method === 'ui.iteration.settings').at(-1)!;
  assert.deepEqual(setCall.params.workers, [{ agent: 'worker-a', model: 'm1', effort: 'high', followUpPrefix: '[worker-followup]' }]);

  // Re-open workers editor and clear followUpPrefix
  rowEl(host, 'workers').click();
  const wInput2 = overlays[0]!.el.querySelector<HTMLInputElement>('input[name="followUpPrefix"]')!;
  assert.equal(wInput2.value, '[worker-followup]');
  setInput(wInput2, '');
  await flush();
  overlays[0]!.el.querySelector<HTMLButtonElement>('[data-itp-act="save"]')!.click();
  await flush();

  const clearCall = calls.filter((c) => c.method === 'ui.iteration.settings').at(-1)!;
  assert.deepEqual(clearCall.params.workers, [{ agent: 'worker-a', model: 'm1', effort: 'high' }]);

  // Manager editor must NOT have followUpPrefix
  rowEl(host, 'manager').click();
  assert.equal(overlays[0]!.el.querySelector('input[name="followUpPrefix"]'), null, 'manager must not have followUpPrefix');
});

test('running limits group renders status, usage, unknown quota, and saves edits', async () => {
  const { host, calls, overlays } = setup({
    configPatch: {
      limits: {
        window: { start: '23:00', end: '07:00' },
        dailyTokenLimit: 100000,
        quotaReservePct: 20,
        timezone: 'Asia/Shanghai',
      },
    },
  });
  await flush();

  assert.equal(rowEl(host, 'limitsWindow').querySelector('.fh-mgroup-val')?.textContent, '23:00–07:00 (overnight)');
  assert.match(rowEl(host, 'limitsDailyTokens').querySelector('.fh-mgroup-val')?.textContent ?? '', /100,000 tokens/);
  assert.equal(rowEl(host, 'limitsQuotaReserve').querySelector('.fh-mgroup-val')?.textContent, 'Hold below 20%');
  assert.equal(rowEl(host, 'limitsTimezone').querySelector('.fh-mgroup-val')?.textContent, 'Asia/Shanghai');

  // Open window sheet and update start/end
  rowEl(host, 'limitsWindow').click();
  assert.equal(overlays.length, 1);
  const startIn = overlays[0]!.el.querySelector<HTMLInputElement>('input[name="limitWindowStart"]')!;
  const endIn = overlays[0]!.el.querySelector<HTMLInputElement>('input[name="limitWindowEnd"]')!;
  setInput(startIn, '09:00');
  setInput(endIn, '18:00');
  overlays[0]!.el.querySelector<HTMLButtonElement>('[data-itp-act="save"]')!.click();
  await flush();

  assert.equal(overlays.length, 0);
  const saveCall = calls.find((c) => c.method === 'ui.iteration.settings');
  assert.ok(saveCall);
  const savedLimits = saveCall!.params.limits as Record<string, unknown>;
  assert.deepEqual(savedLimits.window, { start: '09:00', end: '18:00' });
  assert.equal(savedLimits.dailyTokenLimit, 100000);
  assert.equal(rowEl(host, 'limitsWindow').querySelector('.fh-mgroup-val')?.textContent, '09:00–18:00');

  // Open quota reserve sheet: verify valid max="99" attribute binding, validation, and save
  rowEl(host, 'limitsQuotaReserve').click();
  assert.equal(overlays.length, 1);
  const quotaIn = overlays[0]!.el.querySelector<HTMLInputElement>('input[name="limitsQuotaReserve"]')!;
  assert.equal(quotaIn.getAttribute('max'), '99');
  setInput(quotaIn, '100');
  overlays[0]!.el.querySelector<HTMLButtonElement>('[data-itp-act="save"]')!.click();
  await flush();
  assert.equal(overlays.length, 1); // rejected out-of-range
  setInput(quotaIn, '25');
  overlays[0]!.el.querySelector<HTMLButtonElement>('[data-itp-act="save"]')!.click();
  await flush();
  assert.equal(overlays.length, 0);
  assert.equal(rowEl(host, 'limitsQuotaReserve').querySelector('.fh-mgroup-val')?.textContent, 'Hold below 25%');
  assert.equal(host.querySelector('.itp-settings-mem'), null);
  assert.equal(
    calls.some((c) => c.method.startsWith('ui.iteration.memory.') || c.method === 'ui.iteration.requirements'),
    false,
  );
});

test('manager idleResetMinutes can be set, validated, and disabled in settings', async () => {
  const { host, calls, overlays } = setup();
  await flush();

  assert.equal(rowEl(host, 'managerIdleReset').querySelector('.fh-mgroup-val')?.textContent, 'never');

  // Open sheet, test bad inputs, then save 20.
  rowEl(host, 'managerIdleReset').click();
  assert.equal(overlays.length, 1);
  const input = overlays[0]!.el.querySelector<HTMLInputElement>('input[name="managerIdleReset"]')!;
  assert.ok(input);

  for (const bad of ['-1', '1.5', 'abc']) {
    setInput(input, bad);
    overlays[0]!.el.querySelector<HTMLButtonElement>('[data-itp-act="save"]')!.click();
    await flush();
    assert.equal(overlays.length, 1, `bad input ${bad} must keep sheet open`);
    assert.ok(overlays[0]!.el.querySelector('[role="alert"]'), `bad input ${bad} must show alert`);
  }

  setInput(input, '20');
  overlays[0]!.el.querySelector<HTMLButtonElement>('[data-itp-act="save"]')!.click();
  await flush();
  assert.equal(overlays.length, 0);
  const save1 = calls.filter((c) => c.method === 'ui.iteration.settings').at(-1)!;
  assert.equal((save1.params.manager as Record<string, unknown>).idleResetMinutes, 20);
  assert.equal(rowEl(host, 'managerIdleReset').querySelector('.fh-mgroup-val')?.textContent, 'after 20 min idle');

  // Reopen and disable by clearing to empty.
  rowEl(host, 'managerIdleReset').click();
  assert.equal(overlays.length, 1);
  const input2 = overlays[0]!.el.querySelector<HTMLInputElement>('input[name="managerIdleReset"]')!;
  assert.equal(input2.value, '20');
  setInput(input2, '');
  overlays[0]!.el.querySelector<HTMLButtonElement>('[data-itp-act="save"]')!.click();
  await flush();
  assert.equal(overlays.length, 0);
  const save2 = calls.filter((c) => c.method === 'ui.iteration.settings').at(-1)!;
  assert.equal((save2.params.manager as Record<string, unknown>).idleResetMinutes, 0);
  assert.equal(rowEl(host, 'managerIdleReset').querySelector('.fh-mgroup-val')?.textContent, 'never');
});
