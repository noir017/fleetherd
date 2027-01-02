import { beforeEach, describe, expect, it } from 'vitest';
import { icon } from '../../../icons.js';
import { setLocale } from '../../i18n/index.js';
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

    it('lights the amber asking dot for stage === answer even without asking, and shows running on a parent with a running child', () => {
      const now = 1_700_000_000_000;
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

      const answerTopic = makeTopic({ id: 'a', stage: 'answer', asking: false, live: true });
      expect(renderDot(answerTopic, [answerTopic])).toBe('topic-dot asking');

      // Non-iterate parent with a running child still shows running, not review.
      const regularParent = makeTopic({ id: 'p', stage: 'review' });
      const regularChild = makeTopic({ id: 'c', parent: 'p', running: true });
      expect(renderDot(regularParent, [regularParent, regularChild])).toBe('topic-dot running');
    });

    it('keeps decide and failed dots when a child or plugin-grouped task is still running', () => {
      const now = 1_700_000_000_000;
      const renderDot = (t: Topic, all: readonly Topic[]): string => {
        const html = wbTopicRowHtml(
          { t, depth: 0, kids: 1, shut: true, under: 'running' },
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

      const decideParent = makeTopic({ id: 'p-dec', stage: 'decide', live: true });
      const decideChild = makeTopic({ id: 'c-dec', parent: 'p-dec', running: true, live: true });
      expect(renderDot(decideParent, [decideParent, decideChild])).toBe('topic-dot decide');

      const failedParent = makeTopic({ id: 'p-fail', stage: 'failed', live: true });
      const failedChild = makeTopic({ id: 'c-fail', parent: 'p-fail', running: true, live: true });
      expect(renderDot(failedParent, [failedParent, failedChild])).toBe('topic-dot failed');

      const iterDecideMain = makeTopic({
        id: 'iter-dec-main',
        stage: 'decide',
        live: true,
        managed: {
          pluginId: 'iteration',
          key: 'iter:i10:main',
          role: 'primary',
          group: 'iteration:i10',
          groupRoot: true,
          section: 'iterate',
          pluginActive: true,
        },
      });
      const iterDecideWork = makeTopic({
        id: 'iter-dec-w1',
        running: true,
        live: true,
        managed: {
          pluginId: 'iteration',
          key: 'iter:i10:t1',
          role: 'work',
          group: 'iteration:i10',
          section: 'iterate',
          pluginActive: true,
        },
      });
      expect(renderDot(iterDecideMain, [iterDecideMain, iterDecideWork])).toBe('topic-dot decide');

      const iterFailedMain = makeTopic({
        id: 'iter-fail-main',
        stage: 'failed',
        live: true,
        managed: {
          pluginId: 'iteration',
          key: 'iter:i11:main',
          role: 'primary',
          group: 'iteration:i11',
          groupRoot: true,
          section: 'iterate',
          pluginActive: true,
        },
      });
      const iterFailedWork = makeTopic({
        id: 'iter-fail-w1',
        running: true,
        live: true,
        managed: {
          pluginId: 'iteration',
          key: 'iter:i11:t1',
          role: 'work',
          group: 'iteration:i11',
          section: 'iterate',
          pluginActive: true,
        },
      });
      expect(renderDot(iterFailedMain, [iterFailedMain, iterFailedWork])).toBe('topic-dot failed');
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

  it("says only what changes on a pinned plugin's rows: no agent, host or directory", () => {
    const place = { agent: { id: 'gwt@box', harness: 'claude' }, dir: { host: 'box', name: 'workspace', path: '/w' } };
    const managed = { pluginId: 'demo', pluginActive: true } as const;
    const main = makeTopic({ id: 'm', title: 'Main', ...place, managed: { ...managed, key: 'main', role: 'primary', pinned: true } });
    const job = makeTopic({ id: 'j', title: 'Duty 10:30 · nothing new', parent: 'm', stage: 'answer', line: 'long reply', ...place, managed: { ...managed, key: 'duty:1', role: 'work' } });
    const row = (t: Topic, all: readonly Topic[], off = 0) =>
      wbTopicRowHtml({ t, depth: 0, kids: 0, shut: false, under: '' }, { attr: 'data-topic', menu: 'topic' }, {
        activeTopicId: '', topics: all, rowMenuKey: null, icons: ICONS, unreadOf: () => 0,
        topicById: (id) => all.find((x) => x.id === id) ?? null, offSince: () => off, offTitle: () => 'away',
      });
    for (const t of [main, job]) {
      const html = row(t, [main, job]);
      expect(html).not.toContain('topic-hc');
      expect(html).not.toContain('workspace');
      expect(html).not.toContain('long reply');
    }
    // What the person has to act on is still said, and so is a host that is away.
    expect(row({ ...main, asking: true, line: 'Retry them?' }, [main])).toContain('Retry them?');
    expect(row({ ...job, stage: 'failed', line: 'agent is down' }, [main, job])).toContain('agent is down');
    expect(row(main, [main], 1)).toContain('topic-off');
    // An ordinary topic under it, one it handed a task to say, keeps its place.
    expect(row(makeTopic({ id: 'o', title: 'Task', parent: 'm', ...place }), [main])).toContain('workspace');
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
    const all = [managed, inactive, xss];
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

    it('shows the review dot and completed status on an unread completed managerless anchor', () => {
      const anchor = makeTopic({
        id: 'nm-a',
        title: 'No-main Iter · t1',
        agent: { id: 'codex', harness: 'codex' },
        dir: { name: 'repo', path: '/srv/repo' },
        live: false,
        stage: 'idle',
        line: 'First task reply',
        managed: {
          pluginId: 'iteration',
          key: 'iter:nm:t1:work',
          role: 'work',
          group: 'iteration:nm',
          section: 'iterate',
          visibility: 'collapsed',
          finished: { badge: 'work', title: 't1', finishedAt: 100 },
          status: { text: 'Completed · 2/2' },
          createdAt: 100,
          pluginActive: true,
        },
      });
      const peer = makeTopic({
        id: 'nm-b',
        title: 'No-main Iter · t2',
        live: false,
        stage: 'review',
        managed: {
          pluginId: 'iteration',
          key: 'iter:nm:t2:work',
          role: 'work',
          group: 'iteration:nm',
          section: 'iterate',
          visibility: 'collapsed',
          finished: { badge: 'work', title: 't2', finishedAt: 200 },
          createdAt: 200,
          pluginActive: true,
        },
      });
      const out = wbTopicRowHtml(
        { t: anchor, depth: 0, kids: 1, shut: true, under: '' },
        { attr: 'data-topic', menu: 'topic', needs: true },
        {
          activeTopicId: '',
          topics: [anchor, peer],
          rowMenuKey: null,
          icons: ICONS,
          unreadOf: () => 0,
          topicById: () => null,
          offSince: () => 0,
          offTitle: () => '',
        },
      );
      expect(out).toContain('topic-dot review');
      expect(shown(out)).toBe('Completed · 2/2');
    });
  });
});
