// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FhDropdownElement } from '../../components/index.js';
import { BETA, dir, panelCtx, REMOTE, type Route, settle, setup, TABLE } from './files.test-helpers.js';
import { FILE_EDITOR_KIND, FILES_PLUGIN_ID } from './plugin.js';

describe('files view: a location of its own', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('switches machine from the dropdown, pins, stops at the edge of reach, and unpins back to the topic', async () => {
    const h = setup();
    const panel = await h.openView();
    // Following, at the topic's cwd: `..` goes where the machine's reach allows, not the topic's.
    expect(h.daemon.seen).toContain('GET list host=local path=/workspace/demo-repo');
    expect(h.q(panel.element, '.fh-files-up').getAttribute('aria-disabled')).toBeNull();
    expect(h.q(panel.element, '.fh-files-crumb[data-files-crumb="/workspace"]')).not.toBeNull();
    const dd = h.q<FhDropdownElement>(panel.element, '.fh-files-machine');
    // A machine with nothing in reach is not offered.
    expect([...dd.querySelectorAll('option')].map((o) => o.value)).toEqual(['local', 'myhost']);
    expect(h.pinned(panel.element)).toBe('false');

    dd.value = 'myhost';
    dd.dispatchEvent(new Event('change', { bubbles: true }));
    await settle();
    expect(h.daemon.seen).toContain('GET list host=myhost path=/srv');
    expect(h.crumb(panel.element)).toBe('srv');
    expect(h.pinned(panel.element)).toBe('true');

    // At /srv there is no parent: `..` is there, disabled, and says why.
    const up = h.q(panel.element, '.fh-files-up');
    expect(up.getAttribute('aria-disabled')).toBe('true');
    expect(up.querySelector('.fh-files-up-label')?.getAttribute('title')).toContain('files.roots');
    const asked = h.daemon.seen.length;
    panel.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true }));
    await settle();
    expect(h.daemon.seen.length).toBe(asked);

    // Unpin: back to the active topic's working directory, following.
    h.q<HTMLButtonElement>(panel.element, '[data-action-id="pin"]').click();
    await settle();
    expect(h.crumb(panel.element)).toBe('demo-repo');
    expect(h.pinned(panel.element)).toBe('false');
    expect(h.q<FhDropdownElement>(panel.element, '.fh-files-machine').value).toBe('local');

    // Alt+↑ above the working directory pins, and the tree is re-rooted with the old root open.
    panel.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true }));
    await settle();
    expect(h.crumb(panel.element)).toBe('workspace');
    expect(h.pinned(panel.element)).toBe('true');
    expect(h.q(panel.element, '[data-tree-id="/workspace/demo-repo"]').getAttribute('aria-expanded')).toBe('true');
    expect(panel.element.querySelector('[data-tree-id="/workspace/demo-repo/README.md"]')).not.toBeNull();

    panel.dispose();
    h.dispose();
  });

  it('follows the topic until pinned, and Backspace in the tree goes up', async () => {
    const h = setup();
    const panel = await h.openView();
    h.activate(REMOTE);
    await settle();
    expect(h.daemon.seen).toContain('GET list topic=topic-remote path=');
    expect(h.q<FhDropdownElement>(panel.element, '.fh-files-machine').value).toBe('myhost');
    expect(h.crumb(panel.element)).toBe('api');

    h.q<HTMLButtonElement>(panel.element, '[data-action-id="pin"]').click();
    h.activate(BETA);
    await settle();
    expect(h.crumb(panel.element)).toBe('api');

    const row = h.q(panel.element, '[data-tree-id="/srv/api/main.go"]');
    row.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }));
    await settle();
    expect(h.crumb(panel.element)).toBe('srv');

    panel.dispose();
    h.dispose();
  });

  it('keeps the window where it was with the daemon\'s sentence when a jump is refused, and opens a file typed into the path bar', async () => {
    const table: Record<string, Route> = {
      ...TABLE,
      'GET list host=local path=/etc': { ok: false, error: 'That path is outside what the file window can reach.' },
      'GET list host=local path=~/notes/todo.md': { ok: false, error: 'That is a file.', isFile: true },
      'GET list host=local path=~/notes': dir('local', '/home/me/notes', [['todo.md', false]]),
    };
    const h = setup({}, table);
    const panel = await h.openView();

    const type = (text: string): void => {
      const input = h.q<HTMLInputElement>(panel.element, '.fh-files-path-input');
      input.value = text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    };
    panel.element.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, bubbles: true }));
    expect(panel.element.querySelector('.fh-files-path-input')).not.toBeNull();
    type('/etc');
    await settle();
    expect(panel.element.querySelector('.fh-files-notice')?.textContent).toContain('outside what the file window can reach');
    expect(h.q<HTMLInputElement>(panel.element, '.fh-files-path-input').value).toBe('/etc');
    expect(panel.element.querySelector('[data-tree-id="/workspace/demo-repo/README.md"]')).not.toBeNull();

    type('~/notes/todo.md');
    await settle();
    expect(h.openEditor).toHaveBeenCalledWith('file', { host: 'local', path: '~/notes/todo.md', name: 'todo.md' }, undefined);
    expect(panel.element.querySelector('.fh-files-path-input')).toBeNull();
    expect(h.crumb(panel.element)).toBe('notes');
    expect(h.pinned(panel.element)).toBe('true');

    panel.dispose();
    h.dispose();
  });

  it('on a phone lists one level at a time, a folder being somewhere to go', async () => {
    // The shell marks its root with the mode; nothing else tells the view it is on a phone.
    const shell = document.createElement('div');
    shell.dataset.wbMode = 'mobile';
    document.body.appendChild(shell);
    const h = setup();
    const panel = await h.openView(shell);
    expect(panel.element.classList.contains('is-phone')).toBe(true);
    expect(panel.element.querySelector('.fh-files-mpath')).not.toBeNull();
    const src = h.q(panel.element, '[data-tree-id="/workspace/demo-repo/src"]');
    expect(src.hasAttribute('aria-expanded')).toBe(false);
    src.click();
    await settle();
    expect(h.crumb(panel.element)).toBe('src');
    expect(h.pinned(panel.element)).toBe('false');
    expect(panel.element.querySelector('[data-tree-id="/workspace/demo-repo/src/a.ts"]')).not.toBeNull();

    h.q(panel.element, '.fh-files-up').click();
    await settle();
    expect(h.crumb(panel.element)).toBe('demo-repo');

    panel.dispose();
    h.dispose();
  });

  it('opens the location in a terminal, searches under it, and bookmarks it', async () => {
    let marks: Array<Record<string, unknown>> = [];
    const table: Record<string, Route> = {
      ...TABLE,
      'GET search host=local q=read under=/workspace/demo-repo': {
        ok: true,
        truncated: false,
        hits: [{ path: '/workspace/demo-repo/README.md', rel: 'README.md', name: 'README.md', dir: false }],
      },
      'POST bookmarks': (body) => {
        marks = body.op === 'add' ? [{ host: body.host, path: body.path }] : [];
        return { ok: true, bookmarks: marks };
      },
    };
    const h = setup({ terminalEnabled: true }, table);
    const newTab = vi.fn();
    h.registry.registerCommand('terminal.newTab', newTab);
    const panel = await h.openView();

    // New file and new folder are behind "+"; the terminal is a button of its own.
    h.q<HTMLButtonElement>(panel.element, '[data-action-id="new"]').click();
    const made = [...document.querySelectorAll<HTMLElement>('.fh-files-menu [role="menuitem"]')];
    expect(made.map((i) => i.dataset.menuId)).toEqual(['new-file', 'new-dir']);
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    h.q<HTMLButtonElement>(panel.element, '[data-action-id="open-terminal"]').click();
    await settle();
    expect(newTab).toHaveBeenCalledWith({ topicId: 'topic-beta', args: ['local', '/workspace/demo-repo'], title: 'demo-repo' });

    const search = h.q<HTMLInputElement>(panel.element, '.fh-files-search-input');
    search.value = 'read';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    search.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle();
    expect(h.daemon.seen).toContain('GET search host=local q=read under=/workspace/demo-repo');
    h.q<HTMLButtonElement>(panel.element, '[data-files-hit="/workspace/demo-repo/README.md"]').click();
    expect(h.openEditor).toHaveBeenLastCalledWith(
      'file',
      { host: 'local', path: '/workspace/demo-repo/README.md', name: 'README.md' },
      undefined,
    );

    h.q<HTMLButtonElement>(panel.element, '[data-action-id="path-star"]').click();
    await settle();
    expect(h.daemon.posts).toContainEqual({ route: 'bookmarks', body: { op: 'add', host: 'local', path: '/workspace/demo-repo' } });
    expect(h.q(panel.element, '[data-action-id="path-star"]').getAttribute('aria-pressed')).toBe('true');

    panel.dispose();
    h.dispose();
  });

  it('puts pin and places beside the machine, and new, terminal and refresh in the part\'s title bar', async () => {
    const part = document.createElement('aside');
    part.className = 'wb-sidebar';
    part.innerHTML = '<div class="wb-part-head"><span class="wb-part-title">Files</span><div class="wb-part-actions"></div></div>';
    const body = document.createElement('div');
    part.appendChild(body);
    document.body.appendChild(part);
    const h = setup();
    const panel = await h.openView(body);
    const titleBar = part.querySelector('.wb-part-actions')!;
    // Three buttons beside the part's own ⋯ and ×, so its title keeps its room; none is a second ⋯.
    expect([...titleBar.querySelectorAll<HTMLElement>('[data-action-id]')].map((b) => b.dataset.actionId)).toEqual([
      'new',
      'refresh',
    ]);
    expect(titleBar.querySelector('.ic-more')).toBeNull();
    const row = h.q(panel.element, '.fh-files-head-top');
    expect([...row.querySelectorAll<HTMLElement>('[data-action-id]')].map((b) => b.dataset.actionId)).toEqual(['pin', 'places']);
    expect(row.querySelector('.fh-files-machine + .fh-files-row-acts, .fh-files-machine-wrap + .fh-files-row-acts')).not.toBeNull();
    expect(h.q(panel.element, '.fh-files-head-fallback').hidden).toBe(true);
    panel.dispose();
    expect(titleBar.querySelector('[data-action-id]')).toBeNull();
    h.dispose();
  });

  it('has no terminal entry without the terminal or without an active topic', async () => {
    const off = setup({ terminalEnabled: false });
    const a = await off.openView();
    expect(a.element.querySelector('[data-action-id="open-terminal"]')).toBeNull();
    expect(off.q<HTMLButtonElement>(a.element, '[data-action-id="new"]').disabled).toBe(false);
    a.dispose();
    off.dispose();
    const none = setup({ terminalEnabled: true }, TABLE, null);
    const b = await none.openView();
    expect(b.element.querySelector('[data-action-id="open-terminal"]')).toBeNull();
    expect(none.q<HTMLButtonElement>(b.element, '[data-action-id="new"]').disabled).toBe(true);
    expect(b.element.querySelector('.fh-files-tree-empty')?.textContent).toContain('Pick a machine');
    b.dispose();
    none.dispose();
  });
});

