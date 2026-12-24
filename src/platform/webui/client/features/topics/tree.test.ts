import { beforeEach, describe, expect, it } from 'vitest';
import { setLocale } from '../../i18n/index.js';
import {
  agentOf,
  agentTagHtml,
  buildTabForest,
  buildTopicFilterGroups,
  buildTopicForest,
  buildTopicRows,
  convMatch,
  countWaiting,
  createTreeWalker,
  idleTopics,
  listRank,
  needsGroup,
  needsYou,
  nextWaiting,
  PROPOSAL_FRESH_MS,
  rowBusy,
  rowRunning,
  runOwners,
  splitTitle,
  stateRank,
  subtreeOf,
  topicTree,
  turnsBelow,
  waitingTopics,
  withoutOver,
} from './tree.js';
import type { ListView, Topic } from './types.js';

function makeTopic(overrides: Partial<Topic> & { id: string }): Topic {
  return {
    title: 'Untitled',
    lastAt: 1000,
    ...overrides,
  };
}

const NOW = 1_700_000_000_000;

function viewOf(topics: Topic[], over: Partial<ListView> = {}): ListView {
  return { topics, activeTopicId: 'other', onScreen: [], now: NOW, ...over };
}

describe('topics/tree', () => {
  beforeEach(() => {
    setLocale('en');
  });

  it('splits leading [agent] tag and resolves agentOf with @host stripping', () => {
    expect(splitTitle('[cc] Fix parser')).toEqual({ tag: 'cc', rest: 'Fix parser' });
    expect(splitTitle('Plain title')).toEqual({ tag: '', rest: 'Plain title' });

    const bound = makeTopic({
      id: 't1',
      title: '[old] Subject',
      agent: { id: 'bot@box', harness: 'claude' },
      dir: { name: 'repo', path: '/repo', host: 'box' },
    });
    expect(agentOf(bound)).toEqual({ id: 'bot@box', label: 'bot', harness: 'claude' });
    expect(agentTagHtml(bound)).toContain('class="agent-tag h-claude"');
    expect(agentTagHtml(bound)).toContain('title="Agent: bot@box"');
    expect(agentTagHtml(bound)).toContain('>bot</span>');

    const differentHost = makeTopic({
      id: 't2',
      agent: { id: 'bot@box', harness: 'claude' },
      dir: { name: 'repo', path: '/repo', host: 'other' },
    });
    expect(agentOf(differentHost)?.label).toBe('bot@box');

    const fallback = makeTopic({ id: 't3', title: '[codex] Fallback' });
    expect(agentOf(fallback)).toEqual({ id: 'codex', label: 'codex', harness: '' });
  });

  it('identifies scheduled run owners across nested sub-agents', () => {
    const topics: Topic[] = [
      makeTopic({ id: 'run1', scheduled: true }),
      makeTopic({ id: 'sub1', parent: 'run1' }),
      makeTopic({ id: 'sub2', parent: 'sub1' }),
      makeTopic({ id: 'normal' }),
    ];
    expect(runOwners(topics)).toEqual({ run1: 'run1', sub1: 'run1', sub2: 'run1' });
  });

  it('builds topicTree with kids, forks beside source, and default folding', () => {
    const root = makeTopic({ id: 'r1', title: 'Root' });
    const child = makeTopic({ id: 'c1', title: 'Child', parent: 'r1', asking: true });
    const fork = makeTopic({ id: 'f1', title: 'Fork', forkOf: 'r1' });
    const tree = topicTree([root, child, fork]);

    expect(tree.roots.map((t) => t.id)).toEqual(['r1']);
    expect(tree.kids['r1']?.map((t) => t.id)).toEqual(['c1']);
    expect(tree.forks['r1']?.map((t) => t.id)).toEqual(['f1']);

    // Folded by default: child hidden with under='asking', fork still drawn at depth 0
    const wFolded = createTreeWalker(tree, 'other', {});
    wFolded.walk(root, 0);
    expect(wFolded.rows.map((r) => [r.t.id, r.depth, r.shut, r.under])).toEqual([
      ['r1', 0, true, 'asking'],
      ['f1', 0, false, ''],
    ]);

    // Active child forces ancestor open
    const wActive = createTreeWalker(tree, 'c1', {});
    wActive.walk(root, 0);
    expect(wActive.rows.map((r) => [r.t.id, r.depth, r.shut])).toEqual([
      ['r1', 0, false],
      ['c1', 1, false],
      ['f1', 0, false],
    ]);
  });

  it('recovers parent loops via walker.rest without dropping topics', () => {
    const a = makeTopic({ id: 'a', parent: 'b' });
    const b = makeTopic({ id: 'b', parent: 'a' });
    const tree = topicTree([a, b]);
    expect(tree.roots).toEqual([]);
    const w = createTreeWalker(tree, 'other', { a: false });
    w.rest();
    expect(w.rows.map((r) => r.t.id)).toEqual(['a', 'b']);
  });

  it('ranks needs-you, untitled, running, live, idle, and starred properly', () => {
    const tNeeds = makeTopic({ id: 'n', title: 'Needs', stage: 'answer', lastAt: 100 });
    const tUntitled = makeTopic({ id: 'u', title: '', lastAt: 200 });
    const tRun = makeTopic({ id: 'r', title: 'Run', running: true, lastAt: 300 });
    const tLive = makeTopic({ id: 'l', title: 'Live', live: true, lastAt: 400 });
    const tStar = makeTopic({ id: 's', title: 'Star', live: true, starred: true, lastAt: 350 });
    const tNone = makeTopic({ id: 'x', title: 'None', lastAt: 500 });
    const all = [tNeeds, tUntitled, tRun, tLive, tStar, tNone];

    const view = viewOf(all);
    expect(needsYou(tNeeds, view)).toBe(true);
    expect(stateRank(tNeeds, view)).toBe(0);
    expect(listRank(tUntitled, view)).toBe(1);
    expect(listRank(tRun, view)).toBe(2);

    const painted = buildTopicRows(buildTopicForest(view), view, {}, null);
    expect(painted.rows.map((r) => r.t.id)).toEqual(['n', 'u', 'r', 's', 'l', 'x']);
    expect(painted.dividers[1]).toBe(true);
    expect(painted.stars).toBe(1);
  });

  describe('what needs the person', () => {
    const ask = makeTopic({ id: 'ask', title: 'Ask', stage: 'answer', asking: true, lastAt: NOW - 50 });
    const plan = makeTopic({ id: 'plan', title: 'Plan', stage: 'decide', decide: ['Go'], lastAt: NOW - 10 });
    const broke = makeTopic({ id: 'broke', title: 'Broke', stage: 'failed', lastAt: NOW - 5 });
    const done = makeTopic({ id: 'done', title: 'Done', stage: 'review', live: true, lastAt: NOW - 1 });
    const ids = (view: ListView, olderOpen = false): string[] =>
      buildTopicRows(buildTopicForest(view), view, {}, null, olderOpen).rows.map((r) => r.t.id);

    it('is drawn as decisions, then failures, then results, and only the first two are counted', () => {
      const view = viewOf([done, broke, plan, ask]);
      expect(view.topics.map((t) => needsGroup(t, view))).toEqual(['review', 'failed', 'decide', 'decide']);
      expect(ids(view)).toEqual(['ask', 'plan', 'broke', 'done']);
      expect(countWaiting(view.topics, view)).toBe(3);
    });

    it('keeps a question and a proposal while they are read; a result or a failure on screen is read', () => {
      const all = [ask, plan, broke, done];
      const front = (id: string): ListView => viewOf(all, { activeTopicId: id, onScreen: [id] });
      expect(needsGroup(ask, front('ask'))).toBe('decide');
      expect(needsGroup(plan, front('plan'))).toBe('decide');
      expect(needsGroup(broke, front('broke'))).toBeNull();
      expect(needsGroup(done, front('done'))).toBeNull();
      // The topic last in front, behind a file or a settings tab: nobody is reading it.
      const covered = (id: string): ListView => viewOf(all, { activeTopicId: id });
      expect(needsGroup(broke, covered('broke'))).toBe('failed');
      expect(needsGroup(done, covered('done'))).toBe('review');
    });

    it('leaves a result with sub-agents still running under it to Running', () => {
      const kid = makeTopic({ id: 'kid', title: 'Kid', parent: 'done', running: true });
      const view = viewOf([done, kid]);
      expect(needsGroup(done, view)).toBeNull();
      expect(stateRank(done, view)).toBe(1);
    });

    it("never lists a sub-agent's proposal, whatever stage its row says", () => {
      const kid = makeTopic({ id: 'kid', title: 'Kid', parent: 'plan', stage: 'decide' });
      expect(needsGroup(kid, viewOf([plan, kid]))).toBeNull();
    });

    it('folds proposals untouched for three days at the end of their section and counts them nowhere', () => {
      const old = makeTopic({ id: 'old', title: 'Old', stage: 'decide', lastAt: NOW - PROPOSAL_FRESH_MS - 1 });
      const edge = makeTopic({ id: 'edge', title: 'Edge', stage: 'decide', lastAt: NOW - PROPOSAL_FRESH_MS });
      const all = [old, edge, plan, broke];
      const view = viewOf(all);
      const shut = buildTopicRows(buildTopicForest(view), view, {}, null);
      expect(shut.rows.map((r) => r.t.id)).toEqual(['plan', 'edge', 'broke']);
      expect(shut.older).toEqual({ count: 1, at: 2, open: false });
      expect(ids(view, true)).toEqual(['plan', 'edge', 'old', 'broke']);
      expect(countWaiting(all, view)).toBe(3);
      expect(waitingTopics(view).map((t) => t.id)).toEqual(['plan', 'edge', 'broke']);
      // The one the person is in is not folded away from them.
      expect(ids(viewOf(all, { activeTopicId: 'old' }))).toContain('old');
    });

    it('goes to the next one in order, a scheduled run proposing something included, and wraps round', () => {
      const run = makeTopic({ id: 'run', title: 'Run', stage: 'decide', scheduled: true, lastAt: NOW - 20 });
      const runBroke = makeTopic({ id: 'rb', title: 'Run', stage: 'failed', scheduled: true, lastAt: NOW });
      const view = viewOf([done, broke, run, runBroke, plan, ask]);
      expect(waitingTopics(view).map((t) => t.id)).toEqual(['ask', 'plan', 'run', 'broke']);
      expect(nextWaiting(view, 'ask')?.id).toBe('plan');
      expect(nextWaiting(view, 'broke')?.id).toBe('ask');
      expect(nextWaiting(view, 'done')?.id).toBe('ask');
      expect(nextWaiting(viewOf([plan, done]), 'plan')).toBeNull();
    });

    it('draws a fork of a topic that needs the person in the section of its own state', () => {
      const fork = makeTopic({ id: 'fork', title: 'Fork', forkOf: 'plan' });
      const view = viewOf([plan, fork, broke]);
      expect(ids(view)).toEqual(['plan', 'broke', 'fork']);
    });
  });

  it('splits topics vs starred tabs and builds filter groups and matches', () => {
    const activeStar = makeTopic({ id: 'as', title: '[cc] Active Star', live: true, starred: true });
    const coldStar = makeTopic({ id: 'cs', title: '[cc] Cold Star', starred: true });
    const plain = makeTopic({ id: 'p', title: '[codex] Plain', dir: { name: 'app', path: '/app', host: 'dev' } });
    const all = [activeStar, coldStar, plain];

    const full = buildTopicForest(viewOf(all));
    const topicsTab = buildTabForest(full, 'topics');
    const starredTab = buildTabForest(full, 'starred');

    // Cold starred (rank >= 3) lives only in Starred tab; active starred stays in both
    expect(topicsTab.convOrder).toEqual(['as', 'p']);
    expect(starredTab.convOrder).toEqual(['as', 'cs']);

    const fg = buildTopicFilterGroups(topicsTab, 'topics');
    expect(fg.groups.map((g) => g.id)).toEqual(['state', 'starred', 'agent', 'host']);
    expect(fg.groups.every((g) => !g.pinned)).toBe(true);
    expect(buildTopicFilterGroups(starredTab, 'starred').groups.map((g) => g.id)).toEqual([
      'state',
      'agent',
      'host',
    ]);

    expect(convMatch(topicsTab.convs['p']!, ['plain', 'dev'], { host: ['dev'] })).toBe(true);
    expect(convMatch(topicsTab.convs['p']!, ['plain'], { agent: ['cc'] })).toBe(false);
  });

  it('computes rowRunning, subtreeOf, and idleTopics excluding busy dispatchers', () => {
    const disp = makeTopic({ id: 'd', live: true, starred: true });
    const kid = makeTopic({ id: 'k', parent: 'd', live: true, running: true });
    const idleStar = makeTopic({ id: 'is', live: true, starred: true });
    const idlePlain = makeTopic({ id: 'ip', live: true });
    const all = [disp, kid, idlePlain, idleStar];

    expect(rowRunning(disp, all)).toBe(true);
    expect(subtreeOf('d', all).map((t) => t.id)).toEqual(['d', 'k']);
    expect(idleTopics(all).map((t) => t.id)).toEqual(['is', 'ip']);
  });

  it('shows a parent as running while its sub-agent waits on background work, with nothing for Stop', () => {
    const parent = makeTopic({ id: 'p', live: true });
    const kid = makeTopic({ id: 'k', parent: 'p', stage: 'monitoring', bg: 1 });
    const all = [parent, kid];

    expect(rowRunning(parent, all)).toBe(true);
    expect(rowBusy(parent, all)).toBe(true);
    expect(turnsBelow('p', all)).toBe(false);
    expect(idleTopics(all)).toEqual([]);
  });

  it('keeps an iteration’s topic among the running ones from one agent to the next, and not while it waits for a time', () => {
    const going = (row: Record<string, unknown>): Topic =>
      makeTopic({ id: 'i', live: true, iterate: { id: 'abc123', role: 'main', row: { status: 'running', phase: 'merge', ...row } } as unknown as Topic['iterate'] });
    const running = (t: Topic): boolean => rowRunning(t, [t]) && rowBusy(t, [t]) && idleTopics([t]).length === 0;
    expect(running(going({}))).toBe(true);
    expect(running(going({ phase: 'check', wait: { why: 'turn', role: 'reviewer' } }))).toBe(true);
    expect(running(going({ phase: 'choose', wait: { why: 'quota', role: 'main', until: 5 } }))).toBe(false);
    expect(running(going({ phase: 'rest' }))).toBe(false);
    expect(running(going({ status: 'paused' }))).toBe(false);
  });

  it('keeps the topic of the job under way running with it, and no other', () => {
    const row = { status: 'running', phase: 'merge', item: { n: 9 } };
    const of = (id: string, iterate: object): Topic => makeTopic({ id, live: true, ...(id === 'i' ? {} : { parent: 'i' }), iterate: { id: 'abc123', ...iterate } as unknown as Topic['iterate'] });
    const topics = [of('i', { role: 'main', row }), of('w9', { role: 'worker', job: 9 }), of('c9', { role: 'reviewer', job: 9 }), of('w8', { role: 'worker', job: 8, state: 'waiting' }), of('old', { role: 'worker' })];
    expect(topics.filter((t) => rowRunning(t, topics)).map((t) => t.id)).toEqual(['i', 'w9']);
  });

  it('leaves out the topics of jobs that are over, and hangs an open one from the nearest that is left', () => {
    const of = (id: string, parent: string | undefined, state?: string): Topic =>
      makeTopic({ id, ...(parent ? { parent } : {}), iterate: { id: 'abc123', role: parent ? 'worker' : 'main', ...(state ? { state } : {}) } as unknown as Topic['iterate'] });
    const list = [of('i', undefined), of('w7', 'i', 'over'), of('c7', 'w7', 'over'), of('w8', 'i', 'waiting'), of('c8', 'w8', 'waiting')];
    const shown = (...open: string[]): string[] => withoutOver(list, (id) => open.includes(id)).map((t) => `${t.id}<${t.parent ?? ''}`);
    expect(shown()).toEqual(['i<', 'w8<i', 'c8<w8']);
    expect(shown('c7')).toEqual(['i<', 'c7<i', 'w8<i', 'c8<w8']);
    expect(shown('w7')).toEqual(['i<', 'w7<i', 'w8<i', 'c8<w8']);
    // The person's star holds on to one, and counts it on the row above.
    const starred = withoutOver(list.map((t) => (t.id === 'c7' ? { ...t, starred: true } : t)), () => false);
    expect(starred.map((t) => `${t.id}<${t.parent ?? ''}`)).toEqual(['i<', 'c7<i', 'w8<i', 'c8<w8']);
    const kept = list.filter((t) => t.iterate?.state !== 'over');
    expect(withoutOver(kept, () => false)).toBe(kept);
  });

  it('lists an iteration’s answer to the person while its other agents work on', () => {
    const main = makeTopic({ id: 'i', live: true, stage: 'review', iterate: { id: 'abc123', role: 'main', row: { status: 'running', phase: 'work' } } as unknown as Topic['iterate'] });
    const worker = makeTopic({ id: 'w', parent: 'i', live: true, running: true, iterate: { id: 'abc123', role: 'worker' } });
    const topics = [main, worker];
    const view = { topics, activeTopicId: '', onScreen: [], now: 1 };
    expect(needsGroup(main, view)).toBe('review');
    expect(needsGroup(main, { ...view, onScreen: ['i'] })).toBeNull();
    expect(needsGroup({ ...main, iterate: undefined }, view)).toBeNull();
  });
});
