// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { announceBookmarks } from './favorites.js';
import { BETA, dir, panelCtx, REMOTE, type Route, settle, setup, TABLE } from './files.test-helpers.js';
import { FILE_EDITOR_KIND } from './plugin.js';
import type { FilesPluginDeps } from './types.js';

const REPO = '/workspace/demo-repo';
const README = `${REPO}/README.md`;

const HOSTS = {
  ok: true,
  hosts: [
    { id: 'local', label: 'gateway', up: true, maxUpload: 10, roots: [{ path: '/workspace', kind: 'agent', label: 'main' }] },
    { id: 'myhost', label: 'build box', up: true, roots: [{ path: '/srv', kind: 'agent', label: 'box' }] },
  ],
};

/** The daemon's bookmarks, changed by operation like the real ones. */
function bookmarks(start: Array<Record<string, unknown>> = []): Record<string, Route> {
  let list = start;
  return {
    'GET bookmarks': () => ({ ok: true, bookmarks: list }),
    'POST bookmarks': ({ op, ...b }) => {
      const i = list.findIndex((x) => x.host === b.host && x.path === b.path);
      if (op === 'remove') list = list.filter((_, n) => n !== i);
      else if (i >= 0) list = list.map((x, n) => (n === i ? { ...b, ...(x.kind ? { kind: x.kind } : {}) } : x));
      else list = [...list, b];
      return { ok: true, bookmarks: list };
    },
  };
}

const file = (path: string): Record<string, unknown> => ({
  ok: true, host: 'local', path, name: path.slice(path.lastIndexOf('/') + 1), kind: 'text', text: 'x', mtimeMs: 1, size: 1, sha256: 'h', eol: 'lf',
});

const opened: Array<() => void> = [];

async function open(o: { deps?: Partial<FilesPluginDeps>; table?: Record<string, Route>; topic?: null; phone?: boolean } = {}) {
  const table = { ...TABLE, 'GET hosts': HOSTS, ...bookmarks(), ...o.table };
  const h = setup({ terminalEnabled: true, ...o.deps }, table, o.topic === null ? null : BETA);
  const shell = document.createElement('div');
  if (o.phone) shell.dataset.wbMode = 'mobile';
  document.body.appendChild(shell);
  const panel = await h.openView(shell);
  // Its listeners are on the document every test shares.
  opened.push(() => panel.dispose());
  await settle();
  const root = panel.element;
  const row = (path: string): HTMLElement => h.q(root, `[data-tree-id="${path}"]`);
  const rightClick = (el: Element): string[] => {
    el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }));
    return items().map((b) => b.dataset.menuId!);
  };
  const items = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('.fh-menu:not([hidden]) [role="menuitem"]')];
  const pick = async (id: string): Promise<void> => {
    items().find((b) => b.dataset.menuId === id)!.click();
    await settle();
  };
  const dialog = (): HTMLElement | null => document.querySelector('.fh-dialog');
  const confirm = async (): Promise<void> => {
    dialog()!.querySelector<HTMLElement>('[data-dialog-action="confirm"]')!.click();
    await settle();
  };
  const type = (sel: string, value: string): void => {
    const input = document.querySelector<HTMLInputElement>(sel)!;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const notice = (): string => root.querySelector('.fh-files-notice')?.textContent?.trim() ?? '';
  const favs = (): string[] => [...root.querySelectorAll('.fh-favs-name')].map((n) => n.textContent ?? '');
  const posts = (route: string): Array<Record<string, unknown>> => h.daemon.posts.filter((p) => p.route === route).map((p) => p.body);
  /** An open editor tab on a file, with something typed in it when `typed` is given. */
  const tab = async (path: string, typed?: string) => {
    const editor = h.registry.getEditor(FILE_EDITOR_KIND)!.component();
    document.body.appendChild(editor.element);
    const c = panelCtx(`editor:${path}`);
    editor.init({ host: 'local', path, name: path.slice(path.lastIndexOf('/') + 1) }, c.ctx);
    await settle();
    if (typed !== undefined) {
      const ta = editor.element.querySelector<HTMLTextAreaElement>('textarea')!;
      ta.value = typed;
      ta.dispatchEvent(new Event('input'));
    }
    return c;
  };
  return { ...h, panel, root, row, rightClick, items, pick, dialog, confirm, type, notice, favs, posts, tab };
}

