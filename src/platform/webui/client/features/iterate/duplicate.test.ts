// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sampleEntry, sampleItem, sampleIteration } from '../../../iterate.test-helpers.js';
import type { IteratePanelDetail, IteratePanelForm, IteratePanelNew } from '../../../../workbench.js';
import type { FhDropdownElement } from '../../components/index.js';
import { setLocale } from '../../i18n/index.js';
import { openSetting, rig, type Rig, settle, text as textOf } from './rig.test-helpers.js';

let r: Rig;
const start = async (details: IteratePanelDetail[] = [sampleIteration()], opts?: Parameters<typeof rig>[0]): Promise<Rig> => {
  r = await rig(opts);
  for (const d of details) r.panel.put(d);
  return r;
};
const pick = async (id: string): Promise<void> => {
  const btn = document.querySelector<HTMLButtonElement>(`[data-menu-id="iterate.${id}"]`);
  expect(btn, `menu item iterate.${id}`).not.toBeNull();
  btn!.click();
  await settle();
};

const MULTI_HOST_FORM: Partial<IteratePanelForm> = {
  agents: [
    { id: 'cc' },
    { id: 'codex' },
    { id: 'gemini' },
    { id: 'cc@box-b', host: 'box-b' },
  ],
  groups: [
    { name: 'Local', agents: [{ id: 'cc', harness: 'claude', kind: 'Claude Code' }, { id: 'codex', harness: 'codex', kind: 'Codex' }, { id: 'gemini', harness: 'gemini', kind: 'Gemini' }] },
    { name: 'box-b', agents: [{ id: 'cc@box-b', harness: 'claude', kind: 'Claude Code' }] },
  ],
  defaults: {
    main: { agent: 'cc' },
    worker: { agent: 'codex' },
    reviewer: { agent: 'gemini' },
  },
};

function richSource(overrides: Partial<IteratePanelDetail> = {}): IteratePanelDetail {
  return sampleIteration({
    row: { id: 'src001', name: 'origin-app', status: 'running', project: { dir: '/home/me/projects/origin-app', branch: 'main' } },
    direction: { text: 'Focus on reliability and fast startup.', version: 2, at: 100, by: 'person' },
    page: { ok: true, text: 'Status page notes from origin.', mtimeMs: 1, size: 30, sha256: 'abc' },
    roles: {
      main: { choice: { follow: false, agent: 'cc', model: 'opus', effort: 'high' }, now: { agent: 'cc', model: 'opus', effort: 'high' } },
      worker: { choice: { follow: false, agent: 'codex' }, now: { agent: 'codex' } },
      reviewer: { choice: { follow: true }, now: { agent: 'gemini' } },
    },
    settings: {
      merge: 'paths',
      paths: ['docs/', 'src/safe/'],
      only: ['src/'],
      quotaFloor: 20,
      cardAt: '10:30',
      checks: ['npm run typecheck', 'npm test'],
      setup: 'npm ci',
      after: 'npm run deploy',
      afterAuto: true,
      lines: 2,
      verify: 'none',
      rules: { work: 'Keep diffs focused.', check: 'Verify edge cases.' },
      look: { when: 'always', perDay: 6 },
      hours: { from: '09:00', to: '18:00', days: [1, 2, 3, 4, 5] },
      dailyTokenBudget: 500_000,
    },
    entries: [sampleEntry(1, { title: 'Existing queued item', task: { id: 'sched-1', name: 'Nightly scan' } })],
    shelf: [sampleItem(2, { title: 'Waiting item' })],
    routines: [{ id: 'rt1', what: 'Weekly audit', cron: '0 9 * * 1', verify: 'npm test', since: 1 }],
    asks: [{ id: 1, at: 50, question: 'Should we refactor?', options: [] }],
    ...overrides,
  });
}

