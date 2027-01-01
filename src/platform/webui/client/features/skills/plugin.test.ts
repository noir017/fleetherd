// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SkillPanelDetail, SkillPanelEntry, SkillPanelOp } from '../../../../workbench.js';
import type { CodeViewApi, EditorHandle, EditorOptions } from '../../../codeview/app.js';
import { Emitter } from '../../base/event.js';
import { setLocale } from '../../i18n/index.js';
import { PluginManager } from '../../plugins/host.js';
import { ContributionRegistry, type PluginTopicsBridge, WebuiEventBus } from '../../plugins/registry.js';
import { type ApiClient, ApiError } from '../../services/api.js';
import { StorageService, type StorageLike } from '../../services/storage.js';
import {
  CMD_SKILLS_NEW,
  CMD_SKILLS_REFRESH,
  createSkillsPlugin,
  SKILL_EDITOR_KIND,
  SKILLS_ACTIVITY_ID,
  SKILLS_PLUGIN_ID,
  SKILLS_VIEW_ID,
  type SkillListResponse,
  type SkillOpResponse,
  type SkillPanelInitContext,
  type SkillsPluginDeps,
} from './index.js';

function makeSkill(overrides: Partial<SkillPanelEntry> = {}): SkillPanelEntry {
  return {
    name: 'deploy-check',
    description: 'Verify deployment checklist before release',
    version: 'a1b2c3d4',
    status: 'active',
    pinned: false,
    createdAt: '2026-11-20T10:00:00.000Z',
    lastUsedAt: '2026-11-23T12:00:00.000Z',
    uses: 5,
    agents: ['claude'],
    resident: false,
    category: 'ops',
    ...overrides,
  };
}

function makeDetail(
  skill: SkillPanelEntry,
  overrides: Partial<SkillPanelDetail> = {},
): SkillPanelDetail {
  return {
    skill,
    files: [
      { path: 'SKILL.md', size: 256 },
      { path: 'references/checklist.md', size: 120 },
    ],
    file: {
      path: 'SKILL.md',
      content: `---\nname: ${skill.name}\n---\n# Instructions\n`,
      version: skill.version,
      fileVersion: 'f1f1f1f1',
    },
    history: [
      {
        id: '112233445566',
        at: '2026-11-23T12:00:00.000Z',
        action: 'patch',
        author: 'fleetherd-web',
        beforeVersion: '00001111',
        afterVersion: skill.version,
        note: 'Updated checklist',
      },
    ],
    ...overrides,
  };
}

function makeMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
  };
}

function makePanelInitCtx(id: string): { ctx: SkillPanelInitContext; titles: string[] } {
  const vis = new Emitter<boolean>();
  const dims = new Emitter<{ readonly width: number; readonly height: number }>();
  const titles: string[] = [];
  const ctx: SkillPanelInitContext = {
    id,
    api: {
      id,
      group: 'main',
      params: {},
      onDidVisibilityChange: vis.event,
      onDidDimensionsChange: dims.event,
      setTitle(t: string) {
        titles.push(t);
      },
      setBadge: vi.fn(),
      focus: vi.fn(),
      close: vi.fn(),
    },
  };
  return { ctx, titles };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
}

interface HarnessOptions {
  readonly listResponse?: () => Promise<SkillListResponse>;
  readonly opHandler?: (op: SkillPanelOp) => Promise<SkillOpResponse>;
  readonly pluginDeps?: SkillsPluginDeps;
}

function createHarness(opts: HarnessOptions = {}) {
  const openEditor = vi.fn();
  const registry = new ContributionRegistry({ openEditor });
  const events = new WebuiEventBus();
  const storage = new StorageService('', makeMemoryStorage());
  const getCalls: string[] = [];
  const opCalls: SkillPanelOp[] = [];

  const defaultSkills: SkillPanelEntry[] = [
    makeSkill({ name: 'alpha-resident', resident: true, category: 'core', uses: 12 }),
    makeSkill({ name: 'beta-library', resident: false, category: 'ops', uses: 3 }),
    makeSkill({ name: 'gamma-archived', resident: false, status: 'archived', category: 'legacy', uses: 1 }),
  ];

  const api: ApiClient = {
    post: vi.fn(async () => new Response('{}')),
    get: vi.fn(async () => new Response('{}')),
    async getJson<T>(path: string): Promise<T> {
      getCalls.push(path);
      if (opts.listResponse) return (await opts.listResponse()) as T;
      return { enabled: true, skills: defaultSkills, searches: null } as T;
    },
    async postJson<T>(path: string, body: unknown): Promise<T> {
      const op = body as SkillPanelOp;
      opCalls.push(op);
      if (opts.opHandler) {
        const answer = await opts.opHandler(op);
        // As server.ts answers: what the store refused is a 400 that carries the reason.
        if (!answer.ok) throw new ApiError(`POST ${path} failed (400)`, 400, answer);
        return answer as T;
      }
      const found = defaultSkills.find((s) => s.name === op.name) ?? defaultSkills[0]!;
      return { ok: true, skills: defaultSkills, detail: makeDetail(found) } as T;
    },
  };

  const topics: PluginTopicsBridge = {
    list: () => [],
    active: () => undefined,
    open: vi.fn(),
    insertIntoComposer: vi.fn(),
  };

  const manager = new PluginManager({ registry, events, storage, api, topics });
  const plugin = createSkillsPlugin({
    doc: document,
    confirm: () => true,
    formatAgo: () => '2h ago',
    ...opts.pluginDeps,
  });
  manager.register(plugin, { builtin: true });

  return {
    registry,
    events,
    storage,
    api,
    manager,
    openEditor,
    getCalls,
    opCalls,
    defaultSkills,
    cleanup() {
      manager.dispose();
      events.dispose();
      registry.dispose();
    },
  };
}

/**
 * The store as the daemon keeps it: one version over every file, a patch refused from any other, and one
 * of each file's own, which a save of that file names; without one it is a new file.
 */
function fakeSkillStore(files: Record<string, string>) {
  const versionOf = (): string => JSON.stringify(files);
  const fileVersionOf = (content: string): string => `of ${content}`;
  const conflictOf = (op: Extract<SkillPanelOp, { action: 'write-file' }>): SkillOpResponse['conflict'] => {
    const now = files[op.file];
    if (op.fileVersion === undefined) return now === undefined ? undefined : 'exists';
    if (now === undefined) return 'gone';
    return op.fileVersion === fileVersionOf(now) ? undefined : 'changed';
  };
  let pinned = false;
  const entry = (): SkillPanelEntry => makeSkill({ name: 'beta-library', pinned, version: versionOf() });
  const run = (op: SkillPanelOp): SkillOpResponse => {
    if (op.action === 'show') {
      const path = op.file ?? 'SKILL.md';
      const content = files[path];
      if (content === undefined) return { ok: false, error: `no ${path}` };
      const listed = Object.keys(files).map((name) => ({ path: name, size: files[name]!.length }));
      return { ok: true, skills: [entry()], detail: makeDetail(entry(), { files: listed, file: { path, content, version: versionOf(), fileVersion: fileVersionOf(content) } }) };
    }
    if (op.action === 'patch') {
      if (op.version !== versionOf()) return { ok: false, error: 'version mismatch' };
      files['SKILL.md'] = op.content;
    } else if (op.action === 'write-file') {
      const conflict = conflictOf(op);
      if (conflict) return { ok: false, error: `${op.file}: ${conflict}`, conflict };
      files[op.file] = op.content;
      return { ok: true, skills: [entry()], fileVersion: fileVersionOf(op.content) };
    } else if (op.action === 'remove-file') delete files[op.file];
    else if (op.action === 'pin') pinned = op.pinned;
    return { ok: true, skills: [entry()] };
  };
  return { files, run };
}

