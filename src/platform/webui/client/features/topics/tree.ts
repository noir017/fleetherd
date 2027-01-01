import { t as tr, type MessageKey } from '../../i18n/index.js';
import { text } from '../../services/api.js';
import { iterateJobs, iterateOnLine, iterateRowOf } from '../iterate/words.js';
import { lastActive, subtreeRun } from './age.js';
import { displayParents } from './group.js';
import type {
  DraftTopic,
  FilterBarGroup,
  FilterBarOption,
  FilterBarState,
  ListSection,
  ListView,
  NeedsGroup,
  OlderProposals,
  RunRow,
  SplitTitleResult,
  Topic,
  TopicAgentDisplay,
  TopicConversation,
  TopicForest,
  TopicRowsResult,
  TopicTree,
  TreeRow,
  TreeWalker,
} from './types.js';

export const NEEDS_ORDER: Readonly<Record<string, number>> = {
  answer: 0,
  decide: 1,
  failed: 2,
  review: 3,
};

const NEEDS_GROUP: Readonly<Record<string, NeedsGroup>> = {
  answer: 'decide',
  decide: 'decide',
  failed: 'failed',
  review: 'review',
};

/** How long a proposal stays in sight and in the badges; older ones fold, or they would only pile up. */
export const PROPOSAL_FRESH_MS = 3 * 86_400_000;

export const NEEDS_WHAT: Readonly<Record<string, MessageKey>> = {
  answer: 'topic.needsAnswer',
  decide: 'topic.needsDecide',
  failed: 'topic.needsFailed',
  review: 'topic.needsReview',
};

export const STATE_KEYS = ['needs', 'running', 'idle', 'none'] as const;

/**
 * The topics less those of jobs that are over: the gateway deletes these only once no page follows
 * them, which can take hours. One that is `open` or starred stays, under the nearest topic above it
 * that does: the gateway does not delete a starred one.
 */
export function withoutOver(topics: readonly Topic[], open: (id: string) => boolean): readonly Topic[] {
  const left = new Map<string, string | undefined>();
  for (const t of topics) if (t.iterate?.state === 'over' && !t.starred && !open(t.id)) left.set(t.id, t.parent);
  if (!left.size) return topics;
  const under = (parent: string | undefined): string | undefined => {
    let up = parent;
    for (let hops = 0; up !== undefined && left.has(up) && hops < 32; hops++) up = left.get(up);
    return up;
  };
  return topics.flatMap((t) => {
    if (left.has(t.id)) return [];
    const parent = under(t.parent);
    return [parent === t.parent ? t : { ...t, parent }];
  });
}

export function runOwners(topics: readonly Topic[]): Record<string, string> {
  const byId: Record<string, Topic> = {};
  const out: Record<string, string> = {};
  for (const t of topics) byId[t.id] = t;
  for (const start of topics) {
    let cur: Topic | undefined = start;
    let hops = 0;
    while (cur && hops++ < 32) {
      if (cur.scheduled) {
        out[start.id] = cur.id;
        break;
      }
      if (!cur.parent || cur.parent === cur.id) break;
      cur = byId[cur.parent];
    }
  }
  return out;
}

export function topicTree(list: readonly Topic[]): TopicTree {
  const byId: Record<string, Topic> = {};
  const kids: Record<string, Topic[]> = {};
  const forks: Record<string, Topic[]> = {};
  const roots: Topic[] = [];
  const parentOf = displayParents(list);
  for (const item of list) byId[item.id] = item;
  for (const item of list) {
    const p = parentOf.get(item.id);
    const f = item.forkOf;
    if (p && p !== item.id && byId[p]) {
      (kids[p] ??= []).push(item);
    } else if (f && f !== item.id && byId[f]) {
      (forks[f] ??= []).push(item);
    } else {
      roots.push(item);
    }
  }
  return { visible: [...list], byId, kids, forks, roots, parentOf };
}

export function hangsOff(
  t: Topic,
  byId: Readonly<Record<string, Topic>>,
  parentOf?: ReadonlyMap<string, string>,
): string | null {
  const p = parentOf ? parentOf.get(t.id) : t.parent;
  if (p && byId[p]) return p;
  if (t.forkOf && byId[t.forkOf]) return t.forkOf;
  return null;
}

