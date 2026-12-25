import { randomInt } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { agentCatalog, agentGroups } from '../core/agent-menu.js';
import { localeOf } from '../core/i18n/index.js';
import { tIterate, type IterateMessageKey } from '../core/i18n/iterate.js';
import { failedAfter } from '../core/iterate-after.js';
import { canSay, judged, needsCheck, unchecked } from '../core/iterate-check.js';
import { asSeen } from '../core/iterate-entries.js';
import { mayDo, waitOf } from '../core/iterate-list.js';
import { routinesOf } from '../core/iterate-routine.js';
import { cronProblem, nextLook } from '../core/iterate-when.js';
import { briefOf, briefSteps, clip, collidedWith, mentions } from '../core/iterate-record.js';
import {
  askedOf,
  DEFAULT_ITERATE_SETTINGS,
  ITERATE,
  jobOf,
  lineOf,
  newIteration,
  ROLES,
  shelfOf,
  topicIds,
  waitingItems,
  type IterateEntry,
  type IterateRules,
  type IterateSettings,
  type IterateSettingsChange,
  type Iteration,
  type Role,
  type RoleChoice,
} from '../core/iterate.js';
import type { IterateEvent } from '../core/iterate-reduce.js';
import { asksPerson } from '../core/permission-levels.js';
import { projectPath } from '../core/project-path.js';
import type {
  FilesPanelExpect,
  IterateMark,
  IteratePanel,
  IteratePanelDetail,
  IteratePanelEdit,
  IteratePanelEntry,
  IteratePanelError,
  IteratePanelItem,
  IteratePanelNew,
  IteratePanelOp,
  IteratePanelPage,
  IteratePanelPageResult,
  IteratePanelResult,
} from '../platform/workbench.js';
import type { ConversationRef } from '../types.js';
import { inspectProject, scrub } from './iterate-git.js';
import type { IterateService } from './iterate-service.js';
import { rowOf } from './iterate-view.js';
import { WorkspaceConflictError } from './workspace.js';

/** The page's side of the iterations: what it draws, and what a person does there. */

const RECORDS_PAGE = 50;
/** How much of what somebody wrote goes with the whole list: `entry` has the rest. */
const WORDS_CHARS = 200;
const LETTERS = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** What a scheduled task is called, as long as there is one. */
type TaskName = (id: string) => string | undefined;

/**
 * The only way to create, start, change, accept or delete an iteration, for the web UI's routes
 * alone: no reverse command, tool or schedule may reach it (AGENTS.md security invariant 6).
 */
