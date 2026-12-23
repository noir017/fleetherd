import { describe, expect, it } from 'vitest';
import { message, open, sync, tick, type Harness } from './page.dom.test-helpers.js';

const T = 'a1b2c3d4';
const T2 = 'b2c3d4e5';
const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function ownMsg(id: string, rawText: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ...message(id, `<div class="raw">${rawText}</div>`, true),
    ...extra,
  };
}

function logKeys(h: Harness): string[] {
  return Array.from(h.doc.querySelectorAll<HTMLElement>('#log .m[data-k]')).map((el) => el.getAttribute('data-k') ?? '');
}

describe('webui page: message rewind', () => {
  it('renders rewind button on own messages with rewindTurn (including pre-restart messages), and updates when server attaches it', async () => {
    const h = await open();
    const epoch = 100;
    await h.emit(
      sync(
        T,
        [
          ownMsg('w1', 'first prompt', { rewindTurn: 1, g: 50 }),
          ownMsg('w2', 'second prompt', { rewindTurn: 2 }),
          { ...message('w3', '<p>assistant reply</p>'), rewindTurn: 2 },
          ownMsg('w4', 'in-flight prompt'),
        ],
        [T],
        { epoch },
      ),
    );

    // Pre-restart own message (earlier daemon epoch) still has rewind button when rewindTurn is persisted.
    const prevEpochEl = h.doc.querySelector<HTMLElement>('[data-k="50:w1"]')!;
    expect(prevEpochEl.querySelector('[data-msg-act="rewind"]')).not.toBeNull();

    // Live own message with rewindTurn has rewind button placed between quote and more.
    const ownEl = h.doc.querySelector<HTMLElement>('[data-k="100:w2"]')!;
    const acts = Array.from(ownEl.querySelectorAll<HTMLButtonElement>('.msg-actions button')).map((b) =>
      b.getAttribute('data-msg-act'),
    );
    expect(acts).toEqual(['copy', 'quote', 'rewind', 'more']);
    const rewindBtn = ownEl.querySelector<HTMLButtonElement>('[data-msg-act="rewind"]')!;
    expect(rewindBtn.disabled).toBe(false);
    expect(rewindBtn.title).toBe('Rewind to here');
    expect(rewindBtn.querySelector('.ic-rewind')).not.toBeNull();

    // Assistant message and own message without rewindTurn have no rewind button.
    expect(h.doc.querySelector('[data-k="100:w3"] [data-msg-act="rewind"]')).toBeNull();
    expect(h.doc.querySelector('[data-k="100:w4"] [data-msg-act="rewind"]')).toBeNull();

    // Server re-pushes w4 with rewindTurn after turn finishes.
    await h.emit({ t: 'msg', topic: T, msg: ownMsg('w4', 'in-flight prompt', { rewindTurn: 3 }) });
    expect(h.doc.querySelector('[data-k="100:w4"] [data-msg-act="rewind"]')).not.toBeNull();
  });

  it('disables rewind button and context menu item while topic is running, and re-enables when idle', async () => {
    const h = await open();
    await h.emit(
      sync(T, [ownMsg('w1', 'prompt one', { rewindTurn: 1 }), message('w2', '<p>reply one</p>')], [T], { epoch: 100 }),
    );

    const rewindBtn = (): HTMLButtonElement =>
      h.doc.querySelector<HTMLButtonElement>('[data-k="100:w1"] [data-msg-act="rewind"]')!;
    expect(rewindBtn().disabled).toBe(false);

    // Turn starts running.
    await h.emit({ t: 'typing', topic: T, on: true });
    expect(rewindBtn().disabled).toBe(true);
    expect(rewindBtn().title).toBe('A turn is running here — rewind once the turn ends');

    // Context menu also shows the item disabled with the busy tooltip.
    const moreBtn = h.doc.querySelector<HTMLButtonElement>('[data-k="100:w1"] [data-msg-act="more"]')!;
    moreBtn.click();
    await tick();
    const menuItem = h.doc.querySelector<HTMLButtonElement>('.fh-menu [data-menu-id="topic.message.rewind"]')!;
    expect(menuItem).not.toBeNull();
    expect(menuItem.disabled).toBe(true);
    expect(menuItem.title).toBe('A turn is running here — rewind once the turn ends');

    // Close menu and finish turn.
    h.doc.body.click();
    await tick();
    await h.emit({ t: 'typing', topic: T, on: false });
    expect(rewindBtn().disabled).toBe(false);
    expect(rewindBtn().title).toBe('Rewind to here');
  });

  it('asks for confirmation before sending /rewind <N>, and cancels cleanly', async () => {
    const h = await open();
    await h.emit(
      sync(
        T,
        [
          ownMsg('w1', 'first', { rewindTurn: 1 }),
          message('w2', '<p>first reply</p>'),
          ownMsg('w3', 'second', { rewindTurn: 2 }),
          message('w4', '<p>second reply</p>'),
        ],
        [T],
        { epoch: 100 },
      ),
    );

    const rewindBtn = h.doc.querySelector<HTMLButtonElement>('[data-k="100:w3"] [data-msg-act="rewind"]')!;
    rewindBtn.click();
    await tick();

    const dialog = h.doc.querySelector<HTMLElement>('.fh-dialog')!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelector('.fh-dialog-title')?.textContent).toBe('Rewind to here?');
    expect(dialog.querySelector('.fh-dialog-body')?.textContent).toContain('File changes on disk');
    const confirmBtn = dialog.querySelector<HTMLButtonElement>('[data-dialog-action="confirm"]')!;
    expect(confirmBtn.classList.contains('fh-btn--danger')).toBe(true);
    expect(confirmBtn.textContent?.trim()).toBe('Rewind');

    // Cancel sends nothing.
    dialog.querySelector<HTMLButtonElement>('[data-dialog-action="cancel"]')!.click();
    await tick();
    expect(h.doc.querySelector('.fh-dialog')).toBeNull();
    expect(h.calls.filter((c) => c.path === 'api/send')).toHaveLength(0);

    // Re-open and confirm sends /rewind 2 with topic and nonce.
    rewindBtn.click();
    await tick();
    h.doc.querySelector<HTMLButtonElement>('.fh-dialog [data-dialog-action="confirm"]')!.click();
    await tick();

    const sends = h.calls.filter((c) => c.path === 'api/send');
    expect(sends).toHaveLength(1);
    const body = sends[0]!.body as Record<string, unknown>;
    expect(body.topic).toBe(T);
    expect(body.text).toBe('/rewind 2');
    expect(typeof body.nonce).toBe('string');
    expect((body.nonce as string).length).toBeGreaterThan(0);
  });

  it('truncates transcript from fromKey and refills composer without auto-sending on rewound event', async () => {
    const h = await open();
    await h.emit(
      sync(
        T,
        [
          ownMsg('w1', 'first', { rewindTurn: 1 }),
          message('w2', '<p>first reply</p>'),
          ownMsg('w3', 'second prompt', { rewindTurn: 2 }),
          message('w4', '<p>second reply</p>'),
        ],
        [T],
        { epoch: 100 },
      ),
    );
    expect(logKeys(h)).toEqual(['100:w1', '100:w2', '100:w3', '100:w4']);

    await h.emit({
      t: 'rewound',
      topic: T,
      fromKey: '100:w3',
      turn: 2,
      text: 'second prompt',
    });

    expect(logKeys(h)).toEqual(['100:w1', '100:w2']);
    const input = h.doc.querySelector<HTMLTextAreaElement>('.wb-topic-editor textarea')!;
    expect(input.value).toBe('second prompt');
    expect(input.selectionStart).toBe('second prompt'.length);
    expect(input.selectionEnd).toBe('second prompt'.length);
    expect(h.doc.activeElement).toBe(input);
    // Must not auto-send.
    expect(h.calls.filter((c) => c.path === 'api/send')).toHaveLength(0);
  });

  it('restores base64 attachments when provided on rewound event and ignores metadata-only entries', async () => {
    const h = await open();
    await h.emit(
      sync(T, [ownMsg('w1', 'with file', { rewindTurn: 1 }), message('w2', '<p>ok</p>')], [T], { epoch: 100 }),
    );

    await h.emit({
      t: 'rewound',
      topic: T,
      fromKey: '100:w1',
      turn: 1,
      text: 'with file',
      attachments: [
        { name: 'notes.txt', mime: 'text/plain', data: 'aGVsbG8=' },
        { name: 'remote-only.png', url: 'f/abc' },
      ],
    });

    expect(logKeys(h)).toEqual([]);
    const input = h.doc.querySelector<HTMLTextAreaElement>('.wb-topic-editor textarea')!;
    expect(input.value).toBe('with file');
    const chips = Array.from(h.doc.querySelectorAll('.wb-topic-editor .chip-name')).map((el) => el.textContent);
    expect(chips).toEqual(['notes.txt']);
  });

  it('exposes rewind in context menu and triggers confirmation in Chinese locale', async () => {
    const h = await open({ storage: { fh_lang: 'zh-CN' } });
    await h.emit(
      sync(
        T,
        [ownMsg('w1', '第一条', { rewindTurn: 1 }), message('w2', '<p>回复</p>')],
        [T],
        { epoch: 100 },
      ),
    );

    // Assistant message context menu does not include rewind.
    const assistantEl = h.doc.querySelector<HTMLElement>('[data-k="100:w2"]')!;
    const MouseEventCtor = h.doc.defaultView!.MouseEvent;
    assistantEl.dispatchEvent(new MouseEventCtor('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    await tick();
    expect(h.doc.querySelector('.fh-menu [data-menu-id="topic.message.rewind"]')).toBeNull();
    h.doc.body.click();
    await tick();

    // Own message context menu includes rewind in Chinese and triggers Chinese confirm dialog.
    const ownEl = h.doc.querySelector<HTMLElement>('[data-k="100:w1"]')!;
    ownEl.dispatchEvent(new MouseEventCtor('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    await tick();
    const item = h.doc.querySelector<HTMLButtonElement>('.fh-menu [data-menu-id="topic.message.rewind"]')!;
    expect(item).not.toBeNull();
    expect(item.textContent).toContain('回退到此处');
    item.click();
    await tick();

    const dialog = h.doc.querySelector<HTMLElement>('.fh-dialog')!;
    expect(dialog.querySelector('.fh-dialog-title')?.textContent).toBe('回退到此处？');
    expect(dialog.querySelector('.fh-dialog-body')?.textContent).toContain('磁盘上的文件改动');
    expect(dialog.querySelector('[data-dialog-action="confirm"]')?.textContent?.trim()).toBe('回退');
    dialog.querySelector<HTMLButtonElement>('[data-dialog-action="confirm"]')!.click();
    await tick();

    const sends = h.calls.filter((c) => c.path === 'api/send');
    expect(sends).toHaveLength(1);
    expect((sends[0]!.body as Record<string, unknown>).text).toBe('/rewind 1');
  });

  it('prepends rewound text before existing draft and merges attachments without dropping existing ones', async () => {
    const h = await open();
    await h.emit(
      sync(
        T,
        [ownMsg('w1', 'original prompt', { rewindTurn: 1 }), message('w2', '<p>reply</p>')],
        [T],
        { epoch: 100 },
      ),
    );

    const input = h.doc.querySelector<HTMLTextAreaElement>('.wb-topic-editor textarea')!;
    // Seed an existing draft and an existing attachment via an earlier rewound event.
    await h.emit({
      t: 'rewound',
      topic: T,
      fromKey: '100:nonexistent',
      turn: 1,
      text: 'existing draft',
      attachments: [{ name: 'keep.txt', mime: 'text/plain', data: 'a2VlcA==' }],
    });
    expect(input.value).toBe('existing draft');
    expect(Array.from(h.doc.querySelectorAll('.wb-topic-editor .chip-name')).map((el) => el.textContent)).toEqual([
      'keep.txt',
    ]);

    // Rewind with new text and new attachment: text is prepended with blank line, attachments merged.
    await h.emit({
      t: 'rewound',
      topic: T,
      fromKey: '100:w1',
      turn: 1,
      text: 'original prompt',
      attachments: [{ name: 'rewound.txt', mime: 'text/plain', data: 'cmV3' }],
    });
    expect(input.value).toBe('original prompt\n\nexisting draft');
    expect(input.selectionStart).toBe('original prompt\n\nexisting draft'.length);
    expect(Array.from(h.doc.querySelectorAll('.wb-topic-editor .chip-name')).map((el) => el.textContent)).toEqual([
      'rewound.txt',
      'keep.txt',
    ]);

    // Rewind with no attachments keeps existing attachments intact.
    await h.emit({
      t: 'rewound',
      topic: T,
      fromKey: '100:nonexistent',
      turn: 1,
      text: 'another prompt',
    });
    expect(input.value).toBe('another prompt\n\noriginal prompt\n\nexisting draft');
    expect(Array.from(h.doc.querySelectorAll('.wb-topic-editor .chip-name')).map((el) => el.textContent)).toEqual([
      'rewound.txt',
      'keep.txt',
    ]);
  });

  it('ignores DOM/composer and drops cache instead of polluting when rewound arrives for a non-open topic', async () => {
    const h = await open();
    await h.emit(
      sync(
        T,
        [ownMsg('w1', 'topic T message', { rewindTurn: 1 }), message('w2', '<p>topic T reply</p>')],
        [T, T2],
        { epoch: 100 },
      ),
    );
    const input = h.doc.querySelector<HTMLTextAreaElement>('.wb-topic-editor textarea')!;
    input.value = 'draft in T';

    // Rewound event for another topic T2 while T is active.
    await h.emit({
      t: 'rewound',
      topic: T2,
      fromKey: '100:x1',
      turn: 1,
      text: 'prompt from T2',
    });

    // Wait past the 400ms cacheService.scheduleSave debounce to verify T's messages are never saved into T2's cache.
    await wait(500);

    expect(logKeys(h)).toEqual(['100:w1', '100:w2']);
    expect(input.value).toBe('draft in T');

    // Switching to T2 must NOT paint T's messages from a polluted cache before T2's sync arrives.
    const rowT2 = h.doc.querySelector<HTMLElement>(`[data-topic="${T2}"]`)!;
    rowT2.click();
    await tick();
    expect(h.doc.querySelector('#log')?.textContent).not.toContain('topic T message');
  });

  it('leaves a compaction out of what a rewind counts as read', async () => {
    const h = await open();
    const line = { ...message('w3', '<p>Context compacted</p>'), kind: 'compaction' };
    const before = [ownMsg('w1', 'first', { rewindTurn: 1 }), message('w2', '<p>first reply</p>'), line];
    const later = [ownMsg('w4', 'second', { rewindTurn: 2 }), message('w5', '<p>second reply</p>')];
    await h.emit(sync(T, [...before, ...later], [T, T2], { epoch: 100, totalCount: 4 }));
    await h.emit({ t: 'rewound', topic: T, fromKey: '100:w4', turn: 2, text: 'second' });
    const reads = JSON.parse(h.doc.defaultView!.localStorage.getItem('aa_reads') || '{}') as Record<string, number>;
    expect(reads[T]).toBe(2);
  });

  it('clears actions-open state on truncated message and lowers read watermark so new replies count as unread', async () => {
    const h = await open();
    await h.emit(
      sync(
        T,
        [
          ownMsg('w1', 'first', { rewindTurn: 1 }),
          message('w2', '<p>first reply</p>'),
          ownMsg('w3', 'second', { rewindTurn: 2 }),
          message('w4', '<p>second reply</p>'),
        ],
        [T, T2],
        { epoch: 100 },
      ),
    );

    const ls = h.doc.defaultView!.localStorage;
    const readsBefore = JSON.parse(ls.getItem('aa_reads') || '{}') as Record<string, number>;
    expect(readsBefore[T]).toBe(4);

    // Simulate touch tap opening actions on w3 before rewinding from w3.
    const w3El = h.doc.querySelector<HTMLElement>('[data-k="100:w3"]')!;
    const down = new h.doc.defaultView!.Event('pointerdown', { bubbles: true });
    Object.defineProperty(down, 'pointerType', { value: 'touch' });
    w3El.dispatchEvent(down);
    const click = new h.doc.defaultView!.MouseEvent('click', { bubbles: true, cancelable: true });
    Object.defineProperty(click, 'pointerType', { value: 'touch' });
    w3El.querySelector('.raw')!.dispatchEvent(click);
    expect(w3El.classList.contains('actions-open')).toBe(true);

    await h.emit({
      t: 'rewound',
      topic: T,
      fromKey: '100:w3',
      turn: 2,
      text: 'second',
    });

    expect(logKeys(h)).toEqual(['100:w1', '100:w2']);
    // Read watermark lowered from 4 to 2.
    const readsAfter = JSON.parse(ls.getItem('aa_reads') || '{}') as Record<string, number>;
    expect(readsAfter[T]).toBe(2);

    // A re-sent message reusing the same key does not inherit stale actions-open state.
    await h.emit({ t: 'msg', topic: T, msg: ownMsg('w3', 'second edited', { rewindTurn: 2 }) });
    expect(h.doc.querySelector<HTMLElement>('[data-k="100:w3"]')?.classList.contains('actions-open')).toBe(false);
  });

  it('does not send /rewind if topic starts running while confirmation dialog is open', async () => {
    const h = await open();
    await h.emit(
      sync(T, [ownMsg('w1', 'prompt one', { rewindTurn: 1 }), message('w2', '<p>reply</p>')], [T], { epoch: 100 }),
    );

    h.doc.querySelector<HTMLButtonElement>('[data-k="100:w1"] [data-msg-act="rewind"]')!.click();
    await tick();
    expect(h.doc.querySelector('.fh-dialog')).not.toBeNull();

    // Topic becomes busy while the dialog is still open.
    await h.emit({ t: 'typing', topic: T, on: true });

    h.doc.querySelector<HTMLButtonElement>('.fh-dialog [data-dialog-action="confirm"]')!.click();
    await tick();

    expect(h.calls.filter((c) => c.path === 'api/send')).toHaveLength(0);
  });
});