function highestUnderState(
  t: Topic,
  kids: Readonly<Record<string, Topic[]>>,
  depth: number,
): string {
  const ch = kids[t.id] ?? [];
  let state = '';
  for (let k = 0; k < ch.length && depth < 32; k++) {
    const c = ch[k];
    if (!c) continue;
    const mine = c.asking ? 'asking' : c.stage === 'failed' ? 'failed' : c.running ? 'running' : '';
    const deeper = highestUnderState(c, kids, depth + 1);
    const pick = [mine, deeper, state];
    state = pick.includes('asking')
      ? 'asking'
      : pick.includes('failed')
        ? 'failed'
        : pick.includes('running')
          ? 'running'
          : '';
  }
  return state;
}

function collectForcedOpen(
  activeTopicId: string,
  byId: Readonly<Record<string, Topic>>,
  parentOf?: ReadonlyMap<string, string>,
): Record<string, boolean> {
  const open: Record<string, boolean> = {};
  let up: Topic | undefined = byId[activeTopicId];
  let hops = 0;
  let next: string | null = null;
  while (up && (next = hangsOff(up, byId, parentOf)) && hops++ < 32) {
    const p = parentOf ? parentOf.get(up.id) : up.parent;
    if (p === next) open[next] = true;
    up = byId[next];
  }
  return open;
}

/** `hidden` topics are never drawn, and count as drawn already for what hangs off them. */
export function createTreeWalker(
  tree: TopicTree,
  activeTopicId: string,
  folded: Readonly<Record<string, boolean>>,
  hidden: readonly string[] = [],
  filtering = false,
): TreeWalker {
  const { byId, kids, parentOf } = tree;
  const forks = tree.forks ?? {};
  const open = collectForcedOpen(activeTopicId, byId, parentOf);
  const rows: TreeRow[] = [];
  const seen: Record<string, boolean> = {};
  const veiled = new Set(hidden);
  for (const id of hidden) seen[id] = true;

  function walk(t: Topic, depth: number): void {
    if (seen[t.id]) return;
    seen[t.id] = true;
    const ch = kids[t.id] ?? [];
    const shut = hasFoldableChildren(t, ch, veiled, filtering) && folded[t.id] !== false && !open[t.id];
    rows.push({
      t,
      depth,
      kids: ch.length,
      shut,
      under: shut ? highestUnderState(t, kids, 0) : '',
    });
    if (!shut) {
      for (const child of ch) walk(child, depth + 1);
    }
    const fk = forks[t.id] ?? [];
    for (const fork of fk) walk(fork, depth);
  }

  function rest(keep?: Readonly<Record<string, unknown>> | null): void {
    for (const item of tree.visible) {
      if (keep && !keep[item.id]) continue;
      let under = false;
      let ancestor: Topic | undefined = item;
      let n = 0;
      let by: string | null = null;
      while (ancestor && (by = hangsOff(ancestor, byId, parentOf)) && n++ < 32) {
        const p: string | undefined = parentOf ? parentOf.get(ancestor.id) : ancestor.parent;
        if (p === by && seen[by] && (folded[by] !== false || veiled.has(by)) && !open[by]) {
          under = true;
          break;
        }
        ancestor = byId[by];
      }
      if (!seen[item.id] && !under) walk(item, 0);
    }
  }

  return { rows, walk, rest };
}

export function busyBelow(id: string, topics: readonly Topic[]): boolean {
  return subtreeRun(id, topics).busy;
}

/** A turn running below: unlike `busyBelow`, not background work, which Stop does not reach. */
export function turnsBelow(id: string, topics: readonly RunRow[]): boolean {
  return subtreeRun(id, topics, false).turns;
}

/**
 * An iteration at work, also in the minutes between two agents when the gateway itself prepares or
 * merges: its main topic, and that of the job under way.
 */
function iterateGoing(t: Topic, topics: readonly Topic[]): boolean {
  const mark = t.iterate;
  if (!mark) return false;
  const row = mark && iterateRowOf(t, topics);
  if (!row || (mark.role !== 'main' && (mark.role !== 'worker' || mark.job === undefined || !iterateJobs(row).some((l) => l.n === mark.job)))) return false;
  const line = mark.job === undefined ? undefined : row.lines?.find((l) => l.n === mark.job);
  const { phase, wait } = line ? iterateOnLine(row, line) : row;
  return row.status === 'running' && phase !== 'rest' && wait?.until === undefined && wait?.why !== 'machine' && wait?.why !== 'stopped';
}

