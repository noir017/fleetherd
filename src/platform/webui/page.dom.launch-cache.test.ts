import { describe, it, expect } from 'vitest';
import { tick, until, sync, message, open, type Harness } from './page.dom.test-helpers.js';

const HOUR = 60 * 60_000;

/**
 * A new topic, listed and drawn at once from what the page already has, and opened on the server in
 * the background: the launcher comes from the gateway's launch snapshot (`api/launch`), kept across a
 * reload and asked for again when an hour old or when the refresh is tapped, and what is chosen there
 * before the topic has its id goes to it before anything is sent. Only a folder never listed is asked
 * for. A new topic left with nothing in it is deleted.
 */
describe('webui page: the new-topic launcher cache', () => {
  const agents = {
    current: 'cc',
    groups: [
      { name: 'uniagent', agents: [{ id: 'cc', harness: 'claude', kind: 'Claude Code' }, { id: 'oc', harness: 'opencode', kind: 'OpenCode' }] },
      { name: 'buildbox', agents: [{ id: 'oc2', harness: 'opencode', kind: 'OpenCode' }] },
    ],
  };
  const wd = (agentId: string, root: string, names: string[] = ['sub-a']) => ({
    agentId,
    root,
    current: root,
    browsing: root,
    breadcrumbs: [{ name: '/', path: '/', buttonId: 'wdb:launch:0' }],
    selectCurrent: { path: root, buttonId: 'wdr:launch:0', current: true, root: true },
    entries: names.map((n, i) => ({ name: n, path: `${root}/${n}`, enterId: `wde:launch:${i + 1}`, pickId: `wdr:launch:${i + 1}` })),
    truncated: 0,
  });
  const created = (id: string) => ({ topic: { id, title: '', lastAt: Date.now() }, agents, workdir: wd('cc', '/work') });
  const snapshot = (extra: object = {}) => ({ agents, roots: [wd('cc', '/work')], age: 0, ...extra });
  const launch = (h: Harness): HTMLElement | null => h.el('log').querySelector('.launch');
  const calls = (h: Harness, path: string) => h.calls.filter((c) => c.path === path);
  const wdCalls = (h: Harness) => h.calls.filter((c) => c.path.startsWith('api/topics/workdirs?'));
  const gate = () => {
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    return { held, release };
  };
  const submit = async (h: Harness, text: string) => {
    const input = h.el('input') as HTMLTextAreaElement;
    input.value = text;
    input.dispatchEvent(new h.window.Event('input', { bubbles: true }));
    h.el('composer').dispatchEvent(new h.window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
  };
  /** A page in an empty topic that has been sent the launch snapshot. */
  const warm = async (extra: Parameters<typeof open>[0] = {}) => {
    const h = await open({
      url: 'http://localhost:8787/?t=a1b2c3d4',
      ...extra,
      replies: { 'api/topics/workdirs?t=a1b2c3d4&agent=cc': wd('cc', '/work'), 'api/launch': snapshot(), ...extra.replies },
    });
    await h.emit(sync('a1b2c3d4', [], ['a1b2c3d4'], { agents }));
    await tick();
    await tick();
    expect(launch(h)!.querySelector('.launch-wd .wd-picker')?.getAttribute('data-browsing')).toBe('/work');
    return h;
  };

  it('draws the agent card like the folder card, with its own refresh', async () => {
    const h = await warm({ replies: { 'api/topics/setup': { ok: true, agent: 'cc', cwd: '/work' } } });
    const card = launch(h)!.querySelector('.agent-picker')!;
    expect(card.querySelector('.ap-title')?.textContent).toBe('Choose an agent');
    expect(card.querySelector('.launch-choice-agent')?.textContent).toBe('cc');
    expect(card.querySelector('button[data-launch-refresh]')).not.toBeNull();
    expect(card.querySelectorAll('.agent-card')).toHaveLength(3);
    // The folder card follows it, a card of its own.
    expect(card.nextElementSibling?.classList.contains('launch-wd')).toBe(true);

    // Folded to its header once an agent is picked: the list's refresh goes with the list.
    await h.click('.agent-card[data-agent="cc"]');
    expect(card.classList.contains('folded')).toBe(true);
    expect(card.querySelector<HTMLElement>('button[data-launch-refresh]')!.hidden).toBe(true);
    expect(card.querySelector<HTMLElement>('.launch-choice')!.hidden).toBe(false);
  });

  const draftRows = (h: Harness) => Array.from(h.el('topics').querySelectorAll<HTMLElement>('[data-topic^="new-"]'));
  const type = (h: Harness, text: string) => {
    const input = h.el('input') as HTMLTextAreaElement;
    input.value = text;
    input.dispatchEvent(new h.window.Event('input', { bubbles: true }));
  };

  it('lists a new topic at once and opens it in the background, the launcher drawn from the snapshot', async () => {
    const create = gate();
    const h = await warm({ held: { 'api/topics': create.held }, replies: { 'api/topics': created('c3d4e5f6') } });
    const before = h.calls.length;

    await h.click('[data-action-id="topics.new"]');
    // Asked for at once, waited on by nothing: the launcher and the row are there before the answer.
    expect(h.calls.slice(before).map((c) => [c.path, c.body])).toEqual([['api/topics', {}]]);
    expect(h.skeletons()).toBe(0);
    expect(launch(h)!.querySelectorAll('.agent-card')).toHaveLength(3);
    expect(launch(h)!.querySelector('.launch-wd .wd-picker')?.getAttribute('data-browsing')).toBe('/work');
    const rows = draftRows(h);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.classList.contains('on')).toBe(true);
    expect(rows[0]!.querySelector('.topic-title')?.textContent).toBe('New topic');
    expect(h.el('topics').querySelector('[data-topic="a1b2c3d4"]')?.classList.contains('on')).toBe(false);
    // Nothing of a draft's but its row is anyone else's: no swipe actions behind it.
    expect(rows[0]!.closest('.wb-topic-swipe-wrap')?.querySelector('.wb-topic-swipe-actions')).toBeNull();
    expect(h.live().url).toContain('t=a1b2c3d4');

    type(h, 'half a thought');
    create.release();
    await until('the topic opened', () => h.window.location.search.includes('t=c3d4e5f6'));
    expect(draftRows(h)).toHaveLength(0);
    expect(h.el('topics').querySelector('[data-topic="c3d4e5f6"]')?.classList.contains('on')).toBe(true);
    expect(h.live().url).toContain('t=c3d4e5f6');
    // What was being typed is still in the box, and the launcher still offers the agents.
    expect((h.el('input') as HTMLTextAreaElement).value).toBe('half a thought');
    expect(launch(h)!.querySelectorAll('.agent-card')).toHaveLength(3);
    expect(calls(h, 'api/topics/setup')).toHaveLength(0);
  });

  it('gives what was chosen while the topic was being opened to it before the first message', async () => {
    const create = gate();
    const h = await warm({
      held: { 'api/topics': create.held },
      replies: { 'api/topics': created('c3d4e5f6'), 'api/topics/setup': { ok: true, agent: 'cc', cwd: '/work/sub-a' } },
    });
    await h.click('[data-action-id="topics.new"]');
    await h.click('.launch-wd .wd-choose[data-wd-pick="/work/sub-a"]');
    expect(launch(h)!.querySelector('.launch-wd .wd-selected .wd-path')?.textContent).toBe('/work/sub-a');
    // The row says where it will work.
    expect(draftRows(h)[0]!.querySelector('.topic-dir')?.textContent).toBe('sub-a');
    await submit(h, 'hello there');
    expect(calls(h, 'api/send')).toHaveLength(0);
    expect((h.el('input') as HTMLTextAreaElement).value).toBe('');
    expect(h.el('log').textContent).toContain('hello there');

    create.release();
    await until('the message to go out', () => calls(h, 'api/send').length > 0);
    expect(calls(h, 'api/topics/setup').map((c) => c.body)).toEqual([{ topic: 'c3d4e5f6', agent: 'cc', cwd: '/work/sub-a' }]);
    const paths = h.calls.map((c) => c.path);
    expect(paths.indexOf('api/topics/setup')).toBeLessThan(paths.indexOf('api/send'));
    expect(calls(h, 'api/send').map((c) => [c.body.topic, c.body.text])).toEqual([['c3d4e5f6', 'hello there']]);
    expect(h.el('log').querySelectorAll('.m')).toHaveLength(1);
  });

  it('keeps a new topic with something in it when the person goes elsewhere, and deletes one left empty', async () => {
    const h = await warm({ replies: { 'api/topics': created('c3d4e5f6'), 'api/topics/delete': { ok: true } } });
    type(h, 'for the old topic');

    await h.click('[data-action-id="topics.new"]');
    expect((h.el('input') as HTMLTextAreaElement).value).toBe('');
    await until('the topic opened', () => h.window.location.search.includes('t=c3d4e5f6'));
    type(h, 'for the new one');
    await h.click('[data-topic="a1b2c3d4"]');
    expect((h.el('input') as HTMLTextAreaElement).value).toBe('for the old topic');
    expect(calls(h, 'api/topics/delete')).toHaveLength(0);

    await h.click('[data-topic="c3d4e5f6"]');
    expect((h.el('input') as HTMLTextAreaElement).value).toBe('for the new one');
    // Emptied again and left: it was never used, and goes.
    type(h, '');
    await h.click('[data-topic="a1b2c3d4"]');
    await until('the empty topic deleted', () => calls(h, 'api/topics/delete').length > 0);
    expect(calls(h, 'api/topics/delete').map((c) => c.body)).toEqual([{ topic: 'c3d4e5f6' }]);
  });

  it('keeps more than one new topic, each with its own text, and + on an empty one adds nothing', async () => {
    const create = gate();
    const h = await warm({ held: { 'api/topics': create.held } });
    await h.click('[data-action-id="topics.new"]');
    type(h, 'first');
    await h.click('[data-action-id="topics.new"]');
    expect((h.el('input') as HTMLTextAreaElement).value).toBe('');
    expect(draftRows(h)).toHaveLength(2);
    expect(calls(h, 'api/topics')).toHaveLength(2);

    await h.click('[data-action-id="topics.new"]');
    expect(draftRows(h)).toHaveLength(2);
    expect(calls(h, 'api/topics')).toHaveLength(2);

    const [newest, older] = draftRows(h);
    expect(newest!.classList.contains('on')).toBe(true);
    await h.click(`[data-topic="${older!.getAttribute('data-topic')}"]`);
    expect((h.el('input') as HTMLTextAreaElement).value).toBe('first');
    // The empty one, left, is gone; the one with text stays.
    expect(draftRows(h)).toHaveLength(1);
    expect(draftRows(h)[0]!.classList.contains('on')).toBe(true);
  });

  it('says on its row that a new topic could not be opened, and tries again from there', async () => {
    const h = await warm({ status: { 'api/topics': 503 }, replies: { 'api/topics': created('c3d4e5f6') } });
    await h.click('[data-action-id="topics.new"]');
    await until('the refusal', () => h.el('note').textContent !== '');
    expect(h.el('note').textContent).toMatch(/^Could not open a new topic: /);
    type(h, 'keep me');
    await h.click('[data-topic="a1b2c3d4"]');
    const row = draftRows(h)[0]!;
    expect(row.querySelector('.topic-outcome.is-failed')?.textContent).toBe('Could not be opened — tap to try again');
    expect(row.querySelector('.topic-dot.failed')).not.toBeNull();

    h.status['api/topics'] = 200;
    await h.click(`[data-topic="${row.getAttribute('data-topic')}"]`);
    expect((h.el('input') as HTMLTextAreaElement).value).toBe('keep me');
    await until('the topic opened', () => h.window.location.search.includes('t=c3d4e5f6'));
    expect(calls(h, 'api/topics')).toHaveLength(2);
    expect((h.el('input') as HTMLTextAreaElement).value).toBe('keep me');
    expect(draftRows(h)).toHaveLength(0);
  });

  it('throws a new topic away from its row, and the topic opened for it meanwhile with it', async () => {
    const create = gate();
    const h = await warm({
      width: 1280,
      height: 800,
      held: { 'api/topics': create.held },
      replies: { 'api/topics': created('c3d4e5f6'), 'api/topics/delete': { ok: true } },
    });
    await h.click('[data-action-id="topics.new"]');
    type(h, 'never mind');
    const key = draftRows(h)[0]!.getAttribute('data-topic')!;
    await h.click(`[data-rm="topic:${key}"]`);
    const menu = h.doc.querySelector<HTMLElement>('.wb-topic-row-menu')!;
    expect(Array.from(menu.querySelectorAll('[data-menu-id]')).map((b) => b.getAttribute('data-menu-id'))).toEqual(['topics.discardDraft']);
    menu.querySelector<HTMLButtonElement>('[data-menu-id="topics.discardDraft"]')!.click();
    await tick();
    expect(draftRows(h)).toHaveLength(0);
    expect(h.el('topics').querySelector('[data-topic="a1b2c3d4"]')?.classList.contains('on')).toBe(true);
    expect((h.el('input') as HTMLTextAreaElement).value).toBe('');

    create.release();
    await until('the topic deleted', () => calls(h, 'api/topics/delete').length > 0);
    expect(calls(h, 'api/topics/delete').map((c) => c.body)).toEqual([{ topic: 'c3d4e5f6' }]);
    expect(h.window.location.search).toContain('t=a1b2c3d4');
  });

  it('leaves a phone\'s drawer and keyboard alone when the new topic is given its id', async () => {
    const create = gate();
    const h = await warm({ width: 390, height: 844, held: { 'api/topics': create.held }, replies: { 'api/topics': created('c3d4e5f6') } });
    const shellEl = h.doc.querySelector('.wb-shell') as HTMLElement;
    await h.click('#expand-sidebar');
    await h.click('[data-action-id="topics.new"]');
    expect(shellEl.classList.contains('is-sidebar-open')).toBe(false);

    // Typing when the id comes: the box keeps its focus.
    const input = h.el('input') as HTMLTextAreaElement;
    input.focus();
    type(h, 'still typing');
    create.release();
    await until('the topic opened', () => h.window.location.search.includes('t=c3d4e5f6'));
    expect(h.doc.activeElement).toBe(input);
    expect(input.value).toBe('still typing');

    // The drawer opened before the id came stays open, and shows the topic in place of its draft.
    const again = gate();
    const h2 = await warm({ width: 390, height: 844, held: { 'api/topics': again.held }, replies: { 'api/topics': created('c3d4e5f6') } });
    const shell2 = h2.doc.querySelector('.wb-shell') as HTMLElement;
    await h2.click('#expand-sidebar');
    await h2.click('[data-action-id="topics.new"]');
    await h2.click('#expand-sidebar');
    expect(shell2.classList.contains('is-sidebar-open')).toBe(true);
    again.release();
    await until('the topic opened', () => h2.window.location.search.includes('t=c3d4e5f6'));
    expect(shell2.classList.contains('is-sidebar-open')).toBe(true);
    expect(draftRows(h2)).toHaveLength(0);
    expect(h2.el('topics').querySelector('[data-topic="c3d4e5f6"]')?.classList.contains('on')).toBe(true);
  });

  it('turns a new topic into its topic where it stands: nothing on the page is drawn again or loses its place', async () => {
    const create = gate();
    const h = await warm({ width: 1280, height: 800, held: { 'api/topics': create.held }, replies: { 'api/topics': created('c3d4e5f6') } });
    await h.click('[data-action-id="topics.new"]');
    const shown = launch(h)!;
    const card = shown.querySelector('.agent-card[data-agent="oc"]');
    const other = h.el('topics').querySelector('[data-topic="a1b2c3d4"]');
    const input = h.el('input') as HTMLTextAreaElement;
    type(h, 'half a thought');
    input.setSelectionRange(4, 4);
    // The person is typing somewhere else when the id comes: the topic list's filter.
    const filter = h.doc.querySelector<HTMLInputElement>('.fh-fb-q')!;
    filter.focus();
    const conn = () => h.doc.querySelector('[data-status-id="status.connection"]')?.getAttribute('data-state') ?? '';
    const states: string[] = [];
    new h.window.MutationObserver(() => states.push(conn())).observe(h.doc.body, { subtree: true, attributes: true, childList: true });

    create.release();
    await until('its stream', () => h.streams.some((s) => !s.closed && s.url.includes('c3d4e5f6')));
    await tick();
    expect(h.window.location.search).toContain('t=c3d4e5f6');
    expect(h.el('topics').querySelector('[data-topic="c3d4e5f6"]')?.classList.contains('on')).toBe(true);
    expect(launch(h)).toBe(shown);
    expect(shown.querySelector('.agent-card[data-agent="oc"]')).toBe(card);
    expect(h.el('topics').querySelector('[data-topic="a1b2c3d4"]')).toBe(other);
    expect(h.doc.activeElement).toBe(filter);
    expect(input.value).toBe('half a thought');
    expect([input.selectionStart, input.selectionEnd]).toEqual([4, 4]);
    expect(states).not.toContain('connecting');
    expect(conn()).toBe('connected');

    // The new topic's first sync says what the launcher already shows: it stays as it is.
    await h.emit(sync('c3d4e5f6', [], ['c3d4e5f6', 'a1b2c3d4'], { agents }));
    expect(launch(h)).toBe(shown);
    expect(input.value).toBe('half a thought');
  });

  it('shows a folder asked for before the id came, in the topic it became', async () => {
    const create = gate();
    const listing = gate();
    const sub = 'api/topics/workdirs?agent=cc&dir=%2Fwork%2Fsub-a';
    const h = await warm({
      held: { 'api/topics': create.held, [sub]: listing.held },
      replies: { 'api/topics': created('c3d4e5f6'), [sub]: { ...wd('cc', '/work/sub-a', ['deep']), root: '/work' } },
    });
    await h.click('[data-action-id="topics.new"]');
    await h.click('.launch-wd button[data-wd-browse="/work/sub-a"]');
    create.release();
    await until('the topic opened', () => h.window.location.search.includes('t=c3d4e5f6'));
    listing.release();
    await until('sub-a listed', () => launch(h)!.querySelector('.launch-wd .wd-picker')?.getAttribute('data-browsing') === '/work/sub-a');
    expect(launch(h)!.querySelector('.launch-wd')?.classList.contains('loading')).toBe(false);
  });

  it('leaves the tab in front alone when a new topic behind it is given its id', async () => {
    const create = gate();
    const h = await warm({ width: 1280, height: 800, held: { 'api/topics': create.held }, replies: { 'api/topics': created('c3d4e5f6') } });
    const front = () =>
      Array.from(h.doc.querySelectorAll<HTMLElement>('.wb-topic-editor'))
        .filter((e) => !e.closest('[hidden]'))
        .map((e) => e.getAttribute('data-topic-id'));
    await h.click('[data-action-id="topics.new"]');
    type(h, 'for later');
    // Opened in a tab of its own, in front of the new topic's.
    h.el('topics')
      .querySelector('[data-topic="a1b2c3d4"]')!
      .dispatchEvent(new h.window.MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey: true }));
    await tick();
    expect(front()).toEqual(['a1b2c3d4']);

    create.release();
    await until('the topic opened', () => h.doc.querySelector('.wb-topic-editor[data-topic-id="c3d4e5f6"]') !== null);
    await tick();
    expect(front()).toEqual(['a1b2c3d4']);
  });

  it('lists only folders it has not seen, and everything again when the refresh is tapped', async () => {
    const h = await warm({
      replies: {
        'api/topics/workdirs?agent=oc&root=1': wd('oc', '/srv'),
        'api/topics/workdirs?agent=oc&dir=%2Fsrv%2Fsub-a': { ...wd('oc', '/srv/sub-a', ['deep']), root: '/srv' },
        'api/launch?refresh=1': snapshot({
          agents: { current: 'cc', groups: [...agents.groups, { name: 'laptop', agents: [{ id: 'cc@laptop', harness: 'claude', kind: 'Claude Code' }] }] },
          roots: [wd('cc', '/work', ['sub-a', 'sub-new'])],
        }),
      },
    });
    await h.click('[data-action-id="topics.new"]');
    // oc's host did not answer the snapshot: its folders are asked for once, by agent alone.
    await h.click('.agent-card[data-agent="oc"]');
    await until('oc listed', () => launch(h)!.querySelector('.launch-wd .wd-picker')?.getAttribute('data-browsing') === '/srv');
    await h.click('.launch-wd button[data-wd-browse="/srv/sub-a"]');
    await until('sub-a listed', () => launch(h)!.querySelector('.launch-wd .wd-picker')?.getAttribute('data-browsing') === '/srv/sub-a');
    const listed = ['api/topics/workdirs?agent=oc&root=1', 'api/topics/workdirs?agent=oc&dir=%2Fsrv%2Fsub-a'];
    expect(wdCalls(h).map((c) => c.path).slice(-2)).toEqual(listed);
    const wdBefore = wdCalls(h).length;

    // Another new topic: the same agent and folders, nothing listed again.
    await h.click('[data-topic="a1b2c3d4"]');
    await h.click('[data-action-id="topics.new"]');
    await h.click('.agent-card[data-agent="oc"]');
    expect(launch(h)!.querySelector('.launch-wd .wd-picker')?.getAttribute('data-browsing')).toBe('/srv');
    await h.click('.launch-wd button[data-wd-browse="/srv/sub-a"]');
    expect(launch(h)!.querySelector('.launch-wd .wd-picker')?.getAttribute('data-browsing')).toBe('/srv/sub-a');
    expect(wdCalls(h)).toHaveLength(wdBefore);

    await h.click('.agent-card[data-agent="cc"]');
    await h.click('.launch button[data-launch-refresh]');
    await until('the refreshed list', () => launch(h)!.querySelectorAll('.agent-card').length === 4);
    expect(calls(h, 'api/launch?refresh=1')).toHaveLength(1);
    await until('the refreshed folders', () => launch(h)!.querySelectorAll('.launch-wd .wd-row').length === 2);
    expect(launch(h)!.querySelector<HTMLButtonElement>('button[data-launch-refresh]')!.disabled).toBe(false);
    // Every folder was forgotten: oc's is asked for again.
    await h.click('.agent-card[data-agent="oc"]');
    await until('oc listed again', () => wdCalls(h).length === wdBefore + 1);
  });

  it('draws a new topic at once after a reload, and asks for the snapshot only once it is an hour old', async () => {
    const first = await warm();
    const stored: Record<string, string> = {};
    for (let i = 0; i < first.window.localStorage.length; i++) {
      const k = first.window.localStorage.key(i)!;
      stored[k] = first.window.localStorage.getItem(k)!;
    }
    const h = await open({ url: 'http://localhost:8787/?t=b2c3d4e5', storage: stored });
    await h.emit(sync('b2c3d4e5', [message('w1', '<p>busy</p>')], ['b2c3d4e5']));
    await tick();
    expect(calls(h, 'api/launch')).toHaveLength(0);

    await h.click('[data-action-id="topics.new"]');
    expect(h.skeletons()).toBe(0);
    expect(launch(h)!.querySelectorAll('.agent-card')).toHaveLength(3);
    expect(launch(h)!.querySelector('.launch-wd .wd-picker')?.getAttribute('data-browsing')).toBe('/work');
    expect(wdCalls(h)).toHaveLength(0);

    const kept = JSON.parse(stored['launch_cache_v1']!) as { at: number };
    const old = await open({
      url: 'http://localhost:8787/?t=b2c3d4e5',
      storage: { ...stored, launch_cache_v1: JSON.stringify({ ...kept, at: kept.at - HOUR }) },
    });
    await old.emit(sync('b2c3d4e5', [message('w1', '<p>busy</p>')], ['b2c3d4e5']));
    await tick();
    expect(calls(old, 'api/launch')).toHaveLength(1);
  });

  it('tells the list a new topic offers when the gateway reloads', async () => {
    const h = await warm();
    await h.emit({ t: 'launch', agents: { current: 'oc', groups: [agents.groups[0]!] } });
    await h.click('[data-action-id="topics.new"]');
    expect(launch(h)!.querySelectorAll('.agent-card')).toHaveLength(2);
    expect(launch(h)!.querySelector('.launch-choice-agent')?.textContent).toBe('oc');
  });

  it('says why a new topic could not be opened, and gives the message back', async () => {
    const h = await warm({ status: { 'api/topics': 409 }, replies: { 'api/topics': { error: 'every topic is starred' } } });
    await h.click('[data-action-id="topics.new"]');
    await submit(h, 'try me');
    await until('the refusal', () => h.el('note').textContent !== '');
    expect(h.el('note').textContent).toBe('Could not open a new topic: every topic is starred');
    expect((h.el('input') as HTMLTextAreaElement).value).toBe('try me');
    expect(h.el('log').querySelectorAll('.m')).toHaveLength(0);
    expect(launch(h)).not.toBeNull();
    expect(calls(h, 'api/send')).toHaveLength(0);
  });

  it('waits for the new topic when a status switch needs its session, giving it the agent chosen meanwhile', async () => {
    const create = gate();
    const h = await warm({
      held: { 'api/topics': create.held },
      replies: {
        'api/topics': created('c3d4e5f6'),
        'api/topics/setup': { ok: true, agent: 'oc', cwd: '/srv' },
        'api/options?peek=1&agent=oc': { agent: 'oc', model: 'sonnet', options: [] },
        'api/topics/workdirs?agent=oc&root=1': wd('oc', '/srv'),
      },
    });
    await h.click('[data-action-id="topics.new"]');
    await h.click('.agent-card[data-agent="oc"]');
    await until('the strip', () => (h.el('composer-model').textContent ?? '').includes('sonnet'));
    expect(calls(h, 'api/topics/setup')).toHaveLength(0);

    await h.click('#composer-model .st-model');
    create.release();
    await until('the model list', () => h.calls.some((c) => c.path === 'api/models?t=c3d4e5f6'));
    expect(calls(h, 'api/topics').map((c) => c.body)).toEqual([{}]);
    expect(calls(h, 'api/topics/setup').map((c) => c.body)).toEqual([{ topic: 'c3d4e5f6', agent: 'oc' }]);
    expect(h.el('composer-model').textContent).toContain('sonnet');
  });

  it('opens a new topic with one agent as an empty page that takes a message', async () => {
    const h = await open({
      url: 'http://localhost:8787/?t=a1b2c3d4',
      replies: { 'api/launch': { roots: [], age: 0 }, 'api/topics': { topic: { id: 'c3d4e5f6', title: '', lastAt: Date.now() } } },
    });
    await h.emit(sync('a1b2c3d4', [message('w1', '<p>old</p>')], ['a1b2c3d4']));
    await tick();
    await h.click('[data-action-id="topics.new"]');
    expect(h.skeletons()).toBe(0);
    expect(launch(h)).toBeNull();
    expect(h.painted()).toBe(0);
    await submit(h, 'just go');
    await until('the message to go out', () => calls(h, 'api/send').length > 0);
    expect(calls(h, 'api/topics').map((c) => c.body)).toEqual([{}]);
  });

  it('keeps an unopened topic from taking over a sync meant for another', async () => {
    const h = await warm();
    await h.click('[data-action-id="topics.new"]');
    // The stream still on the topic left delivers it: not this editor's.
    await h.emit(sync('a1b2c3d4', [message('w1', '<p>old</p>')], ['a1b2c3d4', 'b2c3d4e5']));
    expect(h.painted()).toBe(0);
    expect(launch(h)).not.toBeNull();
    // The list it carries is everyone's, and is taken.
    expect(h.el('topics').querySelector('[data-topic="b2c3d4e5"]')).not.toBeNull();
  });
});
