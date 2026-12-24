import { beforeEach, describe, expect, it } from 'vitest';
import { icon } from '../../../icons.js';
import type { IteratePanelRow } from '../../../../workbench.js';
import { setLocale } from '../../i18n/index.js';
import { forkFromText, forkMarkHtml, rowHtml, topicDirHtml, treeRowHtml, wbTopicRowHtml } from './row-render.js';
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
    expect(second({ job: 9 })).toBe('Being checked');
    expect(second({ job: 8, state: 'waiting' })).toBe('Waiting for you to accept');
    expect(second({ job: 8, state: 'accepted' })).toBe('Going into main');
    expect(second({ job: 8, state: 'over' })).toBe('Over');
    // What the gateway does not say of a job that is not the one under way: it is kept because it waits.
    expect(second({ job: 8 })).toBe('Waiting for you to accept');
    expect(second({ job: 9, role: 'reviewer' })).toBeUndefined();
    expect(second({ job: 8, state: 'waiting', role: 'reviewer' })).toBeUndefined();
    // The two topics every job had before, once the last of them is through.
    expect(second({ state: 'over' })).toBe('Over');
    // One for picking, while that goes on beside the job in hand and after.
    expect(second({ role: 'pick' })).toBe('Picking a job');
    expect(second({ role: 'pick', state: 'over' })).toBe('Over');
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
  });
});