export function rowRunning(t: Topic, topics: readonly Topic[]): boolean {
  return Boolean(t.running) || busyBelow(t.id, topics) || iterateGoing(t, topics);
}

/** Work still going: a turn here or below, or background tasks the agent left running after its turn. */
export function rowBusy(t: Topic, topics: readonly Topic[]): boolean {
  return rowRunning(t, topics) || (t.bg ?? 0) > 0;
}

export function isDraftTopic(t: unknown): t is DraftTopic {
  return Boolean(t && typeof t === 'object' && typeof (t as DraftTopic).draft === 'string');
}

/** A plugin-owned primary topic pinned to the top of the topic list (B04). */
export function isPluginPinned(t: Topic): boolean {
  return Boolean(t.managed?.pinned && t.managed.role === 'primary' && !t.parent);
}

/** A plugin-owned work session collapsed out of the default sidebar list (still searchable and in history). */
export function isManagedCollapsed(t: Topic): boolean {
  return Boolean(t.managed && t.managed.role === 'work' && t.managed.visibility === 'collapsed');
}

/** A collapsed managed work session carrying finished-row metadata (rendered inside the Finished group). */
export function isManagedFinished(t: Topic): boolean {
  return isManagedCollapsed(t) && Boolean(t.managed?.finished);
}

/** A plugin-owned main/manager entry in a dedicated sidebar section (not a collapsed background run). */
export function isManagedSectionMain(t: Topic): boolean {
  const m = t.managed;
  if (!m?.section) return false;
  if (m.role === 'primary') return true;
  return m.role === 'work' && Boolean(m.groupRoot) && !isManagedCollapsed(t);
}

/** A parent topic that may surface a `review` result even while child topics are still busy. */
function allowsReviewWhileBusy(t: Topic): boolean {
  if (t.managed?.section) return true;
  return Boolean(t.iterate);
}

/**
 * The section a topic needs the person in, or null. A question and a proposal wait wherever the
 * person is, the topic in front of them included. A result does not: one on screen is being read, and
 * one given while the sub-agents under it still run is not the end of anything, except an iteration's:
 * there it is an answer to the person, and the other two work on regardless.
 */
export function needsGroup(t: Topic, view: ListView): NeedsGroup | null {
  const group = t.stage ? NEEDS_GROUP[t.stage] : undefined;
  if (!group) return null;
  if (t.parent || displayParents(view.topics).has(t.id)) return t.stage === 'answer' ? group : null;
  if (group === 'decide') return group;
  if (view.onScreen.includes(t.id)) return null;
  if (group === 'review' && t.managed?.section && !isManagedSectionMain(t)) return null;
  return group === 'review' && !allowsReviewWhileBusy(t) && busyBelow(t.id, view.topics) ? null : group;
}

export function needsYou(t: Topic, view: ListView): boolean {
  return needsGroup(t, view) !== null;
}

/**
 * As needsGroup, for a topic that waits, in the topic list: not a result, nor a scheduled run's failure
 * when a later run of its task failed too. The Sessions list goes by needsGroup, and shows them all.
 */
function waitingGroup(t: Topic, view: ListView): Exclude<NeedsGroup, 'review'> | null {
  const group = needsGroup(t, view);
  return group === 'review' || (group === 'failed' && t.laterFailed) ? null : group;
}

/** A proposal untouched for `PROPOSAL_FRESH_MS`: still listed, folded, and counted nowhere. */
export function isOlderProposal(t: Topic, now: number): boolean {
  return t.stage === 'decide' && now - (t.lastAt || t.outcome?.at || 0) > PROPOSAL_FRESH_MS;
}

const starredFirst = (a: Topic, b: Topic): number => Number(Boolean(b.starred)) - Number(Boolean(a.starred));

/**
 * Topics that need the person, first what waits for a decision, then failures, then results. In each the
 * starred lead, then questions, then the latest; proposals gone old end the decisions, starred or not.
 */
export function byNeed(now: number): (a: Topic, b: Topic) => number {
  const stage = (t: Topic): number => NEEDS_ORDER[t.stage ?? ''] ?? 99;
  const section = (t: Topic): number => (isOlderProposal(t, now) ? 1.5 : Math.max(1, stage(t)));
  return (a, b) => section(a) - section(b) || starredFirst(a, b) || stage(a) - stage(b) || (b.lastAt || 0) - (a.lastAt || 0);
}