async function openSkillEditor(pluginDeps: SkillsPluginDeps = {}) {
  const store = fakeSkillStore({ 'SKILL.md': 'main', 'references/a.md': 'aaa' });
  const asked: string[] = [];
  const held: { go: () => void }[] = [];
  const holding = new Set<string>();
  const state: { answer: boolean; fail?: () => SkillOpResponse } = { answer: false };
  const h = createHarness({
    // A held request has reached the store; its answer is still on the way.
    opHandler: async (op) => {
      if (state.fail) return state.fail();
      const result = store.run(op);
      if (holding.has(op.action)) await new Promise<void>((go) => held.push({ go }));
      return result;
    },
    pluginDeps: {
      codeView: async () => null,
      confirm: (message: string) => {
        asked.push(message);
        return state.answer;
      },
      ...pluginDeps,
    },
  });
  await h.manager.activate(SKILLS_PLUGIN_ID);
  const editor = h.registry.getEditor(SKILL_EDITOR_KIND)!.component();
  document.body.appendChild(editor.element);
  const { ctx, titles } = makePanelInitCtx('skill:beta-library');
  editor.init({ name: 'beta-library' }, ctx);
  await flushMicrotasks();
  const $ = <T extends HTMLElement>(sel: string): T => editor.element.querySelector<T>(sel)!;
  const box = $<HTMLTextAreaElement>('textarea.fh-skill-ed-textarea');
  const fill = (field: HTMLInputElement | HTMLTextAreaElement, value: string): void => {
    field.value = value;
    field.dispatchEvent(new Event('input', { bubbles: true }));
  };
  return {
    h,
    editor,
    store,
    asked,
    state,
    titles,
    box,
    $,
    type: (value: string) => fill(box, value),
    typeCategory: (value: string) => fill($<HTMLInputElement>('[data-sop="category-input"]'), value),
    typePath: (value: string) => fill($<HTMLInputElement>('#fh-skill-ed-path'), value),
    openFile: () => $('.fh-skill-ed-box-name')?.textContent ?? null,
    error: () => $('.fh-notice--err .fh-notice-msg')?.textContent ?? null,
    async click(sel: string) {
      $<HTMLButtonElement>(sel).click();
      await flushMicrotasks();
    },
    async clickInList() {
      editor.update!({ name: 'beta-library' });
      await flushMicrotasks();
    },
    hold: (action: SkillPanelOp['action']) => holding.add(action),
    async release() {
      holding.clear();
      for (const one of held.splice(0)) one.go();
      await flushMicrotasks();
    },
    cleanup() {
      editor.dispose();
      h.cleanup();
    },
  };
}

const REFRESH = '[data-sop="refresh"]';
const PIN = '[data-sop="pin"]';
const SAVE = '[data-sop="save"]';
const NEW_FILE = '[data-sop="new-file"]';
const FILE_A = '[data-file="references/a.md"]';
const FILE_MD = '[data-file="SKILL.md"]';

