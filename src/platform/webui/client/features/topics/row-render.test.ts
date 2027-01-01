import { beforeEach, describe, expect, it } from 'vitest';
import { icon } from '../../../icons.js';
import type { IteratePanelRow } from '../../../../workbench.js';
import { setLocale } from '../../i18n/index.js';
import type { FinishedSubagentState } from './iterate-subagents.js';
import { forkFromText, forkMarkHtml, rowHtml, topicDirHtml, treeRowHtml, wbTopicRowHtml, type TreeRowRenderContext } from './row-render.js';
import type { DraftTopic, Topic, TopicIcons } from './types.js';

const ICONS: TopicIcons = {
  more: '<svg>more</svg>',
  star: '<svg>star</svg>',
  chevronRight: '<svg>cr</svg>',
  chevronDown: '<svg>cd</svg>',
  fork: '<svg>fork</svg>',
  offline: '<svg>off</svg>',
  search: '<svg>s</svg>',
  cross: '<svg>x</svg>',
  filter: '<svg>f</svg>',
  sort: '<svg>so</svg>',
  arrowUp: '<svg>u</svg>',
  arrowDown: '<svg>d</svg>',
  copy: '<svg>c</svg>',
  power: '<svg>p</svg>',
  trash: '<svg>t</svg>',
  pause: '<svg>pa</svg>',
  play: '<svg>pl</svg>',
  clock: '<svg>cl</svg>',
  pencil: '<svg>pe</svg>',
};