/** What the badges count: decisions and failures, not results to read nor proposals gone old. */
export function countWaiting(visible: readonly Topic[], view: ListView): number {
  let n = 0;
  for (const t of visible) if (waitingGroup(t, view) && !isOlderProposal(t, view.now)) n++;
  return n;
}

/** The topics "Next one waiting" goes through, in order: every decision, then every failure, a scheduled run's included. */
export function waitingTopics(view: ListView): Topic[] {
  return view.topics.filter((t) => waitingGroup(t, view) !== null && !isOlderProposal(t, view.now)).sort(byNeed(view.now));
}

/** The topic after `from` in that order, wrapping round; `from` itself is never the answer. */
export function nextWaiting(view: ListView, from: string): Topic | null {
  const list = waitingTopics(view);
  const at = list.findIndex((t) => t.id === from);
  const next = list[at + 1] ?? list[0];
  return next && next.id !== from ? next : null;
}

export function stateRank(t: Topic, view: ListView): number {
  if (needsYou(t, view)) return 0;
  if (rowBusy(t, view.topics)) return 1;
  return t.live ? 2 : 3;
}

/** The section a topic stands in: `idle` has an agent process with nothing to do, `stopped` has none. */
export function listSection(t: Topic, view: ListView): ListSection {
  if (isPluginPinned(t)) return 'pinned';
  const needs = needsGroup(t, view);
  if (needs) return needs;
  if (!t.title) return 'new';
  const rank = stateRank(t, view);
  if (rank === 1) return 'running';
  return rank === 2 ? 'idle' : 'stopped';
}

/** A page of its own lists it: the starred, and an iteration's. A plugin that is off shows no page. */
function hasOwnPage(t: Topic): boolean {
  return Boolean(t.starred || t.iterate?.role === 'main' || (t.managed?.section && t.managed.pluginActive));
}

/** Stopped, and listed on a page of its own: out of Topics until it runs or needs the person again. */
function standsElsewhere(t: Topic, view: ListView): boolean {
  return hasOwnPage(t) && listSection(t, view) === 'stopped';
}

/** The order of the sections from top to bottom; the three that need the person are put in theirs by `byNeed`. */
const SECTION_RANK: Readonly<Record<ListSection, number>> = {
  pinned: -1,
  decide: 0,
  failed: 0,
  review: 0,
  new: 1,
  running: 2,
  idle: 3,
  stopped: 4,
};

export function listRank(t: Topic, view: ListView): number {
  return SECTION_RANK[listSection(t, view)];
}

export function splitTitle(title: string): SplitTitleResult {
  const m = /^\[([^\]]+)\]\s*([\s\S]*)$/.exec(title);
  if (!m) return { tag: '', rest: title };
  return { tag: m[1] ?? '', rest: m[2] ?? '' };
}

export function agentOf(t: Topic): TopicAgentDisplay | null {
  let id = '';
  let harness = '';
  if (t.agent && t.agent.id) {
    id = t.agent.id;
    harness = t.agent.harness || '';
  } else {
    id = splitTitle(t.title || '').tag;
  }
  if (!id) return null;
  const host = t.dir && t.dir.host;
  const at = id.indexOf('@');
  const label = at > 0 && host && id.slice(at + 1) === host ? id.slice(0, at) : id;
  return { id, label, harness };
}

export function agentTagHtml(t: Topic): string {
  const a = agentOf(t);
  if (!a) return '';
  return `<span class="agent-tag${a.harness ? ` h-${text(a.harness)}` : ''}" title="${text(`Agent: ${a.id}`)}">${text(a.label)}</span>`;
}

/**
 * What the topic list shows: every topic but the scheduled runs, which have a list of their own. Of
 * those only one that waits for a decision or failed (`waitingGroup`), with what is under it, for as
 * long as it does; not their results, which come in by the dozen every day.
 */
function withWaitingRuns(view: ListView): Topic[] {
  const { topics } = view;
  const runs = runOwners(topics);
  const byId: Record<string, Topic> = {};
  for (const t of topics) byId[t.id] = t;
  const waits = (t: Topic): boolean => {
    let cur: Topic | undefined = t;
    for (let hops = 0; cur && runs[cur.id] && hops < 32; hops++) {
      if (waitingGroup(cur, view)) return true;
      cur = cur.parent ? byId[cur.parent] : undefined;
    }
    return false;
  };
  return topics.filter((t) => !runs[t.id] || waits(t));
}

