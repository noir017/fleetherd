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
  listSection,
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
  toMarkRead,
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

    it('goes to the next one in order, a scheduled run included, and wraps round', () => {
      const run = makeTopic({ id: 'run', title: 'Run', stage: 'decide', scheduled: true, lastAt: NOW - 20 });
      const runBroke = makeTopic({ id: 'rb', title: 'Run', stage: 'failed', scheduled: true, lastAt: NOW });
      const view = viewOf([done, broke, run, runBroke, plan, ask]);
      expect(waitingTopics(view).map((t) => t.id)).toEqual(['ask', 'plan', 'run', 'rb', 'broke']);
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

  describe('a scheduled run that needs the person', () => {
    const cc = { id: 'cc', harness: 'claude' };
    const plan = makeTopic({ id: 'plan', title: 'Plan', stage: 'decide', lastAt: NOW - 10 });
    const broke = makeTopic({ id: 'broke', title: 'Broke', stage: 'failed', lastAt: NOW - 20 });
    const idle = makeTopic({ id: 'idle', title: 'Idle', lastAt: NOW - 30 });
    const run = (id: string, over: Partial<Topic>): Topic =>
      makeTopic({ id, title: `[cc] ⏰ ${id} · 2026-12-09 08:00`, scheduled: true, agent: cc, lastAt: NOW - 15, ...over });
    const asks = run('r-ask', { stage: 'answer', asking: true });
    const proposes = run('r-plan', { stage: 'decide' });
    const failed = run('r-failed', { stage: 'failed' });
    const done = run('r-done', { stage: 'review' });
    const busy = run('r-busy', { stage: 'working', running: true, live: true });
    const kidAsks = makeTopic({ id: 'k-ask', title: 'Check the backups', parent: 'r-done', stage: 'answer', asking: true, lastAt: NOW - 40 });
    const kidFailed = makeTopic({ id: 'k-failed', title: 'Kid', parent: 'r-failed', stage: 'failed' });
    const all = [idle, done, busy, failed, proposes, asks, kidAsks, kidFailed, broke, plan];
    const painted = (view: ListView, folded = {}): string[] =>
      buildTopicRows(buildTopicForest(view), view, folded, null).rows.map((r) => `${'>'.repeat(r.depth)}${r.t.id}`);

    it('stands among the decisions and the failures, a question of its sub-agent too, and nothing else of it is listed', () => {
      const view = viewOf(all);
      expect(painted(view)).toEqual(['r-ask', 'k-ask', 'plan', 'r-plan', 'r-failed', 'broke', 'idle']);
      expect(countWaiting(buildTopicForest(view).visible, view)).toBe(6);
      // Its sub-agents hang from it as any topic's do.
      expect(painted(view, { 'r-failed': false })).toEqual(['r-ask', 'k-ask', 'plan', 'r-plan', 'r-failed', '>k-failed', 'broke', 'idle']);
    });

    it('leaves the list once it was answered or read, and goes back to its own', () => {
      const settled = [idle, done, busy, run('r-ask', { stage: 'working', running: true }), run('r-failed', { stage: 'idle' })];
      expect(painted(viewOf(settled))).toEqual(['idle']);
      expect(painted(viewOf([idle, failed], { activeTopicId: 'r-failed', onScreen: ['r-failed'] }))).toEqual(['idle']);
      expect(painted(viewOf([idle, asks], { activeTopicId: 'r-ask', onScreen: ['r-ask'] }))).toEqual(['r-ask', 'idle']);
    });

    it('folds its proposal with the older ones after three days', () => {
      const view = viewOf([plan, run('r-old', { stage: 'decide', lastAt: NOW - PROPOSAL_FRESH_MS - 1 })]);
      const rows = buildTopicRows(buildTopicForest(view), view, {}, null);
      expect(rows.rows.map((r) => r.t.id)).toEqual(['plan']);
      expect(rows.older).toEqual({ count: 1, at: 1, open: false });
    });

    it('is found by a search and by its agent', () => {
      const view = viewOf(all);
      const forest = buildTabForest(buildTopicForest(view), 'topics');
      const found = (q: string, sel: Record<string, string[]>): string[] =>
        buildTopicRows(forest, view, {}, { q, sel, sort: '', dir: '', open: false }).rows.map((r) => r.t.id);
      expect(found('r-failed', {})).toEqual(['r-failed']);
      expect(found('', { agent: ['cc'] })).toEqual(['r-ask', 'r-plan', 'r-failed']);
      expect(found('', { state: ['idle', 'none'] })).toEqual(['idle']);
      const agents = buildTopicFilterGroups(forest, 'topics').groups.find((g) => g.id === 'agent');
      expect(agents?.options).toMatchObject([{ value: 'cc', count: 3 }]);
    });

    it('stands in the list once for all the failures of its task, and is counted, passed through and marked read as listed', () => {
      const of = (id: string, task: string | undefined, over: Partial<Topic> = {}): Topic => run(id, { stage: 'failed', ...(task ? { task } : {}), ...over });
      const earlier = of('r-1', 'a1b2c3', { laterFailed: true, lastAt: NOW - 90 });
      const last = of('r-2', 'a1b2c3', { lastAt: NOW - 50 });
      const kid = makeTopic({ id: 'k-1', title: 'Kid', parent: 'r-1', stage: 'answer', asking: true });
      const asksToo = run('r-3', { task: 'a1b2c3', stage: 'answer', asking: true, lastAt: NOW - 60 });
      const view = viewOf([idle, earlier, last, of('r-4', undefined, { lastAt: NOW - 70 }), of('r-5', undefined, { lastAt: NOW - 80 }), asksToo, kid]);
      expect(painted(view)).toEqual(['r-3', 'k-1', 'r-2', 'r-4', 'r-5', 'idle']);
      expect(countWaiting(view.topics, view)).toBe(5);
      expect(waitingTopics(view).map((t) => t.id)).toEqual(['r-3', 'k-1', 'r-2', 'r-4', 'r-5']);
      expect(toMarkRead(buildTopicForest(view), view).map((t) => t.id)).toEqual(['idle', 'r-2', 'r-4', 'r-5']);
      // Read, or gone on with: the earlier one does not take its place. The Sessions list still says it failed.
      for (const over of [{ stage: 'idle' }, { stage: 'working', running: true }] as const) {
        const after = viewOf([idle, earlier, { ...last, ...over }]);
        expect(painted(after)).toEqual(['idle']);
        expect(countWaiting(after.topics, after)).toBe(0);
        expect(needsGroup(earlier, after)).toBe('failed');
      }
    });

    it('is taken by "Mark all read" only for a failure', () => {
      const view = viewOf(all);
      expect(toMarkRead(buildTopicForest(view), view).map((t) => t.id)).toEqual(['idle', 'r-failed', 'broke', 'plan']);
    });
  });

  describe('what has a page of its own', () => {
    const iterate = (id: string, over: Partial<Topic> = {}): Topic =>
      makeTopic({ id, title: id, iterate: { id, role: 'main', row: { status: 'running', phase: 'rest', asks: [] } } as unknown as Topic['iterate'], ...over });
    const managed = (id: string, over: Partial<Topic> = {}, more: Partial<NonNullable<Topic['managed']>> = {}): Topic =>
      makeTopic({
        id,
        title: id,
        managed: { pluginId: 'iteration', key: `iter:${id}:main`, role: 'primary', group: `iteration:${id}`, groupRoot: true, section: 'iterate', pluginActive: true, ...more } as Topic['managed'],
        ...over,
      });
    const star = (id: string, over: Partial<Topic> = {}): Topic => makeTopic({ id, title: id, starred: true, ...over });
    const plain = makeTopic({ id: 'plain', title: 'Plain' });
    const live = { live: true };
    const ids = (topics: Topic[], over: Partial<ListView> = {}, tab = 'topics', filter: Parameters<typeof buildTopicRows>[3] = null): string[] => {
      const view = viewOf(topics, over);
      return buildTopicRows(buildTabForest(buildTopicForest(view), tab), view, {}, filter, false, tab).rows.map((r) => r.t.id);
    };

    it('leaves the topic list once it is stopped, and an ordinary topic stays', () => {
      expect(ids([plain, star('s'), iterate('built-in'), managed('m')])).toEqual(['plain']);
    });

    it('is in the list while it runs, is idle or needs the person: a starred one by its state, an iteration in its own section', () => {
      const all = [plain, star('s-idle', live), managed('m-idle', live), iterate('i-run', { ...live, running: true }), managed('m-ask', { stage: 'answer', asking: true }), star('s-read', { stage: 'review' })];
      const view = viewOf(all);
      expect(ids(all)).toEqual(['m-ask', 's-read', 's-idle', 'm-idle', 'i-run', 'plain']);
      expect(['i-run', 's-idle', 'm-idle'].map((id) => listSection(all.find((t) => t.id === id)!, view))).toEqual(['iterate', 'idle', 'iterate']);
      // The filter still goes by what it is doing.
      expect(['i-run', 'm-idle'].map((id) => stateRank(all.find((t) => t.id === id)!, view))).toEqual([1, 2]);
    });

    it('is running while something under it is, and takes what is under it along when it stops', () => {
      const kid = (over: Partial<Topic>): Topic => makeTopic({ id: 'kid', title: 'Kid', parent: 's', ...over });
      expect(ids([star('s'), kid({ ...live, running: true }), plain])).toEqual(['s', 'plain']);
      expect(ids([star('s'), kid(live), plain])).toEqual(['plain']);
      // What is asked under it is not lost with it.
      expect(ids([star('s'), kid({ stage: 'answer', asking: true }), plain])).toContain('kid');
    });

    it('stays while the person is in it or in something under it', () => {
      const kid = makeTopic({ id: 'kid', title: 'Kid', parent: 's' });
      expect(ids([plain, star('s'), kid], { activeTopicId: 's', onScreen: ['s'] })).toEqual(['s', 'plain']);
      expect(ids([plain, star('s'), kid], { activeTopicId: 'kid', onScreen: ['kid'] })).toEqual(['s', 'kid', 'plain']);
    });

    it('does not take an ordinary fork along, nor goes with an ordinary source', () => {
      const fork = (id: string, from: string, over: Partial<Topic> = {}): Topic => makeTopic({ id, title: id, forkOf: from, ...over });
      expect(ids([managed('m'), fork('f', 'm')])).toEqual(['f']);
      expect(ids([star('s'), fork('f', 's')])).toEqual(['f']);
      expect(ids([plain, fork('f', 'plain', { starred: true })])).toEqual(['plain']);
      expect(ids([star('s'), fork('f', 's', { starred: true }), plain])).toEqual(['plain']);
    });

    it('is found by a search and by the filter, and the starred page lists every starred topic', () => {
      const all = [plain, star('s'), managed('m')];
      const by = (q: string, sel: Record<string, string[]>) => ({ q, sel, sort: '', dir: '', open: false }) as const;
      expect(ids(all, {}, 'topics', by('m', {}))).toEqual(['m']);
      expect(ids(all, {}, 'topics', by('', { state: ['none'] }))).toEqual(['s', 'plain', 'm']);
      expect(ids(all, {}, 'starred')).toEqual(['s']);
    });

    it('stays in the list when its plugin is off, for then there is no such page', () => {
      expect(ids([managed('m', {}, { pluginActive: false }), plain])).toEqual(['m', 'plain']);
      // Nor does a plugin that names no section of its own have one.
      const other = makeTopic({ id: 'other-plug', title: 'Other', managed: { pluginId: 'other', key: 'k', role: 'primary', pluginActive: true } as Topic['managed'] });
      expect(ids([other])).toEqual(['other-plug']);
    });
  });

  describe('the sections, and the order in each', () => {
    const MIN = 60_000;
    const said = (id: string, minutesAgo: number, over: Partial<Topic> = {}): Topic =>
      makeTopic({ id, title: id, msgCount: 2, lastAt: NOW - minutesAgo * MIN, ...over });
    /** A turn that ended `endedAgo` minutes ago and edited one message all along, posted `postedAgo` minutes ago. */
    const worked = (id: string, postedAgo: number, endedAgo: number, over: Partial<Topic> = {}): Topic =>
      said(id, postedAgo, { outcome: { kind: 'done', at: NOW - endedAgo * MIN }, ...over });
    /** The daemon's order, which is by the last message posted. */
    const listed = (topics: Topic[], over: Partial<ListView> = {}): ListView => viewOf([...topics].sort((a, b) => b.lastAt - a.lastAt), over);
    const ids = (view: ListView, tab = 'topics', folded = {}): string[] =>
      buildTopicRows(buildTabForest(buildTopicForest(view), tab), view, folded, null, false, tab).rows.map((r) => `${'>'.repeat(r.depth)}${r.t.id}`);
    const live = { live: true };
    const star = { starred: true };

    it('goes from what needs the person to what is stopped, and says so in one place', () => {
      const all = [
        said('stopped', 1),
        said('idle', 3, live),
        said('running', 4, { running: true, ...live }),
        makeTopic({ id: 'new', title: '', lastAt: NOW - 5 * MIN }),
        said('review', 6, { stage: 'review' }),
        said('failed', 7, { stage: 'failed' }),
        said('decide', 8, { stage: 'answer' }),
      ];
      const view = listed(all);
      const order = ['decide', 'failed', 'review', 'new', 'running', 'idle', 'stopped'];
      expect(ids(view)).toEqual(order);
      expect(order.map((id) => listSection(all.find((t) => t.id === id)!, view))).toEqual(order);
    });

    it('orders the idle and the stopped by the time their rows say, not by the last message posted', () => {
      const view = listed([
        worked('idle-short', 30, 29, live),
        worked('idle-long-turn', 180, 1, live),
        worked('stopped-star-old', 5000, 4999, star),
        worked('stopped-short', 60, 59),
        worked('stopped-long-turn', 300, 5),
      ]);
      expect(ids(view)).toEqual(['idle-long-turn', 'idle-short', 'stopped-long-turn', 'stopped-short']);
    });

    it('puts the starred first, each part from the latest to the oldest, and goes by lastAt where a row says no time', () => {
      const of = (p: string, over: Partial<Topic>): Topic[] => [
        worked(`${p}-1`, 200, 10, over),
        worked(`${p}-2`, 20, 19, over),
        makeTopic({ id: `${p}-silent`, title: 'Silent', lastAt: NOW - 15 * MIN, ...over }),
        worked(`${p}-star-old`, 900, 800, { ...over, ...star }),
        worked(`${p}-star-late`, 1000, 700, { ...over, ...star }),
      ];
      const view = listed([...of('s', {}), ...of('i', live)]);
      const each = (p: string): string[] => [`${p}-star-late`, `${p}-star-old`, `${p}-1`, `${p}-silent`, `${p}-2`];
      expect(ids(view)).toEqual([...each('i'), ...each('s').slice(2)]);
      expect(ids(view, 'starred')).toEqual(['i-star-late', 'i-star-old', 's-star-late', 's-star-old']);
    });

    it('keeps the order it was given among the new and the running, but for the starred', () => {
      const run = (id: string, since: number, over: Partial<Topic> = {}): Topic => said(id, 1, { running: true, runningSince: NOW - since * MIN, ...live, ...over });
      const view = viewOf([
        run('r1', 1), run('r2', 50), run('r3', 9, star),
        makeTopic({ id: 'n1', title: '', lastAt: 1 }), makeTopic({ id: 'n2', title: '', lastAt: 9 }), makeTopic({ id: 'n3', title: '', lastAt: 5, ...star }),
      ]);
      expect(ids(view)).toEqual(['n3', 'n1', 'n2', 'r3', 'r1', 'r2']);
    });

    it('puts the starred first in each section that needs the person, and "Next one waiting" goes the same way', () => {
      const old = { stage: 'decide', lastAt: NOW - PROPOSAL_FRESH_MS - 1 } as const;
      const all = [
        said('ask', 9, { stage: 'answer' }),
        said('plan', 1, { stage: 'decide' }),
        said('plan-star', 5, { stage: 'decide', ...star }),
        said('ask-star', 8, { stage: 'answer', ...star }),
        said('broke', 1, { stage: 'failed' }),
        said('broke-star', 7, { stage: 'failed', ...star }),
        said('done', 1, { stage: 'review' }),
        said('done-star', 6, { stage: 'review', ...star }),
        said('old', 0, old),
        said('old-star', 0, { ...old, ...star }),
      ];
      const view = listed(all);
      const waiting = ['ask-star', 'plan-star', 'ask', 'plan', 'broke-star', 'broke'];
      const shut = buildTopicRows(buildTopicForest(view), view, {}, null);
      expect(shut.rows.map((r) => r.t.id)).toEqual([...waiting, 'done-star', 'done']);
      expect(shut.older).toEqual({ count: 2, at: 4, open: false });
      expect(waitingTopics(view).map((t) => t.id)).toEqual(waiting);
      const open = buildTopicRows(buildTopicForest(view), view, {}, null, true);
      expect(open.rows.map((r) => r.t.id).slice(0, 6)).toEqual(['ask-star', 'plan-star', 'ask', 'plan', 'old-star', 'old']);
    });

    it('lists a stopped starred topic with the rest, and counts it', () => {
      const view = listed([said('s', 1), said('star', 90, star), said('i', 2, live)]);
      const forest = buildTabForest(buildTopicForest(view), 'topics');
      const { groups, total } = buildTopicFilterGroups(forest, 'topics');
      expect(total).toBe(3);
      expect(groups[0]!.options.map((o) => [o.value, o.label, o.short, o.count])).toEqual([
        ['needs', 'Needs you', 'Needs', 0],
        ['running', 'Running', 'Run', 0],
        ['idle', 'Idle', 'Idle', 1],
        ['none', 'Stopped', 'Stopped', 2],
      ]);
      const none = buildTopicRows(forest, view, {}, { q: '', sel: { state: ['none'] }, sort: '', dir: '', open: false });
      expect(none.rows.map((r) => r.t.id)).toEqual(['star', 's']);
      expect([none.matched, none.total]).toEqual([2, 3]);
      setLocale('zh-CN');
      expect(buildTopicFilterGroups(forest, 'topics').groups[0]!.options[3]).toMatchObject({ label: '已停止', short: '已停止' });
    });

    it('draws a fork after its source where both belong, and where it belongs itself when that is elsewhere', () => {
      const source = worked('source', 100, 100, live);
      const other = worked('other', 50, 50, live);
      const fork = (over: Partial<Topic>): string[] => ids(listed([source, other, worked('gone', 10, 10), worked('fork', 200, 200, { forkOf: 'source', ...over })]));
      expect(fork(live)).toEqual(['other', 'source', 'fork', 'gone']);
      // Its agent ended, a turn runs in it, or the person starred it: under its source it would cut Idle in two.
      expect(fork({})).toEqual(['other', 'source', 'gone', 'fork']);
      expect(fork({ running: true, ...live })).toEqual(['fork', 'other', 'source', 'gone']);
      expect(fork({ ...live, ...star })).toEqual(['fork', 'other', 'source', 'gone']);
    });

    it('keeps a sub-agent, and a fork of one, under the topic that opened it whatever its state', () => {
      const parent = worked('parent', 100, 100, live);
      const kid = worked('kid', 1, 1, { parent: 'parent' });
      const forked = worked('forked', 1, 1, { forkOf: 'kid', ...live, ...star });
      const view = listed([parent, kid, forked, worked('other', 50, 50, live)]);
      expect(ids(view)).toEqual(['other', 'parent']);
      expect(ids(view, 'topics', { parent: false })).toEqual(['other', 'parent', '>kid', '>forked']);
    });

    describe('a topic and the forks that follow it', () => {
      const HOUR = 60;
      const of = (id: string, minutesAgo: number, over: Partial<Topic> = {}): Topic => worked(id, minutesAgo, minutesAgo, over);
      const states: [string, Partial<Topic>][] = [['idle', live], ['stopped', {}]];

      it.each(states)('stand among the %s where the last active of them does, the source first', (_, state) => {
        const a = of('a', 30, state);
        const b = of('b', 10 * HOUR, state);
        const c = of('c', 48 * HOUR, state);
        const source = of('source', 72 * HOUR, state);
        const fork = (minutesAgo: number, id = 'fork', from = 'source'): Topic => of(id, minutesAgo, { ...state, forkOf: from });
        expect(ids(listed([a, b, c, source, fork(1)]))).toEqual(['source', 'fork', 'a', 'b', 'c']);
        expect(ids(listed([a, b, c, source, fork(20 * HOUR)]))).toEqual(['a', 'b', 'source', 'fork', 'c']);
        expect(ids(listed([a, b, c, { ...source, ...of('source', 1, state) }, fork(72 * HOUR)]))).toEqual(['source', 'fork', 'a', 'b', 'c']);
        // A fork of a fork is one of them.
        expect(ids(listed([a, b, source, fork(4000), fork(1, 'again', 'fork')]))).toEqual(['source', 'fork', 'again', 'a', 'b']);
      });

      it.each(states)('keep the order they had among themselves, and move by the time the %s rows say', (_, state) => {
        const view = listed([
          of('a', 30, state),
          of('source', 500, state),
          // Listed by the last message posted, as the daemon does; the second fork's long turn ended last.
          worked('f1', 40, 39, { ...state, forkOf: 'source' }),
          worked('f2', 300, 2, { ...state, forkOf: 'source' }),
          of('f3', 400, { ...state, forkOf: 'source' }),
          worked('b', 90, 3, state),
        ]);
        expect(ids(view)).toEqual(['source', 'f1', 'f2', 'f3', 'b', 'a']);
      });

      it.each(states)('come first among the %s when starred, and only by the starred are they passed', (_, state) => {
        const starred = { ...state, ...star };
        const all = [of('a', 5, state), of('star', 30, starred), of('source', 72 * HOUR, starred), of('fork', 1, { ...starred, forkOf: 'source' })];
        // Stopped, the starred are on their own page only.
        expect(ids(listed(all))).toEqual(state.live ? ['source', 'fork', 'star', 'a'] : ['a']);
        expect(ids(listed(all), 'starred')).toEqual(['source', 'fork', 'star']);
        const plain = [of('star', 90 * HOUR, starred), of('a', 5, state), of('source', 72 * HOUR, state), of('fork', 1, { ...state, forkOf: 'source' })];
        expect(ids(listed(plain))).toEqual([...(state.live ? ['star'] : []), 'source', 'fork', 'a']);
      });

      it('are not the forks that stand elsewhere: those leave the source where it was', () => {
        const others = [of('a', 30, live), of('b', 60, live), of('off', 45)];
        const source = of('source', 50, live);
        const order = (over: Partial<Topic>, more: Topic[] = []): string[] => ids(listed([...others, source, of('fork', 1, { forkOf: 'source', ...over }), ...more]));
        expect(order({})).toEqual(['a', 'source', 'b', 'fork', 'off']);
        expect(order({ ...live, ...star })).toEqual(['fork', 'a', 'source', 'b', 'off']);
        expect(order({ ...live, running: true, runningSince: NOW })).toEqual(['fork', 'a', 'source', 'b', 'off']);
        for (const stage of ['answer', 'decide', 'failed', 'review'] as const) expect(order({ ...live, stage })).toEqual(['fork', 'a', 'source', 'b', 'off']);
        // The source is the one that is starred, or waits for the person.
        expect(ids(listed([...others, { ...source, ...star }, of('star', 40, { ...live, ...star }), of('fork', 1, { ...live, forkOf: 'source' })]))).toEqual(['star', 'source', 'fork', 'a', 'b', 'off']);
        expect(ids(listed([...others, { ...source, stage: 'review' }, of('fork', 40, { ...live, forkOf: 'source' })]))).toEqual(['source', 'a', 'fork', 'b', 'off']);
        // One that went elsewhere takes its own forks along, and is placed with them there.
        const again = of('again', 2, { forkOf: 'fork' });
        expect(ids(listed([...others, source, of('fork', 100, { forkOf: 'source' }), again]))).toEqual(['a', 'source', 'b', 'fork', 'again', 'off']);
      });

      it('are not the sub-agents under it, nor the forks of those', () => {
        const kid = of('kid', 1, { parent: 'source' });
        const all = [
          of('a', 30, live), of('b', 100, live),
          of('source', 72 * HOUR, live), of('fork', 60, { ...live, forkOf: 'source' }),
          kid, of('kid-fork', 1, { ...live, forkOf: 'kid' }), of('fork-kid', 1, { ...live, parent: 'fork' }),
        ];
        expect(ids(listed(all))).toEqual(['a', 'source', 'fork', 'b']);
        expect(ids(listed(all), 'topics', { source: false, fork: false })).toEqual(['a', 'source', '>kid', '>kid-fork', 'fork', '>fork-kid', 'b']);
      });

      it('keep their place in the other sections, and under a search', () => {
        const run = { ...live, running: true };
        const running = (id: string, since: number, over: Partial<Topic> = {}): Topic => said(id, 1, { ...run, runningSince: NOW - since * MIN, ...over });
        const fresh = (id: string, over: Partial<Topic> = {}): Topic => makeTopic({ id, title: '', lastAt: 1, ...over });
        const view = viewOf([
          running('r1', 9), running('r2', 50), running('r2-fork', 1, { forkOf: 'r2' }),
          fresh('n1'), fresh('n2'), fresh('n2-fork', { lastAt: NOW, forkOf: 'n2' }),
          of('a', 30, live), of('source', 500, live), of('fork', 1, { ...live, forkOf: 'source' }),
        ]);
        expect(ids(view)).toEqual(['n1', 'n2', 'n2-fork', 'r1', 'r2', 'r2-fork', 'source', 'fork', 'a']);
        const found = buildTopicRows(buildTopicForest(view), view, {}, { q: '', sel: { state: ['idle'] }, sort: '', dir: '', open: false });
        expect(found.rows.map((r) => r.t.id)).toEqual(['source', 'fork', 'a']);
        // The source and its fork are one conversation in the counts, as they were.
        expect([found.matched, found.total]).toEqual([2, 6]);
      });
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

    // Every topic is in the list, a starred one with no agent too; the starred view is a second list of those.
    expect(topicsTab.convOrder).toEqual(['as', 'cs', 'p']);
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

  it('does not fold an iteration main topic for finished history while filtering', () => {
    const main = makeTopic({
      id: 'i',
      title: 'Iteration · sample-app',
      live: true,
      iterate: {
        id: 'abc123',
        role: 'main',
        row: { status: 'running', phase: 'rest', subagents: { total: 3, running: 0, finished: 3 } },
      } as unknown as Topic['iterate'],
    });
    const view = { topics: [main], activeTopicId: '', onScreen: [], now: 1 };
    const forest = buildTopicForest(view);
    const unfiltered = buildTopicRows(forest, view, {}, null);
    expect(unfiltered.rows[0]?.shut).toBe(true);
    expect(unfiltered.rows[0]?.kids).toBe(0);

    const filtered = buildTopicRows(forest, view, {}, { q: 'sample-app', sel: {}, sort: '', dir: '', open: false });
    expect(filtered.filtering).toBe(true);
    expect(filtered.rows[0]?.shut).toBe(false);
  });

  it('pins managed primary topic uniquely at the top across refreshes and filter toggles, folds work children, and preserves starred order (B04)', () => {
    const pinnedMain = makeTopic({
      id: 'm1',
      title: '[assistant] Assistant',
      lastAt: 100,
      live: true,
      stage: 'review',
      managed: { pluginId: 'demo-plugin', key: 'main', role: 'primary', pinned: true, pluginActive: true },
    });
    const work1 = makeTopic({
      id: 'w1',
      parent: 'm1',
      title: '[worker] Job 1',
      lastAt: 500,
      live: true,
      running: true,
      managed: { pluginId: 'demo-plugin', key: 'job-1', role: 'work', pinned: true, pluginActive: true },
    });
    const work2 = makeTopic({
      id: 'w2',
      parent: 'm1',
      title: '[worker] Job 2',
      lastAt: 400,
      managed: { pluginId: 'demo-plugin', key: 'job-2', role: 'work', pluginActive: true },
    });
    const needsTopic = makeTopic({ id: 'n1', title: '[cc] Needs answer', lastAt: 600, asking: true, stage: 'answer' });
    const starredIdle = makeTopic({ id: 's1', title: '[cc] Starred', lastAt: 200, live: true, starred: true });
    const plainIdle = makeTopic({ id: 'p1', title: '[cc] Plain newer', lastAt: 900, live: true });

    const topics = [plainIdle, starredIdle, needsTopic, work2, work1, pinnedMain];
    const view = { topics, activeTopicId: 'p1', onScreen: [], now: 1000 };

    const runOnce = (filterState: Parameters<typeof buildTopicRows>[3]) => {
      const forest = buildTopicForest(view);
      return buildTopicRows(forest, view, {}, filterState);
    };

    // Pass 1: pinned primary is first and unique; work children are folded underneath; starred stays before plain in idle.
    const first = runOnce(null);
    expect(first.rows.map((r) => r.t.id)).toEqual(['m1', 'n1', 's1', 'p1']);
    expect(first.rows[0]?.kids).toBe(2);
    expect(first.rows[0]?.shut).toBe(true);
    expect(first.rows[0]?.under).toBe('running');
    expect(first.rows.filter((r) => r.t.id === 'm1')).toHaveLength(1);

    // Filter by plugin keyword, then clear filter (refresh 2): m1 remains unique and at the top.
    const filtered = runOnce({ q: 'demo-plugin', sel: {}, sort: '', dir: '', open: false });
    expect(filtered.rows.map((r) => r.t.id)).toEqual(['m1']);
    const second = runOnce(null);
    expect(second.rows.map((r) => r.t.id)).toEqual(['m1', 'n1', 's1', 'p1']);

    // Expanding m1 reveals its work children nested at depth 1 (not promoted to top even if work1 had pinned: true).
    const expanded = buildTopicRows(buildTopicForest(view), view, { m1: false }, null);
    expect(expanded.rows.map((r) => `${r.t.id}:${r.depth}`)).toEqual(['m1:0', 'w2:1', 'w1:1', 'n1:0', 's1:0', 'p1:0']);
  });

  it('hides collapsed managed work sessions by default, reveals them on search or when active (G2)', () => {
    const primary = makeTopic({
      id: 'm1',
      title: 'Primary',
      lastAt: 100,
      live: true,
      managed: { pluginId: 'demo', key: 'main', role: 'primary', pinned: true, pluginActive: true },
    });
    const visibleWork = makeTopic({
      id: 'w-vis',
      parent: 'm1',
      title: 'Visible Work',
      lastAt: 300,
      managed: { pluginId: 'demo', key: 'w1', role: 'work', visibility: 'visible', pluginActive: true },
    });
    const collapsedWork = makeTopic({
      id: 'w-col',
      parent: 'm1',
      title: 'Collapsed Alpha Job',
      lastAt: 200,
      managed: { pluginId: 'demo', key: 'w2', role: 'work', visibility: 'collapsed', pluginActive: true },
    });

    const topics = [primary, visibleWork, collapsedWork];
    const view = viewOf(topics, { activeTopicId: 'other' });

    // Expanded primary without filter hides collapsed work session from default rows
    const expanded = buildTopicRows(buildTopicForest(view), view, { m1: false }, null);
    expect(expanded.rows.map((r) => r.t.id)).toEqual(['m1', 'w-vis']);

    // Search/filter still finds collapsed work session
    const searched = buildTopicRows(buildTopicForest(view), view, {}, { q: 'Alpha', sel: {}, sort: '', dir: '', open: false });
    expect(searched.rows.map((r) => r.t.id)).toEqual(['m1', 'w-vis', 'w-col']);

    // Active collapsed work session is shown immediately
    const activeView = viewOf(topics, { activeTopicId: 'w-col' });
    const activeRows = buildTopicRows(buildTopicForest(activeView), activeView, { m1: false }, null);
    expect(activeRows.rows.map((r) => r.t.id)).toEqual(['m1', 'w-vis', 'w-col']);
  });

  it('lists the topics of a plugin with a section in it while they are not stopped, and leaves out a group that is stopped', () => {
    // Plugin iteration WITH main agent (primary): running child, idle, paused, all completed
    const withMainRunning = makeTopic({
      id: 'p-main-run',
      title: 'Plugin Iter Run · main',
      lastAt: 900,
      live: true,
      managed: { pluginId: 'iteration', key: 'iter:r1:main', role: 'primary', group: 'iteration:r1', groupRoot: true, section: 'iterate', createdAt: 100, pluginActive: true },
    });
    const withMainChild = makeTopic({
      id: 'p-main-run-w1',
      title: 'Plugin Iter Run · t1',
      lastAt: 910,
      live: true,
      running: true,
      managed: { pluginId: 'iteration', key: 'iter:r1:t1', role: 'work', group: 'iteration:r1', section: 'iterate', createdAt: 110, pluginActive: true },
    });
    const withMainPaused = makeTopic({
      id: 'p-main-paused',
      title: 'Plugin Iter Paused · main',
      lastAt: 800,
      live: false,
      managed: { pluginId: 'iteration', key: 'iter:p1:main', role: 'primary', group: 'iteration:p1', groupRoot: true, section: 'iterate', createdAt: 200, pluginActive: true, controlStatus: 'paused' },
    });

    // Plugin iteration WITHOUT main agent (work-anchored): idle/paused/all-completed with unread done (stage: 'review')
    const noMainDone = makeTopic({
      id: 'p-nomain-done',
      title: 'Plugin Iter Done · t1',
      lastAt: 700,
      live: false,
      stage: 'review',
      managed: { pluginId: 'iteration', key: 'iter:d1:t1', role: 'work', group: 'iteration:d1', section: 'iterate', createdAt: 300, pluginActive: true },
    });
    const noMainDoneChild = makeTopic({
      id: 'p-nomain-done-w2',
      title: 'Plugin Iter Done · t2',
      lastAt: 710,
      live: false,
      stage: 'review',
      managed: { pluginId: 'iteration', key: 'iter:d1:t2', role: 'work', group: 'iteration:d1', section: 'iterate', createdAt: 310, pluginActive: true },
    });

    // Needs attention: asking, failed, and primary unread reply (review) even while child runs
    const needsAnswer = makeTopic({
      id: 'p-ask',
      title: 'Plugin Iter Ask · t1',
      lastAt: 650,
      live: true,
      asking: true,
      stage: 'answer',
      managed: { pluginId: 'iteration', key: 'iter:a1:t1', role: 'work', group: 'iteration:a1', section: 'iterate', createdAt: 400, pluginActive: true },
    });
    const needsFailed = makeTopic({
      id: 'p-fail',
      title: 'Plugin Iter Fail · main',
      lastAt: 640,
      live: false,
      stage: 'failed',
      managed: { pluginId: 'iteration', key: 'iter:f1:main', role: 'primary', group: 'iteration:f1', groupRoot: true, section: 'iterate', createdAt: 410, pluginActive: true },
    });
    const primaryReply = makeTopic({
      id: 'p-reply',
      title: 'Plugin Iter Reply · main',
      lastAt: 630,
      live: true,
      stage: 'review',
      managed: { pluginId: 'iteration', key: 'iter:u1:main', role: 'primary', group: 'iteration:u1', groupRoot: true, section: 'iterate', createdAt: 420, pluginActive: true },
    });
    const primaryReplyChild = makeTopic({
      id: 'p-reply-w1',
      title: 'Plugin Iter Reply · t1',
      lastAt: 635,
      live: true,
      running: true,
      managed: { pluginId: 'iteration', key: 'iter:u1:t1', role: 'work', group: 'iteration:u1', section: 'iterate', createdAt: 425, pluginActive: true },
    });

    // Ordinary topic + other plugin without section
    const ordinaryRunning = makeTopic({ id: 'ord-run', title: 'Ordinary running', lastAt: 500, live: true, running: true });
    const otherPluginIdle = makeTopic({
      id: 'other-plug',
      title: 'Other plugin work',
      lastAt: 490,
      live: true,
      managed: { pluginId: 'other-plugin', key: 'job:1', role: 'work', group: 'other-plugin:s1', createdAt: 500, pluginActive: true },
    });

    const topics = [
      withMainRunning,
      withMainChild,
      withMainPaused,
      noMainDone,
      noMainDoneChild,
      needsAnswer,
      needsFailed,
      primaryReply,
      primaryReplyChild,
      ordinaryRunning,
      otherPluginIdle,
    ];
    const view = viewOf(topics);

    expect(listSection(withMainRunning, view)).toBe('iterate');
    expect(listSection(withMainPaused, view)).toBe(withMainPaused.live ? 'iterate' : 'stopped');
    expect(listSection(noMainDone, view)).toBe('stopped');
    expect(listSection(needsAnswer, view)).toBe('decide');
    expect(listSection(needsFailed, view)).toBe('failed');
    expect(listSection(primaryReply, view)).toBe('review');
    expect(listSection(ordinaryRunning, view)).toBe('running');
    expect(listSection(otherPluginIdle, view)).toBe('idle');

    const built = buildTopicRows(buildTopicForest(view), view, {}, null);
    const topIds = built.rows.filter((r) => r.depth === 0).map((r) => r.t.id);
    // Each iteration/topic appears exactly once at top level, with grouped children folded underneath
    expect(new Set(topIds).size).toBe(topIds.length);
    expect(topIds).toEqual([
      'p-ask',
      'p-fail',
      'p-reply',
      'ord-run',
      'other-plug',
      'p-main-run',
    ]);
    expect(built.rows.find((r) => r.t.id === 'p-main-run')?.kids).toBe(1);
  });

  it('surfaces a legacy manager group entry for review, returns it to the iterations when on screen or read, and keeps work, review, landing, background manager and managerless entries out of review', () => {
    const legacyMain = makeTopic({
      id: 'leg-mgr',
      title: 'Legacy Iter · manager',
      lastAt: 900,
      live: true,
      stage: 'review',
      managed: {
        pluginId: 'iteration',
        key: 'iter:leg1:manager',
        role: 'work',
        group: 'iteration:leg1',
        groupRoot: true,
        section: 'iterate',
        visibility: 'visible',
        createdAt: 100,
        pluginActive: true,
      },
    });
    const legacyWorker = makeTopic({
      id: 'leg-work',
      title: 'Legacy Iter · t1 work',
      lastAt: 910,
      live: true,
      running: true,
      stage: 'review',
      managed: {
        pluginId: 'iteration',
        key: 'iter:leg1:t1:work',
        role: 'work',
        group: 'iteration:leg1',
        section: 'iterate',
        createdAt: 200,
        pluginActive: true,
      },
    });
    const legacyReviewer = makeTopic({
      id: 'leg-review',
      title: 'Legacy Iter · t1 review',
      lastAt: 920,
      live: false,
      stage: 'review',
      managed: {
        pluginId: 'iteration',
        key: 'iter:leg1:t1:review',
        role: 'work',
        group: 'iteration:leg1',
        section: 'iterate',
        createdAt: 210,
        pluginActive: true,
      },
    });
    const legacyLanding = makeTopic({
      id: 'leg-land',
      title: 'Legacy Iter · t1 landing',
      lastAt: 925,
      live: false,
      stage: 'review',
      managed: {
        pluginId: 'iteration',
        key: 'iter:leg1:t1:landing',
        role: 'work',
        group: 'iteration:leg1',
        section: 'iterate',
        createdAt: 220,
        pluginActive: true,
      },
    });
    const bgManager = makeTopic({
      id: 'leg-bg-mgr',
      title: 'Legacy Iter · manager run 2',
      lastAt: 930,
      live: false,
      stage: 'review',
      managed: {
        pluginId: 'iteration',
        key: 'iter:leg1:manager:r2',
        role: 'work',
        group: 'iteration:leg1',
        groupRoot: true,
        section: 'iterate',
        visibility: 'collapsed',
        createdAt: 230,
        pluginActive: true,
      },
    });
    const standaloneCollapsedBgMgr = makeTopic({
      id: 'solo-bg-mgr',
      title: 'Collapsed background manager',
      lastAt: 850,
      live: false,
      stage: 'review',
      managed: {
        pluginId: 'iteration',
        key: 'iter:bg1:manager:r1',
        role: 'work',
        group: 'iteration:bg1',
        groupRoot: true,
        section: 'iterate',
        visibility: 'collapsed',
        createdAt: 240,
        pluginActive: true,
      },
    });
    const noMainWorker = makeTopic({
      id: 'nomain-w1',
      title: 'No-manager Iter · t1',
      lastAt: 800,
      live: false,
      stage: 'review',
      managed: {
        pluginId: 'iteration',
        key: 'iter:nm1:t1:work',
        role: 'work',
        group: 'iteration:nm1',
        section: 'iterate',
        createdAt: 300,
        pluginActive: true,
      },
    });
    const noMainWorker2 = makeTopic({
      id: 'nomain-w2',
      title: 'No-manager Iter · t2',
      lastAt: 810,
      live: false,
      stage: 'review',
      managed: {
        pluginId: 'iteration',
        key: 'iter:nm1:t2:work',
        role: 'work',
        group: 'iteration:nm1',
        section: 'iterate',
        createdAt: 310,
        pluginActive: true,
      },
    });
    const ordinaryIdle = makeTopic({ id: 'ord-idle', title: 'Ordinary idle', lastAt: 700, live: true });

    const topics = [
      legacyMain,
      legacyWorker,
      legacyReviewer,
      legacyLanding,
      bgManager,
      standaloneCollapsedBgMgr,
      noMainWorker,
      noMainWorker2,
      ordinaryIdle,
    ];
    const view = viewOf(topics);

    // Legacy manager is top-level entry: unread reply surfaces in 'review' even while worker runs
    expect(needsGroup(legacyMain, view)).toBe('review');
    expect(listSection(legacyMain, view)).toBe('review');

    // Sibling work, review, landing, background manager, standalone collapsed manager, and managerless worker stay out of 'review'
    expect(needsGroup(legacyWorker, view)).toBeNull();
    expect(needsGroup(legacyReviewer, view)).toBeNull();
    expect(needsGroup(legacyLanding, view)).toBeNull();
    expect(needsGroup(bgManager, view)).toBeNull();
    expect(needsGroup(standaloneCollapsedBgMgr, view)).toBeNull();
    expect(listSection(standaloneCollapsedBgMgr, view)).toBe('stopped');
    expect(needsGroup(noMainWorker, view)).toBeNull();
    expect(listSection(noMainWorker, view)).toBe('stopped');
    expect(needsGroup(noMainWorker2, view)).toBeNull();

    const built = buildTopicRows(buildTopicForest(view), view, {}, null);
    expect(built.rows.filter((r) => r.depth === 0).map((r) => r.t.id)).toEqual([
      'leg-mgr',
      'ord-idle',
    ]);

    // While on screen, legacy manager is back among the iterations
    const onScreenView = viewOf(topics, { activeTopicId: 'leg-mgr', onScreen: ['leg-mgr'] });
    expect(needsGroup(legacyMain, onScreenView)).toBeNull();
    expect(listSection(legacyMain, onScreenView)).toBe('iterate');

    // Once read (stage: 'idle'), legacy manager is back among the iterations
    const readTopics = topics.map((t) => (t.id === 'leg-mgr' ? { ...t, stage: 'idle' as const } : t));
    const readView = viewOf(readTopics);
    expect(needsGroup(readTopics[0]!, readView)).toBeNull();
    expect(listSection(readTopics[0]!, readView)).toBe('iterate');
  });
});