function makeTopic(overrides: Partial<Topic> & { id: string }): Topic {
  return {
    title: '[cc] Build feature',
    lastAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('topics/row-render', () => {
  beforeEach(() => {
    setLocale('en');
  });

  it('renders rowHtml with aria-expanded matching open menu key', () => {
    const html = rowHtml(
      { key: 'topic:t1', attrs: ' data-topic="t1"', title: '<span>Hi</span>' },
      'topic:t1',
      ICONS,
    );
    expect(html).toContain('data-rm="topic:t1"');
    expect(html).toContain('aria-expanded="true"');
  });

  it('renders forkFromText and forkMarkHtml for forked topics', () => {
    const src = makeTopic({ id: 'src', title: 'Original' });
    const fork = makeTopic({ id: 'f1', forkOf: 'src', forkTurn: 4 });
    const byId = (id: string) => (id === 'src' ? src : null);

    expect(forkFromText(fork, byId)).toContain('Original');
    expect(forkFromText(fork, byId)).toContain('4');
    expect(forkMarkHtml(fork, byId, ICONS)).toContain('topic-fork-mark');
    expect(forkMarkHtml(src, byId, ICONS)).toBe('');
  });

  it('renders topicDirHtml with offline badge when host is unreachable', () => {
    const t = makeTopic({ id: 't1', dir: { name: 'proj', path: '/home/proj', host: 'box' } });
    const online = topicDirHtml(t, () => 0, () => '', ICONS);
    expect(online).toContain('box · ');
    expect(online).not.toContain('topic-off');

    const offline = topicDirHtml(t, () => 123, () => 'Offline since 10:00', ICONS);
    expect(offline).toContain('class="topic-off"');
    expect(offline).toContain('Offline since 10:00');
  });

  it('renders treeRowHtml with framed class, agent legend, 99+ badge, term, star, fold, and depth clamp', () => {
    const t = makeTopic({
      id: 't1',
      title: '[cc] Deep task',
      agent: { id: 'cc', harness: 'claude' },
      starred: true,
      term: true,
      asking: true,
      live: true,
      msgCount: 150,
    });
    const html = treeRowHtml(
      { t, depth: 5, kids: 2, shut: true, under: 'failed' },
      { attr: 'data-topic', menu: 'topic' },
      {
        activeTopicId: 't1',
        topics: [t],
        rowMenuKey: null,
        icons: ICONS,
        unreadOf: () => 120,
        topicById: () => t,
        offSince: () => 0,
        offTitle: () => '',
        now: 1_700_000_060_000,
      },
    );
    expect(html).toContain('on idle live starred framed sub d3');
    expect(html).toContain('topic-dot asking');
    expect(html).toContain('class="agent-tag h-claude"');
    expect(html).toContain('<span class="topic-badge">99+</span>');
    expect(html).toContain('class="topic-term"');
    expect(html).toContain('class="topic-star-mark"');
    expect(html).toContain('class="topic-fold folded failed"');
    expect(html).toContain('Deep task');
  });

  it('renders wbTopicRowHtml with quiet agent tag separated by middle dot on both normal and new-topic rows', () => {
    const named = makeTopic({
      id: 't1',
      title: 'Deploy fix',
      agent: { id: 'cc@myhost', harness: 'claude' },
      dir: { name: 'workspace', path: '/home/me/projects', host: 'myhost' },
    });
    const untitled = makeTopic({
      id: 't2',
      title: '',
      agent: { id: 'cc', harness: 'claude' },
    });
    const agentOnly = makeTopic({
      id: 't3',
      title: 'No dir',
      agent: { id: 'cc', harness: 'claude' },
    });
    const baseCtx = {
      activeTopicId: '',
      topics: [named, untitled, agentOnly],
      rowMenuKey: null,
      icons: ICONS,
      unreadOf: () => 0,
      topicById: () => null,
      offSince: () => 0,
      offTitle: () => '',
      now: 1_700_000_060_000,
    };

    const namedHtml = wbTopicRowHtml({ t: named, depth: 0, kids: 0, shut: false, under: '' }, { attr: 'data-topic', menu: 'topic' }, baseCtx);
    expect(namedHtml).toContain('<span class="topic-hc h-claude" title="Agent: cc@myhost">cc</span><span class="topic-sep" aria-hidden="true">·</span><span class="topic-dir"');

    const untitledHtml = wbTopicRowHtml({ t: untitled, depth: 0, kids: 0, shut: false, under: '' }, { attr: 'data-topic', menu: 'topic' }, baseCtx);
    expect(untitledHtml).toContain('<span class="topic-hc h-claude" title="Agent: cc">cc</span><span class="topic-sep" aria-hidden="true">·</span><span class="topic-dir">Choose an agent</span>');

    const agentOnlyHtml = wbTopicRowHtml({ t: agentOnly, depth: 0, kids: 0, shut: false, under: '' }, { attr: 'data-topic', menu: 'topic' }, baseCtx);
    expect(agentOnlyHtml).toContain('<span class="topic-hc h-claude" title="Agent: cc">cc</span>');
    expect(agentOnlyHtml).not.toContain('topic-sep');
  });

  it('draws a scheduled run’s ⏰ as the clock icon, and in a run list drops it with the date for the run’s time', () => {
    const run = makeTopic({ id: 'r1', title: '[cc] ⏰ Nightly <check> · 2026-12-09 08:00', scheduled: true, msgCount: 2 });
    const busy = makeTopic({ id: 'r2', title: '[cc] ⏰ Nightly · 2026-12-09 09:00', scheduled: true, running: true, runningSince: 1_700_000_000_000 });
    const ctx = {
      activeTopicId: '',
      topics: [run, busy],
      rowMenuKey: null,
      icons: ICONS,
      unreadOf: () => 0,
      topicById: () => null,
      offSince: () => 0,
      offTitle: () => '',
      now: 1_700_000_060_000,
    };
    const row = (t: Topic) => ({ t, depth: 0, kids: 0, shut: false, under: '' });
    const plain = wbTopicRowHtml(row(run), { attr: 'data-topic', menu: 'topic' }, ctx);
    expect(plain).toContain(`<span class="topic-title">${icon('clock')} Nightly &lt;check&gt; · 2026-12-09 08:00</span>`);
    expect(plain).not.toContain('⏰');
    // Among other topics a run, or a sub-agent of one, is told by its clock, and by one only.
    const titleOf = (t: Topic): string =>
      /<span class="topic-title">(.*?)<\/span>/.exec(wbTopicRowHtml(row(t), { attr: 'data-topic', menu: 'topic', scheduled: true }, ctx))![1]!;
    expect(titleOf(run)).toBe(`${icon('clock')} Nightly &lt;check&gt; · 2026-12-09 08:00`);
    expect(titleOf(makeTopic({ id: 'k1', title: '[cc] Check <it>', parent: 'r1' }))).toBe(`${icon('clock')} Check &lt;it&gt;`);
    expect(treeRowHtml(row(run), { attr: 'data-topic', menu: 'topic' }, ctx)).toContain(icon('clock'));

    const listed = wbTopicRowHtml(row(run), { attr: 'data-topic', menu: 'sess', runs: true }, ctx);
    expect(listed).toContain('<span class="topic-run-name" title="⏰ Nightly &lt;check&gt; · 2026-12-09 08:00">Nightly &lt;check&gt;</span>');
    expect(listed).toContain('<span class="topic-age topic-clock">08:00</span>');
    expect(listed).not.toContain('data-age=');
    // A run still working keeps its ticking elapsed time instead of the planned clock.
    const working = wbTopicRowHtml(row(busy), { attr: 'data-topic', menu: 'sess', runs: true }, ctx);
    expect(working).not.toContain('topic-clock');
    expect(working).toContain('data-age-run="1"');
  });

  it('says on an iteration’s topics what it is at, and on the main one how many jobs wait to be accepted', () => {
    const now = 1_700_000_000_000;
    const row = {
      id: 'abc123', name: 'sample-app', status: 'running', topics: {}, round: 3, phase: 'check',
      project: { dir: '/home/me/projects/sample-app', branch: 'main' },
      wait: { why: 'turn', role: 'reviewer' }, item: { n: 9, title: 'x', sentBack: 0, since: now }, waiting: 3, asks: [],
    } as unknown as IteratePanelRow;
    const dir = { name: 'main', path: '/home/me/.copies/main' };
    const second = (role: 'main' | 'worker' | 'reviewer', change: Partial<IteratePanelRow> = {}, line?: string, stage?: Topic['stage']): string => {
      const main = makeTopic({ id: 'm', dir, ...(line ? { line } : {}), ...(stage ? { stage } : {}), iterate: { id: 'abc123', role: 'main', row: { ...row, ...change } } });
      const other = makeTopic({ id: 'o', parent: 'm', dir, iterate: { id: 'abc123', role } });
      const html = wbTopicRowHtml(
        { t: role === 'main' ? main : other, depth: 0, kids: 0, shut: false, under: '' },
        { attr: 'data-topic', menu: 'topic' },
        { activeTopicId: '', topics: [main, other], rowMenuKey: null, icons: ICONS, unreadOf: () => 0, topicById: () => null, offSince: () => 0, offTitle: () => '', now },
      );
      return /<span class="(topic-dir[^>]*)">([^<]*)</.exec(html)!.slice(1).join('|');
    };
    expect(second('main')).toBe('topic-dir topic-iterate|Job 9 · Being checked · 3 to accept');
    expect(second('reviewer')).toBe('topic-dir topic-iterate|Job 9 · Being checked');
    expect(second('worker')).toBe('topic-dir topic-iterate|Waiting for a job');
    const ask = { id: 1, at: 1, question: 'Which <one>?', options: [] };
    expect(second('main', { asks: [ask] }, 'Which <one>?')).toBe('topic-dir topic-iterate needs|Which &lt;one&gt;?');
    expect(second('main', { status: 'paused', pause: { why: 'foreign', at: 1 }, waiting: 0 }, 'whatever its last turn said')).toBe(
      'topic-dir topic-iterate needs|Job 9 · Paused: a change got into main around it',
    );
    expect(second('main', {}, 'It loses data.', 'review')).toBe('topic-dir topic-iterate|It loses data.');
  });

  it('says on a job’s topic where that job stands, on the worker’s row only', () => {
    const now = 1_700_000_000_000;
    const row = {
      id: 'abc123', name: 'sample-app', status: 'running', topics: {}, round: 3, phase: 'check',
      project: { dir: '/home/me/projects/sample-app', branch: 'main' },
      wait: { why: 'turn', role: 'reviewer' }, item: { n: 9, title: 'x', sentBack: 0, since: now }, waiting: 3, asks: [],
    } as unknown as IteratePanelRow;
    const main = makeTopic({ id: 'm', iterate: { id: 'abc123', role: 'main', row } });
    const second = (iterate: Partial<NonNullable<Topic['iterate']>>, agent = true): string | undefined => {
      const t = makeTopic({ id: 'o', parent: 'm', title: 'Job', ...(agent ? { agent: { id: 'cc', harness: 'claude' } } : {}), iterate: { id: 'abc123', role: 'worker', ...iterate } });
      const html = wbTopicRowHtml(
        { t, depth: 1, kids: 0, shut: false, under: '' },
        { attr: 'data-topic', menu: 'topic' },
        { activeTopicId: '', topics: [main, t], rowMenuKey: null, icons: ICONS, unreadOf: () => 0, topicById: () => null, offSince: () => 0, offTitle: () => '', now },
      );
      return /<span class="topic-sub">(.*?)<\/span><\/span>/.exec(html)?.[1]?.replace(/<[^>]*>/g, '');
    };
    expect(second({ job: 9 })).toBe('cc·Being checked');
    expect(second({ job: 8, state: 'waiting' })).toBe('cc·Waiting for you to accept');
    expect(second({ job: 8, state: 'accepted' })).toBe('cc·Going into main');
    expect(second({ job: 8, state: 'over' })).toBe('cc·Over');
    // What the gateway does not say of a job that is not the one under way: it is kept because it waits.
    expect(second({ job: 8 })).toBe('cc·Waiting for you to accept');
    expect(second({ job: 9, role: 'reviewer' })).toBe('cc');
    expect(second({ job: 8, state: 'waiting', role: 'reviewer' })).toBe('cc');
    // The two topics every job had before, once the last of them is through.
    expect(second({ state: 'over' })).toBe('cc·Over');
    // One for picking, while that goes on beside the job in hand and after.
    expect(second({ role: 'pick' })).toBe('cc·Picking a job');
    expect(second({ role: 'pick', state: 'over' })).toBe('cc·Over');
  });

  describe('whose agent an iteration’s rows name', () => {
    const now = 1_700_000_000_000;
    const base = {
      id: 'abc123', name: 'sample-app', status: 'running', topics: { main: 'm', worker: 'w', reviewer: 'r' }, round: 3, phase: 'work',
      project: { dir: '/home/me/projects/sample-app', branch: 'main' },
      wait: { why: 'turn', role: 'worker' }, item: { n: 9, title: 'x', sentBack: 0, since: now }, waiting: 0, asks: [],
    } as unknown as IteratePanelRow;
    const mark = (role: 'worker' | 'reviewer', job: number, state?: NonNullable<Topic['iterate']>['state']) => ({ iterate: { id: 'abc123', role, job, ...(state ? { state } : {}) } });
    const dir = { name: 'main', path: '/home/me/.copies/main', host: 'myhost' };
    const MAIN = { agent: { id: 'cc@myhost', harness: 'claude' }, dir };
    const WORKER = { parent: 'm', agent: { id: 'cx', harness: 'codex' }, dir };
    const REVIEWER = { parent: 'w', agent: { id: 'oc', harness: 'opencode' }, dir };
    const OLD = makeTopic({ id: 'o', title: 'Job 8', parent: 'm', agent: { id: 'agy', harness: 'agy' }, ...mark('worker', 8, 'waiting') });
    /** The second line of each of its topics; `over` changes or takes away one of them. */
    const lines = (change: Partial<IteratePanelRow> = {}, over: Record<string, Partial<Topic> | null> = {}): Record<string, string> => {
      const all = [
        makeTopic({ id: 'm', title: 'Iteration', ...MAIN, iterate: { id: 'abc123', role: 'main', row: { ...base, ...change } } }),
        makeTopic({ id: 'w', title: 'Job 9', ...WORKER, ...mark('worker', 9) }),
        makeTopic({ id: 'r', title: 'Check of job 9', ...REVIEWER, ...mark('reviewer', 9) }),
        OLD,
      ].flatMap((t) => (over[t.id] === null ? [] : [{ ...t, ...over[t.id] }]));
      const ctx = { activeTopicId: '', topics: all, rowMenuKey: null, icons: ICONS, unreadOf: () => 0, topicById: (id: string) => all.find((t) => t.id === id) ?? null, offSince: () => 0, offTitle: () => '', now };
      const line = (t: Topic): string => /<span class="topic-sub">(.*?)<\/span><span class="topic-acts">/.exec(wbTopicRowHtml({ t, depth: 0, kids: 0, shut: false, under: '' }, { attr: 'data-topic', menu: 'topic' }, ctx))?.[1] ?? '';
      return Object.fromEntries(all.map((t) => [t.id, line(t)]));
    };
    const plain = (html: string | undefined): string | undefined => html?.replace(/<[^>]*>/g, '');
    const names = (...args: Parameters<typeof lines>): string[] => Object.values(lines(...args)).map((html) => plain(/<span class="topic-hc[^>]*>[^<]*/.exec(html)?.[0]) ?? '-');

    it('draws it as on any other topic, before where the job stands', () => {
      const sep = '<span class="topic-sep" aria-hidden="true">·</span>';
      const work = lines();
      expect(work.m).toBe(`<span class="topic-hc h-codex" title="Agent: cx">cx</span>${sep}<span class="topic-dir topic-iterate">Job 9 · Being done</span>`);
      expect(work.w).toBe(`<span class="topic-hc h-codex" title="Agent: cx">cx</span>${sep}<span class="topic-dir topic-iterate">Being done</span>`);
      const choose = lines({ phase: 'choose', item: undefined, wait: { why: 'turn', role: 'main' } });
      expect(choose.m).toBe(`<span class="topic-hc h-claude" title="Agent: cc@myhost">cc</span>${sep}<span class="topic-dir topic-iterate">Picking a job</span>`);
    });

    it('is the one at work: on the main topic’s row and on the job’s, while a finished job keeps its own', () => {
      // main, the job’s worker, its reviewer, a finished job’s worker
      expect(names()).toEqual(['cx', 'cx', 'oc', 'agy']);
      expect(names({ phase: 'check', wait: { why: 'turn', role: 'reviewer' } })).toEqual(['oc', 'oc', 'oc', 'agy']);
      // About to be sent its message: nothing is waited for, and the line says it is being checked.
      expect(names({ phase: 'check', wait: undefined })).toEqual(['oc', 'oc', 'oc', 'agy']);
      for (const phase of ['choose', 'rest'] as const) expect(names({ phase, wait: { why: 'turn', role: 'main' } })).toEqual(['cc', 'cx', 'oc', 'agy']);
    });

    it('is each row’s own while no agent is at work', () => {
      const own = ['cc', 'cx', 'oc', 'agy'];
      expect(names({ phase: 'prepare', wait: undefined })).toEqual(own);
      expect(names({ phase: 'merge', wait: undefined })).toEqual(own);
      expect(names({ phase: 'rest', wait: { why: 'none', until: now + 60_000 } })).toEqual(own);
      expect(names({ phase: 'check', wait: { why: 'quota', role: 'reviewer', until: now + 60_000 } })).toEqual(own);
      expect(names({ phase: 'work', wait: { why: 'machine' } })).toEqual(own);
      expect(names({ phase: 'check', status: 'paused', wait: { why: 'paused' }, pause: { why: 'person', at: 1 } })).toEqual(own);
      expect(names({ phase: 'check', status: 'ended', wait: { why: 'ended' } })).toEqual(own);
    });

    it('says a check’s agent alone, with nothing after it', () => {
      expect(lines({ phase: 'check' }).r).toBe('<span class="topic-hc h-opencode" title="Agent: oc">oc</span>');
    });

    it('stands before a question and before why it failed, which stay as they are', () => {
      const ask = { id: 1, at: 1, question: 'Which <one>?', options: [] };
      expect(plain(lines({ asks: [ask] }, { m: { line: 'Which <one>?', stage: 'answer' } }).m)).toBe('cx·Which &lt;one&gt;?');
      expect(plain(lines({ phase: 'rest' }, { m: { line: 'The build broke.', stage: 'failed' } }).m)).toBe('cc·The build broke.');
    });

    it('is the row’s own where the topic at work is not in the list or has no agent, and none where there is none', () => {
      const check = { phase: 'check', wait: { why: 'turn', role: 'reviewer' } } as const;
      expect(names(check, { r: null })).toEqual(['cc', 'cx', 'agy']);
      expect(names(check, { r: { agent: undefined } })).toEqual(['cc', 'cx', '-', 'agy']);
      expect(names({ ...check, topics: { main: 'm', worker: 'w' } })).toEqual(['cc', 'cx', 'oc', 'agy']);
      const none = lines(check, { r: { agent: undefined }, w: { agent: undefined } });
      expect(none.w).toBe('<span class="topic-dir topic-iterate">Being checked</span>');
      expect(none.r).toBe('');
    });

    it('is its own in the two topics every job had before, of which one waits while the other works', () => {
      const both = { w: { iterate: { id: 'abc123', role: 'worker' as const } }, r: { iterate: { id: 'abc123', role: 'reviewer' as const } } };
      const check = lines({ phase: 'check' }, both);
      expect([plain(check.m), plain(check.w), plain(check.r)]).toEqual(['oc·Job 9 · Being checked', 'cx·Waiting for a job', 'oc·Job 9 · Being checked']);
    });
  });

  it('renders mobile swipe actions in Star | Stop | More order without Delete, disabling Stop when no live process exists', () => {
    const liveTopic = makeTopic({ id: 'live1', title: 'Active', live: true });
    const parentDead = makeTopic({ id: 'p1', title: 'Parent', live: false });
    const childLive = makeTopic({ id: 'c1', title: 'Child', parent: 'p1', live: true });
    const idleTopic = makeTopic({ id: 'idle1', title: 'Idle', live: false });
    const topics = [liveTopic, parentDead, childLive, idleTopic];
    const baseCtx = {
      activeTopicId: '',
      topics,
      rowMenuKey: null,
      icons: ICONS,
      unreadOf: () => 0,
      topicById: () => null,
      offSince: () => 0,
      offTitle: () => '',
      now: 1_700_000_060_000,
    };

    const liveHtml = wbTopicRowHtml({ t: liveTopic, depth: 0, kids: 0, shut: false, under: '' }, { attr: 'data-topic', menu: 'topic' }, baseCtx);
    const acts = Array.from(liveHtml.matchAll(/data-swipe-act="([^"]+)"/g), (m) => m[1]);
    expect(acts).toEqual(['star', 'stop', 'more']);
    expect(liveHtml).not.toContain('wb-swipe-del');
    expect(liveHtml).not.toContain('data-swipe-act="delete"');
    expect(liveHtml).toContain('<button type="button" class="wb-swipe-btn wb-swipe-stop" data-swipe-act="stop" data-swipe-id="live1" tabindex="-1"><svg>p</svg><span>Stop</span></button>');

    const parentHtml = wbTopicRowHtml({ t: parentDead, depth: 0, kids: 1, shut: true, under: '' }, { attr: 'data-topic', menu: 'topic' }, baseCtx);
    expect(parentHtml).toContain('<button type="button" class="wb-swipe-btn wb-swipe-stop" data-swipe-act="stop" data-swipe-id="p1" tabindex="-1"><svg>p</svg><span>Stop</span></button>');

    const idleHtml = wbTopicRowHtml({ t: idleTopic, depth: 0, kids: 0, shut: false, under: '' }, { attr: 'data-topic', menu: 'topic' }, baseCtx);
    expect(idleHtml).toContain('<button type="button" class="wb-swipe-btn wb-swipe-stop" data-swipe-act="stop" data-swipe-id="idle1" tabindex="-1" disabled><svg>p</svg><span>Stop</span></button>');
  });
  it('draws a new topic not opened yet with where it will work, and says so when it could not be opened', () => {
    const ctx = {
      activeTopicId: 'new-abc',
      topics: [] as Topic[],
      rowMenuKey: null,
      icons: ICONS,
      unreadOf: () => 0,
      topicById: () => null,
      offSince: () => 0,
      offTitle: () => '',
      now: 1_700_000_060_000,
    };
    const row = (t: Topic) => wbTopicRowHtml({ t, depth: 0, kids: 0, shut: false, under: '' }, { attr: 'data-topic', menu: 'topic' }, ctx);
    const opening: DraftTopic = {
      id: 'new-abc',
      title: '',
      lastAt: 1_700_000_000_000,
      draft: 'opening',
      agent: { id: 'cc', harness: 'claude' },
      dir: { name: 'sub-a', path: '/work/sub-a' },
    };
    const html = row(opening);
    expect(html).toContain('class="topic-item wb-topic-row on idle is-untitled is-draft"');
    expect(html).toContain('<span class="topic-title">New topic</span>');
    expect(html).toContain('<span class="topic-dir" title="/work/sub-a">sub-a</span>');
    expect(html).not.toContain('wb-topic-swipe-actions');

    const failedTopic: DraftTopic = { ...opening, draft: 'failed' };
    const failed = row(failedTopic);
    expect(failed).toContain('<span class="topic-dot failed"></span>');
    expect(failed).toContain('<span class="topic-dir topic-outcome is-failed">Could not be opened — tap to try again</span>');
  });

  describe('a row that needs the person', () => {
    const draw = (t: Topic, needs: boolean): string =>
      wbTopicRowHtml(
        { t, depth: 0, kids: 0, shut: false, under: '' },
        { attr: 'data-topic', menu: 'topic', tail: '', attrs: '', moreTitle: '', needs },
        {
          activeTopicId: '',
          topics: [t],
          rowMenuKey: null,
          icons: ICONS,
          unreadOf: () => 3,
          topicById: () => null,
          offSince: () => 0,
          offTitle: () => '',
          now: 1_700_000_000_000,
        },
      );

    it('says the command to allow, the line before the go-ahead, or how the reply begins, and no unread count', () => {
      const ask = draw(makeTopic({ id: 'a', stage: 'answer', asking: true, asks: 'permission', line: 'npm <run> build' }), true);
      expect(ask).toContain('Approve: npm &lt;run&gt; build');
      const plan = draw(makeTopic({ id: 'p', stage: 'decide', line: 'Three files change.' }), true);
      expect(plan).toContain('Three files change.');
      expect(plan).toContain('topic-dot decide');
      const done = draw(makeTopic({ id: 'd', stage: 'review', line: 'All green.', dir: { name: 'repo', path: '/repo' } }), true);
      expect(done).toContain('All green.');
      expect(done).not.toContain('repo');
      for (const html of [ask, plan, done]) expect(html).not.toContain('topic-badge');
    });

    it('elsewhere keeps the folder and the count', () => {
      const html = draw(makeTopic({ id: 'd', stage: 'review', line: 'All green.', dir: { name: 'repo', path: '/repo' } }), false);
      expect(html).toContain('repo');
      expect(html).not.toContain('All green.');
      expect(html).toContain('topic-badge');
    });

    it('lights the amber asking dot for stage === answer even without asking, and keeps the green review dot on an iteration main topic while background work runs', () => {
      const now = 1_700_000_000_000;
      const iterRow = {
        id: 'abc123', name: 'sample-app', status: 'running', topics: { main: 'm', worker: 'w' }, round: 3, phase: 'work',
        project: { dir: '/home/me/projects/sample-app', branch: 'main' },
        wait: { why: 'turn', role: 'worker' }, item: { n: 9, title: 'x', sentBack: 0, since: now }, waiting: 0, asks: [],
      } as unknown as IteratePanelRow;
      const renderDot = (t: Topic, all: readonly Topic[]): string => {
        const html = wbTopicRowHtml(
          { t, depth: 0, kids: 0, shut: false, under: '' },
          { attr: 'data-topic', menu: 'topic', needs: true },
          {
            activeTopicId: '',
            topics: all,
            rowMenuKey: null,
            icons: ICONS,
            unreadOf: () => 0,
            topicById: (id) => all.find((x) => x.id === id) ?? null,
            offSince: () => 0,
            offTitle: () => '',
            now,
          },
        );
        return /<span class="(topic-dot[^"]*)">/.exec(html)![1]!;
      };

      // Iteration paused / asking: stage is 'answer', asking is false, idle or running -> amber asking dot.
      const pausedMain = makeTopic({
        id: 'm',
        stage: 'answer',
        asking: false,
        live: true,
        iterate: { id: 'abc123', role: 'main', row: { ...iterRow, status: 'paused', pause: { why: 'foreign', at: 1 } } },
      });
      expect(renderDot(pausedMain, [pausedMain])).toBe('topic-dot asking');

      const askingWhileRunning = makeTopic({
        id: 'm',
        stage: 'answer',
        asking: false,
        iterate: { id: 'abc123', role: 'main', row: iterRow },
      });
      const busyWorker = makeTopic({ id: 'w', parent: 'm', running: true, iterate: { id: 'abc123', role: 'worker', job: 9 } });
      expect(renderDot(askingWhileRunning, [askingWhileRunning, busyWorker])).toBe('topic-dot asking');

      // Iteration main topic replied to the person (stage: 'review') while background worker runs -> green review dot.
      const reviewMain = makeTopic({
        id: 'm',
        stage: 'review',
        iterate: { id: 'abc123', role: 'main', row: iterRow },
      });
      expect(renderDot(reviewMain, [reviewMain, busyWorker])).toBe('topic-dot review');

      // Non-iterate parent with a running child still shows running, not review.
      const regularParent = makeTopic({ id: 'p', stage: 'review' });
      const regularChild = makeTopic({ id: 'c', parent: 'p', running: true });
      expect(renderDot(regularParent, [regularParent, regularChild])).toBe('topic-dot running');
    });

    it('counts deduplicated direct children and expandable finished sub-agents on an iteration main fold button', () => {
      const now = 1_700_000_000_000;
      const makeIterRow = (subagents: { total: number; running: number; finished: number }, extra: Record<string, unknown> = {}) => ({
        id: 'abc123',
        name: 'sample-app',
        status: 'running',
        topics: { main: 'm', worker: 'next' },
        round: 3,
        phase: 'work',
        project: { dir: '/home/me/projects/sample-app', branch: 'main' },
        wait: { why: 'turn', role: 'worker' },
        item: { n: 34, title: 'Say why', sentBack: 0, since: now },
        waiting: 0,
        asks: [],
        subagents,
        ...extra,
      }) as unknown as IteratePanelRow;

      const renderFold = (t: Topic, kids: number, shut: boolean, all: readonly Topic[]) => {
        const html = wbTopicRowHtml(
          { t, depth: 0, kids, shut, under: '' },
          { attr: 'data-topic', menu: 'topic' },
          {
            activeTopicId: '',
            topics: all,
            rowMenuKey: null,
            icons: ICONS,
            unreadOf: () => 0,
            topicById: (id) => all.find((x) => x.id === id) ?? null,
            offSince: () => 0,
            offTitle: () => '',
            now,
          },
        );
        const m = /<button type="button" class="topic-fold[^"]*"[^>]*title="([^"]*)"/.exec(html);
        return { html, title: m?.[1] };
      };

      // Mixed case: total 8, running 1, finished 7, 1 starred finished child + 1 live child in tree -> 8 (not 2, not 9).
      const mixedMain = makeTopic({ id: 'm', iterate: { id: 'abc123', role: 'main', row: makeIterRow({ total: 8, running: 1, finished: 7 }) } });
      const starredOver = makeTopic({ id: 'w33', parent: 'm', starred: true, iterate: { id: 'abc123', role: 'worker', job: 33, state: 'over' } });
      const liveChild = makeTopic({ id: 'next', parent: 'm', running: true, iterate: { id: 'abc123', role: 'worker', job: 34 } });
      const mixedShut = renderFold(mixedMain, 2, true, [mixedMain, starredOver, liveChild]);
      expect(mixedShut.title).toBe('Show the 8 topics its agent opened');
      expect(mixedShut.html).toContain('> 8</button>');
      expect(mixedShut.html).toContain('1 running · 8 total');
      const mixedOpen = renderFold(mixedMain, 2, false, [mixedMain, starredOver, liveChild]);
      expect(mixedOpen.title).toBe('Hide the 8 topics its agent opened');
      expect(mixedOpen.html).toContain('> 8</button>');

      // 1 live + 3 independent finished -> 4.
      const fourMain = makeTopic({ id: 'm', iterate: { id: 'abc123', role: 'main', row: makeIterRow({ total: 4, running: 1, finished: 3 }) } });
      const fourRes = renderFold(fourMain, 1, true, [fourMain, liveChild]);
      expect(fourRes.title).toBe('Show the 4 topics its agent opened');
      expect(fourRes.html).toContain('> 4</button>');

      // Finished-only -> 2; empty -> no fold button.
      const historyOnly = makeTopic({ id: 'm', iterate: { id: 'abc123', role: 'main', row: makeIterRow({ total: 2, running: 0, finished: 2 }) } });
      expect(renderFold(historyOnly, 0, true, [historyOnly]).title).toBe('Show the 2 topics its agent opened');
      const emptyMain = makeTopic({ id: 'm', iterate: { id: 'abc123', role: 'main', row: makeIterRow({ total: 0, running: 0, finished: 0 }) } });
      expect(renderFold(emptyMain, 0, false, [emptyMain]).html).not.toContain('topic-fold');

      // Single starred finished topic only -> 1 (deduplicated, singular title).
      const oneMain = makeTopic({ id: 'm', iterate: { id: 'abc123', role: 'main', row: makeIterRow({ total: 1, running: 0, finished: 1 }) } });
      const oneRes = renderFold(oneMain, 1, true, [oneMain, starredOver]);
      expect(oneRes.title).toBe('Show the 1 topic its agent opened');
      expect(oneRes.html).toContain('> 1</button>');

      // Sub-level folding (worker with reviewer child) keeps direct tree child count only.
      expect(renderFold(liveChild, 1, true, [mixedMain, liveChild]).title).toBe('Show the 1 topic its agent opened');
    });

    it('uses summary finished count and deduplicates newly finished children when cached history is stale', () => {
      const now = 1_700_000_000_000;
      const makeIterRow = (subagents: { total: number; running: number; finished: number }, extra: Record<string, unknown> = {}) => ({
        id: 'abc123',
        name: 'sample-app',
        status: 'running',
        topics: { main: 'm' },
        round: 3,
        phase: 'rest',
        project: { dir: '/home/me/projects/sample-app', branch: 'main' },
        waiting: 0,
        asks: [],
        subagents,
        ...extra,
      }) as unknown as IteratePanelRow;

      const staleState: FinishedSubagentState = {
        open: false,
        items: [
          { id: 'f2', role: 'worker', job: 2, title: 'Job 2', outcome: 'landed', finishedAt: 2_000 },
          { id: 'f1', role: 'worker', job: 1, title: 'Job 1', outcome: 'landed', finishedAt: 1_000 },
        ],
        total: 2,
        hasMore: false,
        loading: false,
        loaded: true,
        loadedFinishedCount: 2,
        error: false,
      };

      const renderFoldWithState = (t: Topic, kids: number, all: readonly Topic[], state = staleState) => {
        const html = wbTopicRowHtml(
          { t, depth: 0, kids, shut: true, under: '' },
          { attr: 'data-topic', menu: 'topic' },
          {
            activeTopicId: '',
            topics: all,
            rowMenuKey: null,
            icons: ICONS,
            unreadOf: () => 0,
            topicById: (id) => all.find((x) => x.id === id) ?? null,
            offSince: () => 0,
            offTitle: () => '',
            now,
            iterFinishedState: () => state,
          },
        );
        const m = /<button type="button" class="topic-fold[^"]*"[^>]*title="([^"]*)"/.exec(html);
        return { html, title: m?.[1] };
      };

      // Summary advanced from 2 to 3 while folded -> shows 3, not stale 2.
      const main3 = makeTopic({ id: 'm', iterate: { id: 'abc123', role: 'main', row: makeIterRow({ total: 3, running: 0, finished: 3 }) } });
      const resNoKids = renderFoldWithState(main3, 0, [main3]);
      expect(resNoKids.title).toBe('Show the 3 topics its agent opened');
      expect(resNoKids.html).toContain('> 3</button>');

      // Newly finished 3rd child is starred in the tree -> counted once (3, not 4).
      const starredNew = makeTopic({ id: 'f3', parent: 'm', starred: true, iterate: { id: 'abc123', role: 'worker', job: 3, state: 'over' } });
      const resStarred = renderFoldWithState(main3, 1, [main3, starredNew]);
      expect(resStarred.title).toBe('Show the 3 topics its agent opened');
      expect(resStarred.html).toContain('> 3</button>');

      // Paused active entry marked over is NOT deducted even when cache is stale (3 finished + 1 active = 4).
      const pausedMain = makeTopic({
        id: 'm',
        iterate: {
          id: 'abc123',
          role: 'main',
          row: makeIterRow({ total: 4, running: 0, finished: 3 }, { status: 'paused', topics: { main: 'm', worker: 'p4' } }),
        },
      });
      const pausedWorker = makeTopic({ id: 'p4', parent: 'm', starred: true, iterate: { id: 'abc123', role: 'worker', job: 4, state: 'over' } });
      const resPaused = renderFoldWithState(pausedMain, 1, [pausedMain, pausedWorker]);
      expect(resPaused.title).toBe('Show the 4 topics its agent opened');
      expect(resPaused.html).toContain('> 4</button>');

      // Current fully loaded cache remains authoritative for non-history orphan topics.
      const freshState: FinishedSubagentState = {
        ...staleState,
        total: 3,
        loadedFinishedCount: 3,
        items: [...staleState.items, { id: 'f3', role: 'worker', job: 3, title: 'Job 3', outcome: 'landed', finishedAt: 3_000 }],
      };
      const orphanOver = makeTopic({ id: 'orphan', parent: 'm', starred: true, iterate: { id: 'abc123', role: 'worker', job: 99, state: 'over' } });
      const resFresh = renderFoldWithState(main3, 1, [main3, orphanOver], freshState);
      expect(resFresh.title).toBe('Show the 4 topics its agent opened');
      expect(resFresh.html).toContain('> 4</button>');
    });
  });

  it('renders pin mark for pinned managed primary topic and inactive label when plugin is stopped (B04)', () => {
    const activeMain = makeTopic({
      id: 'pm1',
      title: '[assistant] Assistant',
      managed: { pluginId: 'demo-plugin', key: 'main', role: 'primary', pinned: true, pluginActive: true },
    });
    const inactiveMain = makeTopic({
      id: 'pm2',
      title: '[assistant] Offline Assistant',
      managed: { pluginId: 'demo-plugin', key: 'main-2', role: 'primary', pinned: true, pluginActive: false },
    });
    const baseCtx: TreeRowRenderContext = {
      activeTopicId: '',
      topics: [activeMain, inactiveMain],
      rowMenuKey: null,
      icons: { ...ICONS, pin: '<svg data-ic="pin"></svg>' },
      unreadOf: () => 0,
      topicById: (id) => ([activeMain, inactiveMain].find((t) => t.id === id) ?? null),
      offSince: () => 0,
      offTitle: () => '',
    };
    const htmlActive = wbTopicRowHtml(
      { t: activeMain, depth: 0, kids: 2, shut: true, under: '' },
      { attr: 'data-topic', menu: 'topic' },
      baseCtx,
    );
    expect(htmlActive).toContain('is-managed is-pinned');
    expect(htmlActive).toContain('topic-pin-mark');
    expect(htmlActive).toContain('data-fold="pm1"');

    const htmlInactive = wbTopicRowHtml(
      { t: inactiveMain, depth: 0, kids: 0, shut: false, under: '' },
      { attr: 'data-topic', menu: 'topic' },
      baseCtx,
    );
    expect(htmlInactive).toContain('is-plugin-offline');
    expect(htmlInactive).toContain('Plugin inactive (demo-plugin)');
  });

  it('matches built-in iteration review dot rules for managed topics with a declared section', () => {
    const primaryReply = makeTopic({
      id: 'pm-reply',
      title: 'Plugin iter · main',
      live: true,
      stage: 'review',
      managed: { pluginId: 'iteration', key: 'iter:i1:main', role: 'primary', section: 'iterate', pluginActive: true },
    });
    const workDone = makeTopic({
      id: 'pw-done',
      title: 'Plugin iter · task 1',
      live: false,
      stage: 'review',
      managed: { pluginId: 'iteration', key: 'iter:i2:t1', role: 'work', section: 'iterate', pluginActive: true },
    });
    const baseCtx: TreeRowRenderContext = {
      activeTopicId: '',
      topics: [primaryReply, workDone],
      rowMenuKey: null,
      icons: ICONS,
      unreadOf: () => 0,
      topicById: (id) => ([primaryReply, workDone].find((t) => t.id === id) ?? null),
      offSince: () => 0,
      offTitle: () => '',
    };

    const htmlPrimary = wbTopicRowHtml(
      { t: primaryReply, depth: 0, kids: 1, shut: true, under: 'running' },
      { attr: 'data-topic', menu: 'topic' },
      baseCtx,
    );
    expect(htmlPrimary).toContain('topic-dot review');

    const htmlWork = wbTopicRowHtml(
      { t: workDone, depth: 0, kids: 0, shut: false, under: '' },
      { attr: 'data-topic', menu: 'topic' },
      baseCtx,
    );
    expect(htmlWork).not.toContain('topic-dot review');

    const legacyManager = makeTopic({
      id: 'pm-legacy',
      title: 'Legacy iter · manager',
      live: true,
      stage: 'review',
      managed: {
        pluginId: 'iteration',
        key: 'iter:i3:manager',
        role: 'work',
        group: 'iteration:i3',
        groupRoot: true,
        section: 'iterate',
        visibility: 'visible',
        pluginActive: true,
      },
    });
    const legacyChild = makeTopic({
      id: 'pm-legacy-w1',
      title: 'Legacy iter · t1',
      live: true,
      running: true,
      managed: {
        pluginId: 'iteration',
        key: 'iter:i3:t1:work',
        role: 'work',
        group: 'iteration:i3',
        section: 'iterate',
        pluginActive: true,
      },
    });
    const collapsedBgMgr = makeTopic({
      id: 'pm-bg-mgr',
      title: 'Legacy iter · manager run 2',
      live: false,
      stage: 'review',
      managed: {
        pluginId: 'iteration',
        key: 'iter:i3:manager:r2',
        role: 'work',
        group: 'iteration:i3',
        groupRoot: true,
        section: 'iterate',
        visibility: 'collapsed',
        pluginActive: true,
      },
    });
    const legacyCtx: TreeRowRenderContext = {
      ...baseCtx,
      topics: [legacyManager, legacyChild, collapsedBgMgr],
      topicById: (id) => ([legacyManager, legacyChild, collapsedBgMgr].find((t) => t.id === id) ?? null),
    };
    const htmlLegacy = wbTopicRowHtml(
      { t: legacyManager, depth: 0, kids: 1, shut: true, under: 'running' },
      { attr: 'data-topic', menu: 'topic', needs: true },
      legacyCtx,
    );
    expect(htmlLegacy).toContain('topic-dot review');

    const htmlCollapsedBg = wbTopicRowHtml(
      { t: collapsedBgMgr, depth: 0, kids: 0, shut: false, under: '' },
      { attr: 'data-topic', menu: 'topic' },
      legacyCtx,
    );
    expect(htmlCollapsedBg).not.toContain('topic-dot review');
  });

  it('renders plain-text managed.status with localized tooltip, escapes markup, hides when inactive, and leaves built-in iterate untouched', () => {
    const managed = makeTopic({
      id: 'pm-status',
      title: 'Plugin iter · main',
      agent: { id: 'codex', harness: 'codex' },
      dir: { name: 'repo', path: '/tmp/repo' },
      managed: {
        pluginId: 'iteration',
        key: 'iter:i1:main',
        role: 'primary',
        section: 'iterate',
        pluginActive: true,
        status: {
          text: '2/30',
          tooltip: { default: 'State: Running\nRemaining: 2 · Done: 30', 'zh-CN': '状态：运行中\n剩余：2 · 已完成：30' },
        },
      },
    });
    const inactive = makeTopic({
      id: 'pm-inactive',
      title: 'Plugin iter · inactive',
      managed: {
        pluginId: 'iteration',
        key: 'iter:i2:main',
        role: 'primary',
        section: 'iterate',
        pluginActive: false,
        status: { text: '2/30', tooltip: 'stale' },
      },
    });
    const xss = makeTopic({
      id: 'pm-xss',
      title: 'Plugin iter · xss',
      managed: {
        pluginId: 'demo',
        key: 'k',
        role: 'primary',
        pluginActive: true,
        status: { text: '<img src=x onerror=1>', tooltip: '"<b>bad</b>"' },
      },
    });
    const builtIn = makeTopic({
      id: 'bi-main',
      title: 'Built-in iter',
      iterate: {
        id: 'i-bi',
        role: 'main',
        row: {
          id: 'i-bi',
          dir: '/tmp/repo',
          status: 'running',
          phase: 'work',
          job: 1,
          jobs: 3,
          asks: [],
          topics: { main: 'bi-main' },
        } as unknown as IteratePanelRow,
      },
      managed: {
        pluginId: 'demo',
        key: 'k',
        role: 'primary',
        pluginActive: true,
        status: { text: '9/9' },
      },
    });
    const all = [managed, inactive, xss, builtIn];
    const ctx: TreeRowRenderContext = {
      activeTopicId: '',
      topics: all,
      rowMenuKey: null,
      icons: ICONS,
      unreadOf: () => 0,
      topicById: (id) => all.find((t) => t.id === id) ?? null,
      offSince: () => 0,
      offTitle: () => '',
    };

    setLocale('en');
    const htmlEn = wbTopicRowHtml({ t: managed, depth: 0, kids: 0, shut: false, under: '' }, { attr: 'data-topic', menu: 'topic' }, ctx);
    expect(htmlEn).toContain('<span class="topic-managed-status" title="State: Running\nRemaining: 2 · Done: 30\ncodex · /tmp/repo">2/30</span>');

    setLocale('zh-CN');
    const htmlZh = wbTopicRowHtml({ t: managed, depth: 0, kids: 0, shut: false, under: '' }, { attr: 'data-topic', menu: 'topic' }, ctx);
    expect(htmlZh).toContain('<span class="topic-managed-status" title="状态：运行中\n剩余：2 · 已完成：30\ncodex · /tmp/repo">2/30</span>');
    setLocale('en');

    const htmlInactive = wbTopicRowHtml({ t: inactive, depth: 0, kids: 0, shut: false, under: '' }, { attr: 'data-topic', menu: 'topic' }, ctx);
    expect(htmlInactive).not.toContain('topic-managed-status');
    expect(htmlInactive).not.toContain('2/30');

    const htmlXss = wbTopicRowHtml({ t: xss, depth: 0, kids: 0, shut: false, under: '' }, { attr: 'data-topic', menu: 'topic' }, ctx);
    expect(htmlXss).toContain('&lt;img src=x onerror=1&gt;');
    expect(htmlXss).not.toContain('<img src=x');
    expect(htmlXss).toContain('&quot;&lt;b&gt;bad&lt;/b&gt;&quot;');

    const htmlBuiltIn = wbTopicRowHtml({ t: builtIn, depth: 0, kids: 0, shut: false, under: '' }, { attr: 'data-topic', menu: 'topic' }, ctx);
    expect(htmlBuiltIn).not.toContain('topic-managed-status');
    expect(htmlBuiltIn).not.toContain('9/9');
  });

  describe("a plugin section's main row", () => {
    const main = (over: Partial<Topic> = {}, status: object = { text: '55/58 · 3 in progress: Rename the field' }): Topic =>
      makeTopic({
        id: 'm',
        title: 'Long-term work',
        agent: { id: 'codex', harness: 'codex' },
        dir: { name: 'repo', path: '/srv/repo', host: 'box' },
        managed: { pluginId: 'iteration', key: 'iter:i1:main', role: 'primary', section: 'iterate', pluginActive: true, status } as Topic['managed'],
        ...over,
      });
    const html = (t: Topic, o: { needs?: boolean; off?: boolean; kids?: number } = {}): string =>
      wbTopicRowHtml(
        { t, depth: 0, kids: o.kids ?? 129, shut: true, under: '' },
        { attr: 'data-topic', menu: 'topic', needs: o.needs },
        {
          activeTopicId: '', topics: [t], rowMenuKey: null, icons: ICONS, unreadOf: () => 0, topicById: () => null,
          offSince: () => (o.off ? 1 : 0), offTitle: () => 'away',
        },
      );
    const shown = (markup: string): string =>
      (/<span class="topic-sub">(.*?)<span class="topic-acts">/s.exec(markup)?.[1] ?? '').replace(/<svg>.*?<\/svg>|<[^>]*>/g, '').trim();

    it('says only what the plugin says: no agent, machine, directory or number of sessions', () => {
      const out = html(main());
      expect(shown(out)).toBe('55/58 · 3 in progress: Rename the field');
      expect(out).toContain('box:/srv/repo"');
      expect(out).toMatch(/topic-fold bare folded"[^>]*aria-label="[^"]*129/);
    });

    it('marks a status that waits for the person', () => {
      expect(html(main({}, { text: '1/3 · 2 waiting for you', tone: 'warn' }))).toContain('topic-managed-status is-warn');
      expect(html(main())).not.toContain('is-warn');
    });

    it('still names a machine that is away', () => {
      expect(shown(html(main(), { off: true }))).toMatch(/^box·55\/58/);
    });

    it('gives the line to what the topic itself asks or reports', () => {
      expect(shown(html(main({ line: 'Which branch?', asking: true } as Partial<Topic>)))).toBe('Which branch?');
      expect(shown(html(main({ line: 'No such branch', stage: 'failed' } as Partial<Topic>), { needs: true }))).toBe('No such branch');
    });

    it('keeps the status over a reply that is merely unread', () => {
      expect(shown(html(main({ line: 'All done', stage: 'review' } as Partial<Topic>), { needs: true }))).toMatch(/^55\/58/);
    });

    it('leaves a row with no status, and an ordinary topic, as they were', () => {
      expect(shown(html(main({}, null as unknown as object), { kids: 3 }))).toContain('repo');
      const plain = shown(html(main({ managed: undefined }), { kids: 3 }));
      expect(plain).toContain('3');
      expect(plain).toContain('codex');
      expect(plain).toContain('box · repo');
    });
  });
});