/** The listed topics "Mark all read" takes: of a scheduled run, only a failure standing in the list. */
export function toMarkRead(forest: TopicForest, view: ListView): Topic[] {
  const runs = runOwners(view.topics);
  return forest.visible.filter((t) => !runs[t.id] || waitingGroup(t, view) === 'failed');
}

export function buildTopicForest(view: ListView): TopicForest {
  const list = withWaitingRuns(view);
  const tree = topicTree(list);
  const convs: Record<string, TopicConversation> = {};
  const convOrder: string[] = [];
  const seen: Record<string, boolean> = {};

  function mark(t: Topic, id: string): void {
    if (seen[t.id]) return;
    seen[t.id] = true;
    const c = convs[id];
    if (!c) return;
    const rank = stateRank(t, view);
    c.members.push(t);
    if (rank < c.rank) c.rank = rank;
    if (t.starred) c.starred = true;
    const agent = agentOf(t);
    if (agent) c.agents[agent.label] = true;
    c.hosts[t.dir && t.dir.host ? t.dir.host : '__local'] = true;
    const ch = [...(tree.kids[t.id] ?? []), ...(tree.forks[t.id] ?? [])];
    for (const child of ch) mark(child, id);
  }

  function start(t: Topic): void {
    if (seen[t.id]) return;
    convs[t.id] = { members: [], rank: 3, starred: false, agents: {}, hosts: {} };
    convOrder.push(t.id);
    mark(t, t.id);
  }

  for (const r of tree.roots) start(r);
  for (const v of tree.visible) start(v);
  return { ...tree, convs, convOrder };
}

export function buildTabForest(full: TopicForest, tab: string): TopicForest {
  if (tab !== 'starred') return full;
  const convs: Record<string, TopicConversation> = {};
  const convOrder: string[] = [];
  const keepId: Record<string, boolean> = {};
  const byId: Record<string, Topic> = {};

  for (const cid of full.convOrder) {
    const c = full.convs[cid];
    if (!c?.starred) continue;
    convs[cid] = c;
    convOrder.push(cid);
    for (const member of c.members) {
      keepId[member.id] = true;
      byId[member.id] = member;
    }
  }

  return {
    visible: full.visible.filter((t) => Boolean(keepId[t.id])),
    byId,
    roots: full.roots.filter((t) => Boolean(keepId[t.id])),
    kids: full.kids,
    forks: full.forks,
    ...(full.parentOf ? { parentOf: full.parentOf } : {}),
    convs,
    convOrder,
  };
}

function countForestGroups(
  forest: TopicForest,
  stateOpts: FilterBarOption[],
  starredOpts: FilterBarOption[],
): { agents: Record<string, number>; hosts: Record<string, number> } {
  const agents: Record<string, number> = {};
  const hosts: Record<string, number> = {};

  for (const t of forest.visible) {
    const who = agentOf(t);
    if (who && agents[who.label] === undefined) agents[who.label] = 0;
    const host = t.dir && t.dir.host ? t.dir.host : '__local';
    if (hosts[host] === undefined) hosts[host] = 0;
  }

  for (const cid of forest.convOrder) {
    const c = forest.convs[cid];
    if (!c) continue;
    const stateOpt = stateOpts[c.rank];
    if (stateOpt && typeof stateOpt.count === 'number') stateOpt.count++;
    const starTarget = c.starred ? starredOpts[0] : starredOpts[1];
    if (starTarget && typeof starTarget.count === 'number') starTarget.count++;
    for (const a of Object.keys(c.agents)) agents[a] = (agents[a] ?? 0) + 1;
    for (const h of Object.keys(c.hosts)) hosts[h] = (hosts[h] ?? 0) + 1;
  }
  return { agents, hosts };
}