describe('file tabs per machine and path', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  const file = (host: string, path: string) => ({
    ok: true,
    host,
    path,
    name: path.slice(path.lastIndexOf('/') + 1),
    kind: 'text',
    text: 'x',
    mtimeMs: 1,
    size: 1,
    sha256: 'h',
    eol: 'lf',
  });

  it('moves a tab saved with only a topic onto that topic\'s machine, and drops one whose topic is gone', async () => {
    const table = { ...TABLE, 'GET read host=myhost path=/srv/api/cmd/main.go': file('myhost', '/srv/api/cmd/main.go') };
    const h = setup({}, table);
    await h.manager.activate(FILES_PLUGIN_ID);
    const editor = h.registry.getEditor(FILE_EDITOR_KIND)!.component();
    document.body.appendChild(editor.element);
    editor.init({ topicId: 'topic-remote', path: 'cmd/main.go' }, panelCtx('editor:file:1').ctx);
    await settle();
    expect(h.daemon.seen).toContain('GET read host=myhost path=/srv/api/cmd/main.go');
    expect(editor.element.querySelector('[data-file-host]')?.textContent).toBe('myhost');

    const gone = h.registry.getEditor(FILE_EDITOR_KIND)!.component();
    const goneCtx = panelCtx('editor:file:2');
    gone.init({ topicId: 'topic-deleted', path: 'a.ts' }, goneCtx.ctx);
    await settle();
    expect(goneCtx.close).toHaveBeenCalledTimes(1);
    expect(h.daemon.seen.some((k) => k.includes('topic-deleted'))).toBe(false);

    editor.dispose();
    gone.dispose();
    h.dispose();
  });

  it('takes the machine from the read when the topic list cannot say, and is then the one tab for that file', async () => {
    const writes: Array<Record<string, unknown>> = [];
    const table: Record<string, Route> = {
      ...TABLE,
      'GET read topic=topic-nodir path=notes.txt': file('local', '/workspace/demo-repo/notes.txt'),
      'GET read host=local path=/workspace/demo-repo/notes.txt': file('local', '/workspace/demo-repo/notes.txt'),
      'POST write': (body) => {
        writes.push(body);
        return { ok: true, mtimeMs: 2, size: 2, sha256: 'h2' };
      },
    };
    const h = setup({}, table);
    await h.manager.activate(FILES_PLUGIN_ID);
    const editor = h.registry.getEditor(FILE_EDITOR_KIND)!.component();
    document.body.appendChild(editor.element);
    const ctx = panelCtx('editor:file:1');
    editor.init({ topicId: 'topic-nodir', path: 'notes.txt' }, ctx.ctx);
    await settle();

    await h.registry.executeCommand('files.openFile', { host: 'local', path: '/workspace/demo-repo/notes.txt' });
    expect(h.openEditor).not.toHaveBeenCalled();
    expect(ctx.focus).toHaveBeenCalled();

    const ta = editor.element.querySelector<HTMLTextAreaElement>('textarea')!;
    ta.value = 'y';
    ta.dispatchEvent(new Event('input'));
    editor.element.querySelector<HTMLButtonElement>('[data-action-id="save"]')!.click();
    await settle();
    expect(writes[0]).toMatchObject({ host: 'local', path: '/workspace/demo-repo/notes.txt', text: 'y' });
    expect(writes[0]?.topic).toBeUndefined();

    editor.dispose();
    h.dispose();
  });
});