beforeEach(() => setLocale('en'));
afterEach(() => {
  r?.stop();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('duplicate iteration as draft', () => {
  it('offers "Duplicate as new iteration" in the iteration menu and opens the duplicate form', async () => {
    const src = richSource();
    await start([src], { form: MULTI_HOST_FORM });
    const v = await r.view();
    await v.tap('.it-row [data-it-menu="src001"]');
    await pick('duplicate');
    expect(r.openEditor).toHaveBeenCalledWith(
      'iterate',
      expect.objectContaining({ duplicateFrom: 'src001' }),
      expect.objectContaining({ id: 'iterate:duplicate:src001' }),
    );
  });

  it('locks the same kind, shows grouped preview (carry / reselect / dropped), and warns on directory conflict', async () => {
    const src = richSource();
    await start([src], { form: MULTI_HOST_FORM });
    const p = await r.page({ duplicateFrom: 'src001' });

    // Same kind is locked in v1: no interactive kind toggle.
    expect(p.$('[data-it-kind]')).toBeNull();

    // Preview shows all three groups.
    const carry = p.$('[data-it-dup-group="carry"]');
    const reselect = p.$('[data-it-dup-group="reselect"]');
    const dropped = p.$('[data-it-dup-group="dropped"]');
    expect(carry).not.toBeNull();
    expect(reselect).not.toBeNull();
    expect(dropped).not.toBeNull();

    // Direction checkbox is unchecked by default; workRule, checkRule, hours, look are checked.
    const dirBox = p.$<HTMLInputElement>('[data-it-dup-pick="direction"]');
    const workBox = p.$<HTMLInputElement>('[data-it-dup-pick="workRule"]');
    const checkBox = p.$<HTMLInputElement>('[data-it-dup-pick="checkRule"]');
    const hoursBox = p.$<HTMLInputElement>('[data-it-dup-pick="hours"]');
    const lookBox = p.$<HTMLInputElement>('[data-it-dup-pick="look"]');
    expect(dirBox?.checked).toBe(false);
    expect(workBox?.checked).toBe(true);
    expect(checkBox?.checked).toBe(true);
    expect(hoursBox?.checked).toBe(true);
    expect(lookBox?.checked).toBe(true);

    // Dropped group explicitly lists commands, safety resets with diffs, routines, schedules, history.
    const droppedText = textOf(dropped);
    expect(droppedText).toContain('npm ci');
    expect(droppedText).toContain('npm run deploy');
    expect(droppedText).toMatch(/merge|ask/i);
    expect(droppedText).toMatch(/check|every job/i);
    expect(droppedText).toMatch(/routine/i);
    expect(droppedText).toMatch(/scheduled/i);
    expect(droppedText).toMatch(/history|conversation|status/i);

    // Selecting the same directory as an existing iteration shows a conflict warning.
    p.type('#it-new-dir', '/home/me/projects/origin-app');
    await settle();
    const conflict = p.$('[data-it-dup-conflict]');
    expect(conflict).not.toBeNull();
    expect(textOf(conflict)).toContain('origin-app');
  });

  it('re-checks all three roles when switching target machine and blocks creation until missing roles are re-selected', async () => {
    const src = richSource();
    await start([src], { form: MULTI_HOST_FORM });
    const p = await r.page({ duplicateFrom: 'src001' });

    const host = p.$<FhDropdownElement>('[id$="-host"]')!;
    host.value = 'box-b';
    host.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();

    const reselect = p.$('[data-it-dup-group="reselect"]');
    const reselectText = textOf(reselect);
    expect(reselectText).toContain('cc');
    expect(reselectText).toContain('codex');
    expect(reselectText).toContain('gemini');

    // Fill a new directory on box-b and try to create without fixing roles -> blocked.
    p.type('#it-new-dir', '/home/me/projects/new-box-b');
    await p.tap('[data-it-act="create"]');
    expect(r.panel.calls.filter((c) => c.startsWith('new - '))).toEqual([]);
    expect(textOf(p.$('.it-noticebar'))).toMatch(/main|worker|reviewer|agent/i);

    // Re-select all three roles on box-b and create succeeds.
    for (const role of ['main', 'worker', 'reviewer'] as const) {
      const sheet = await openSetting(p, role);
      await sheet.chooseAgent(role, 'cc@box-b');
      await sheet.save();
    }
    await p.tap('[data-it-act="create"]');
    const made = r.panel.calls.find((c) => c.startsWith('new - '));
    expect(made).toBeDefined();
    expect(JSON.parse(made!.slice('new - '.length))).toMatchObject({
      host: 'box-b',
      dir: '/home/me/projects/new-box-b',
    });
  });

  it('creates a draft iteration without commands, auto-merge, paths, verify:none, or history, and editing the copy does not mutate the source', async () => {
    const src = richSource();
    const sourceBefore = structuredClone(src);
    await start([src], { form: MULTI_HOST_FORM });
    const p = await r.page({ duplicateFrom: 'src001' });

    // Pick a fresh directory.
    p.type('#it-new-dir', '/home/me/projects/cloned-app');
    await settle();

    // Uncheck checkRule; keep workRule, hours, look; keep direction unchecked.
    p.$<HTMLInputElement>('[data-it-dup-pick="checkRule"]')!.click();
    await settle();

    await p.tap('[data-it-act="create"]');

    const made = r.panel.calls.find((c) => c.startsWith('new - '));
    expect(made).toBeDefined();
    const payload = JSON.parse(made!.slice('new - '.length)) as IteratePanelNew;
    expect(payload).toMatchObject({
      dir: '/home/me/projects/cloned-app',
      settings: {
        merge: 'ask',
        checks: [],
        lines: 2,
        rules: { work: 'Keep diffs focused.' },
        look: { when: 'always', perDay: 6 },
        hours: { from: '09:00', to: '18:00', days: [1, 2, 3, 4, 5] },
      },
    });
    const s = payload.settings!;
    expect([payload.inPlace, payload.direction, s.paths, s.only, s.verify, s.setup, s.after, s.afterAuto]).toEqual([
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    ]);

    // Verify created iteration in panel is draft, has no entries/routines/history, and source is untouched.
    const rows = r.panel.list().rows;
    const createdRow = rows.find((row) => row.id !== 'src001');
    expect(createdRow).toBeDefined();
    expect(createdRow!.status).toBe('draft');
    const createdDetail = await r.panel.detail(createdRow!.id);
    expect([createdDetail!.entries, createdDetail!.shelf, createdDetail!.routines, createdDetail!.asks]).toEqual([[], [], [], []]);

    // Edit the new iteration's rules and verify source iteration is unaffected.
    await r.panel.edit(createdRow!.id, { settings: { rules: { work: 'Completely different rule.' } } });
    const sourceAfter = (await r.panel.detail('src001'))!;
    expect(sourceAfter.settings).toMatchObject({
      rules: sourceBefore.settings.rules,
      setup: 'npm ci',
      checks: ['npm run typecheck', 'npm test'],
      merge: 'paths',
      verify: 'none',
    });
  });

  it('duplicates an in-place (general) iteration as the same kind with safe defaults and optional direction', async () => {
    const src = sampleIteration({
      row: { id: 'gen001', name: 'daily-ops', status: 'running', project: { dir: '/home/me/ops' } },
      direction: { text: 'Triage alerts daily.', version: 1, at: 100, by: 'person' },
      settings: {
        merge: 'all',
        verify: 'none',
        quotaFloor: 30,
        cardAt: '09:00',
        checks: [],
        rules: { work: 'Use runbook.' },
        look: { when: 'never' },
      },
    });
    await start([src], { form: MULTI_HOST_FORM });
    const p = await r.page({ duplicateFrom: 'gen001' });

    // Opt in to carrying over direction.
    p.$<HTMLInputElement>('[data-it-dup-pick="direction"]')!.click();
    await settle();

    p.type('#it-new-dir', '/home/me/ops-2');
    await p.tap('[data-it-act="create"]');

    const made = r.panel.calls.find((c) => c.startsWith('new - '));
    expect(made).toBeDefined();
    const payload = JSON.parse(made!.slice('new - '.length)) as IteratePanelNew;
    expect(payload.inPlace).toBe(true);
    expect(payload.direction).toBe('Triage alerts daily.');
    expect(payload.settings?.merge).toBe('ask');
    expect(payload.settings?.verify).toBe('all');
    expect(payload.settings?.rules).toEqual({ work: 'Use runbook.' });
  });
});