export function buildTopicFilterGroups(
  forest: TopicForest,
  tab: string,
): { groups: FilterBarGroup[]; total: number } {
  const stateOpts: FilterBarOption[] = [
    { value: 'needs', label: tr('filter.needsYou'), short: tr('filter.needsShort'), icon: 'bell', count: 0 },
    { value: 'running', label: tr('filter.running'), short: tr('filter.runShort'), icon: 'play', count: 0 },
    { value: 'idle', label: tr('filter.idle'), short: tr('filter.idle'), icon: 'dot', count: 0 },
    { value: 'none', label: tr('filter.stopped'), short: tr('filter.stopped'), icon: 'offline', count: 0 },
  ];
  const starredOpts: FilterBarOption[] = [
    { value: 'starred', label: tr('filter.starred'), icon: 'star', count: 0 },
    { value: 'plain', label: tr('filter.unstarred'), count: 0 },
  ];
  const { agents, hosts } = countForestGroups(forest, stateOpts, starredOpts);

  const agentOpts: FilterBarOption[] = Object.keys(agents)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((a) => ({ value: a, label: a, count: agents[a] ?? 0 }));
  const hostOpts: FilterBarOption[] = Object.keys(hosts)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((hv) => ({
      value: hv,
      label: hv === '__local' ? tr('filter.local') : hv,
      icon: 'globe',
      count: hosts[hv] ?? 0,
    }));

  const groups: FilterBarGroup[] = [
    { id: 'state', label: tr('filter.state'), options: stateOpts },
  ];
  if (tab !== 'starred') groups.push({ id: 'starred', label: tr('filter.starred'), options: starredOpts });
  if (agentOpts.length) groups.push({ id: 'agent', label: tr('filter.agent'), options: agentOpts });
  groups.push({ id: 'host', label: tr('filter.host'), options: hostOpts });
  return { groups, total: forest.convOrder.length };
}

export function topicHay(t: Topic): string {
  const agent = agentOf(t);
  let hay = `${t.title || ''} ${agent ? agent.id : ''}`;
  if (t.dir) hay += ` ${t.dir.name || ''} ${t.dir.path || ''} ${t.dir.host || ''}`;
  if (t.managed) hay += ` ${t.managed.pluginId} ${t.managed.key}`;
  return hay.toLowerCase();
}

function matchesSelection(
  conv: TopicConversation,
  sel: Readonly<Record<string, readonly string[] | undefined>>,
): boolean {
  const stateSel = sel.state;
  const rankKey = STATE_KEYS[conv.rank];
  if (stateSel && stateSel.length && (!rankKey || !stateSel.includes(rankKey))) return false;
  const starSel = sel.starred;
  if (starSel && starSel.length && !starSel.includes(conv.starred ? 'starred' : 'plain')) return false;
  const agentSel = sel.agent;
  if (agentSel && agentSel.length) {
    if (!Object.keys(conv.agents).some((a) => agentSel.includes(a))) return false;
  }
  const hostSel = sel.host;
  if (hostSel && hostSel.length) {
    if (!Object.keys(conv.hosts).some((h) => hostSel.includes(h))) return false;
  }
  return true;
}

export function convMatch(
  conv: TopicConversation,
  words: readonly string[],
  sel: Readonly<Record<string, readonly string[] | undefined>>,
): boolean {
  if (!matchesSelection(conv, sel)) return false;
  if (!words.length) return true;
  for (const member of conv.members) {
    const hay = topicHay(member);
    if (words.every((w) => hay.includes(w))) return true;
  }
  return false;
}

function filterForestConversations(
  forest: TopicForest,
  filterState: FilterBarState | null,
): { keep: Record<string, number> | null; matched: number; filtering: boolean } {
  if (!filterState) return { keep: null, matched: forest.convOrder.length, filtering: false };
  const anySel = Object.values(filterState.sel).some((vals) => Boolean(vals && vals.length));
  if (!filterState.q.trim() && !anySel) {
    return { keep: null, matched: forest.convOrder.length, filtering: false };
  }
  const words = filterState.q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const keep: Record<string, number> = {};
  let matched = 0;
  for (const cid of forest.convOrder) {
    const conv = forest.convs[cid];
    if (!conv || !convMatch(conv, words, filterState.sel)) continue;
    matched++;
    for (const m of conv.members) keep[m.id] = 1;
  }
  return { keep, matched, filtering: true };
}