export function buildIteratePanel(service: IterateService, platform: string, taskName: TaskName = () => undefined): IteratePanel {
  const say = (key: IterateMessageKey, params?: Record<string, string | number>): string => tIterate(localeOf(service.deps.config), key, params);
  const mine = (id: string): Iteration | undefined => {
    const it = service.get(id);
    return it?.platform === platform ? it : undefined;
  };
  const gone = (): IteratePanelError => ({ ok: false, error: say('err.gone') });
  const done = async (id: string): Promise<IteratePanelResult> => {
    const it = mine(id);
    return it ? { ok: true, detail: await detailOf(service, it, taskName) } : gone();
  };

  return {
    list: () => ({
      rows: service.deps.store
        .list()
        .filter((it) => it.platform === platform)
        .sort((a, b) => Number(a.status === 'ended') - Number(b.status === 'ended') || b.createdAt - a.createdAt)
        .map((it) => rowOf(service, it)),
      problems: [...service.deps.store.problems],
    }),
    detail: async (id) => {
      const it = mine(id);
      return it && detailOf(service, it, taskName);
    },
    form: () => {
      const { config } = service.deps;
      const fallback = config.routing.default;
      const agents = config.agents.filter((a) => !a.private);
      return {
        groups: agentCatalog(agentGroups(agents), fallback).groups,
        agents: agents.map((a) => ({ id: a.id, ...(a.host ? { host: a.host } : {}), ...(asksPerson(a.permissions) ? { asks: true as const } : {}) })),
        defaults: {
          main: config.iterate?.main ?? { agent: fallback },
          worker: config.iterate?.worker ?? { agent: fallback },
          reviewer: config.iterate?.reviewer ?? { agent: fallback },
        },
        settings: DEFAULT_ITERATE_SETTINGS,
        tz: service.deps.tz,
      };
    },
    create: async (input) => {
      const r = await create(service, platform, input, say);
      return typeof r === 'string' ? { ok: false, error: r } : done(r.id);
    },
    edit: async (id, change) => {
      const it = mine(id);
      if (!it) return gone();
      const problem = rolesProblem(service, { ...it, roles: { ...it.roles, ...change.roles } }, change, it.settings.verify) ?? timesProblem(service, it.settings, change.settings, say);
      if (problem) return { ok: false, error: problem };
      service.dispatch(id, { type: 'settings', ...change, ...(change.settings ? { settings: filled(change.settings) } : {}), tz: service.deps.tz });
      service.poke(id);
      return done(id);
    },
    op: async (id, op) => {
      const it = mine(id);
      if (!it) return gone();
      if (op.op === 'delete') return remove(service, it, op.waiting, say);
      const refused = await perform(service, it, op, say);
      if (refused) return refused;
      service.poke(id);
      return done(id);
    },
    writePage: async (id, text, expect) => {
      const it = mine(id);
      return it ? writePage(service, it, text, expect, say) : gone();
    },
    entry: (id, n) => mine(id)?.entries.find((e) => e.n === n),
    records: (id, before, q) => {
      const kept = mine(id) ? service.deps.store.records(id) : [];
      const all = (q ? kept.filter((r) => mentions(r, q)) : [...kept]).reverse();
      const from = before === undefined ? 0 : all.findIndex((r) => r.key === before) + 1;
      return { records: all.slice(from, from + RECORDS_PAGE).map(briefOf), more: all.length > from + RECORDS_PAGE };
    },
    record: (id, key) => (mine(id) ? service.deps.store.record(id, key) : undefined),
    evidence: async (id, file) => {
      if (!mine(id) || !/^\d+\/\d+\/[\w.-]+$/.test(file) || file.includes('..')) return undefined;
      const at = path.join(service.deps.store.dirOf(id), 'evidence', file);
      const st = await fs.promises.lstat(at).catch(() => undefined);
      return st?.isFile() ? { path: at, name: path.basename(at), size: st.size } : undefined;
    },
    markOf: (ref) => markOf(service, platform, ref),
    onChange: (listener) => service.onChange(listener),
  };
}

// ───────────────────────────── what a page draws ─────────────────────────────

function markOf(service: IterateService, platform: string, ref: ConversationRef): IterateMark | undefined {
  if (ref.platform !== platform || ref.thread === undefined) return undefined;
  const seat = service.topics.at(ref);
  const it = seat && service.get(seat.id);
  if (!it) return undefined;
  if (seat.role === 'main') return { id: it.id, role: 'main', row: rowOf(service, it) };
  const state = service.topics.stateOf(it, seat, ref);
  return { id: it.id, role: seat.role, ...(seat.n !== undefined && seat.role !== 'pick' ? { job: seat.n } : {}), ...(state ? { state } : {}) };
}

function collidedOf({ steps }: IterateEntry): Pick<IteratePanelItem, 'collided'> {
  const collided = collidedWith(steps);
  return collided === undefined ? {} : { collided: clip(collided, WORDS_CHARS) };
}
/** What was said of one that is done: its verdict, or where there is none what its worker says it tried. */
const reasonOf = ({ verdict, steps }: IterateEntry): string => verdict?.reason ?? steps?.filter((s) => s.what === 'work').at(-1)?.why ?? '';

function itemOf(i: IterateEntry): IteratePanelItem {
  const topics = topicIds(i);
  return {
    n: i.n,
    title: i.title,
    ...askedOf(i),
    state: i.shelf ?? 'waiting',
    ...(i.note ? { note: i.note } : {}),
    ...collidedOf(i),
    reason: reasonOf(i),
    ...(unchecked(i) ? { unchecked: true as const } : {}),
    files: i.verdict?.evidence ?? [],
    commit: i.commit ?? '',
    base: i.base ?? '',
    changed: i.files ?? [],
    sentBack: i.sentBack,
    ...(i.oldFailures ? { oldFailures: i.oldFailures } : {}),
    doneAt: i.doneAt ?? i.startedAt ?? i.at,
    ...(topics.worker || topics.reviewer || topics.pick ? { topics } : {}),
    ...(i.picked ? { picked: i.picked } : {}),
    ...(i.steps ? { steps: briefSteps(i.steps) } : {}),
  };
}

