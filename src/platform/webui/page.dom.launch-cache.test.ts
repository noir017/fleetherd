import { describe, it, expect } from 'vitest';
import { tick, until, sync, message, open, type Harness } from './page.dom.test-helpers.js';

const HOUR = 60 * 60_000;

/**
 * A new topic, drawn from what the page already has and opened on the server only when it is used:
 * + asks nothing — the launcher comes from the gateway's launch snapshot (`api/launch`), kept across
 * a reload and asked for again when an hour old or when the refresh is tapped — and the topic is
 * opened with what was chosen there on its first send. Only a folder never listed is asked for.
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

  it('opens a new topic without asking the server, and opens it with what was chosen on the first send', async () => {
    const create = gate();
    const h = await warm({ held: { 'api/topics': create.held }, replies: { 'api/topics': created('c3d4e5f6') } });
    const before = h.calls.length;
    const rows = h.el('topics').querySelectorAll('[data-topic]').length;

    await h.click('[data-action-id="topics.new"]');
    // Drawn from the snapshot: nothing asked, no placeholders, no row in the list until it is used.
    expect(h.calls.slice(before).map((c) => c.path)).toEqual([]);
    expect(h.skeletons()).toBe(0);
    expect(launch(h)!.querySelectorAll('.agent-card')).toHaveLength(3);
    expect(launch(h)!.querySelector('.launch-wd .wd-picker')?.getAttribute('data-browsing')).toBe('/work');
    expect(h.el('topics').querySelectorAll('[data-topic]')).toHaveLength(rows);
    expect(h.el('topics').querySelector('[data-topic].on')).toBeNull();
    // The stream stays where it was, so the topic list goes on updating.
    expect(h.live().url).toContain('t=a1b2c3d4');

    // Chosen with nothing asked but the status line's look at the agent picked; the message shows at
    // once while the topic is opened with it.
    await h.click('.launch-wd .wd-choose[data-wd-pick="/work/sub-a"]');
    expect(launch(h)!.querySelector('.launch-wd .wd-selected .wd-path')?.textContent).toBe('/work/sub-a');
    expect(h.calls.slice(before).map((c) => c.path)).toEqual(['api/options?peek=1&agent=cc']);
    await submit(h, 'hello there');
    expect(calls(h, 'api/topics').map((c) => c.body)).toEqual([{ agent: 'cc', cwd: '/work/sub-a' }]);
    expect(calls(h, 'api/send')).toHaveLength(0);
    expect((h.el('input') as HTMLTextAreaElement).value).toBe('');
    expect(h.el('log').textContent).toContain('hello there');

    create.release();
    await until('the message to go out', () => calls(h, 'api/send').length > 0);
    expect(calls(h, 'api/send').map((c) => [c.body.topic, c.body.text])).toEqual([['c3d4e5f6', 'hello there']]);
    // The agent and folder went with the topic itself: no setup after it.
    expect(calls(h, 'api/topics/setup')).toHaveLength(0);
    expect(h.window.location.search).toContain('t=c3d4e5f6');
    expect(h.live().url).toContain('t=c3d4e5f6');
    expect(h.el('log').querySelectorAll('.m')).toHaveLength(1);
  });

  it('keeps what was typed in a new topic when the person goes elsewhere, and the topic left its own', async () => {
    const h = await warm();
    const input = h.el('input') as HTMLTextAreaElement;
    input.value = 'for the old topic';
    input.dispatchEvent(new h.window.Event('input', { bubbles: true }));

    await h.click('[data-action-id="topics.new"]');
    expect(input.value).toBe('');
    input.value = 'for the new one';
    input.dispatchEvent(new h.window.Event('input', { bubbles: true }));
    await h.click('[data-topic="a1b2c3d4"]');
    expect(input.value).toBe('for the old topic');

    await h.click('[data-action-id="topics.new"]');
    expect(input.value).toBe('for the new one');
    expect(calls(h, 'api/topics')).toHaveLength(0);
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
    expect(calls(h, 'api/topics')).toHaveLength(0);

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
    expect(calls(h, 'api/topics')).toHaveLength(0);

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

  it('opens a new topic first when a status switch needs its session', async () => {
    const h = await warm({
      replies: {
        'api/topics': created('c3d4e5f6'),
        'api/options?peek=1&agent=oc': { agent: 'oc', model: 'sonnet', options: [] },
        'api/topics/workdirs?agent=oc&root=1': wd('oc', '/srv'),
      },
    });
    await h.click('[data-action-id="topics.new"]');
    await h.click('.agent-card[data-agent="oc"]');
    await until('the strip', () => (h.el('status').textContent ?? '').includes('sonnet'));
    expect(calls(h, 'api/topics')).toHaveLength(0);

    await h.click('#status .st-model');
    await until('the model list', () => h.calls.some((c) => c.path === 'api/models?t=c3d4e5f6'));
    expect(calls(h, 'api/topics').map((c) => c.body)).toEqual([{ agent: 'oc' }]);
    expect(h.el('status').textContent).toContain('sonnet');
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
