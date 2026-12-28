import { describe, it, expect } from 'vitest';
import {
  tick,
  until,
  within,
  delivered,
  sync,
  message,
  open,
  type Harness,
  type Call,
} from './page.dom.test-helpers.js';

const A = 'a1b2c3d4';
const B = 'b2c3d4e5';
const C = 'c3d4e5f6';

function editorFor(h: Harness, topicId: string): HTMLElement {
  const el = h.doc.querySelector<HTMLElement>(`.wb-topic-editor[data-topic-id="${topicId}"]`);
  if (!el) throw new Error(`missing topic editor for ${topicId}`);
  return el;
}

function ctrlClickTopic(h: Harness, topicId: string): void {
  const row = h.doc.querySelector<HTMLElement>(`[data-topic="${topicId}"]`);
  if (!row) throw new Error(`missing topic row ${topicId}`);
  row.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
}

function splitActiveEditorRight(h: Harness): void {
  h.doc.dispatchEvent(
    new h.window.KeyboardEvent('keydown', { key: '\\', ctrlKey: true, bubbles: true, cancelable: true }),
  );
}

function sendFromEditor(h: Harness, editor: HTMLElement, text: string): void {
  const input = editor.querySelector<HTMLTextAreaElement>('textarea.composer-input, textarea');
  const form = editor.querySelector<HTMLFormElement>('form.composer, form');
  if (!input || !form) throw new Error('missing composer controls in editor');
  input.value = text;
  input.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  form.dispatchEvent(new h.window.Event('submit', { bubbles: true, cancelable: true }));
}

function sends(h: Harness): Call[] {
  return h.calls.filter((c) => c.path === 'api/send');
}

function latestStream(h: Harness) {
  const s = h.streams.at(-1);
  if (!s) throw new Error('no stream opened');
  return s;
}

function storedDrafts(h: Harness): unknown {
  return JSON.parse(h.window.localStorage.getItem('aa_drafts') ?? 'null');
}

function editorInput(editor: HTMLElement): HTMLTextAreaElement {
  const input = editor.querySelector<HTMLTextAreaElement>('textarea.composer-input, textarea');
  if (!input) throw new Error('missing composer input in editor');
  return input;
}

function closePinnedTab(h: Harness, topicId: string): void {
  const editor = editorFor(h, topicId);
  const group = editor.closest<HTMLElement>('.wb-editor-group');
  const panelEl = editor.closest<HTMLElement>('[data-panel-id]');
  const panelId = panelEl?.getAttribute('data-panel-id');
  const btn = panelId
    ? h.doc.querySelector<HTMLElement>(`.wb-tab[data-panel-id="${panelId}"] .wb-tab-close`)
    : group?.querySelector<HTMLElement>('.wb-tab.is-active .wb-tab-close');
  if (!btn) throw new Error(`missing close button for pinned topic tab ${topicId}`);
  btn.click();
}