/** All that is not over, in the order the person sees it, each with what it waits for as things stand now. */
function entriesOf(service: IterateService, it: Iteration, taskName: TaskName): IteratePanelEntry[] {
  const facts = service.listFacts(it);
  const queued = service.waitsToMerge(it.id);
  const waits = (e: IterateEntry): IteratePanelEntry['wait'] => (queued && e.shelf === 'accepted' ? { why: 'queue' } : waitOf(e, it.entries, facts));
  return asSeen(it.entries, facts.now).map((e) => ({ ...entryOf(e, waits(e), taskName), check: checkOf(it, e) }));
}

/** Whether one is checked, as things stand: with who says so where somebody did, and whether the person can still say otherwise. */
function checkOf(it: Iteration, e: IterateEntry): IteratePanelEntry['check'] {
  const need = needsCheck(it.settings, e);
  const said = e.check && (e.check.by === 'person' || e.check.need === need) ? e.check : undefined;
  return { need, open: canSay(it, e), ...(said ? { by: said.by, ...(said.why ? { why: said.why } : {}) } : {}) };
}

function entryOf(i: IterateEntry, wait: IteratePanelEntry['wait'], taskName: TaskName): Omit<IteratePanelEntry, 'check'> {
  const name = i.task === undefined ? undefined : taskName(i.task);
  return {
    n: i.n,
    title: i.title,
    state: i.state,
    source: i.source,
    at: i.at,
    ...(i.task !== undefined ? { task: { id: i.task, ...(name !== undefined ? { name } : {}) } } : {}),
    ...(i.words ? { words: clip(i.words, WORDS_CHARS) } : {}),
    ...(i.touches?.length ? { touches: i.touches } : {}),
    ...(wait ? { wait } : {}),
    ...(i.notBefore !== undefined ? { notBefore: i.notBefore } : {}),
    ...(i.routine ? { routine: i.routine } : {}),
    crossable: mayDo('person', 'cross', i),
    sentBack: i.sentBack,
    ...(i.picked ? { picked: i.picked } : {}),
    ...(i.steps ? { steps: briefSteps(i.steps) } : {}),
    ...collidedOf(i),
    ...(i.state === 'waiting' ? { item: itemOf(i) } : {}),
  };
}

async function detailOf(service: IterateService, it: Iteration, taskName: TaskName): Promise<IteratePanelDetail> {
  const roleOf = (role: Role): IteratePanelDetail['roles'][Role] => {
    const r = service.resolve(it, role);
    // Nobody is missed where nothing is checked, unless one job is all the same.
    const idle = role === 'reviewer' && it.settings.verify === 'none' && !it.entries.some((e) => needsCheck(it.settings, e) && e.state !== 'waiting');
    return { choice: it.roles[role], ...(r.ok ? { now: r.value } : idle ? {} : { problem: service.resolveText(r, it, role) }) };
  };
  return {
    row: rowOf(service, it),
    direction: it.direction,
    page: await readPage(service, it),
    settings: it.settings,
    roles: { main: roleOf('main'), worker: roleOf('worker'), reviewer: roleOf('reviewer') },
    shelf: shelfOf(it).map(itemOf),
    entries: entriesOf(service, it, taskName),
    routines: routinesOf(it, service.deps.tz, service.deps.clock.now()),
    ...looksOf(service, it),
    asks: it.asks,
    recent: it.recent,
    ...(it.spent ? { spent: it.spent } : {}),
    createdAt: it.createdAt,
  };
}

function looksOf({ deps }: IterateService, { settings: { look, hours }, looks, status }: Iteration): Pick<IteratePanelDetail, 'looks'> {
  if (look?.when !== 'cron') return {};
  const next = status === 'running' ? nextLook(look.cron, hours, deps.tz, deps.clock.now()) : undefined;
  return { looks: { ...(looks?.last ? { last: looks.last } : {}), ...(next !== undefined ? { next } : {}) } };
}

async function readPage(service: IterateService, it: Iteration): Promise<IteratePanelPage> {
  const last = it.page ? { text: it.page.text, at: it.page.at } : {};
  if (service.offline(it)) return { ok: false, error: tIterate(localeOf(service.deps.config), 'err.machine', { host: it.project.host }), ...last };
  try {
    const { text, version, cut } = await service.copiesOf(it).statusPage();
    // Saved from there, a part of it would replace the whole.
    if (cut) return { ok: false, error: `status.md is longer than the ${text.length} characters that can be read of it`, ...last };
    return { ok: true, text, ...version };
  } catch (e) {
    return { ok: false, error: scrub(message(e)), ...last };
  }
}