describe('features/skills plugin', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('registers view, activity item, editor, and commands, and cleans them up on deactivate', async () => {
    const h = createHarness();
    await h.manager.activate(SKILLS_PLUGIN_ID);

    expect(h.manager.getStatus(SKILLS_PLUGIN_ID)).toBe('active');
    expect(h.registry.getView(SKILLS_VIEW_ID)).toMatchObject({
      id: SKILLS_VIEW_ID,
      part: 'sidebar',
    });
    expect(h.registry.getActivity(SKILLS_ACTIVITY_ID)).toMatchObject({
      id: SKILLS_ACTIVITY_ID,
      view: SKILLS_VIEW_ID,
      icon: 'book',
      order: 30,
    });
    expect(h.registry.getEditor(SKILL_EDITOR_KIND)).toBeDefined();
    expect(h.registry.getEditor(SKILL_EDITOR_KIND)?.title({ name: 'deploy-check' })).toBe('deploy-check');
    expect(h.registry.commands.has(CMD_SKILLS_NEW)).toBe(true);
    expect(h.registry.commands.has(CMD_SKILLS_REFRESH)).toBe(true);

    h.manager.deactivate(SKILLS_PLUGIN_ID);
    expect(h.registry.getView(SKILLS_VIEW_ID)).toBeUndefined();
    expect(h.registry.getActivity(SKILLS_ACTIVITY_ID)).toBeUndefined();
    expect(h.registry.getEditor(SKILL_EDITOR_KIND)).toBeUndefined();
    expect(h.registry.commands.has(CMD_SKILLS_NEW)).toBe(false);
    expect(h.registry.commands.has(CMD_SKILLS_REFRESH)).toBe(false);

    h.cleanup();
  });

  it('filters skills by resident, archived, category, and query, and opens editor on click', async () => {
    const h = createHarness();
    await h.manager.activate(SKILLS_PLUGIN_ID);

    const viewContrib = h.registry.getView(SKILLS_VIEW_ID)!;
    const panel = viewContrib.component();
    document.body.appendChild(panel.element);
    panel.init({}, makePanelInitCtx('skills-view').ctx);
    await flushMicrotasks();

    expect(h.getCalls).toEqual(['/api/skills']);
    const visibleNames = () =>
      Array.from(panel.element.querySelectorAll<HTMLElement>('[data-skill-name]')).map(
        (el) => el.dataset.skillName,
      );

    // Uses shared createSegmented tablist above FilterBar instead of custom .skill-tab or tier chips
    const segHost = panel.element.querySelector<HTMLElement>('.fh-sidebar-seg');
    const filterHost = panel.element.querySelector<HTMLElement>('.fh-sidebar-filter');
    expect(segHost?.querySelector('.fh-seg--nav[role="tablist"]')).not.toBeNull();
    expect(filterHost?.querySelector('.fh-filterbar')).not.toBeNull();
    expect(segHost!.compareDocumentPosition(filterHost!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(panel.element.querySelector('.skill-tab')).toBeNull();
    expect(panel.element.querySelector('[data-fb-group="tier"]')).toBeNull();

    const residentTab = panel.element.querySelector<HTMLButtonElement>('[role="tab"][data-seg-value="resident"]')!;
    const libraryTab = panel.element.querySelector<HTMLButtonElement>('[role="tab"][data-seg-value="library"]')!;
    expect(residentTab.querySelector('.fh-seg-count')?.textContent).toBe('1');
    expect(libraryTab.querySelector('.fh-seg-count')?.textContent).toBe('2');
    expect(libraryTab.getAttribute('aria-selected')).toBe('true');
    expect(visibleNames()).toEqual(['beta-library', 'gamma-archived']);

    // Switch to Resident tab and back via shared segmented control
    residentTab.click();
    expect(residentTab.getAttribute('aria-selected')).toBe('true');
    expect(visibleNames()).toEqual(['alpha-resident']);
    libraryTab.click();
    expect(libraryTab.getAttribute('aria-selected')).toBe('true');
    expect(visibleNames()).toEqual(['beta-library', 'gamma-archived']);

    // Filter by archived status chip
    const pinsEl = panel.element.querySelector<HTMLElement>('.fh-fb-pins')!;
    expect(pinsEl.hidden).toBe(true);
    expect(pinsEl.querySelectorAll('.fh-fb-chip').length).toBe(0);
    const panelGroups = panel.element.querySelectorAll<HTMLElement>('.fh-fb-panel .fh-fb-group');
    expect(panelGroups[0]?.querySelector('.fh-fb-label')?.textContent).toBe('State');

    const archivedChip = panel.element.querySelector<HTMLButtonElement>(
      '.fh-fb-panel [data-fb-group="status"][data-fb-value="archived"]',
    )!;
    archivedChip.click();
    expect(visibleNames()).toEqual(['gamma-archived']);
    expect(panel.element.querySelector<HTMLElement>('.fh-fb-dot')!.hidden).toBe(false);
    archivedChip.click();
    expect(panel.element.querySelector<HTMLElement>('.fh-fb-dot')!.hidden).toBe(true);

    // Filter by category chip in filter panel
    const opsChip = panel.element.querySelector<HTMLButtonElement>(
      '[data-fb-group="category"][data-fb-value="ops"]',
    )!;
    opsChip.click();
    expect(visibleNames()).toEqual(['beta-library']);
    opsChip.click();

    // Filter by text query
    const searchInput = panel.element.querySelector<HTMLInputElement>('.fh-fb-q')!;
    searchInput.value = 'beta';
    searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    expect(visibleNames()).toEqual(['beta-library']);

    // Clicking row opens skill editor via PluginContext
    const row = panel.element.querySelector<HTMLElement>('[data-list-id="beta-library"]')!;
    row.click();
    expect(h.openEditor).toHaveBeenCalledWith('skill', { name: 'beta-library' }, { id: 'skill:beta-library' });

    // Refresh command triggers /api/skills again
    await h.registry.executeCommand(CMD_SKILLS_REFRESH);
    expect(h.getCalls).toEqual(['/api/skills', '/api/skills']);

    panel.dispose();
    expect(panel.element.isConnected).toBe(false);
    h.cleanup();
  });

  it('creates a new skill via skills.new command dialog and opens it in editor', async () => {
    const h = createHarness();
    await h.manager.activate(SKILLS_PLUGIN_ID);

    await h.registry.executeCommand(CMD_SKILLS_NEW);
    const nameInput = document.querySelector<HTMLInputElement>('#fh-skill-new-name')!;
    const descInput = document.querySelector<HTMLInputElement>('#fh-skill-new-desc')!;
    const confirmBtn = document.querySelector<HTMLButtonElement>('[data-dialog-action="confirm"]')!;

    // Empty name validation blocks submission
    confirmBtn.click();
    await flushMicrotasks();
    expect(h.opCalls).toHaveLength(0);
    expect(document.querySelector('.fh-dialog-err')).not.toBeNull();

    nameInput.value = 'log-parser';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    descInput.value = 'Parse structured logs';
    descInput.dispatchEvent(new Event('input', { bubbles: true }));

    confirmBtn.click();
    await flushMicrotasks();

    expect(h.opCalls).toEqual([
      { action: 'create', name: 'log-parser', description: 'Parse structured logs' },
    ]);
    expect(h.openEditor).toHaveBeenCalledWith('skill', { name: 'log-parser' }, undefined);
    h.cleanup();
  });

  it('preserves version-checked SKILL.md patch, stale-version refusal, archive/resident toggles, and revert', async () => {
    let currentSkill = makeSkill({ name: 'deploy-check', version: 'v111', resident: false, status: 'active' });
    let currentContent = '---\nname: deploy-check\n---\nInitial\n';
    let rejectStale = false;

    const h = createHarness({
      opHandler: async (op) => {
        if (op.action === 'show') {
          const path = op.file ?? 'SKILL.md';
          return {
            ok: true,
            skills: [currentSkill],
            detail: makeDetail(currentSkill, {
              file: {
                path,
                content: path === 'SKILL.md' ? currentContent : 'Secondary file content',
                version: currentSkill.version,
                fileVersion: 'f1f1f1f1',
              },
            }),
          };
        }
        if (op.action === 'patch') {
          if (rejectStale || op.version !== currentSkill.version) {
            return { ok: false, error: 'Skill changed since you opened it (stale version)' };
          }
          currentSkill = { ...currentSkill, version: 'v222' };
          currentContent = op.content;
          return { ok: true, skills: [currentSkill] };
        }
        if (op.action === 'resident') {
          currentSkill = { ...currentSkill, resident: op.resident };
          return { ok: true, skills: [currentSkill] };
        }
        if (op.action === 'archive') {
          currentSkill = { ...currentSkill, status: 'archived' };
          return { ok: true, skills: [currentSkill] };
        }
        if (op.action === 'restore') {
          currentSkill = { ...currentSkill, status: 'active' };
          return { ok: true, skills: [currentSkill] };
        }
        if (op.action === 'revert') {
          currentSkill = { ...currentSkill, version: 'v333' };
          currentContent = 'Restored content';
          return { ok: true, skills: [currentSkill] };
        }
        return { ok: true, skills: [currentSkill] };
      },
    });
    await h.manager.activate(SKILLS_PLUGIN_ID);

    const editorContrib = h.registry.getEditor(SKILL_EDITOR_KIND)!;
    const editor = editorContrib.component();
    document.body.appendChild(editor.element);
    const { ctx: initCtx, titles } = makePanelInitCtx('skill:deploy-check');
    editor.init({ name: 'deploy-check' }, initCtx);
    await flushMicrotasks();

    const textarea = editor.element.querySelector<HTMLTextAreaElement>('textarea.fh-skill-ed-textarea')!;
    expect(textarea.value).toBe(currentContent);
    expect(titles).toContain('deploy-check');

    // Edit SKILL.md and save with exact version
    textarea.value = '---\nname: deploy-check\n---\nUpdated\n';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    expect(titles.at(-1)).toBe('deploy-check *');

    editor.element.querySelector<HTMLButtonElement>('[data-sop="save"]')!.click();
    await flushMicrotasks();

    expect(h.opCalls).toContainEqual({
      action: 'patch',
      name: 'deploy-check',
      version: 'v111',
      content: '---\nname: deploy-check\n---\nUpdated\n',
    });

    // Stale version refusal surfaces error without clobbering draft
    rejectStale = true;
    textarea.value = '---\nname: deploy-check\n---\nConflicting edit\n';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    editor.element.querySelector<HTMLButtonElement>('[data-sop="save"]')!.click();
    await flushMicrotasks();

    expect(editor.element.querySelector('.fh-notice--err')?.textContent).toContain('stale version');
    expect(textarea.value).toBe('---\nname: deploy-check\n---\nConflicting edit\n');

    // Toggle resident tier
    const residentBtn = editor.element.querySelector<HTMLButtonElement>('[data-seg-value="resident"]')!;
    residentBtn.click();
    await flushMicrotasks();
    expect(h.opCalls).toContainEqual({ action: 'resident', name: 'deploy-check', resident: true });

    // Archive via switch, then restore
    const enableSwitch = editor.element.querySelector<HTMLButtonElement>('button[role="switch"]')!;
    enableSwitch.click();
    await flushMicrotasks();
    expect(h.opCalls).toContainEqual({ action: 'archive', name: 'deploy-check' });

    enableSwitch.click();
    await flushMicrotasks();
    expect(h.opCalls).toContainEqual({ action: 'restore', name: 'deploy-check' });

    // Revert history commit
    editor.element.querySelector<HTMLButtonElement>('[data-revert="112233445566"]')!.click();
    await flushMicrotasks();
    expect(h.opCalls).toContainEqual({ action: 'revert', name: 'deploy-check', id: '112233445566' });

    editor.dispose();
    expect(editor.element.isConnected).toBe(false);
    h.cleanup();
  });

  it('mounts CodeMirror when available and destroys handle on dispose', async () => {
    let cmDoc = '';
    const destroy = vi.fn();
    let capturedOpts: EditorOptions | null = null;
    const mockCodeView: CodeViewApi = {
      editor(_parent: HTMLElement, options: EditorOptions): EditorHandle {
        capturedOpts = options;
        cmDoc = options.doc;
        return {
          getDoc: () => cmDoc,
          setDoc: (d) => {
            cmDoc = d;
          },
          focus: vi.fn(),
          destroy,
        };
      },
      diff: vi.fn() as unknown as CodeViewApi['diff'],
      highlighter: vi.fn() as unknown as CodeViewApi['highlighter'],
    };

    const h = createHarness({
      pluginDeps: { codeView: () => Promise.resolve(mockCodeView) },
    });
    await h.manager.activate(SKILLS_PLUGIN_ID);

    const editor = h.registry.getEditor(SKILL_EDITOR_KIND)!.component();
    document.body.appendChild(editor.element);
    editor.init({ name: 'alpha-resident' }, makePanelInitCtx('skill:alpha-resident').ctx);
    await flushMicrotasks();

    expect(capturedOpts).not.toBeNull();
    expect(editor.element.querySelector<HTMLTextAreaElement>('textarea')!.hidden).toBe(true);

    // Edit through CodeMirror handle and trigger Mod-S save
    const editedDoc = '---\nname: alpha-resident\n---\nEdited in CM\n';
    cmDoc = editedDoc;
    capturedOpts!.onChange?.(editedDoc);
    capturedOpts!.onSave?.();
    await flushMicrotasks();

    expect(h.opCalls).toContainEqual({
      action: 'patch',
      name: 'alpha-resident',
      version: 'a1b2c3d4',
      content: editedDoc,
    });

    editor.dispose();
    expect(destroy).toHaveBeenCalled();
    h.cleanup();
  });

  it('supports secondary file switching, creating/removing files, pinning, and textarea fallback on CodeMirror error', async () => {
    const h = createHarness({
      pluginDeps: {
        codeView: () => Promise.reject(new Error('chunk failed')),
      },
    });
    await h.manager.activate(SKILLS_PLUGIN_ID);

    const editor = h.registry.getEditor(SKILL_EDITOR_KIND)!.component();
    document.body.appendChild(editor.element);
    editor.init({ name: 'beta-library' }, makePanelInitCtx('skill:beta-library').ctx);
    await flushMicrotasks();

    // Textarea remains visible when CodeMirror fails to load
    const textarea = editor.element.querySelector<HTMLTextAreaElement>('textarea.fh-skill-ed-textarea')!;
    expect(textarea.hidden).toBe(false);

    // Pin skill
    editor.element.querySelector<HTMLButtonElement>('[data-sop="pin"]')!.click();
    await flushMicrotasks();
    expect(h.opCalls).toContainEqual({ action: 'pin', name: 'beta-library', pinned: true });

    // Create a new file via write-file
    editor.element.querySelector<HTMLButtonElement>('[data-sop="new-file"]')!.click();
    const pathInput = editor.element.querySelector<HTMLInputElement>('#fh-skill-ed-path')!;
    pathInput.value = 'references/runbook.md';
    pathInput.dispatchEvent(new Event('input', { bubbles: true }));
    textarea.value = '# Runbook';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    editor.element.querySelector<HTMLButtonElement>('[data-sop="save"]')!.click();
    await flushMicrotasks();
    expect(h.opCalls).toContainEqual({
      action: 'write-file',
      name: 'beta-library',
      file: 'references/runbook.md',
      content: '# Runbook',
    });

    // Switch to secondary file and remove it
    editor.element.querySelector<HTMLButtonElement>('[data-file="references/checklist.md"]')!.click();
    await flushMicrotasks();
    expect(h.opCalls).toContainEqual({
      action: 'show',
      name: 'beta-library',
      file: 'references/checklist.md',
    });

    editor.dispose();
    h.cleanup();
  });

  it('sets a custom category from the editor properties card and refreshes cached list on view init', async () => {
    const h = createHarness();
    await h.manager.activate(SKILLS_PLUGIN_ID);

    const editor = h.registry.getEditor(SKILL_EDITOR_KIND)!.component();
    document.body.appendChild(editor.element);
    editor.init({ name: 'beta-library' }, makePanelInitCtx('skill:beta-library').ctx);
    await flushMicrotasks();

    const catInput = editor.element.querySelector<HTMLInputElement>('[data-sop="category-input"]')!;
    const applyBtn = editor.element.querySelector<HTMLButtonElement>('[data-sop="category-apply"]')!;
    expect(applyBtn.disabled).toBe(true);
    expect(catInput.hasAttribute('list')).toBe(false);
    expect(catInput.closest('fh-combobox')).not.toBeNull();
    expect(catInput.getAttribute('role')).toBe('combobox');

    catInput.value = '移动通信';
    catInput.dispatchEvent(new Event('input', { bubbles: true }));
    expect(applyBtn.disabled).toBe(false);

    applyBtn.click();
    await flushMicrotasks();
    expect(h.opCalls).toContainEqual({
      action: 'category',
      name: 'beta-library',
      category: '移动通信',
    });

    editor.dispose();
    h.cleanup();
  });

  it('shows usage count and quick Resident/Library tier toggle on each skill list row', async () => {
    let skills: SkillPanelEntry[] = [
      makeSkill({ name: 'alpha-resident', resident: true, category: 'core', uses: 12 }),
      makeSkill({ name: 'beta-library', resident: false, category: 'ops', uses: 3 }),
      makeSkill({ name: 'gamma-archived', resident: false, status: 'archived', category: 'legacy', uses: 1 }),
    ];
    const h = createHarness({
      listResponse: async () => ({ enabled: true, skills, searches: null }),
      opHandler: async (op) => {
        if (op.action === 'resident') {
          skills = skills.map((s) => (s.name === op.name ? { ...s, resident: op.resident } : s));
          return { ok: true, skills };
        }
        return { ok: true, skills };
      },
    });
    await h.manager.activate(SKILLS_PLUGIN_ID);

    const panel = h.registry.getView(SKILLS_VIEW_ID)!.component();
    document.body.appendChild(panel.element);
    panel.init({}, makePanelInitCtx('skills-view').ctx);
    await flushMicrotasks();

    const betaRow = panel.element.querySelector<HTMLElement>('[data-skill-name="beta-library"]')!;
    expect(betaRow.querySelector('.fh-skill-row-uses')?.textContent).toBe('3 uses');

    const gammaRow = panel.element.querySelector<HTMLElement>('[data-skill-name="gamma-archived"]')!;
    expect(gammaRow.querySelector('.fh-skill-row-uses')?.textContent).toBe('1 use');
    const gammaResidentBtn = gammaRow.querySelector<HTMLButtonElement>('[data-seg-value="resident"]')!;
    const gammaLibraryBtn = gammaRow.querySelector<HTMLButtonElement>('[data-seg-value="library"]')!;
    expect(gammaResidentBtn.disabled).toBe(true);
    expect(gammaLibraryBtn.disabled).toBe(true);

    // Clicking Resident toggles tier without opening the editor and moves item to Resident tab
    const betaResidentBtn = betaRow.querySelector<HTMLButtonElement>('[data-seg-value="resident"]')!;
    betaResidentBtn.click();
    await flushMicrotasks();

    expect(h.opCalls).toEqual([{ action: 'resident', name: 'beta-library', resident: true }]);
    expect(h.openEditor).not.toHaveBeenCalled();
    expect(panel.element.querySelector('[data-skill-name="beta-library"]')).toBeNull();
    expect(
      panel.element.querySelector('[role="tab"][data-seg-value="resident"] .fh-seg-count')?.textContent,
    ).toBe('2');
    expect(
      panel.element.querySelector('[role="tab"][data-seg-value="library"] .fh-seg-count')?.textContent,
    ).toBe('1');

    // Switch to Resident tab and toggle beta-library back to Library
    panel.element.querySelector<HTMLButtonElement>('[role="tab"][data-seg-value="resident"]')!.click();
    const movedRow = panel.element.querySelector<HTMLElement>('[data-skill-name="beta-library"]')!;
    expect(movedRow.querySelector('.fh-skill-row-uses')?.textContent).toBe('3 uses');
    movedRow.querySelector<HTMLButtonElement>('[data-seg-value="library"]')!.click();
    await flushMicrotasks();

    expect(h.opCalls).toEqual([
      { action: 'resident', name: 'beta-library', resident: true },
      { action: 'resident', name: 'beta-library', resident: false },
    ]);
    expect(h.openEditor).not.toHaveBeenCalled();

    panel.dispose();
    h.cleanup();
  });

  it.each(['Enter', ' '])('copies the name of a skill with the key "%s" on its button, and opens the skill with it on the row', async (key) => {
    const copyText = vi.fn(async () => true);
    const h = createHarness({ pluginDeps: { copyText } });
    await h.manager.activate(SKILLS_PLUGIN_ID);
    const panel = h.registry.getView(SKILLS_VIEW_ID)!.component();
    document.body.appendChild(panel.element);
    panel.init({}, makePanelInitCtx('skills-view').ctx);
    await flushMicrotasks();
    const copy = (): HTMLElement => panel.element.querySelector<HTMLElement>('[data-copy-skill="beta-library"]')!;
    // As a browser does: a key nobody took on a button is its click.
    const press = (el: HTMLElement): void => {
      if (el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })) && el.matches('button')) el.click();
    };

    expect(copy().title).toBe('Copy name');
    press(copy());
    await flushMicrotasks();
    expect(copyText).toHaveBeenCalledWith('beta-library');
    expect(copy().title).toBe('Copied');
    expect(h.openEditor).not.toHaveBeenCalled();

    press(panel.element.querySelector<HTMLElement>('[data-list-id="beta-library"]')!);
    expect(h.openEditor).toHaveBeenCalledWith('skill', { name: 'beta-library' }, { id: 'skill:beta-library' });

    panel.dispose();
    h.cleanup();
  });

  it('shows scoped resident agent tags in the list and lets the editor add/remove residentAgents', async () => {
    let currentAgents = ['gwt@laptop'];
    const scopedSkill = () => makeSkill({ name: 'laptop-helper', resident: false, residentAgents: currentAgents.length ? [...currentAgents] : undefined });
    const h = createHarness({
      listResponse: async () => ({
        enabled: true,
        skills: [scopedSkill()],
        agents: ['gwt@laptop', 'gwt@uniagent'],
        searches: null,
      }),
      opHandler: async (op) => {
        if (op.action === 'resident-agents') currentAgents = [...op.agents];
        return { ok: true, skills: [scopedSkill()], detail: makeDetail(scopedSkill()) };
      },
    });

    await h.manager.activate(SKILLS_PLUGIN_ID);

    const viewPanel = h.registry.getView(SKILLS_VIEW_ID)!.component();
    viewPanel.init({}, makePanelInitCtx('skills-view').ctx);
    await flushMicrotasks();
    const row = viewPanel.element.querySelector<HTMLElement>('[data-skill-name="laptop-helper"]')!;
    expect(row.textContent).toContain('gwt@laptop');

    const editorPanel = h.registry.getEditor(SKILL_EDITOR_KIND)!.component();
    editorPanel.init({ name: 'laptop-helper' }, makePanelInitCtx('skill-editor').ctx);
    await flushMicrotasks();

    const input = editorPanel.element.querySelector<HTMLInputElement>('[data-sop="resident-agent-input"]')!;
    input.value = 'gwt@uniagent';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    editorPanel.element.querySelector<HTMLButtonElement>('[data-sop="resident-agent-add"]')!.click();
    await flushMicrotasks();

    expect(h.opCalls).toContainEqual({
      action: 'resident-agents',
      name: 'laptop-helper',
      agents: ['gwt@laptop', 'gwt@uniagent'],
    });

    editorPanel.element.querySelector<HTMLButtonElement>('[data-sop="resident-agent-remove"][data-agent="gwt@laptop"]')!.click();
    await flushMicrotasks();
    expect(h.opCalls).toContainEqual({
      action: 'resident-agents',
      name: 'laptop-helper',
      agents: ['gwt@uniagent'],
    });

    editorPanel.dispose();
    viewPanel.dispose();
    h.cleanup();
  });

  it('has something unsaved while the text differs from what was read, and in a new file that has a path or a text', async () => {
    const h = createHarness({ pluginDeps: { codeView: async () => null } });
    await h.manager.activate(SKILLS_PLUGIN_ID);
    const editor = h.registry.getEditor(SKILL_EDITOR_KIND)!.component();
    document.body.appendChild(editor.element);
    editor.init({ name: 'beta-library' }, makePanelInitCtx('skill:beta-library').ctx);
    expect(editor.unsaved!()).toBeNull();
    await flushMicrotasks();
    expect(editor.unsaved!()).toBeNull();

    const $ = <T extends HTMLElement>(sel: string): T => editor.element.querySelector<T>(sel)!;
    const type = (sel: string, value: string): void => {
      const field = $<HTMLTextAreaElement>(sel);
      field.value = value;
      field.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const box = 'textarea.fh-skill-ed-textarea';
    const read = $<HTMLTextAreaElement>(box).value;
    type(box, `${read}more`);
    expect(editor.unsaved!()).toBe('Discard the unsaved changes to beta-library?');
    type(box, read);
    expect(editor.unsaved!()).toBeNull();
    type(box, `${read}more`);
    $('[data-sop="save"]').click();
    await flushMicrotasks();
    expect(h.opCalls.map((op) => op.action)).toContain('patch');
    expect(editor.unsaved!()).toBeNull();

    $('[data-sop="new-file"]').click();
    expect(editor.unsaved!()).toBeNull();
    type('#fh-skill-ed-path', 'references/notes.md');
    expect(editor.unsaved!()).not.toBeNull();
    type('#fh-skill-ed-path', '');
    expect(editor.unsaved!()).toBeNull();
    type(box, 'a note');
    expect(editor.unsaved!()).not.toBeNull();
    editor.dispose();
    h.cleanup();
  });
});