afterEach(() => {
  for (const close of opened.splice(0)) close();
  document.body.innerHTML = '';
});

describe('file window menus', () => {
  it('opens on a right click with what each row can do, and never offers to rename or delete a root', async () => {
    const h = await open({ deps: { openTopicAt: vi.fn(), topicAgents: () => null } });
    expect(h.rightClick(h.row(`${REPO}/src`))).toEqual([
      'open', 'bookmark', 'new-topic', 'terminal', 'new-file', 'new-dir', 'upload', 'copy-path', 'rename', 'delete',
    ]);
    expect(h.rightClick(h.row(README))).toEqual(['open', 'download', 'bookmark', 'insert-path', 'copy-path', 'rename', 'delete']);
    const here = ['new-file', 'new-dir', 'upload', 'bookmark', 'refresh'];
    expect(h.rightClick(h.q(h.root, '.fh-files-tree-wrap'))).toEqual(here);
    expect(h.rightClick(h.row('..'))).toEqual(here);

    const root = await open({
      table: {
        'GET hosts': { ok: true, hosts: [{ ...HOSTS.hosts[0], roots: [{ path: `${REPO}/src/`, kind: 'config' }] }] },
      },
    });
    const ids = root.rightClick(root.row(`${REPO}/src`));
    expect(ids).toContain('open');
    expect(ids).not.toContain('rename');
    expect(ids).not.toContain('delete');
    // No agent works there, so there is no topic to open there either.
    expect(ids).not.toContain('new-topic');
  });

  it('leaves out the terminal and the message box without a topic, and the terminal when it is off', async () => {
    const none = await open({ topic: null, table: { 'GET list host=local path=/workspace': TABLE[`GET list host=local path=/workspace`]! } });
    await none.registry.executeCommand('files.revealInTree', { host: 'local', path: README });
    await settle();
    expect(none.rightClick(none.row(README))).not.toContain('insert-path');
    expect(none.rightClick(none.row(`${REPO}/src`))).not.toContain('terminal');
    const off = await open({ deps: { terminalEnabled: false } });
    expect(off.rightClick(off.row(`${REPO}/src`))).not.toContain('terminal');
  });

  it('opens a sheet on a long press on a phone, for a file and for the folder on screen', async () => {
    const h = await open({ phone: true });
    vi.useFakeTimers();
    const press = (el: Element): string[] => {
      const down = new MouseEvent('pointerdown', { bubbles: true, button: 0 });
      el.dispatchEvent(down);
      vi.advanceTimersByTime(500);
      const ids = [...document.querySelectorAll<HTMLElement>('.fh-sheet [data-sheet-action]')].map((b) => b.dataset.sheetAction!);
      document.dispatchEvent(new MouseEvent('pointerup'));
      vi.advanceTimersByTime(500);
      document.querySelector<HTMLElement>('[data-sheet-cancel]')?.click();
      return ids;
    };
    try {
      expect(press(h.row(README))).toContain('download');
      expect(press(h.row('..'))).toEqual(['new-file', 'new-dir', 'upload', 'bookmark', 'refresh']);
      expect(h.root.querySelector('[data-files-more]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens from the more button of a row without opening the file', async () => {
    const h = await open();
    h.row(README).querySelector<HTMLButtonElement>('[data-files-more]')!.click();
    expect(h.items().map((b) => b.dataset.menuId)).toContain('download');
    expect(h.openEditor).not.toHaveBeenCalled();
  });

  it('works in the folder it was asked on: terminal, new topic, new file', async () => {
    const openTopicAt = vi.fn();
    const topicAgents = (): Array<{ id: string; host: string; root: string }> => [
      { id: 'box', host: 'myhost', root: '/srv' },
      { id: 'main', host: 'local', root: '/workspace' },
    ];
    const h = await open({ deps: { openTopicAt, topicAgents }, table: { 'POST create': { ok: true } } });
    const newTab = vi.fn();
    h.registry.registerCommand('terminal.newTab', newTab);
    h.rightClick(h.row(`${REPO}/src`));
    await h.pick('terminal');
    expect(newTab).toHaveBeenCalledWith({ topicId: BETA.id, args: ['local', `${REPO}/src`], title: 'src' });
    h.rightClick(h.row(`${REPO}/src`));
    await h.pick('new-topic');
    expect(openTopicAt).toHaveBeenCalledWith({ agent: 'main', cwd: `${REPO}/src` });
    h.rightClick(h.row(`${REPO}/src`));
    await h.pick('new-file');
    const input = document.activeElement as HTMLInputElement;
    expect(input.className).toContain('fh-files-create-input');
    expect(input.placeholder).toContain('src');
    h.type('.fh-files-create-input', 'b.ts');
    h.q(h.root, '[data-files-create-go]').click();
    await settle();
    await h.confirm();
    expect(h.posts('create')).toEqual([{ host: 'local', path: `${REPO}/src/b.ts`, dir: false }]);
  });

  it('puts a file\'s path in the message box, naming its machine when the topic is on another', async () => {
    const showComposer = vi.fn();
    const h = await open({ deps: { showComposer } });
    h.rightClick(h.row(README));
    await h.pick('insert-path');
    expect(h.topics.insertIntoComposer).toHaveBeenLastCalledWith(BETA.id, README);
    expect(showComposer).toHaveBeenCalled();
    h.q<HTMLButtonElement>(h.root, '[data-action-id="pin"]').click();
    h.activate(REMOTE);
    await settle();
    h.rightClick(h.row(README));
    await h.pick('insert-path');
    expect(h.topics.insertIntoComposer).toHaveBeenLastCalledWith(REMOTE.id, `local:${README}`);
  });

  it('downloads a file once the daemon says it can be had, and says why when it cannot', async () => {
    const saveUrl = vi.fn();
    const table: Record<string, Route> = {
      [`GET download host=local path=${README} check=1`]: { ok: true, name: 'README.md', size: 3 },
      [`GET download host=local path=${REPO}/big.bin check=1`]: { ok: false, error: 'That file is larger than 25 MiB.' },
      [`GET list host=local path=${REPO}`]: dir('local', REPO, [['big.bin', false], ['README.md', false]], { root: '/workspace' }),
    };
    const h = await open({ deps: { saveUrl }, table });
    h.rightClick(h.row(README));
    await h.pick('download');
    expect(saveUrl).toHaveBeenCalledWith(`/api/files/download?host=local&path=${encodeURIComponent(README)}`);
    h.rightClick(h.row(`${REPO}/big.bin`));
    await h.pick('download');
    expect(saveUrl).toHaveBeenCalledTimes(1);
    expect(h.notice()).toContain('larger than 25 MiB');
  });
});

describe('renaming and deleting from the menu', () => {
  it('renames in place, says why it was refused, and reopens an open file under its new name', async () => {
    let names: Array<[string, boolean]> = [['src', true], ['README.md', false]];
    const table: Record<string, Route> = {
      [`GET list host=local path=${REPO}`]: () => dir('local', REPO, names, { root: '/workspace' }),
      [`GET read host=local path=${README}`]: file(README),
      'POST rename': (body) => {
        if (body.to === `${REPO}/src`) return { ok: false, error: 'Something is already there.' };
        names = [['src', true], ['INTRO.md', false]];
        return { ok: true };
      },
    };
    const h = await open({ table });
    const t = await h.tab(README);
    h.rightClick(h.row(README));
    await h.pick('rename');
    expect(document.querySelector<HTMLInputElement>('.fh-files-name-input')!.value).toBe('README.md');
    expect(h.dialog()!.querySelector('.fh-files-dialog-warn')).toBeNull();
    h.type('.fh-files-name-input', 'a/b');
    await h.confirm();
    expect(h.dialog()!.textContent).toContain('no slash');
    h.type('.fh-files-name-input', 'src');
    await h.confirm();
    expect(h.dialog()!.textContent).toContain('already there');
    expect(t.close).not.toHaveBeenCalled();
    h.type('.fh-files-name-input', 'INTRO.md');
    await h.confirm();
    expect(h.dialog()).toBeNull();
    expect(h.posts('rename').at(-1)).toEqual({ host: 'local', from: README, to: `${REPO}/INTRO.md` });
    expect(h.root.querySelector(`[data-tree-id="${REPO}/INTRO.md"]`)).not.toBeNull();
    expect(t.close).toHaveBeenCalledTimes(1);
    expect(h.openEditor).toHaveBeenLastCalledWith('file', { host: 'local', path: `${REPO}/INTRO.md`, name: 'INTRO.md' }, undefined);
  });

  it('asks first when a file it would close has unsaved changes, in a renamed folder too', async () => {
    const inside = `${REPO}/src/a.ts`;
    const h = await open({ table: { [`GET read host=local path=${inside}`]: file(inside), 'POST remove': { ok: true }, 'POST rename': { ok: true } } });
    const t = await h.tab(inside, 'edited');
    h.rightClick(h.row(`${REPO}/src`));
    await h.pick('rename');
    expect(h.dialog()!.querySelector('.fh-files-dialog-warn')!.textContent).toContain('a.ts');
    expect(h.dialog()!.querySelector('[data-dialog-action="confirm"]')!.textContent).toContain('Discard');
    h.dialog()!.querySelector<HTMLElement>('[data-dialog-action="cancel"]')!.click();
    await settle();
    expect(h.posts('rename')).toEqual([]);
    expect(t.close).not.toHaveBeenCalled();

    h.rightClick(h.row(`${REPO}/src`));
    await h.pick('delete');
    expect(h.dialog()!.querySelector('.fh-files-dialog-warn')!.textContent).toContain('a.ts');
    await h.confirm();
    expect(h.posts('remove')).toEqual([{ host: 'local', path: `${REPO}/src` }]);
    expect(t.close).toHaveBeenCalledTimes(1);
  });

  it('confirms a deletion, and says why a folder with something in it stays', async () => {
    const h = await open({ table: { 'POST remove': { ok: false, error: 'from the daemon', notEmpty: true } } });
    h.rightClick(h.row(`${REPO}/src`));
    await h.pick('delete');
    expect(h.posts('remove')).toEqual([]);
    await h.confirm();
    expect(h.dialog()!.textContent).toContain('"src" is not empty');
    h.dialog()!.querySelector<HTMLElement>('[data-dialog-action="cancel"]')!.click();
    expect(h.root.querySelector(`[data-tree-id="${REPO}/src"]`)).not.toBeNull();
  });
});

describe('uploading from the menu', () => {
  it('asks about a taken name with replace, keep both and skip, sends to that folder and shows it', async () => {
    let picked: ((files: readonly File[]) => void) | undefined;
    const sent: string[] = [];
    const h = await open({
      deps: {
        pickFiles: (onPick) => {
          picked = onPick;
        },
        upload: async (url) => {
          sent.push(url);
          return { status: 200, body: { ok: true } };
        },
      },
    });
    h.rightClick(h.row(`${REPO}/src`));
    await h.pick('upload');
    picked!([new File(['new'], 'a.ts'), new File(['x'.repeat(11)], 'big.txt')]);
    await settle();
    expect(h.dialog()!.textContent).toContain('a.ts');
    const radios = [...h.dialog()!.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios.map((r) => r.value)).toEqual(['overwrite', 'keep', 'skip']);
    // What cannot lose anything is what a person gets by pressing on.
    expect(radios.find((r) => r.checked)?.value).toBe('keep');
    radios[0]!.click();
    await h.confirm();
    expect(sent).toEqual([`/api/files/upload?host=local&path=${encodeURIComponent(`${REPO}/src/a.ts`)}&overwrite=1`]);
    expect(h.notice()).toContain('Uploaded 1 file to src');
    expect(h.notice()).toContain('big.txt (11 B, and this machine takes 10 B at most)');
    expect(h.root.querySelector('.fh-files-upload')!.childElementCount).toBe(0);
  });

  it('shows how far it is, and can be stopped', async () => {
    let progress: ((n: number) => void) | undefined;
    const h = await open({
      deps: {
        pickFiles: (onPick) => onPick([new File(['12345678'], 'new.txt')]),
        upload: (_url, _file, onProgress, signal) =>
          new Promise((_resolve, reject) => {
            progress = onProgress;
            signal.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      },
    });
    h.rightClick(h.q(h.root, '.fh-files-tree-wrap'));
    await h.pick('upload');
    progress!(4);
    const strip = h.q(h.root, '.fh-files-upload');
    expect(strip.textContent).toContain('new.txt');
    expect(strip.querySelector('progress')!.value).toBe(4);
    strip.querySelector<HTMLButtonElement>('[data-files-upload-cancel]')!.click();
    await settle();
    expect(strip.childElementCount).toBe(0);
    expect(h.notice()).toBe('');
  });
});

describe('bookmarks at the top of the file window', () => {
  it('says how to keep something while there is nothing, by the way this device does it', async () => {
    const desk = await open();
    expect(desk.root.querySelector('.fh-favs-empty')?.textContent).toContain('Right-click');
    const phone = await open({ phone: true });
    expect(phone.root.querySelector('.fh-favs-empty')?.textContent).toContain('Press and hold');
  });

  it('keeps a folder and a file from their menus, and takes one back', async () => {
    const h = await open();
    h.rightClick(h.row(`${REPO}/src`));
    await h.pick('bookmark');
    h.rightClick(h.row(README));
    await h.pick('bookmark');
    expect(h.posts('bookmarks')).toEqual([
      { op: 'add', host: 'local', path: `${REPO}/src` },
      { op: 'add', host: 'local', path: README, kind: 'file' },
    ]);
    expect(h.favs()).toEqual(['src', 'README.md']);
    h.rightClick(h.row(README));
    expect(h.items().find((b) => b.dataset.menuId === 'bookmark')!.textContent).toContain('Remove bookmark');
    await h.pick('bookmark');
    expect(h.favs()).toEqual(['src']);
  });

  it('opens a kept file, and goes to a kept folder: one saved before files could be is a folder', async () => {
    const h = await open({
      table: bookmarks([
        { host: 'myhost', path: '/srv/api', name: 'Api' },
        { host: 'local', path: README, kind: 'file' },
      ]),
    });
    const rows = [...h.root.querySelectorAll<HTMLElement>('.fh-favs-row')];
    expect(rows[0]!.querySelector('.fh-favs-machine')?.textContent).toBe('build box');
    expect(rows[1]!.querySelector('.fh-favs-machine')).toBeNull();
    rows[1]!.click();
    expect(h.openEditor).toHaveBeenLastCalledWith('file', { host: 'local', path: README, name: 'README.md' }, undefined);
    rows[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle();
    expect(h.crumb(h.root)).toBe('api');
    expect(h.openEditor).toHaveBeenCalledTimes(1);
  });

  it('gives one a display name and takes the name off again, and remembers being folded', async () => {
    const h = await open({ table: bookmarks([{ host: 'local', path: README, kind: 'file' }]) });
    const rename = async (name: string): Promise<void> => {
      h.rightClick(h.root.querySelector('.fh-favs-row')!);
      expect(h.items().map((b) => b.dataset.menuId)).toEqual(['open', 'rename', 'remove']);
      await h.pick('rename');
      h.type('.fh-files-name-input', name);
      await h.confirm();
    };
    await rename('Start here');
    expect(h.favs()).toEqual(['Start here']);
    expect(h.root.querySelector<HTMLElement>('.fh-favs-row')!.title).toBe(`local:${README}`);
    await rename('');
    expect(h.favs()).toEqual(['README.md']);
    expect(h.posts('bookmarks')).toEqual([
      { op: 'add', host: 'local', path: README, name: 'Start here' },
      { op: 'add', host: 'local', path: README },
    ]);

    h.root.querySelector<HTMLElement>('.fh-favs-head')!.click();
    expect(h.favs()).toEqual([]);
    const again = h.registry.getView('files')!.component();
    document.body.appendChild(again.element);
    again.init(undefined, panelCtx('files').ctx);
    await settle();
    expect(again.element.querySelector('.fh-favs-head')?.getAttribute('aria-expanded')).toBe('false');
    expect(again.element.querySelector('.fh-favs-count')?.textContent).toBe('1');
  });

  it('shows what the Starred view changed, and goes into a folder picked there', async () => {
    const h = await open();
    announceBookmarks(document, [{ host: 'local', path: '/workspace' }], {});
    expect(h.favs()).toEqual(['workspace']);
    await h.registry.executeCommand('files.revealInTree', { host: 'local', path: `${REPO}/src`, enter: true });
    await settle();
    expect(h.crumb(h.root)).toBe('src');
  });
});