describe('webui page: split multi-topic live editors', () => {
  it('streams messages, typing, status, and pending queue to two live editors independently on one SSE stream', async () => {
    const h = await open({ width: 1280 });
    await delivered(h, sync(A, [message('w1', '<p>init A</p>')], [A, B, C]), `${A}.r.1`);

    // Open B in a new pinned tab via Ctrl-click.
    const streamsBefore = h.streams.length;
    ctrlClickTopic(h, B);
    await until('stream reconnects with B', () => h.streams.length > streamsBefore);

    // Stream reconnects once with both topics multiplexed on the single EventSource.
    const latest = latestStream(h);
    const url = new URL(latest.url, 'http://localhost');
    expect(url.searchParams.getAll('t')).toEqual([A, B]);
    expect(url.searchParams.getAll('last')).toContain(`${A}.r.1`);

    // Server resumes A and syncs B.
    await h.emit({ t: 'resumed', topic: A });
    await delivered(h, sync(B, [message('w10', '<p>init B</p>')], [A, B, C]), `${B}.r.1`);

    // Split B to the right so both editors are mounted side by side.
    splitActiveEditorRight(h);
    await tick();
    expect(h.doc.querySelectorAll('.wb-editor-group').length).toBe(2);

    const edA = editorFor(h, A);
    const edB = editorFor(h, B);
    expect(edA.querySelector('.log')?.textContent).toContain('init A');
    expect(edB.querySelector('.log')?.textContent).toContain('init B');

    // Deliver live events to both A (unfocused) and B (focused).
    await delivered(h, { t: 'msg', topic: A, msg: message('w2', '<p>live A</p>') }, `${A}.r.2`);
    await delivered(h, { t: 'msg', topic: B, msg: message('w11', '<p>live B</p>') }, `${B}.r.2`);
    await delivered(h, { t: 'typing', topic: A, on: true }, `${A}.r.3`);
    await h.emit({ t: 'status', topic: A, status: { agent: 'alpha', model: 'model-a' } });
    await h.emit({ t: 'status', topic: B, status: { agent: 'beta', model: 'model-b' } });
    await h.emit({
      t: 'pending',
      topic: B,
      items: [{ id: 'q1', content: 'queued for B', at: 1000, canSendNow: true, reason: 'turn' }],
    });

    expect(edA.querySelector('.log')?.textContent).toContain('live A');
    expect(edA.querySelector('.log')?.textContent).not.toContain('live B');
    expect(edB.querySelector('.log')?.textContent).toContain('live B');
    expect(edB.querySelector('.log')?.textContent).not.toContain('live A');

    expect(edA.querySelector<HTMLElement>('.wb-topic-typing')?.hidden).toBe(false);
    expect(edB.querySelector<HTMLElement>('.wb-topic-typing')?.hidden).toBe(true);
    expect(edA.querySelector('.wb-topic-status')?.textContent).toContain('model-a');
    expect(edB.querySelector('.wb-topic-status')?.textContent).toContain('model-b');
    expect(edB.querySelector('.wb-topic-pending-queue')?.textContent).toContain('queued for B');
    expect(edA.querySelector('.wb-topic-pending-queue')?.textContent || '').not.toContain('queued for B');
  });

  it('sends from each editor composer independently and keeps local bubbles, echo claims, and unsent failures isolated', async () => {
    const h = await open({ width: 1280 });
    await delivered(h, sync(A, [], [A, B]), `${A}.r.1`);
    const streamsBefore = h.streams.length;
    ctrlClickTopic(h, B);
    await until('stream reconnects with B', () => h.streams.length > streamsBefore);
    await h.emit({ t: 'resumed', topic: A });
    await delivered(h, sync(B, [], [A, B]), `${B}.r.1`);
    splitActiveEditorRight(h);
    await tick();

    const edA = editorFor(h, A);
    const edB = editorFor(h, B);

    // Send from A (succeeds) and from B (fails).
    sendFromEditor(h, edA, 'hello from A');
    await until('A send posted', () => sends(h).some((c) => c.body.topic === A));
    h.status['api/send'] = 400;
    sendFromEditor(h, edB, 'hello from B');
    await until('B shows failed bubble', () => Boolean(edB.querySelector('.m.failed')));

    const sent = sends(h);
    const sendA = sent.find((c) => c.body.topic === A);
    const sendB = sent.find((c) => c.body.topic === B);
    expect(sendA?.body.text).toBe('hello from A');
    expect(sendB?.body.text).toBe('hello from B');

    // Echo claims A's optimistic bubble without touching B's failed bubble.
    await delivered(
      h,
      {
        t: 'msg',
        topic: A,
        msg: { ...message('w20', '<div class="raw">hello from A</div>', true), nonce: String(sendA?.body.nonce) },
      },
      `${A}.r.2`,
    );

    expect(edA.querySelectorAll('.m').length).toBe(1);
    expect(edA.querySelector('.m.failed')).toBeNull();
    expect(edB.querySelector('.m.failed')?.textContent).toContain('hello from B');
  });

  it('navigates topic:active on sidebar click while keeping the pinned editor pinned and live', async () => {
    const h = await open({ width: 1280 });
    await delivered(h, sync(A, [message('w1', '<p>topic A</p>')], [A, B, C]), `${A}.r.1`);

    const streamsAfterOpen = h.streams.length;
    ctrlClickTopic(h, B);
    await until('stream reconnects with B', () => h.streams.length > streamsAfterOpen);
    await h.emit({ t: 'resumed', topic: A });
    await delivered(h, sync(B, [message('w2', '<p>topic B</p>')], [A, B, C]), `${B}.r.1`);
    splitActiveEditorRight(h);
    await tick();

    // Regular click on C in the sidebar navigates topic:active from A -> C, leaving pinned B alone.
    const streamsBeforeNav = h.streams.length;
    await h.click(`[data-topic="${C}"]`);
    await until('stream reconnects with C and B', () => h.streams.length > streamsBeforeNav);
    const url = new URL(latestStream(h).url, 'http://localhost');
    expect(url.searchParams.getAll('t')).toEqual([C, B]);

    await delivered(h, sync(C, [message('w3', '<p>topic C</p>')], [A, B, C]), `${C}.r.1`);
    await h.emit({ t: 'resumed', topic: B });
    await delivered(h, { t: 'msg', topic: B, msg: message('w4', '<p>still live B</p>') }, `${B}.r.2`);

    expect(editorFor(h, C).querySelector('.log')?.textContent).toContain('topic C');
    expect(editorFor(h, B).querySelector('.log')?.textContent).toContain('still live B');
  });

  it('marks every visible split topic as seen and restores pinned editors from aa_layout on reload', async () => {
    const h = await open({ width: 1280 });
    const reviewTopics = [
      { id: A, title: 'Topic A', createdAt: 1, lastAt: 2, msgCount: 1, running: false, stage: 'review' },
      { id: B, title: 'Topic B', createdAt: 1, lastAt: 2, msgCount: 1, running: false, stage: 'review' },
    ];
    await delivered(
      h,
      sync(A, [message('w1', '<p>A msg</p>')], [A, B], { topics: reviewTopics }),
      `${A}.r.1`,
    );

    const streamsBefore = h.streams.length;
    ctrlClickTopic(h, B);
    await until('stream reconnects with B', () => h.streams.length > streamsBefore);
    await h.emit({ t: 'resumed', topic: A });
    await delivered(
      h,
      sync(B, [message('w2', '<p>B msg</p>')], [A, B], { topics: reviewTopics }),
      `${B}.r.1`,
    );
    splitActiveEditorRight(h);
    await until('both topics reported seen', () => {
      const topics = h.calls.filter((c) => c.path === 'api/seen').map((c) => c.body.topic);
      return topics.includes(A) && topics.includes(B);
    });

    const seenTopics = h.calls.filter((c) => c.path === 'api/seen').map((c) => c.body.topic);
    expect(seenTopics).toContain(A);
    expect(seenTopics).toContain(B);

    // Reload with the persisted aa_layout storage.
    const savedStorage: Record<string, string> = {};
    for (let i = 0; i < h.window.localStorage.length; i += 1) {
      const k = h.window.localStorage.key(i);
      if (k) savedStorage[k] = h.window.localStorage.getItem(k) ?? '';
    }
    expect(savedStorage.aa_layout).toBeTruthy();

    const h2 = await open({ width: 1280, storage: savedStorage });
    const url2 = new URL(latestStream(h2).url, 'http://localhost');
    expect(url2.searchParams.getAll('t')).toEqual([A, B]);
    expect(h2.doc.querySelectorAll('.wb-editor-group').length).toBe(2);
    expect(h2.doc.querySelector(`.wb-topic-editor[data-topic-id="${A}"]`)).not.toBeNull();
    expect(h2.doc.querySelector(`.wb-topic-editor[data-topic-id="${B}"]`)).not.toBeNull();
  });

  it('opens a topic in a new tab after a reload: the restored tabs stay, and what it says and its stop button show', async () => {
    const rows = [A, B, C].map((id) => ({ id, title: `Topic ${id}`, createdAt: 1, lastAt: 2, msgCount: 1, running: id === C }));
    const h = await open({ width: 1280 });
    await delivered(h, sync(A, [message('w1', '<p>A msg</p>')], [], { topics: rows }), `${A}.r.1`);
    ctrlClickTopic(h, B);
    await until('the stream names B', () => latestStream(h).url.includes(B));
    await h.emit({ t: 'resumed', topic: A });
    await delivered(h, sync(B, [message('w2', '<p>B msg</p>')], [], { topics: rows }), `${B}.r.1`);
    splitActiveEditorRight(h);
    await until('the layout is stored with both', () => {
      const saved = JSON.parse(h.window.localStorage.getItem('aa_layout') ?? '{}') as { panels?: Record<string, unknown> };
      return JSON.stringify(saved.panels ?? {}).includes(B);
    });

    const h2 = await open({ width: 1280, storage: { ...h.window.localStorage } });
    await delivered(h2, sync(A, [message('w1', '<p>A msg</p>')], [], { topics: rows }), `${A}.r.2`);
    await delivered(h2, sync(B, [message('w2', '<p>B msg</p>')], [], { topics: rows }), `${B}.r.2`);
    const panelOfB = editorFor(h2, B);

    ctrlClickTopic(h2, C);
    await until('the stream names all three', () => {
      const asked = new URL(latestStream(h2).url, 'http://localhost').searchParams.getAll('t');
      return [A, B, C].every((id) => asked.includes(id));
    });
    await delivered(h2, sync(C, [message('w3', '<p>C msg</p>')], [], { topics: rows }), `${C}.r.1`);

    expect(h2.doc.querySelectorAll('.wb-topic-editor').length).toBe(3);
    expect(editorFor(h2, B)).toBe(panelOfB);
    expect(editorFor(h2, A).querySelector('.log')?.textContent).toContain('A msg');
    expect(panelOfB.querySelector('.log')?.textContent).toContain('B msg');
    expect(editorFor(h2, C).querySelector('.log')?.textContent).toContain('C msg');
    expect(editorFor(h2, C).querySelector<HTMLElement>('.wb-topic-stop')?.hidden).toBe(false);
  });

  it('keeps tablet and mobile single-topic (Ctrl-click does not open a second editor)', async () => {
    const h = await open({ width: 800 });
    await delivered(h, sync(A, [], [A, B]), `${A}.r.1`);
    await h.click('.wb-activity-item[data-activity-id="topics"]');
    ctrlClickTopic(h, B);
    await tick();
    expect(h.doc.querySelectorAll('.wb-topic-editor').length).toBe(1);
    const url = new URL(latestStream(h).url, 'http://localhost');
    expect(url.searchParams.getAll('t').length).toBeLessThanOrEqual(1);
  });

  it('keeps independent scroll positions per editor and tracks focus across split groups', async () => {
    const h = await open({ width: 1280 });
    await delivered(h, sync(A, [message('w1', '<p>A1</p>')], [A, B]), `${A}.r.1`);
    const streamsBefore = h.streams.length;
    ctrlClickTopic(h, B);
    await until('stream reconnects with B', () => h.streams.length > streamsBefore);
    await h.emit({ t: 'resumed', topic: A });
    await delivered(h, sync(B, [message('w2', '<p>B1</p>')], [A, B]), `${B}.r.1`);
    splitActiveEditorRight(h);
    await tick();

    const edA = editorFor(h, A);
    const edB = editorFor(h, B);
    const logA = edA.querySelector<HTMLElement>('.log')!;
    const logB = edB.querySelector<HTMLElement>('.log')!;
    Object.defineProperty(logA, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(logA, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(logB, 'scrollHeight', { value: 1000, configurable: true });
    Object.defineProperty(logB, 'clientHeight', { value: 400, configurable: true });
    logA.scrollTop = 120;
    logB.scrollTop = 600;
    logA.dispatchEvent(new h.window.Event('scroll'));
    logB.dispatchEvent(new h.window.Event('scroll'));

    // New message in B does not alter A's scroll position.
    await delivered(h, { t: 'msg', topic: B, msg: message('w3', '<p>B2</p>') }, `${B}.r.2`);
    expect(logA.scrollTop).toBe(120);

    // Focusing group 1 (A) then group 2 (B) updates the active editor group.
    edA.dispatchEvent(new h.window.Event('focusin', { bubbles: true }));
    await tick();
    const groupA = edA.closest('.wb-editor-group');
    const groupB = edB.closest('.wb-editor-group');
    expect(groupA?.classList.contains('is-active')).toBe(true);
    expect(groupB?.classList.contains('is-active')).toBe(false);

    edB.dispatchEvent(new h.window.Event('focusin', { bubbles: true }));
    await tick();
    expect(groupB?.classList.contains('is-active')).toBe(true);
    expect(groupA?.classList.contains('is-active')).toBe(false);
  });

  it('focuses an already-open topic tab on click, Ctrl-click, or Open in new tab without creating duplicates', async () => {
    const h = await open({ width: 1280 });
    await delivered(h, sync(A, [message('w1', '<p>topic A</p>')], [A, B, C]), `${A}.r.1`);

    // Open B in a new pinned tab via Ctrl-click and split it to the right.
    const streamsBeforeB = h.streams.length;
    ctrlClickTopic(h, B);
    await until('stream reconnects with B', () => h.streams.length > streamsBeforeB);
    await h.emit({ t: 'resumed', topic: A });
    await delivered(h, sync(B, [message('w2', '<p>topic B</p>')], [A, B, C]), `${B}.r.1`);
    splitActiveEditorRight(h);
    await tick();

    expect(h.doc.querySelectorAll('.wb-topic-editor').length).toBe(2);
    const edA = editorFor(h, A);
    const edB = editorFor(h, B);
    const groupA = edA.closest('.wb-editor-group')!;
    const groupB = edB.closest('.wb-editor-group')!;
    expect(groupB.classList.contains('is-active')).toBe(true);

    // Ctrl-click on A (already open in topic:active) focuses A's existing tab, no duplicate.
    ctrlClickTopic(h, A);
    await tick();
    expect(h.doc.querySelectorAll('.wb-topic-editor').length).toBe(2);
    expect(groupA.classList.contains('is-active')).toBe(true);
    expect(groupB.classList.contains('is-active')).toBe(false);

    // Regular click on B (already open in pinned tab) focuses B's existing tab and leaves A in topic:active.
    await h.click(`[data-topic="${B}"]`);
    await tick();
    expect(h.doc.querySelectorAll('.wb-topic-editor').length).toBe(2);
    expect(h.doc.querySelectorAll(`.wb-topic-editor[data-topic-id="${A}"]`).length).toBe(1);
    expect(h.doc.querySelectorAll(`.wb-topic-editor[data-topic-id="${B}"]`).length).toBe(1);
    expect(groupB.classList.contains('is-active')).toBe(true);
    expect(groupA.classList.contains('is-active')).toBe(false);

    // Row menu "Open in new tab" on A focuses A's existing tab, no duplicate.
    await h.click(`[data-rm="topic:${A}"]`);
    await tick();
    const openNewTabBtn = h.doc.querySelector<HTMLButtonElement>('[data-menu-id="topics.openInNewTab"]');
    expect(openNewTabBtn).not.toBeNull();
    openNewTabBtn!.click();
    await tick();
    expect(h.doc.querySelectorAll('.wb-topic-editor').length).toBe(2);
    expect(groupA.classList.contains('is-active')).toBe(true);
    expect(groupB.classList.contains('is-active')).toBe(false);

    // Row menu "Open in new tab" on unopened topic C still opens a new independent tab.
    const streamsBeforeC = h.streams.length;
    await h.click(`[data-rm="topic:${C}"]`);
    await tick();
    const openCBtn = h.doc.querySelector<HTMLButtonElement>('[data-menu-id="topics.openInNewTab"]');
    expect(openCBtn).not.toBeNull();
    openCBtn!.click();
    await until('stream reconnects with C', () => h.streams.length > streamsBeforeC);
    await delivered(h, sync(C, [message('w3', '<p>topic C</p>')], [A, B, C]), `${C}.r.1`);
    expect(h.doc.querySelectorAll('.wb-topic-editor').length).toBe(3);
    expect(h.doc.querySelectorAll(`.wb-topic-editor[data-topic-id="${A}"]`).length).toBe(1);
    expect(h.doc.querySelectorAll(`.wb-topic-editor[data-topic-id="${B}"]`).length).toBe(1);
    expect(h.doc.querySelectorAll(`.wb-topic-editor[data-topic-id="${C}"]`).length).toBe(1);
  });

  it('does not restore a sent draft when reopening the topic in the main panel after closing its pinned tab', async () => {
    const h = await open({ width: 1280 });
    await delivered(h, sync(A, [], [A, B]), `${A}.r.1`);

    // Write a draft for A in the main panel and switch away to B.
    const mainA = editorInput(editorFor(h, A));
    mainA.value = 'draft for A';
    mainA.dispatchEvent(new h.window.Event('input', { bubbles: true }));
    await h.click(`[data-topic="${B}"]`);
    await delivered(h, sync(B, [], [A, B]), `${B}.r.1`);
    expect(storedDrafts(h)).toEqual({ [A]: 'draft for A' });

    // Open A in a new pinned tab via Ctrl-click, verify it loads the draft, then send it.
    const streamsBeforeA = h.streams.length;
    ctrlClickTopic(h, A);
    await until('stream reconnects with A', () => h.streams.length > streamsBeforeA);
    await h.emit({ t: 'resumed', topic: B });
    await delivered(h, sync(A, [], [A, B]), `${A}.r.2`);

    const tabA = editorFor(h, A);
    expect(editorInput(tabA).value).toBe('draft for A');
    const form = tabA.querySelector<HTMLFormElement>('form.composer, form')!;
    form.dispatchEvent(new h.window.Event('submit', { bubbles: true, cancelable: true }));
    await until('A draft sent', () => sends(h).some((c) => c.body.topic === A && c.body.text === 'draft for A'));
    expect(editorInput(tabA).value).toBe('');
    expect(storedDrafts(h)).toEqual({});

    // Close A's pinned tab and reopen A in the main panel: composer must stay empty.
    closePinnedTab(h, A);
    await tick();
    await h.click(`[data-topic="${A}"]`);
    await tick();
    expect(editorInput(editorFor(h, A)).value).toBe('');

    // Switching away and back still does not resurrect the sent draft.
    await h.click(`[data-topic="${B}"]`);
    await tick();
    await h.click(`[data-topic="${A}"]`);
    await tick();
    expect(editorInput(editorFor(h, A)).value).toBe('');
    expect(storedDrafts(h)).toEqual({});
  });

  it('shows the latest draft edited in a pinned tab after closing it and reopening in the main panel', async () => {
    const h = await open({ width: 1280 });
    await delivered(h, sync(A, [], [A, B]), `${A}.r.1`);

    const mainA = editorInput(editorFor(h, A));
    mainA.value = 'initial draft';
    mainA.dispatchEvent(new h.window.Event('input', { bubbles: true }));
    await h.click(`[data-topic="${B}"]`);
    await delivered(h, sync(B, [], [A, B]), `${B}.r.1`);

    // Open A in a pinned tab, edit the unsent draft, then close the tab.
    const streamsBeforeA = h.streams.length;
    ctrlClickTopic(h, A);
    await until('stream reconnects with A', () => h.streams.length > streamsBeforeA);
    await h.emit({ t: 'resumed', topic: B });
    await delivered(h, sync(A, [], [A, B]), `${A}.r.2`);

    const tabInput = editorInput(editorFor(h, A));
    expect(tabInput.value).toBe('initial draft');
    tabInput.value = 'updated in tab';
    tabInput.dispatchEvent(new h.window.Event('input', { bubbles: true }));
    closePinnedTab(h, A);
    await tick();
    expect(storedDrafts(h)).toEqual({ [A]: 'updated in tab' });

    // Reopen A in the main panel: it must show the updated text, not the stale copy.
    await h.click(`[data-topic="${A}"]`);
    await tick();
    expect(editorInput(editorFor(h, A)).value).toBe('updated in tab');
  });

  it('keeps debounced draft saves independent across split panels and unaffected when another tab closes', async () => {
    const h = await open({ width: 1280 });
    await delivered(h, sync(A, [], [A, B]), `${A}.r.1`);

    const streamsBeforeB = h.streams.length;
    ctrlClickTopic(h, B);
    await until('stream reconnects with B', () => h.streams.length > streamsBeforeB);
    await h.emit({ t: 'resumed', topic: A });
    await delivered(h, sync(B, [], [A, B]), `${B}.r.1`);
    splitActiveEditorRight(h);
    await tick();

    const inputA = editorInput(editorFor(h, A));
    const inputB = editorInput(editorFor(h, B));

    // Alternate typing in A and B quickly without waiting for the idle timer.
    inputA.value = 'typing in A';
    inputA.dispatchEvent(new h.window.Event('input', { bubbles: true }));
    inputB.value = 'typing in B';
    inputB.dispatchEvent(new h.window.Event('input', { bubbles: true }));

    await within('both debounced drafts persist', 3000, () => {
      const d = storedDrafts(h) as Record<string, string> | null;
      return d?.[A] === 'typing in A' && d?.[B] === 'typing in B';
    });

    // Typing in A then closing B's tab before A's timer fires must not cancel A's save.
    inputA.value = 'still typing A';
    inputA.dispatchEvent(new h.window.Event('input', { bubbles: true }));
    closePinnedTab(h, B);
    await tick();

    await within('A draft still persists after B closes', 3000, () => {
      const d = storedDrafts(h) as Record<string, string> | null;
      return d?.[A] === 'still typing A';
    });
    expect(storedDrafts(h)).toEqual({ [A]: 'still typing A', [B]: 'typing in B' });
  });

  it('keeps a failed text send retryable in the main panel after closing its pinned tab and clears it once confirmed', async () => {
    const h = await open({ width: 1280 });
    await delivered(h, sync(A, [message('w1', '<p>init A</p>')], [A, B, C]), `${A}.r.1`);

    const streamsBeforeB = h.streams.length;
    ctrlClickTopic(h, B);
    await until('stream reconnects with B', () => h.streams.length > streamsBeforeB);
    await h.emit({ t: 'resumed', topic: A });
    await delivered(h, sync(B, [message('w10', '<p>init B</p>')], [A, B, C]), `${B}.r.1`);

    h.status['api/send'] = 400;
    sendFromEditor(h, editorFor(h, B), 'failed in pinned tab');
    await until('pinned B shows failed bubble', () => Boolean(editorFor(h, B).querySelector('.m.failed')));

    const edB = editorFor(h, B);
    expect(edB.querySelectorAll('.m.failed').length).toBe(1);
    expect(edB.querySelectorAll('[data-retry]').length).toBe(1);
    const failedSend = sends(h).find((c) => c.body.topic === B && c.body.text === 'failed in pinned tab');
    expect(failedSend).toBeDefined();
    const originalNonce = String(failedSend?.body.nonce);
    const sendsAfterFail = sends(h).length;

    // Close B's pinned tab; A and C must not show B's failed message.
    closePinnedTab(h, B);
    await tick();
    expect(editorFor(h, A).querySelector('.m.failed')).toBeNull();
    expect(editorFor(h, A).querySelector('.log')?.textContent).not.toContain('failed in pinned tab');

    const streamsBeforeC = h.streams.length;
    await h.click(`[data-topic="${C}"]`);
    await until('stream reconnects with C', () => h.streams.length > streamsBeforeC);
    await delivered(h, sync(C, [message('w20', '<p>init C</p>')], [A, B, C]), `${C}.r.1`);
    expect(editorFor(h, C).querySelector('.m.failed')).toBeNull();
    expect(editorFor(h, C).querySelector('.log')?.textContent).not.toContain('failed in pinned tab');

    // Reopen B in the main panel without reload: failed bubble appears at the end with Retry, no auto-resend.
    const streamsBeforeMainB = h.streams.length;
    await h.click(`[data-topic="${B}"]`);
    await until('stream reconnects with B in main panel', () => h.streams.length > streamsBeforeMainB);
    await delivered(h, sync(B, [message('w10', '<p>init B</p>')], [A, B, C]), `${B}.r.2`);

    expect(sends(h).length).toBe(sendsAfterFail);
    const mainB = editorFor(h, B);
    expect(mainB.querySelectorAll('.m.failed').length).toBe(1);
    expect(mainB.querySelectorAll('[data-retry]').length).toBe(1);
    const bubbles = mainB.querySelectorAll('.log .m');
    const lastBubble = bubbles[bubbles.length - 1];
    expect(lastBubble?.classList.contains('failed')).toBe(true);
    expect(lastBubble?.textContent).toContain('failed in pinned tab');

    // Manual retry reuses the original nonce; echo claims it into a single official message.
    h.status['api/send'] = 200;
    mainB.querySelector<HTMLButtonElement>('[data-retry]')!.click();
    await until('retry posted with original nonce', () => sends(h).length === sendsAfterFail + 1);
    const retryCall = sends(h).at(-1);
    expect(retryCall?.body).toEqual({ topic: B, text: 'failed in pinned tab', nonce: originalNonce });

    await delivered(
      h,
      {
        t: 'msg',
        topic: B,
        msg: { ...message('w11', '<div class="raw">failed in pinned tab</div>', true), nonce: originalNonce },
      },
      `${B}.r.3`,
    );

    expect(mainB.querySelectorAll('.m.failed').length).toBe(0);
    expect(mainB.querySelectorAll('[data-retry]').length).toBe(0);
    expect(mainB.querySelectorAll('.log .m').length).toBe(2);
    expect(h.window.localStorage.getItem('aa_unsent')).toBeNull();

    // Switching away and back does not resurrect the confirmed record.
    const streamsBeforeA2 = h.streams.length;
    await h.click(`[data-topic="${A}"]`);
    await until('stream reconnects with A', () => h.streams.length > streamsBeforeA2);
    await delivered(h, sync(A, [message('w1', '<p>init A</p>')], [A, B, C]), `${A}.r.2`);

    const streamsBeforeB2 = h.streams.length;
    await h.click(`[data-topic="${B}"]`);
    await until('stream reconnects with B again', () => h.streams.length > streamsBeforeB2);
    await delivered(
      h,
      sync(
        B,
        [message('w10', '<p>init B</p>'), { ...message('w11', '<div class="raw">failed in pinned tab</div>', true), nonce: originalNonce }],
        [A, B, C],
      ),
      `${B}.r.4`,
    );

    expect(editorFor(h, B).querySelectorAll('.m.failed').length).toBe(0);
    expect(editorFor(h, B).querySelectorAll('[data-retry]').length).toBe(0);
    expect(editorFor(h, B).querySelectorAll('.log .m').length).toBe(2);
  });

  it('does not resurrect a failed message discarded in a pinned tab when reopening the topic in the main panel', async () => {
    const h = await open({ width: 1280 });
    await delivered(h, sync(A, [message('w1', '<p>init A</p>')], [A, B]), `${A}.r.1`);

    // Fail a text send in the main panel on A, then switch main panel to B.
    h.status['api/send'] = 400;
    sendFromEditor(h, editorFor(h, A), 'discard me later');
    await until('main A shows failed bubble', () => Boolean(editorFor(h, A).querySelector('.m.failed')));

    const streamsBeforeB = h.streams.length;
    await h.click(`[data-topic="${B}"]`);
    await until('stream reconnects with B', () => h.streams.length > streamsBeforeB);
    await delivered(h, sync(B, [], [A, B]), `${B}.r.1`);

    // Open A in a pinned tab, discard the failed message there, then close the pinned tab.
    const streamsBeforeTabA = h.streams.length;
    ctrlClickTopic(h, A);
    await until('stream reconnects with pinned A', () => h.streams.length > streamsBeforeTabA);
    await h.emit({ t: 'resumed', topic: B });
    await delivered(h, sync(A, [message('w1', '<p>init A</p>')], [A, B]), `${A}.r.2`);

    const tabA = editorFor(h, A);
    expect(tabA.querySelectorAll('.m.failed').length).toBe(1);
    tabA.querySelector<HTMLButtonElement>('[data-discard]')!.click();
    await tick();
    expect(tabA.querySelectorAll('.m.failed').length).toBe(0);
    expect(h.window.localStorage.getItem('aa_unsent')).toBeNull();

    closePinnedTab(h, A);
    await tick();

    // Reopen A in the main panel: the discarded failure must not come back.
    const streamsBeforeMainA = h.streams.length;
    await h.click(`[data-topic="${A}"]`);
    await until('stream reconnects with main A', () => h.streams.length > streamsBeforeMainA);
    await delivered(h, sync(A, [message('w1', '<p>init A</p>')], [A, B]), `${A}.r.3`);

    const mainA = editorFor(h, A);
    expect(mainA.querySelectorAll('.m.failed').length).toBe(0);
    expect(mainA.querySelectorAll('[data-retry]').length).toBe(0);
    expect(mainA.querySelector('.log')?.textContent).not.toContain('discard me later');
  });
});