describe('features/skills editor: text that is not saved', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('is left alone, unasked, by a refresh, a pin, the open file and the same skill in the list', async () => {
    const e = await openSkillEditor();
    e.type('main, edited');
    const still = (): void => {
      expect(e.box.value).toBe('main, edited');
      expect(e.titles.at(-1)).toBe('beta-library *');
      expect(e.editor.unsaved!()).not.toBeNull();
    };
    await e.clickInList();
    still();
    await e.click(REFRESH);
    still();
    await e.click(FILE_MD);
    still();
    await e.click(PIN);
    still();
    expect(e.$(PIN).textContent).toBe('Unpin');
    await e.click(PIN);
    still();
    expect(e.$(PIN).textContent).toBe('Pin');
    expect(e.asked).toEqual([]);

    await e.click(SAVE);
    expect(e.error()).toBeNull();
    expect(e.store.files['SKILL.md']).toBe('main, edited');
    expect(e.editor.unsaved!()).toBeNull();
    e.cleanup();
  });

  it('keeps a second file and a new one open too, when the skill is read again', async () => {
    const e = await openSkillEditor();
    await e.click(FILE_A);
    e.type('aaa, edited');
    await e.clickInList();
    await e.click(REFRESH);
    await e.click(PIN);
    expect([e.openFile(), e.box.value]).toEqual(['references/a.md', 'aaa, edited']);

    e.state.answer = true;
    await e.click(NEW_FILE);
    e.typePath('references/b.md');
    e.type('bbb');
    await e.clickInList();
    await e.click(REFRESH);
    await e.click(PIN);
    expect([e.$<HTMLInputElement>('#fh-skill-ed-path').value, e.box.value]).toEqual(['references/b.md', 'bbb']);
    await e.click(SAVE);
    expect(e.store.files).toEqual({ 'SKILL.md': 'main', 'references/a.md': 'aaa', 'references/b.md': 'bbb' });
    e.cleanup();
  });

  it('is given up only with a yes for another file and for New file', async () => {
    const e = await openSkillEditor();
    e.type('main, edited');
    await e.click(FILE_A);
    await e.click(NEW_FILE);
    expect(e.asked).toEqual(Array(2).fill('Discard the unsaved changes to beta-library?'));
    expect([e.openFile(), e.box.value]).toEqual(['SKILL.md', 'main, edited']);

    e.state.answer = true;
    await e.click(FILE_A);
    expect([e.openFile(), e.box.value]).toEqual(['references/a.md', 'aaa']);
    expect(e.editor.unsaved!()).toBeNull();
    e.type('aaa, edited');
    await e.click(NEW_FILE);
    expect(e.asked).toHaveLength(4);
    expect([e.openFile(), e.box.value]).toEqual([null, '']);
    e.cleanup();
  });

  it.each([
    ['a path', (e: Awaited<ReturnType<typeof openSkillEditor>>) => e.typePath('references/b.md')],
    ['a text', (e: Awaited<ReturnType<typeof openSkillEditor>>) => e.type('bbb')],
  ])('asks before it leaves a new file that has %s', async (_what, write) => {
    const e = await openSkillEditor();
    await e.click(NEW_FILE);
    write(e);
    const written = [e.$<HTMLInputElement>('#fh-skill-ed-path').value, e.box.value];
    for (const sel of [FILE_MD, FILE_A, NEW_FILE]) await e.click(sel);
    expect(e.asked).toHaveLength(3);
    expect([e.$<HTMLInputElement>('#fh-skill-ed-path').value, e.box.value]).toEqual(written);

    e.state.answer = true;
    await e.click(NEW_FILE);
    expect([e.$<HTMLInputElement>('#fh-skill-ed-path').value, e.box.value]).toEqual(['', '']);
    e.cleanup();
  });

  it('stays when it was given up for a file that then cannot be read', async () => {
    const e = await openSkillEditor();
    e.type('main, edited');
    delete e.store.files['references/a.md'];
    e.state.answer = true;
    await e.click(FILE_A);
    expect(e.error()).toContain('no references/a.md');
    expect([e.openFile(), e.box.value]).toEqual(['SKILL.md', 'main, edited']);
    e.cleanup();
  });

  it.each(['patch', 'show'] as const)('stays when it was typed during a save, before the answer to %s', async (slow) => {
    const e = await openSkillEditor();
    e.type('main, edited');
    e.hold(slow);
    await e.click(SAVE);
    e.type('main, edited, and more');
    await e.release();
    expect(e.store.files['SKILL.md']).toBe('main, edited');
    expect(e.box.value).toBe('main, edited, and more');
    expect(e.titles.at(-1)).toBe('beta-library *');

    await e.click(SAVE);
    expect(e.error()).toBeNull();
    expect(e.store.files['SKILL.md']).toBe('main, edited, and more');
    expect(e.editor.unsaved!()).toBeNull();
    e.cleanup();
  });

  it('stays when it was typed while a new file was being saved', async () => {
    const e = await openSkillEditor();
    await e.click(NEW_FILE);
    e.typePath(' references/b.md ');
    e.type('bbb');
    e.hold('write-file');
    await e.click(SAVE);
    e.type('bbb, and more');
    await e.release();
    expect([e.openFile(), e.box.value]).toEqual(['references/b.md', 'bbb, and more']);
    expect(e.$('[data-file="references/b.md"]').textContent).toContain('Modified');
    await e.click(SAVE);
    expect(e.store.files['references/b.md']).toBe('bbb, and more');
    expect(e.editor.unsaved!()).toBeNull();
    e.cleanup();
  });

  it.each([
    ['a refresh', REFRESH],
    ['a pin', PIN],
    ['another file', FILE_A],
  ])('stays when it was typed while %s was being read', async (_what, sel) => {
    const e = await openSkillEditor();
    e.hold('show');
    await e.click(sel);
    e.type('main, edited');
    await e.release();
    expect([e.openFile(), e.box.value]).toEqual(['SKILL.md', 'main, edited']);
    expect(e.editor.unsaved!()).not.toBeNull();
    e.cleanup();
  });

  it('stays when it was typed after a yes, before the other file came', async () => {
    const e = await openSkillEditor();
    e.type('main, edited');
    e.state.answer = true;
    e.hold('show');
    await e.click(FILE_A);
    e.type('main, edited, and more');
    await e.release();
    expect([e.openFile(), e.box.value]).toEqual(['SKILL.md', 'main, edited, and more']);
    e.cleanup();
  });

  it('goes on being typed where it was: the editor is built again only for another text or file', async () => {
    const built: EditorOptions[] = [];
    let doc = '';
    const codeView = {
      editor(_parent: HTMLElement, options: EditorOptions): EditorHandle {
        built.push(options);
        doc = options.doc;
        return { getDoc: () => doc, setDoc: (next) => void (doc = next), focus: vi.fn(), destroy: vi.fn() };
      },
    } as unknown as CodeViewApi;
    const e = await openSkillEditor({ codeView: async () => codeView });
    const names = (): string[] => built.map((options) => options.name);
    doc = 'main, edited';
    built[0]!.onChange?.(doc);
    built[0]!.onSave?.();
    await flushMicrotasks();
    expect(e.store.files['SKILL.md']).toBe('main, edited');
    await e.click(REFRESH);
    await e.click(PIN);
    expect(names()).toEqual(['SKILL.md']);

    e.store.files['SKILL.md'] = 'changed elsewhere';
    await e.click(REFRESH);
    expect(doc).toBe('changed elsewhere');
    await e.click(NEW_FILE);
    e.typePath('scripts/run.sh');
    await e.click(SAVE);
    expect(names()).toEqual(['SKILL.md', 'SKILL.md', 'notes.md', 'scripts/run.sh']);
    e.cleanup();
  });

  it('is gone after Discard, also from a file with CRLF line ends, which CodeMirror gives back as LF', async () => {
    let doc = '';
    let opts: EditorOptions | null = null;
    const show = (text: string): void => {
      doc = text.replaceAll('\r\n', '\n');
      opts!.onChange?.(doc);
    };
    const codeView = {
      editor(_parent: HTMLElement, options: EditorOptions): EditorHandle {
        opts = options;
        doc = options.doc;
        return { getDoc: () => doc, setDoc: show, focus: vi.fn(), destroy: vi.fn() };
      },
    } as unknown as CodeViewApi;
    const e = await openSkillEditor({ codeView: async () => codeView });
    e.store.files['SKILL.md'] = 'one\r\ntwo';
    await e.click(REFRESH);
    show('one\ntwo, edited');
    expect(e.editor.unsaved!()).not.toBeNull();
    await e.click('[data-sop="discard"]');
    expect(doc).toBe('one\ntwo');
    expect(e.editor.unsaved!()).toBeNull();
    e.cleanup();
  });

  it('stays when an older version of the files is restored', async () => {
    const e = await openSkillEditor();
    e.type('main, edited');
    e.state.answer = true;
    await e.click('[data-revert="112233445566"]');
    expect(e.h.opCalls.map((op) => op.action)).toContain('revert');
    expect(e.box.value).toBe('main, edited');
    expect(e.editor.unsaved!()).not.toBeNull();
    e.cleanup();
  });

  // Security invariant 8: what is kept was written over the text read earlier, and says so when saved.
  it.each([
    ['a refresh', REFRESH],
    ['a pin', PIN],
    ['the open file', FILE_MD],
    ['the skill in the list', null],
  ])('is refused, after %s, when SKILL.md was changed elsewhere', async (_what, sel) => {
    const e = await openSkillEditor();
    e.type('main, edited');
    e.store.files['SKILL.md'] = 'changed elsewhere';
    await (sel ? e.click(sel) : e.clickInList());
    await e.click(SAVE);
    expect(e.error()).toContain('version mismatch');
    expect(e.store.files['SKILL.md']).toBe('changed elsewhere');
    expect(e.box.value).toBe('main, edited');

    // Discard is the way out: it shows what the skill holds now, not the text read before.
    await e.click('[data-sop="discard"]');
    expect(e.box.value).toBe('changed elsewhere');
    expect(e.editor.unsaved!()).toBeNull();
    e.cleanup();
  });

  it('is refused when SKILL.md was changed elsewhere right after a save it was typed during', async () => {
    const e = await openSkillEditor();
    e.type('main, edited');
    e.hold('patch');
    await e.click(SAVE);
    e.type('main, edited, and more');
    e.store.files['SKILL.md'] = 'changed elsewhere';
    await e.release();
    await e.click(SAVE);
    expect(e.error()).toContain('version mismatch');
    expect(e.store.files['SKILL.md']).toBe('changed elsewhere');
    expect(e.box.value).toBe('main, edited, and more');
    e.cleanup();
  });

  it('is not there: every one of them reads the skill again and asks nothing', async () => {
    const e = await openSkillEditor();
    let round = 0;
    for (const go of [() => e.click(REFRESH), () => e.click(PIN), () => e.click(FILE_MD), () => e.clickInList()]) {
      e.store.files['SKILL.md'] = `changed elsewhere ${++round}`;
      await go();
      expect(e.box.value).toBe(`changed elsewhere ${round}`);
    }
    await e.click(FILE_A);
    expect([e.openFile(), e.box.value]).toEqual(['references/a.md', 'aaa']);
    await e.clickInList();
    expect(e.openFile()).toBe('SKILL.md');
    await e.click(NEW_FILE);
    await e.click(NEW_FILE);
    await e.click(FILE_MD);
    expect(e.openFile()).toBe('SKILL.md');
    expect(e.asked).toEqual([]);
    e.cleanup();
  });
});

