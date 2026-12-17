import { describe, it, expect } from 'vitest';
import { tick, until, sync, message, open, type Harness } from './page.dom.test-helpers.js';

/**
 * A new topic's launcher, drawn from what the page already has: the agent list and the folders it
 * was sent, kept between topics and across a reload, and asked for again only when the person
 * taps the launcher's refresh. Before, every + waited for `api/topics` behind placeholder blocks
 * and every launcher listed its folders again.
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
  /** A page that has seen one empty topic's launcher, which is what fills the cache. */
  const warm = async (extra: Parameters<typeof open>[0] = {}) => {
    const h = await open({
      url: 'http://localhost:8787/?t=a1b2c3d4',
      ...extra,
      replies: { 'api/topics/workdirs?t=a1b2c3d4&agent=cc': wd('cc', '/work'), ...extra.replies },
    });
    await h.emit(sync('a1b2c3d4', [], ['a1b2c3d4'], { agents }));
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

  it('opens a new topic at once from what it has, and hands over what was chosen and typed once it exists', async () => {
    const create = gate();
    const h = await warm({ held: { 'api/topics': create.held }, replies: { 'api/topics': created('c3d4e5f6'), 'api/topics/setup': { ok: true, agent: 'cc', cwd: '/work/sub-a' } } });
    const wdBefore = wdCalls(h).length;

    await h.click('[data-action-id="topics.new"]');
    // Drawn before api/topics has answered: no placeholders, the agents and the folders already there.
    expect(calls(h, 'api/topics')).toHaveLength(1);
    expect(h.skeletons()).toBe(0);
    expect(launch(h)!.querySelectorAll('.agent-card')).toHaveLength(3);
    expect(launch(h)!.querySelector('.launch-wd .wd-picker')?.getAttribute('data-browsing')).toBe('/work');
    expect(wdCalls(h)).toHaveLength(wdBefore);
    // Not the topic that was left: its stream is closed and nothing of it is on screen.
    expect(h.streams.filter((s) => !s.closed)).toHaveLength(0);

    // Chosen and sent while the topic is still being opened: held, not aimed at the topic left.
    await h.click('.launch-wd .wd-choose[data-wd-pick="/work/sub-a"]');
    expect(launch(h)!.querySelector('.launch-wd .wd-selected .wd-path')?.textContent).toBe('/work/sub-a');
    await submit(h, 'hello there');
    expect(calls(h, 'api/topics/setup')).toHaveLength(0);
    expect(calls(h, 'api/send')).toHaveLength(0);

    create.release();
    await until('the held message to go out', () => calls(h, 'api/send').length > 0);
    expect(calls(h, 'api/topics/setup').map((c) => c.body)).toEqual([{ topic: 'c3d4e5f6', agent: 'cc', cwd: '/work/sub-a' }]);
    expect(calls(h, 'api/send').map((c) => [c.body.topic, c.body.text])).toEqual([['c3d4e5f6', 'hello there']]);
    // The setup went before the message, so the message reaches the folder that was picked.
    expect(h.calls.findIndex((c) => c.path === 'api/topics/setup')).toBeLessThan(h.calls.findIndex((c) => c.path === 'api/send'));
    expect(h.window.location.search).toContain('t=c3d4e5f6');
    expect(h.live().url).toContain('t=c3d4e5f6');
  });

  it('carries a draft typed into the opening topic over to it, and leaves the topic left its own', async () => {
    const create = gate();
    const h = await warm({ held: { 'api/topics': create.held }, replies: { 'api/topics': created('c3d4e5f6') } });
    const input = h.el('input') as HTMLTextAreaElement;
    input.value = 'for the old topic';
    input.dispatchEvent(new h.window.Event('input', { bubbles: true }));

    await h.click('[data-action-id="topics.new"]');
    expect(input.value).toBe('');
    input.value = 'for the new one';
    input.dispatchEvent(new h.window.Event('input', { bubbles: true }));
    create.release();
    await until('the switch', () => h.window.location.search.includes('t=c3d4e5f6'));
    expect(input.value).toBe('for the new one');

    await h.click('[data-topic="a1b2c3d4"]');
    expect(input.value).toBe('for the old topic');
  });

  it('asks for neither the agents nor the folders again on the next +, until the refresh is tapped', async () => {
    const h = await warm({
      replies: {
        'api/topics': created('c3d4e5f6'),
        'api/topics/setup': { ok: true, agent: 'oc', cwd: '/srv' },
        'api/topics/workdirs?t=a1b2c3d4&agent=oc&root=1': wd('oc', '/srv'),
        'api/topics/agents': {
          agents: { current: 'cc', groups: [...agents.groups, { name: 'laptop', agents: [{ id: 'cc@laptop', harness: 'claude', kind: 'Claude Code' }] }] },
        },
        'api/topics/workdirs?t=c3d4e5f6&agent=oc&dir=%2Fsrv&refresh=1': wd('oc', '/srv', ['sub-a', 'sub-new']),
      },
    });
    // Each agent's folders are listed once, the first time it is picked.
    await h.click('.agent-card[data-agent="oc"]');
    await until('oc listed', () => launch(h)!.querySelector('.launch-wd .wd-picker')?.getAttribute('data-browsing') === '/srv');
    const listed = ['api/topics/workdirs?t=a1b2c3d4&agent=cc', 'api/topics/workdirs?t=a1b2c3d4&agent=oc&root=1'];
    expect(wdCalls(h).map((c) => c.path)).toEqual(listed);

    await h.click('[data-action-id="topics.new"]');
    await until('the new topic', () => h.window.location.search.includes('t=c3d4e5f6'));
    await h.emit(sync('c3d4e5f6', [], ['c3d4e5f6', 'a1b2c3d4'], { agents }));
    await tick();
    // Picking an agent already listed, and going back to the other empty topic, list nothing again.
    await h.click('.agent-card[data-agent="oc"]');
    await tick();
    expect(launch(h)!.querySelector('.launch-wd .wd-picker')?.getAttribute('data-browsing')).toBe('/srv');
    await h.click('[data-topic="a1b2c3d4"]');
    await h.emit(sync('a1b2c3d4', [], ['c3d4e5f6', 'a1b2c3d4'], { agents: { ...agents, current: 'oc', agentChosen: true } }));
    await tick();
    expect(launch(h)!.querySelector('.launch-wd .wd-picker')?.getAttribute('data-browsing')).toBe('/srv');
    expect(wdCalls(h).map((c) => c.path)).toEqual(listed);
    expect(calls(h, 'api/topics/agents')).toHaveLength(0);
    await h.click('[data-topic="c3d4e5f6"]');
    await h.emit(sync('c3d4e5f6', [], ['c3d4e5f6', 'a1b2c3d4'], { agents: { ...agents, current: 'oc', agentChosen: true } }));
    await tick();

    await h.click('.launch button[data-launch-refresh]');
    await until('the refreshed list', () => launch(h)!.querySelectorAll('.agent-card').length === 4);
    expect(calls(h, 'api/topics/agents')).toHaveLength(1);
    await until('the refreshed folders', () => launch(h)!.querySelectorAll('.launch-wd .wd-row').length === 2);
    expect(launch(h)!.querySelector<HTMLButtonElement>('button[data-launch-refresh]')!.disabled).toBe(false);
  });

  it('draws a new topic at once after a reload, from what the last visit kept', async () => {
    const first = await warm();
    const stored: Record<string, string> = {};
    for (let i = 0; i < first.window.localStorage.length; i++) {
      const k = first.window.localStorage.key(i)!;
      stored[k] = first.window.localStorage.getItem(k)!;
    }
    const create = gate();
    const h = await open({
      url: 'http://localhost:8787/?t=b2c3d4e5',
      storage: stored,
      held: { 'api/topics': create.held },
      replies: { 'api/topics': created('c3d4e5f6') },
    });
    await h.emit(sync('b2c3d4e5', [message('w1', '<p>busy</p>')], ['b2c3d4e5']));

    await h.click('[data-action-id="topics.new"]');
    expect(h.skeletons()).toBe(0);
    expect(launch(h)!.querySelectorAll('.agent-card')).toHaveLength(3);
    expect(launch(h)!.querySelector('.launch-wd .wd-picker')?.getAttribute('data-browsing')).toBe('/work');
    expect(wdCalls(h)).toHaveLength(0);
    create.release();
  });

  it('goes back to the topic it left when the new one is refused, saying why', async () => {
    const h = await warm({ status: { 'api/topics': 409 }, replies: { 'api/topics': { error: 'every topic is starred' } } });
    await h.emit(sync('a1b2c3d4', [message('w1', '<p>kept</p>')], ['a1b2c3d4']));

    await h.click('[data-action-id="topics.new"]');
    await until('the way back', () => h.streams.some((s) => !s.closed && s.url.includes('t=a1b2c3d4')));
    expect(h.el('note').textContent).toBe('every topic is starred');
    expect(h.window.location.search).toContain('t=a1b2c3d4');
    await h.emit(sync('a1b2c3d4', [message('w1', '<p>kept</p>')], ['a1b2c3d4']));
    expect(h.painted()).toBe(1);
  });

  it('keeps an unopened topic from taking over a sync meant for another', async () => {
    const create = gate();
    const h = await warm({ held: { 'api/topics': create.held }, replies: { 'api/topics': created('c3d4e5f6') } });
    await h.click('[data-action-id="topics.new"]');
    // A stream left open elsewhere (another pane) delivers the topic that was left: not this editor's.
    const stray = h.streams.at(-1)!;
    stray.onmessage?.({ data: JSON.stringify(sync('a1b2c3d4', [message('w1', '<p>old</p>')], ['a1b2c3d4'])) });
    await tick();
    expect(h.painted()).toBe(0);
    expect(launch(h)).not.toBeNull();
    create.release();
  });
});
