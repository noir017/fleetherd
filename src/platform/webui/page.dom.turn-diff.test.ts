import { describe, expect, it } from 'vitest';
import { type Harness, message, open, sync, tick, until } from './page.dom.test-helpers.js';

/**
 * "Open Diff Side-by-Side" under a reply, over the whole page: when it opens nothing, or not every
 * file, the reply says so under the button.
 */

const T = 'a1b2c3d4';
const STATUS = `/api/turn-changes/status?t=${T}&turn=1`;
const files = (n: number) => Array.from({ length: n }, (_, i) => ({ path: `src/n${i + 1}.ts`, status: 'added' }));

type Opts = NonNullable<Parameters<typeof open>[0]>;

async function start(opts: Opts = {}): Promise<{ h: Harness; opened: string[]; press: () => Promise<void>; note: () => string | undefined }> {
  const opened: string[] = [];
  // The diff editor comes with the lazily loaded bundle; this one only writes down what it was given.
  const createChangesPlugin = () => ({
    id: 'changes',
    activate(ctx: { editors: { register(e: unknown): void } }) {
      ctx.editors.register({
        kind: 'diff',
        title: () => 'diff',
        component: () => {
          const element = h.doc.createElement('div');
          return { element, init: (input: { path: string }) => void opened.push(input.path), update() {}, dispose: () => element.remove() };
        },
      });
    },
  });
  const h: Harness = await open({ width: 1280, extras: { createChangesPlugin }, ...opts });
  const reply = { ...message('m1', '<p>Wrote the files.</p>'), turnChanges: { turn: 1, files: 11, additions: 11, deletions: 0 } };
  await h.emit(sync(T, [reply], [T]));
  const button = () => h.doc.querySelector<HTMLButtonElement>('#log .tc-split')!;
  const press = async (): Promise<void> => {
    const asked = h.calls.filter((c) => c.path === STATUS).length;
    button().click();
    await until('the list was asked for and the button is back', () => h.calls.filter((c) => c.path === STATUS).length > asked && !button().disabled);
    await tick();
  };
  return { h, opened, press, note: () => h.doc.querySelector('#log [data-k] .tc .tc-note')?.textContent ?? undefined };
}