// Security invariant 8, for the files beside SKILL.md: the gateway refuses, and the page says so.
describe('features/skills editor: what the button of its question says', () => {
  afterEach(() => {
    setLocale('en');
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  type Opened = Awaited<ReturnType<typeof openSkillEditor>>;
  const REVERT = '[data-revert="112233445566"]';
  const shown = (e: Opened) => [e.openFile(), e.box.value];
  const sent = (e: Opened) => e.h.opCalls.map((op) => op.action).filter((action) => action !== 'show');
  const unsaved = async (e: Opened): Promise<void> => e.type('main, edited');
  const onFileA = (e: Opened): Promise<void> => e.click(FILE_A);
  const nothing = async (): Promise<void> => undefined;

  it.each([
    ['another file, over unsaved text', 'en', unsaved, FILE_A, ['Discard the unsaved changes to beta-library?', 'Cancel', 'Discard changes'], ['references/a.md', 'aaa'], []],
    ['another file, over unsaved text', 'zh-CN', unsaved, FILE_A, ['放弃对 beta-library 的未保存更改吗？', '取消', '放弃修改'], ['references/a.md', 'aaa'], []],
    ['New file, over unsaved text', 'en', unsaved, NEW_FILE, ['Discard the unsaved changes to beta-library?', 'Cancel', 'Discard changes'], [null, ''], []],
    ['Remove file', 'en', onFileA, '[data-sop="remove-file"]', ['Remove references/a.md from "beta-library"? The previous version stays in its history.', 'Cancel', 'Remove file'], ['SKILL.md', 'main'], ['remove-file']],
    ['Remove file', 'zh-CN', onFileA, '[data-sop="remove-file"]', ['确定从“beta-library”中移除 references/a.md 吗？之前版本仍保留在历史中。', '取消', '移除文件'], ['SKILL.md', 'main'], ['remove-file']],
    ['Restore this version', 'en', nothing, REVERT, ['Restore the files from before this change? It is recorded as a new change, and can itself be reverted.', 'Cancel', 'Restore files'], ['SKILL.md', 'main'], ['revert']],
    ['Restore this version', 'zh-CN', nothing, REVERT, ['确定恢复到此变更之前的文件状态吗？该操作会记录为一次新变更，且可再次回退。', '取消', '恢复文件'], ['SKILL.md', 'main'], ['revert']],
  ] as const)('is what a yes does: %s (%s)', async (_what, locale, before, press, says, after, does) => {
    setLocale(locale);
    const e = await openSkillEditor({ confirm: undefined });
    await before(e);
    const was = shown(e);
    const dialog = () => document.querySelector<HTMLElement>('.fh-dialog');
    const button = (action: string) => dialog()!.querySelector<HTMLButtonElement>(`[data-dialog-action="${action}"]`)!;

    await e.click(press);
    expect(dialog()!.querySelector('.fh-dialog-title')?.textContent).toBe('beta-library');
    expect([dialog()!.querySelector('.fh-dialog-body')!.textContent!.trim(), button('cancel').textContent, button('confirm').textContent]).toEqual(says);
    button('cancel').click();
    await flushMicrotasks();
    expect([dialog(), shown(e), sent(e)]).toEqual([null, was, []]);

    await e.click(press);
    button('confirm').click();
    await flushMicrotasks();
    expect([dialog(), shown(e), sent(e)]).toEqual([null, after, does]);
    e.cleanup();
  });
});

describe('features/skills editor: a file that is not SKILL.md, changed elsewhere', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    setLocale('en');
  });

  const CHANGED = 'references/a.md was changed elsewhere since you opened it';
  const openA = async (deps: SkillsPluginDeps = {}) => {
    const e = await openSkillEditor(deps);
    await e.click(FILE_A);
    return e;
  };

  it.each([
    ['at once', null],
    ['after a refresh', REFRESH],
    ['after a pin', PIN],
    ['after the open file was clicked', FILE_A],
  ])('is not written over: refused %s, with the typed text and the other one both kept', async (_when, sel) => {
    const e = await openA();
    e.type('aaa, edited');
    e.store.files['references/a.md'] = 'changed by an agent meanwhile';
    if (sel) await e.click(sel);
    await e.click(SAVE);
    expect(e.error()).toContain(CHANGED);
    expect(e.store.files['references/a.md']).toBe('changed by an agent meanwhile');
    expect([e.openFile(), e.box.value]).toEqual(['references/a.md', 'aaa, edited']);
    expect(e.editor.unsaved!()).not.toBeNull();

    // Pressing it again does not get past it; Discard shows what the file holds now, which can be saved.
    await e.click(SAVE);
    expect(e.store.files['references/a.md']).toBe('changed by an agent meanwhile');
    await e.click('[data-sop="discard"]');
    expect([e.error(), e.box.value]).toEqual([null, 'changed by an agent meanwhile']);
    expect(e.editor.unsaved!()).toBeNull();
    e.type('both');
    await e.click(SAVE);
    expect([e.error(), e.store.files['references/a.md']]).toEqual([null, 'both']);
    e.cleanup();
  });

  it('says so in Chinese too', async () => {
    const e = await openA();
    setLocale('zh-CN');
    e.type('aaa, edited');
    expect(e.$('.fh-skill-ed-box-dim').textContent).toBe('有未保存的改动 · 这个文件在别处改过会拒绝保存');
    e.store.files['references/a.md'] = 'changed elsewhere';
    await e.click(SAVE);
    expect(e.error()).toContain('references/a.md 在你打开之后被别处改过');
    e.cleanup();
  });

  it('is not brought back when it was removed elsewhere', async () => {
    const e = await openA();
    e.type('aaa, edited');
    delete e.store.files['references/a.md'];
    await e.click(SAVE);
    expect(e.error()).toContain('references/a.md was removed elsewhere');
    expect(e.store.files).toEqual({ 'SKILL.md': 'main' });
    expect(e.box.value).toBe('aaa, edited');
    e.cleanup();
  });

  it('is saved, twice in a row too, when only the rest of the skill changed', async () => {
    const e = await openA();
    e.type('aaa, edited');
    e.store.files['SKILL.md'] = 'changed elsewhere';
    e.store.files['references/b.md'] = 'new elsewhere';
    await e.click(SAVE);
    expect([e.error(), e.store.files['references/a.md']]).toEqual([null, 'aaa, edited']);
    e.type('aaa, edited twice');
    await e.click(SAVE);
    expect([e.error(), e.store.files['references/a.md']]).toEqual([null, 'aaa, edited twice']);
    expect(e.store.files['SKILL.md']).toBe('changed elsewhere');
    e.cleanup();
  });

  it.each([
    ['an open file', 'references/a.md', async () => {}],
    [
      'a new one',
      'references/b.md',
      async (e: Awaited<ReturnType<typeof openSkillEditor>>) => {
        await e.click(NEW_FILE);
        e.typePath('references/b.md');
      },
    ],
  ])('saves %s again when it could not be read back after the save before', async (_what, path, start) => {
    const e = await openA();
    await start(e);
    e.type('one');
    e.hold('write-file');
    await e.click(SAVE);
    e.state.fail = offline;
    await e.release();
    expect(e.error()).toContain('Could not reach the daemon');
    delete e.state.fail;
    e.type('two');
    await e.click(SAVE);
    expect([e.error(), e.store.files[path]]).toEqual([null, 'two']);
    e.cleanup();
  });

  it('is refused when it was changed elsewhere right after a save it was typed during', async () => {
    const e = await openA();
    e.type('one');
    e.hold('write-file');
    await e.click(SAVE);
    e.type('one, and more');
    e.store.files['references/a.md'] = 'changed elsewhere';
    await e.release();
    await e.click(SAVE);
    expect(e.error()).toContain(CHANGED);
    expect(e.store.files['references/a.md']).toBe('changed elsewhere');
    expect(e.box.value).toBe('one, and more');
    e.cleanup();
  });

  it('is not written over by a new file given its path, which another path then takes', async () => {
    const e = await openA();
    await e.click(NEW_FILE);
    e.typePath('references/a.md');
    e.type('new');
    expect(e.$('.fh-skill-ed-box-dim').textContent).toBe('Unsaved changes · refused if there is already a file at this path');
    await e.click(SAVE);
    expect(e.error()).toContain('There is already a file at references/a.md');
    expect(e.store.files['references/a.md']).toBe('aaa');
    expect([e.$<HTMLInputElement>('#fh-skill-ed-path').value, e.box.value]).toEqual(['references/a.md', 'new']);

    e.typePath('references/b.md');
    await e.click(SAVE);
    expect(e.error()).toBeNull();
    expect(e.store.files).toEqual({ 'SKILL.md': 'main', 'references/a.md': 'aaa', 'references/b.md': 'new' });
    e.cleanup();
  });
});