// ───────────────────────────── what a person does ─────────────────────────────

type SayErr = (key: IterateMessageKey, params?: Record<string, string | number>) => string;

/** The one file a page may write, at a path named here and with the version the page read (security invariant 9). */
async function writePage(service: IterateService, it: Iteration, text: string, expect: FilesPanelExpect, say: SayErr): Promise<IteratePanelPageResult> {
  if (service.offline(it)) return { ok: false, error: say('err.machine', { host: it.project.host }) };
  try {
    await service.copiesOf(it).writeStatusPage(text, expect);
  } catch (e) {
    if (e instanceof WorkspaceConflictError) return { ok: false, error: say('err.stale'), conflict: true };
    return { ok: false, error: scrub(message(e)) };
  }
  console.log(`[iterate] ${it.id}: the status page was edited from the web UI`);
  service.dispatch(it.id, { type: 'page', text });
  return { ok: true, page: await readPage(service, service.get(it.id) ?? it) };
}

/** The project `input` names and where its iteration's files go, or why there can be none. */
async function findProject(service: IterateService, input: IteratePanelNew, say: SayErr): Promise<{ project: Iteration['project']; home: string } | string> {
  const { deps } = service;
  const host = input.host ?? 'local';
  if (!path.posix.isAbsolute(input.dir) && !input.dir.startsWith('~')) return say('err.absolute');
  const machine = deps.machine(host);
  if (!machine) return say('err.noMachine', { host });
  if (host !== 'local' && !deps.hostUp(host)) return say('err.machine', { host });
  try {
    const home = await machine.home();
    const found = await inspectProject(machine.ws(input.dir.replace(/^~(?=\/|$)/, home)));
    if (!found.ok) return say(found.why, found.params);
    return { project: { host, dir: found.dir, branch: found.branch, ...(found.remote ? { remote: found.remote } : {}) }, home };
  } catch (e) {
    return say('err.project', { why: scrub(message(e)) });
  }
}

/** After the directory, with a number where another one is called that already: several may work on one project. */
function nameAfter(service: IterateService, dir: string): string {
  const base = path.posix.basename(dir);
  const taken = new Set(service.deps.store.list().map((i) => i.name));
  let name = base;
  for (let n = 2; taken.has(name); n++) name = `${base} ${n}`;
  return name;
}

/** A rule that was emptied is none. */
function filled(settings: IterateSettingsChange): IterateSettingsChange {
  if (!settings.rules) return settings;
  const [work, check] = [settings.rules.work?.trim(), settings.rules.check?.trim()];
  const rules: IterateRules = { ...(work ? { work } : {}), ...(check ? { check } : {}) };
  return { ...settings, rules: work || check ? rules : undefined };
}

async function create(service: IterateService, platform: string, input: IteratePanelNew, say: SayErr): Promise<Iteration | string> {
  const { deps } = service;
  if (!deps.platforms.get(platform)?.capabilities.thread) return say('err.noTopics');
  const never = timesProblem(service, DEFAULT_ITERATE_SETTINGS, input.settings, say);
  if (never) return never;
  const direction = input.direction?.trim() ?? '';
  if (direction.length > ITERATE.directionChars) return say('err.longDirection', { length: direction.length, max: ITERATE.directionChars });
  const at = await findProject(service, input, say);
  if (typeof at === 'string') return at;
  const id = freeId(service);
  const it = newIteration(
    {
      id,
      name: input.name?.trim() || nameAfter(service, at.project.dir),
      project: at.project,
      home: path.posix.join(at.home, '.fleetherd', 'iterate', id),
      platform,
      roles: input.roles,
      settings: input.settings && filled(input.settings),
      direction,
    },
    deps.clock.now()
  );
  const problem = rolesProblem(service, it, { roles: it.roles, settings: input.settings });
  if (problem) return problem;
  service.add(it);
  try {
    await service.topics.open(it, 'main');
  } catch (e) {
    service.forget(it);
    return message(e);
  }
  service.poke(id);
  return it;
}

