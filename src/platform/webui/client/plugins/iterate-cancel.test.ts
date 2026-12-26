// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { rig, type Rig, settle, text } from '../features/iterate/rig.test-helpers.js';
import { setLocale } from '../i18n/index.js';
import { OverlayManager } from '../services/overlays.js';
import { DynamicDockEngine } from '../workbench/dock/engine.js';

// The question is the dock's and what there is to lose is the form's, so both are the real ones here.
describe('Cancel under a new iteration', () => {
  const DIR = '/home/me/projects/app';
  const DIRECTION = 'Start with the tests, and leave the public names as they are.';
  let r: Rig;
  let engine: DynamicDockEngine;
  let overlays: OverlayManager;

  beforeEach(async () => {
    setLocale('en');
    r = await rig();
    overlays = new OverlayManager();
    engine = new DynamicDockEngine({ doc: document, editorContainer: document.body.appendChild(document.createElement('div')), overlays });
    engine.registerComponent('iterate', () => r.registry.getEditor('iterate')!.component());
    engine.addPanel({ id: 'new', component: 'iterate', title: 'New iteration', params: {} });
    await settle();
  });
  afterEach(() => {
    engine.dispose();
    overlays.dispose();
    r.stop();
    document.body.innerHTML = '';
  });

  const box = (name: string): HTMLInputElement => document.querySelector(`#it-new-${name}`)!;
  const type = (name: string, to: string): void => {
    box(name).value = to;
    box(name).dispatchEvent(new Event('input', { bubbles: true }));
  };
  const press = async (sel: string): Promise<void> => {
    document.querySelector<HTMLElement>(sel)!.click();
    await settle();
  };
  const cancel = () => press('.it-savebar button[type="button"]');
  const create = () => press('[data-it-act="create"]');
  const answer = (action: 'confirm' | 'cancel') => press(`[data-dialog-action="${action}"]`);
  const dialogs = (): string[] => [...document.querySelectorAll('.fh-dialog')].map(text);
  const open = (): boolean => engine.getPanel('new') !== undefined;

  it('asks what closing the tab asks: a no keeps every word, a yes closes it', async () => {
    type('dir', DIR);
    type('direction', DIRECTION);
    engine.getPanel('new')!.requestClose!();
    const byTab = dialogs();
    expect(byTab).toEqual([expect.stringContaining('Discard this new iteration?')]);
    await answer('cancel');

    await cancel();
    expect(dialogs()).toEqual(byTab);
    await answer('cancel');
    expect([dialogs(), open()]).toEqual([[], true]);
    expect([box('dir').value, box('direction').value]).toEqual([DIR, DIRECTION]);

    await cancel();
    await answer('confirm');
    expect([dialogs(), open()]).toEqual([[], false]);
    expect(r.panel.calls).toEqual([]);
  });

  it('closes a form nobody filled in at once', async () => {
    await cancel();
    expect([dialogs(), open()]).toEqual([[], false]);
  });

  it('closes a form that is as it was again at once', async () => {
    type('direction', DIRECTION);
    type('direction', '');
    await cancel();
    expect([dialogs(), open()]).toEqual([[], false]);
  });

  it('asks after a creation that was refused too, and one that goes through closes the form unasked', async () => {
    type('direction', DIRECTION);
    await create();
    await cancel();
    expect(dialogs()).toHaveLength(1);
    await answer('cancel');
    type('dir', DIR);
    await create();
    expect([dialogs(), open()]).toEqual([[], false]);
    expect(r.panel.calls).toHaveLength(1);
  });
});