/** Drawn under the topic that opened it, or after one that is: it stands in no section of its own. */
function isNested(
  t: Topic,
  byId: Readonly<Record<string, Topic>>,
  parentOf?: ReadonlyMap<string, string>,
): boolean {
  let cur: Topic | undefined = t;
  for (let hops = 0; cur && hops < 32; hops++) {
    const p = parentOf ? parentOf.get(cur.id) : cur.parent;
    if (p && byId[p]) return true;
    cur = cur.forkOf ? byId[cur.forkOf] : undefined;
  }
  return false;
}

/** The topics at the top that Topics leaves to their own page; not the one the person is in. */
function listedElsewhere(forest: TopicForest, view: ListView, list: string): string[] {
  if (list !== 'topics') return [];
  return forest.visible
    .filter((t) => standsElsewhere(t, view) && !isNested(t, forest.byId, forest.parentOf) && !holds(t.id, view.activeTopicId, forest))
    .map((t) => t.id);
}

/** Whether `id` is `root` or hangs somewhere below it by `parent`. */
function holds(root: string, id: string, forest: TopicForest): boolean {
  let cur: string | undefined = id;
  for (let hops = 0; cur && hops < 32; hops++) {
    if (cur === root) return true;
    cur = forest.parentOf ? forest.parentOf.get(cur) : forest.byId[cur]?.parent;
  }
  return false;
}

/**
 * The forks that let go of their source: all of a topic that needs the person, and any that belongs elsewhere
 * than its source does, in another section or, only one of the two being starred or having a page of its own,
 * another part of the same.
 * Drawn after the source, as forks are, it would stand under the wrong heading and cut that section in two.
 */
function releaseForks(forest: TopicForest, pinned: readonly Topic[], view: ListView): { forks: TopicForest['forks']; loose: Topic[] } {
  const forks = { ...forest.forks };
  const loose: Topic[] = [];
  const letGo = (source: Topic, goes: (fork: Topic) => boolean): void => {
    const own = forks[source.id];
    if (!own) return;
    loose.push(...own.filter(goes));
    forks[source.id] = own.filter((fork) => !goes(fork));
  };
  for (const source of pinned) letGo(source, () => true);
  for (const source of forest.visible) {
    if (!forks[source.id]?.length || isNested(source, forest.byId, forest.parentOf)) continue;
    const section = listSection(source, view);
    const own = hasOwnPage(source);
    letGo(source, (fork) => listSection(fork, view) !== section || starredFirst(fork, source) !== 0 || hasOwnPage(fork) !== own);
  }
  return { forks, loose };
}

/** When a topic, or any of the forks drawn after it, was last active. What hangs under them by `parent` does not count. */
function groupActive(t: Topic, forks: TopicForest['forks'], topics: readonly Topic[]): number {
  return Math.max(lastActive(t, topics), ...(forks[t.id] ?? []).map((fork) => groupActive(fork, forks, topics)));
}

/**
 * Roots by section, the starred first in each. The idle and the stopped go by the time their rows say, a root with
 * the `forks` that follow it by the latest of theirs; the rest as given.
 */
function bySection(roots: readonly Topic[], forks: TopicForest['forks'], view: ListView): Topic[] {
  const placed = roots.map((t) => {
    const section = listSection(t, view);
    return { t, rank: SECTION_RANK[section], at: section === 'idle' || section === 'stopped' ? groupActive(t, forks, view.topics) : 0 };
  });
  return placed.sort((a, b) => a.rank - b.rank || starredFirst(a.t, b.t) || b.at - a.at).map((p) => p.t);
}

function hasFoldableChildren(t: Topic, ch: readonly Topic[], veiled: ReadonlySet<string>, filtering: boolean): boolean {
  if (ch.some((c) => !veiled.has(c.id))) return true;
  if (filtering) return false;
  if (ch.some((c) => veiled.has(c.id) && isManagedCollapsed(c))) return true;
  return t.iterate?.role === 'main' && (t.iterate.row?.subagents?.finished ?? 0) > 0;
}

function unfoldMatchedCollapsedParents(
  visible: readonly Topic[],
  folded: Readonly<Record<string, boolean>>,
  filterState: FilterBarState | null,
  filtering: boolean,
  parentOf?: ReadonlyMap<string, string>,
): Readonly<Record<string, boolean>> {
  const q = filtering ? filterState?.q.trim() : '';
  if (!q) return folded;
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const parents = visible
    .filter((t) => {
      const p = parentOf ? parentOf.get(t.id) : t.parent;
      return isManagedCollapsed(t) && Boolean(p) && words.every((w) => topicHay(t).includes(w));
    })
    .map((t) => (parentOf ? parentOf.get(t.id)! : t.parent!));
  if (!parents.length) return folded;
  const nextFolded: Record<string, boolean> = { ...folded };
  for (const pid of parents) nextFolded[pid] = false;
  return nextFolded;
}