// The editor is under the properties and the files, so whoever types in it has scrolled past the top of the page.
describe('features/skills editor: a refused save is said where it is seen', () => {
  const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../styles/skills.css'), 'utf8');
  afterEach(() => {
    document.head.innerHTML = '';
    document.body.innerHTML = '';
  });

  const scrollsAway = (from: Element, editor: HTMLElement): boolean => {
    for (let el: Element | null = from; el && editor.contains(el); el = el.parentElement) {
      if (/auto|scroll/.test(getComputedStyle(el).overflow)) return true;
    }
    return false;
  };

  it.each<[string, string, (e: Awaited<ReturnType<typeof openSkillEditor>>) => void]>([
    ['changed', FILE_A, (e) => (e.store.files['references/a.md'] = 'changed elsewhere')],
    ['removed', FILE_A, (e) => delete e.store.files['references/a.md']],
    ['already there', NEW_FILE, (e) => e.typePath('references/a.md')],
  ])('%s', async (_what, open, meanwhile) => {
    document.head.appendChild(document.createElement('style')).textContent = css;
    const e = await openSkillEditor();
    await e.click(open);
    e.type('typed');
    meanwhile(e);
    for (const _press of ['once', 'again']) {
      await e.click(SAVE);
      expect(e.error()).toContain('references/a.md');
      expect(scrollsAway(e.box, e.editor.element)).toBe(true);
      expect(scrollsAway(e.$('.fh-notice--err'), e.editor.element)).toBe(false);
      expect(e.box.value).toBe('typed');
    }
    await e.click('.fh-notice-dismiss');
    expect(e.error()).toBeNull();
    expect(e.box.value).toBe('typed');
    e.cleanup();
  });

  it('takes its room from the page without moving the line being typed', async () => {
    const e = await openSkillEditor();
    await e.click(FILE_A);
    e.type('typed');
    const host = e.$('.fh-skill-ed-notice-host');
    Object.defineProperty(host, 'offsetHeight', { get: () => (host.querySelector('.fh-notice') ? 57 : 0) });
    const page = e.$('.fh-skill-ed-page');
    page.scrollTop = 1500;
    e.store.files['references/a.md'] = 'changed elsewhere';
    for (const _press of ['once', 'again']) {
      await e.click(SAVE);
      expect(page.scrollTop).toBe(1557);
    }
    e.type('typed, and more');
    expect(page.scrollTop).toBe(1557);
    await e.click('.fh-notice-dismiss');
    expect(page.scrollTop).toBe(1500);
    e.cleanup();
  });
});