/** Why one of the roles being changed cannot work here, or undefined. Nobody has to be there to check where nothing is checked, and somebody again from when it is. */
function rolesProblem(service: IterateService, it: Pick<Iteration, 'roles' | 'project'>, change: IteratePanelEdit, was?: IterateSettings['verify']): string | undefined {
  const verify = change.settings?.verify ?? was;
  for (const role of ROLES) {
    if (role === 'reviewer' ? verify === 'none' || (!change.roles?.reviewer && was !== 'none') : !change.roles?.[role]) continue;
    const r = service.resolve(it as { roles: Record<Role, RoleChoice>; project: Iteration['project'] }, role);
    if (!r.ok) return service.resolveText(r, it, role);
  }
  return undefined;
}

const cronError = (service: IterateService, cron: string, say: SayErr): string | undefined => {
  const problem = cronProblem(cron, service.deps.tz, service.deps.clock.now());
  return problem && say(`err.cron.${problem}`, { cron });
};

/** What is wrong with the hours and the times to look for jobs as `change` leaves them; what it does not touch is no reason to refuse it. */
function timesProblem(service: IterateService, now: IterateSettings, change: IterateSettingsChange | undefined, say: SayErr): string | undefined {
  if (!change || !('look' in change || 'hours' in change)) return undefined;
  const { look = now.look } = change;
  const hours = change.hours === undefined ? now.hours : (change.hours ?? undefined);
  if (hours && hours.from === hours.to) return say('err.hours.same', { at: hours.from });
  if (look?.when !== 'cron') return undefined;
  const bad = cronError(service, look.cron, say);
  if (bad || !hours) return bad;
  return nextLook(look.cron, hours, service.deps.tz, service.deps.clock.now()) === undefined ? say('err.hours.look', { cron: look.cron, from: hours.from, to: hours.to }) : undefined;
}

type Op = Exclude<IteratePanelOp, { op: 'delete' }>;
type JobOp = Extract<Op, { op: 'skip' | 'accept' | 'refuse' | 'direction' | 'dismiss' }>;
type ListOp = Extract<Op, { op: 'add' | 'move' | 'cross' | 'when' | 'verify' }>;
type RoutineOp = Extract<Op, { op: 'routine' | 'routineDrop' }>;
const isJobOp = (op: Op): op is JobOp => op.op === 'skip' || op.op === 'accept' || op.op === 'refuse' || op.op === 'direction' || op.op === 'dismiss';
const isListOp = (op: Op): op is ListOp => op.op === 'add' || op.op === 'move' || op.op === 'cross' || op.op === 'when' || op.op === 'verify';
const isRoutineOp = (op: Op): op is RoutineOp => op.op === 'routine' || op.op === 'routineDrop';