describe('webui page: the side-by-side diff of a turn', () => {
  it('says why nothing was opened, and opens on the next press once the list is there', async () => {
    const replies: Record<string, unknown> = { [STATUS]: { ok: false, reason: 'error', text: 'no changes were recorded for turn 1' } };
    const { opened, press, note } = await start({ replies });
    await press();
    expect(note()).toBe('Nothing was opened: no changes were recorded for turn 1');
    expect(opened).toEqual([]);

    replies[STATUS] = { ok: true, files: files(2) };
    await press();
    await until('both files opened', () => opened.length === 2);
    expect(note()).toBeUndefined();
  });

  it('names the machine an earlier turn ran on when that one cannot be reached, once and in the page’s language', async () => {
    const away = { host: 'devbox', why: 'offline' };
    const replies = { [STATUS]: { ok: false, reason: 'error', text: 'this turn ran on host "devbox", which does not answer now', away } };
    const en = await start({ replies });
    await en.press();
    expect(en.note()).toBe('Nothing was opened: This turn ran on devbox, which does not answer right now.');
    expect(en.h.doc.querySelector('.wb-toast:not([hidden])')).toBeNull();
    const zh = await start({ replies, storage: { fh_lang: 'zh-CN' } });
    await zh.press();
    expect(zh.note()).toBe('没有打开：这一轮是在 devbox 上跑的，这台机器现在没有回应。');
  });

  it('says so when the request itself fails, on a phone and in Chinese too', async () => {
    const en = await start({ status: { [STATUS]: 500 }, width: 390 });
    await en.press();
    expect(en.note()).toBe('Nothing was opened: the list of changed files could not be fetched.');
    const zh = await start({ status: { [STATUS]: 500 }, storage: { fh_lang: 'zh-CN' } });
    await zh.press();
    expect(zh.note()).toBe('没有打开：取不到改动列表。');
  });

  it('opens the first 8 of 11 files and says how many there are and where to see the rest', async () => {
    const replies = { [STATUS]: { ok: true, files: files(11) } };
    const { opened, press, note } = await start({ replies });
    await press();
    await until('a file opened', () => opened.length > 0);
    expect(note()).toMatch(/^Opened 8 of 11 changed files\..*Changes/);

    const zh = await start({ replies, storage: { fh_lang: 'zh-CN' } });
    await zh.press();
    expect(zh.note()).toMatch(/^共改了 11 个文件，打开了 8 个。.*更改/);
  });

  it('reuses the existing turn-diff column across turns on desktop and stays in one group on a phone', async () => {
    const opened: Array<{ path: string; ref?: string; fileUrl?: string }> = [];
    const makeChangesPlugin = (getDoc: () => Document) => () => ({
      id: 'changes',
      activate(ctx: { editors: { register(e: unknown): void } }) {
        ctx.editors.register({
          kind: 'diff',
          title: (input: { path: string; ref?: string }) => `${input.path} (${input.ref ?? 'diff'})`,
          component: () => {
            const element = getDoc().createElement('div');
            return {
              element,
              init: (input: { path: string; ref?: string; source?: { fileUrl?: string } }) => {
                opened.push({ path: input.path, ref: input.ref, fileUrl: input.source?.fileUrl });
              },
              update() {},
              dispose: () => element.remove(),
            };
          },
        });
      },
    });
    const status1 = `/api/turn-changes/status?t=${T}&turn=1`;
    const status2 = `/api/turn-changes/status?t=${T}&turn=2`;
    const replies = {
      [status1]: { ok: true, files: [{ path: 'src/first.ts', status: 'modified' }] },
      [status2]: { ok: true, files: [{ path: 'src/second.ts', status: 'added' }, { path: 'src/third.ts', status: 'modified' }] },
    };

    const h: Harness = await open({ width: 1280, replies, extras: { createChangesPlugin: makeChangesPlugin(() => h.doc) } });
    const m1 = { ...message('m1', '<p>Turn 1.</p>'), turnChanges: { turn: 1, files: 1, additions: 2, deletions: 0 } };
    const m2 = { ...message('m2', '<p>Turn 2.</p>'), turnChanges: { turn: 2, files: 2, additions: 4, deletions: 1 } };
    await h.emit(sync(T, [m1, m2], [T]));

    const pressTurn = async (turn: number) => {
      const url = `/api/turn-changes/status?t=${T}&turn=${turn}`;
      const asked = h.calls.filter((c) => c.path === url).length;
      const btn = h.doc.querySelector<HTMLButtonElement>(`#log .tc-split[data-turns-split="${turn}"]`)!;
      btn.click();
      await until(`turn ${turn} list fetched`, () => h.calls.filter((c) => c.path === url).length > asked && !btn.disabled);
      await tick();
    };

    await pressTurn(1);
    expect(h.doc.querySelectorAll('.wb-editor-group').length).toBe(2);

    await pressTurn(2);
    const groups = [...h.doc.querySelectorAll('.wb-editor-group')];
    expect(groups.length).toBe(2);
    expect(groups[1]!.querySelectorAll('.wb-tab').length).toBe(3);
    expect(opened).toEqual([
      { path: 'src/first.ts', ref: 'turn 1', fileUrl: `/api/turn-changes/file?t=${T}&turn=1` },
      { path: 'src/second.ts', ref: 'turn 2', fileUrl: `/api/turn-changes/file?t=${T}&turn=2` },
      { path: 'src/third.ts', ref: 'turn 2', fileUrl: `/api/turn-changes/file?t=${T}&turn=2` },
    ]);

    // Phone layout (splitting disabled): opens as tabs in the single group, with the topic tab still clickable.
    const phone: Harness = await open({ width: 390, replies, extras: { createChangesPlugin: makeChangesPlugin(() => phone.doc) } });
    await phone.emit(sync(T, [m1, m2], [T]));
    const phoneBtn = phone.doc.querySelector<HTMLButtonElement>('#log .tc-split[data-turns-split="1"]')!;
    phoneBtn.click();
    await until('phone turn 1 opened', () => phone.doc.querySelectorAll('.wb-tab').length >= 2 && !phoneBtn.disabled);
    await tick();
    expect(phone.doc.querySelectorAll('.wb-editor-group').length).toBe(1);
    const tabs = [...phone.doc.querySelectorAll<HTMLElement>('.wb-tab')];
    expect(tabs.length).toBe(2);
    tabs[0]!.click();
    await tick();
    const afterClick = phone.doc.querySelectorAll<HTMLElement>('.wb-tab')[0]!;
    expect(afterClick.getAttribute('aria-selected')).toBe('true');
  });
});