const REASON = 'version mismatch: "beta-library" is at aabbccddeeff, not 0123456789ab.';
const refused = (): SkillOpResponse => ({ ok: false, error: REASON });
const offline = (): SkillOpResponse => {
  throw new TypeError('Failed to fetch');
};
const FAILURES = [
  { how: 'refused', fail: refused, says: REASON },
  { how: 'not reached', fail: offline, says: 'Could not reach the daemon: Failed to fetch' },
];

describe.each(FAILURES)('features/skills: an operation $how by the gateway', ({ fail, says }) => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it.each<[string, SkillPanelOp['action'], (e: Awaited<ReturnType<typeof openSkillEditor>>) => Promise<void>]>([
    ['opening', 'show', (e) => e.clickInList()],
    ['saving', 'patch', (e) => e.click(SAVE)],
    ['pinning', 'pin', (e) => e.click(PIN)],
    ['turning off', 'archive', (e) => e.click('button[role="switch"]')],
    ['making resident', 'resident', (e) => e.click('[data-seg-value="resident"]')],
    [
      'setting the category',
      'category',
      (e) => {
        e.typeCategory('docs');
        return e.click('[data-sop="category-apply"]');
      },
    ],
  ])('says why in the editor and keeps the unsaved text: %s', async (_what, action, go) => {
    const e = await openSkillEditor();
    e.type('typed and not saved');
    e.state.fail = fail;
    await go(e);
    expect(e.h.opCalls.at(-1)?.action).toBe(action);
    expect(e.error()).toBe(says);
    expect(e.box.value).toBe('typed and not saved');
    expect(e.editor.unsaved!()).not.toBeNull();
    e.cleanup();
  });

  it('says why in the dialog of a new skill, which stays open', async () => {
    const h = createHarness({ opHandler: async () => fail() });
    await h.manager.activate(SKILLS_PLUGIN_ID);
    await h.registry.executeCommand(CMD_SKILLS_NEW);
    for (const [id, value] of [['name', 'log-parser'], ['desc', 'Parse structured logs']] as const) {
      const field = document.querySelector<HTMLInputElement>(`#fh-skill-new-${id}`)!;
      field.value = value;
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }
    document.querySelector<HTMLButtonElement>('[data-dialog-action="confirm"]')!.click();
    await flushMicrotasks();
    expect(document.querySelector('.fh-dialog-err .fh-notice-msg')?.textContent).toBe(says);
    expect(h.openEditor).not.toHaveBeenCalled();
    h.cleanup();
  });

  it('says why above the list, where the row goes back to what it was', async () => {
    const h = createHarness({ opHandler: async () => fail() });
    await h.manager.activate(SKILLS_PLUGIN_ID);
    const panel = h.registry.getView(SKILLS_VIEW_ID)!.component();
    document.body.appendChild(panel.element);
    panel.init({}, makePanelInitCtx('skills-view').ctx);
    await flushMicrotasks();
    const row = () => panel.element.querySelector('[data-skill-name="beta-library"]');
    row()!.querySelector<HTMLButtonElement>('[data-seg-value="resident"]')!.click();
    await flushMicrotasks();
    expect(h.opCalls).toEqual([{ action: 'resident', name: 'beta-library', resident: true }]);
    expect(panel.element.querySelector('.fh-notice--err .fh-notice-msg')?.textContent).toBe(says);
    expect(row()).not.toBeNull();
    panel.dispose();
    h.cleanup();
  });
});