/** The state change a page asks for, or why not. */
function perform(service: IterateService, it: Iteration, op: Op, say: SayErr): IteratePanelError | undefined | Promise<IteratePanelError | undefined> {
  if (isJobOp(op)) return performOnJob(service, it, op, say);
  if (isListOp(op)) return performOnList(service, it, op, say);
  if (isRoutineOp(op)) return performOnRoutine(service, it, op, say);
  const no = (key: IterateMessageKey): IteratePanelError => ({ ok: false, error: say(key) });
  const act = (ev: IterateEvent): undefined => void service.dispatch(it.id, ev);
  switch (op.op) {
    case 'start':
      if (it.status !== 'draft') return no('err.status');
      if (!it.direction.text) return no('err.noDirection');
      service.stopTurns(it);
      return act({ type: 'start' });
    case 'pause':
    case 'go':
      if (it.status !== 'running') return no('err.status');
      if (op.op === 'go') return goOn(service, it, op.item, say);
      // What was due before is not a matter of the pause.
      service.takeDue(it.id);
      return act({ type: 'pause' });
    case 'resume':
      return resume(service, it, say);
    case 'after':
      if (!it.settings.after) return no('err.noAfter');
      return failedAfter(it) ? act({ type: 'after' }) : { ...no('err.stale'), conflict: true };
    case 'clear':
      return service.clearChat(it.id, 'page').then((error) => (error === undefined ? undefined : { ok: false, error }));
    case 'end':
      if (it.status === 'ended') return no('err.status');
      act({ type: 'end' });
      service.stopTurns(it);
      return undefined;
    default: {
      const _exhaustive: never = op;
      throw new Error(`unknown op: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

/** All of it does not wait any longer; or one job alone, unless that is over. */
function goOn(service: IterateService, it: Iteration, n: number | undefined, say: SayErr): IteratePanelError | undefined {
  if (n !== undefined && !lineOf(it, n)) return { ok: false, error: say('err.stale'), conflict: true };
  service.dispatch(it.id, { type: 'go', ...(n !== undefined ? { n } : {}) });
  return undefined;
}

/** Without a number it is the only one there is: of several, one that does not say which is from a page that did not know. */
function skip(service: IterateService, it: Iteration, { item, reason }: Extract<JobOp, { op: 'skip' }>, say: SayErr): IteratePanelError | undefined {
  if (item === undefined && !it.lines.length) return { ok: false, error: say('err.status') };
  const job = item === undefined && it.lines.length > 1 ? undefined : jobOf(it, item);
  if (!job) return { ok: false, error: say('err.stale'), conflict: true };
  // Its turns first: what they end as is then no answer to anything that is due.
  service.stopTurns(it, job.n);
  const why = reason?.trim();
  service.dispatch(it.id, { type: 'skip', n: job.n, ...(why ? { reason: why } : {}) });
  return undefined;
}

/** What was begun, or taken off the list, since the page was read is a conflict, and nothing is changed. */
function performOnList(service: IterateService, it: Iteration, op: ListOp, say: SayErr): IteratePanelError | undefined {
  const act = (ev: IterateEvent): undefined => void service.dispatch(it.id, ev);
  const refusal = (n: number, what: 'move' | 'cross'): IteratePanelError | undefined => {
    const entry = it.entries.find((e) => e.n === n);
    if (entry && mayDo('person', what, entry)) return undefined;
    return { ok: false, error: say(entry?.state === 'doing' || entry?.state === 'waiting' ? `err.entry.${entry.state}` : 'err.entry.gone', { n }), conflict: true };
  };
  switch (op.op) {
    case 'add':
      return act({ type: 'add', text: op.text.trim(), ...(op.at !== undefined ? { at: op.at } : {}) });
    case 'when':
      return refusal(op.item, 'move') ?? act({ type: 'when', n: op.item, at: op.at });
    case 'verify':
      return performOnCheck(service, it, op, say);
    case 'move':
      return refusal(op.item, 'move') ?? (op.before === null ? undefined : refusal(op.before, 'move')) ?? act({ type: 'move', n: op.item, before: op.before });
    case 'cross': {
      const reason = op.reason?.trim();
      return refusal(op.item, 'cross') ?? act({ type: 'cross', n: op.item, ...(reason ? { reason } : {}) });
    }
    default: {
      const _exhaustive: never = op;
      throw new Error(`unknown op: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

/** … and so is one whose check is over: what that found stands. Somebody has to be there to check it, which nobody made sure of where nothing else is. */
function performOnCheck(service: IterateService, it: Iteration, op: Extract<ListOp, { op: 'verify' }>, say: SayErr): IteratePanelError | undefined {
  const n = op.item;
  const entry = it.entries.find((e) => e.n === n);
  if (!entry) return { ok: false, error: say('err.entry.gone', { n }), conflict: true };
  if (!mayDo('person', 'verify', entry) || judged(it, entry)) return { ok: false, error: say(unchecked(entry) ? 'err.entry.waiting' : 'err.entry.judged', { n }), conflict: true };
  const who = service.resolve(it, 'reviewer');
  if (op.need && !who.ok) return { ok: false, error: service.resolveText(who, it, 'reviewer') };
  return void service.dispatch(it.id, { type: 'verify', n, need: op.need });
}

/** A routine another page took away meanwhile is a conflict: written anew it would be back. */
function performOnRoutine(service: IterateService, it: Iteration, op: RoutineOp, say: SayErr): IteratePanelError | undefined {
  const { routines = [] } = it;
  if (op.id !== undefined && !routines.some((r) => r.id === op.id)) return { ok: false, error: say('err.routineGone'), conflict: true };
  if (op.op === 'routineDrop') return void service.dispatch(it.id, { type: 'routineDrop', id: op.id });
  if (op.id === undefined && routines.length >= ITERATE.routines) return { ok: false, error: say('err.routines', { max: ITERATE.routines }) };
  const error = cronError(service, op.cron, say);
  if (error) return { ok: false, error };
  const [cron, what, verify, done] = [op.cron, op.what, op.verify, op.done ?? ''].map((text) => text.trim()) as [string, string, string, string];
  const touches = [...new Set((op.touches ?? []).flatMap(placeOfText))];
  const id = op.id ?? newId((x) => !routines.some((r) => r.id === x));
  service.dispatch(it.id, { type: 'routine', routine: { id, cron, what, verify, ...(done ? { done } : {}), ...(touches.length ? { touches } : {}), ...(op.check !== undefined ? { check: op.check } : {}), ...(op.off ? { off: true as const } : {}) } });
  return undefined;
}

/** As `EntryBase.touches` has it, a directory with a slash at its end. */
function placeOfText(text: string): string[] {
  const at = projectPath(text);
  return at ? [text.trim().endsWith('/') ? `${at}/` : at] : [];
}

function performOnJob(service: IterateService, it: Iteration, op: JobOp, say: SayErr): IteratePanelError | undefined {
  const no = (key: IterateMessageKey, params?: Record<string, string | number>): IteratePanelError => ({ ok: false, error: say(key, params) });
  const act = (ev: IterateEvent): undefined => void service.dispatch(it.id, ev);
  switch (op.op) {
    case 'skip':
      return skip(service, it, op, say);
    case 'accept':
      return accept(service, it, op.items, say);
    case 'refuse':
      if (!op.reason.trim()) return no('err.reason');
      if (!waitingItems(it).some((i) => i.n === op.item)) return no('err.notWaiting', { n: op.item });
      return act({ type: 'refuse', n: op.item, reason: op.reason.trim() });
    case 'direction':
      if (!op.text.trim()) return no('err.noDirection');
      if (op.text.length > ITERATE.directionChars) return no('err.longDirection', { length: op.text.length, max: ITERATE.directionChars });
      if (op.version !== it.direction.version) return { ...no('err.stale'), conflict: true };
      return act({ type: 'direction', text: op.text });
    case 'dismiss':
      return it.asks.some((a) => a.id === op.ask) ? act({ type: 'dismiss', ask: op.ask, agree: op.agree }) : { ...no('err.stale'), conflict: true };
    default: {
      const _exhaustive: never = op;
      throw new Error(`unknown op: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

async function resume(service: IterateService, it: Iteration, say: SayErr): Promise<IteratePanelError | undefined> {
  if (it.status !== 'paused' && it.status !== 'ended') return { ok: false, error: say('err.status') };
  try {
    // The person may have deleted it, which is one of the things it pauses for.
    await service.topics.open(it, 'main');
  } catch (e) {
    return { ok: false, error: message(e) };
  }
  // What fell in the pause goes on record as that first.
  service.takeDue(it.id);
  service.dispatch(it.id, { type: 'resume' });
  return undefined;
}

function accept(service: IterateService, it: Iteration, items: readonly number[], say: SayErr): IteratePanelError | undefined {
  const waiting = new Set(waitingItems(it).map((i) => i.n));
  const missing = items.find((n) => !waiting.has(n));
  if (missing !== undefined) return { ok: false, error: say('err.notWaiting', { n: missing }), conflict: true };
  for (const n of items) service.dispatch(it.id, { type: 'accept', n });
  return undefined;
}

async function remove(service: IterateService, it: Iteration, shown: readonly number[], say: SayErr): Promise<IteratePanelError | { ok: true; deleted: true; left?: string }> {
  const waiting = waitingItems(it).map((i) => i.n);
  if (waiting.length !== shown.length || waiting.some((n) => !shown.includes(n))) return { ok: false, error: say('err.stale'), conflict: true };
  // One whose machine is no longer configured can still go: nothing else would ever let it.
  if (service.offline(it) && service.deps.machine(it.project.host)) return { ok: false, error: say('err.machine', { host: it.project.host }) };
  let files: string | undefined;
  try {
    files = await service.remove(it);
  } catch (e) {
    return { ok: false, error: scrub(message(e)) };
  }
  console.log(`[iterate] ${it.id} (${it.name}) was deleted from the web UI${files ? `; left in ${it.home}: ${files.replace(/\n/g, ', ')}` : ''}`);
  return { ok: true, deleted: true, ...(files ? { left: say('left', { files, dir: it.project.host === 'local' ? it.home : `${it.project.host}:${it.home}` }) } : {}) };
}

const freeId = (service: IterateService): string => newId((id) => service.deps.store.free(id));

function newId(isFree: (id: string) => boolean): string {
  for (;;) {
    const id = Array.from({ length: 6 }, () => LETTERS[randomInt(LETTERS.length)]).join('');
    if (isFree(id)) return id;
  }
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