export function buildTopicRows(
  forest: TopicForest,
  view: ListView,
  folded: Readonly<Record<string, boolean>>,
  filterState: FilterBarState | null,
  olderOpen = false,
  tab = 'topics',
): TopicRowsResult {
  const { keep, matched, filtering } = filterForestConversations(forest, filterState);
  const kept = (t: Topic): boolean => !keep || Boolean(keep[t.id]);
  const dividers: Record<number, boolean> = {};

  const pluginPinned = forest.visible
    .filter((t) => kept(t) && isPluginPinned(t))
    .sort((a, b) => (a.managed!.pluginId < b.managed!.pluginId ? -1 : a.managed!.pluginId > b.managed!.pluginId ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const pinned = forest.visible.filter((t) => kept(t) && !isPluginPinned(t) && needsYou(t, view)).sort(byNeed(view.now));
  const olderIds = pinned.filter((t) => isOlderProposal(t, view.now)).map((t) => t.id);
  // A search shows what it found, and the topic the person is in is never hidden from them.
  const open = olderOpen || filtering;
  const collapsedManagedIds = filtering
    ? []
    : forest.visible
        .filter((t) => {
          if (!isManagedCollapsed(t)) return false;
          const parentId = forest.parentOf?.get(t.id) ?? t.parent;
          if (!parentId || !forest.byId[parentId]) return false;
          if (!isManagedFinished(t) && t.id === view.activeTopicId) return false;
          return true;
        })
        .map((t) => t.id);
  const effectiveFolded = unfoldMatchedCollapsedParents(forest.visible, folded, filterState, filtering, forest.parentOf);
  const hidden = [
    ...listedElsewhere(forest, view, filtering ? 'found' : tab),
    ...(open ? [] : olderIds.filter((id) => id !== view.activeTopicId)),
    ...collapsedManagedIds,
  ];
  const { forks, loose } = releaseForks(forest, [...pluginPinned, ...pinned], view);
  const walker = createTreeWalker({ ...forest, forks }, view.activeTopicId, effectiveFolded, hidden, filtering);
  for (const p of pluginPinned) walker.walk(p, 0);
  let older: OlderProposals | null = null;
  for (const p of pinned) {
    if (olderIds.length && !filtering && !older && p.id === olderIds[0]) {
      older = { count: olderIds.length, at: walker.rows.length, open };
    }
    walker.walk(p, 0);
  }

  const afterPinned = walker.rows.length;
  for (const r of bySection([...forest.roots, ...loose].filter(kept), forks, view)) walker.walk(r, 0);
  walker.rest(keep);

  if (afterPinned && afterPinned < walker.rows.length) dividers[afterPinned] = true;
  let stars = 0;
  for (const v of forest.visible) if (v.starred) stars++;
  return {
    rows: walker.rows,
    dividers,
    older,
    stars,
    matched,
    total: forest.convOrder.length,
    filtering,
  };
}

export function subtreeOf(id: string, topics: readonly Topic[]): Topic[] {
  const byId: Record<string, Topic> = {};
  for (const t of topics) byId[t.id] = t;
  const out: Topic[] = [];
  const seen: Record<string, boolean> = {};
  const stack: string[] = [id];
  while (stack.length) {
    const cur = stack.pop();
    if (!cur || seen[cur]) continue;
    seen[cur] = true;
    const t = byId[cur];
    if (t) out.push(t);
    const kids: string[] = [];
    for (const item of topics) if (item.parent === cur) kids.push(item.id);
    for (let j = kids.length - 1; j >= 0; j--) {
      const kid = kids[j];
      if (kid) stack.push(kid);
    }
  }
  return out;
}

export function idleTopics(topics: readonly Topic[]): Topic[] {
  const starred: Topic[] = [];
  const rest: Topic[] = [];
  for (const t of topics) {
    if (!t.live || t.asking || rowRunning(t, topics)) continue;
    (t.starred ? starred : rest).push(t);
  }
  return starred.concat(rest);
}