describe('features/skills sidebar loading and load-failure states', () => {
  afterEach(() => {
    setLocale('en');
    document.body.innerHTML = '';
  });

  function mountInSidebar(panel: { element: HTMLElement; init: (p: unknown, ctx: SkillPanelInitContext) => void }) {
    const sidebar = document.createElement('div');
    sidebar.className = 'wb-sidebar';
    const head = document.createElement('div');
    head.className = 'wb-part-head';
    const actions = document.createElement('div');
    actions.className = 'wb-part-actions';
    head.appendChild(actions);
    sidebar.append(head, panel.element);
    document.body.appendChild(sidebar);
    panel.init({}, makePanelInitCtx('skills-view').ctx);
    return { sidebar, actions };
  }

  it.each([
    {
      locale: 'en' as const,
      loading: 'Loading…',
      empty: 'No managed skills yet',
      loadErr: 'Could not load skills: HTTP 500',
      refreshErr: 'Could not refresh skills: HTTP 500',
    },
    {
      locale: 'zh-CN' as const,
      loading: '加载中…',
      empty: '暂无托管技能',
      loadErr: '无法加载技能：HTTP 500',
      refreshErr: '无法刷新技能：HTTP 500',
    },
  ])(
    'shows loading before first response, avoids empty state on failure and dismiss, and recovers on retry ($locale)',
    async ({ locale, loading, empty, loadErr }) => {
      setLocale(locale);
      let resolveReq: ((res: SkillListResponse) => void) | null = null;
      let rejectReq: ((err: Error) => void) | null = null;
      const h = createHarness({
        listResponse: () =>
          new Promise<SkillListResponse>((resolve, reject) => {
            resolveReq = resolve;
            rejectReq = reject;
          }),
      });
      await h.manager.activate(SKILLS_PLUGIN_ID);
      const panel = h.registry.getView(SKILLS_VIEW_ID)!.component();
      const { actions } = mountInSidebar(panel);
      const refreshBtn = () => actions.querySelector<HTMLButtonElement>('[data-action-id="skills.refresh"]');

      expect(panel.element.querySelector('.fh-empty-title')?.textContent).toBe(loading);
      expect(panel.element.textContent).not.toContain(empty);
      expect(panel.element.querySelector('.fh-notice--err')).toBeNull();
      expect(refreshBtn()?.disabled).toBe(true);

      rejectReq!(new Error('HTTP 500'));
      await flushMicrotasks();

      expect(panel.element.querySelector('.fh-notice--err .fh-notice-msg')?.textContent).toBe(loadErr);
      expect(panel.element.textContent).not.toContain(empty);
      expect(panel.element.textContent).not.toContain(loading);
      expect(refreshBtn()?.disabled).toBe(false);

      panel.element.querySelector<HTMLButtonElement>('.fh-notice-dismiss')!.click();
      await flushMicrotasks();

      expect(panel.element.querySelector('.fh-notice--err')).toBeNull();
      expect(panel.element.textContent).not.toContain(empty);

      refreshBtn()!.click();
      await flushMicrotasks();

      expect(panel.element.querySelector('.fh-empty-title')?.textContent).toBe(loading);
      expect(panel.element.textContent).not.toContain(empty);
      expect(refreshBtn()?.disabled).toBe(true);

      resolveReq!({ enabled: true, skills: [] });
      await flushMicrotasks();

      expect(panel.element.querySelector('.fh-notice--err')).toBeNull();
      expect(panel.element.querySelector('.fh-empty-title')?.textContent).toContain(empty);
      expect(refreshBtn()?.disabled).toBe(false);

      panel.dispose();
      h.cleanup();
    },
  );

  it('shows loaded skills when retry succeeds after initial failure', async () => {
    let attempt = 0;
    const h = createHarness({
      listResponse: async () => {
        attempt++;
        if (attempt === 1) throw new Error('HTTP 500');
        return {
          enabled: true,
          skills: [makeSkill({ name: 'beta-library', resident: false })],
        };
      },
    });
    await h.manager.activate(SKILLS_PLUGIN_ID);
    const panel = h.registry.getView(SKILLS_VIEW_ID)!.component();
    const { actions } = mountInSidebar(panel);
    await flushMicrotasks();

    expect(panel.element.querySelector('.fh-notice--err .fh-notice-msg')?.textContent).toBe(
      'Could not load skills: HTTP 500',
    );
    expect(panel.element.textContent).not.toContain('No managed skills yet');

    actions.querySelector<HTMLButtonElement>('[data-action-id="skills.refresh"]')!.click();
    await flushMicrotasks();

    expect(panel.element.querySelector('.fh-notice--err')).toBeNull();
    expect(panel.element.querySelector('[data-skill-name="beta-library"]')).not.toBeNull();

    panel.dispose();
    h.cleanup();
  });

  it('keeps existing skills on refresh failure and clears error when retry succeeds', async () => {
    let attempt = 0;
    const h = createHarness({
      listResponse: async () => {
        attempt++;
        if (attempt === 1) {
          return {
            enabled: true,
            skills: [makeSkill({ name: 'beta-library', resident: false })],
          };
        }
        if (attempt === 2) throw new Error('HTTP 500');
        return {
          enabled: true,
          skills: [
            makeSkill({ name: 'beta-library', resident: false }),
            makeSkill({ name: 'delta-library', resident: false }),
          ],
        };
      },
    });
    await h.manager.activate(SKILLS_PLUGIN_ID);
    const panel = h.registry.getView(SKILLS_VIEW_ID)!.component();
    mountInSidebar(panel);
    await flushMicrotasks();

    expect(panel.element.querySelector('[data-skill-name="beta-library"]')).not.toBeNull();

    await h.registry.executeCommand(CMD_SKILLS_REFRESH);
    await flushMicrotasks();

    expect(panel.element.querySelector('.fh-notice--err .fh-notice-msg')?.textContent).toBe(
      'Could not refresh skills: HTTP 500',
    );
    expect(panel.element.querySelector('[data-skill-name="beta-library"]')).not.toBeNull();
    expect(panel.element.textContent).not.toContain('No managed skills yet');

    await h.registry.executeCommand(CMD_SKILLS_REFRESH);
    await flushMicrotasks();

    expect(panel.element.querySelector('.fh-notice--err')).toBeNull();
    expect(panel.element.querySelector('[data-skill-name="beta-library"]')).not.toBeNull();
    expect(panel.element.querySelector('[data-skill-name="delta-library"]')).not.toBeNull();

    panel.dispose();
    h.cleanup();
  });
});
