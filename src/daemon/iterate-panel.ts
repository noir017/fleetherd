import { randomInt } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { agentCatalog, agentGroups } from '../core/agent-menu.js';
import { localeOf } from '../core/i18n/index.js';
import { tIterate, type IterateMessageKey } from '../core/i18n/iterate.js';
import { asSeen } from '../core/iterate-entries.js';
import { mayDo, waitOf, type EntryWait } from '../core/iterate-list.js';
import { briefOf, briefSteps, clip, mentions } from '../core/iterate-record.js';
import {
  askedOf,
  DEFAULT_ITERATE_SETTINGS,
  ITERATE,
  jobOf,
  newIteration,
  ROLES,
  shelfOf,
  topicIds,
  waitingItems,
  type IterateEntry,
  type IterateRules,
  type IterateSettings,
  type Iteration,
  type Role,
  type RoleChoice,
} from '../core/iterate.js';
import type { IterateEvent } from '../core/iterate-reduce.js';
import { asksPerson } from '../core/permission-levels.js';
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
      };
    },
    create: async (input) => {
      const r = await create(service, platform, input, say);
      return typeof r === 'string' ? { ok: false, error: r } : done(r.id);
    },
    edit: async (id, change) => {
      const it = mine(id);
      if (!it) return gone();
      const problem = rolesProblem(service, { ...it, roles: { ...it.roles, ...change.roles } }, change);
      if (problem) return { ok: false, error: problem };
      service.dispatch(id, { type: 'settings', ...change, ...(change.settings ? { settings: filled(change.settings) } : {}) });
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

function itemOf(i: IterateEntry): IteratePanelItem {
  const topics = topicIds(i);
  return {
    n: i.n,
    title: i.title,
    ...askedOf(i),
    state: i.shelf ?? 'waiting',
    ...(i.note ? { note: i.note } : {}),
    reason: i.verdict?.reason ?? '',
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
  return asSeen(it.entries, facts.now).map((e) => entryOf(e, waitOf(e, it.entries, facts), taskName));
}

function entryOf(i: IterateEntry, wait: EntryWait | undefined, taskName: TaskName): IteratePanelEntry {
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
    crossable: mayDo('person', 'cross', i),
    sentBack: i.sentBack,
    ...(i.picked ? { picked: i.picked } : {}),
    ...(i.steps ? { steps: briefSteps(i.steps) } : {}),
    ...(i.state === 'waiting' ? { item: itemOf(i) } : {}),
  };
}

async function detailOf(service: IterateService, it: Iteration, taskName: TaskName): Promise<IteratePanelDetail> {
  const roleOf = (role: Role): IteratePanelDetail['roles'][Role] => {
    const r = service.resolve(it, role);
    return { choice: it.roles[role], ...(r.ok ? { now: r.value } : { problem: service.resolveText(r, it, role) }) };
  };
  return {
    row: rowOf(service, it),
    direction: it.direction,
    page: await readPage(service, it),
    settings: it.settings,
    roles: { main: roleOf('main'), worker: roleOf('worker'), reviewer: roleOf('reviewer') },
    shelf: shelfOf(it).map(itemOf),
    entries: entriesOf(service, it, taskName),
    asks: it.asks,
    recent: it.recent,
    ...(it.spent ? { spent: it.spent } : {}),
    createdAt: it.createdAt,
  };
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
    const project = { host, dir: found.dir, branch: found.branch, ...(found.remote ? { remote: found.remote } : {}) };
    const other = onProject(service, project);
    return other ? say('err.taken', { name: other.name }) : { project, home };
  } catch (e) {
    return say('err.project', { why: scrub(message(e)) });
  }
}

/** The iteration that works on a project now: two would merge past each other. */
function onProject(service: IterateService, project: Iteration['project'], but?: string): Iteration | undefined {
  return service.deps.store
    .list()
    .find((i) => i.id !== but && i.status !== 'ended' && i.project.host === project.host && i.project.dir === project.dir);
}

/** A rule that was emptied is none. */
function filled(settings: Partial<IterateSettings>): Partial<IterateSettings> {
  if (!settings.rules) return settings;
  const [work, check] = [settings.rules.work?.trim(), settings.rules.check?.trim()];
  const rules: IterateRules = { ...(work ? { work } : {}), ...(check ? { check } : {}) };
  return { ...settings, rules: work || check ? rules : undefined };
}

async function create(service: IterateService, platform: string, input: IteratePanelNew, say: SayErr): Promise<Iteration | string> {
  const { deps } = service;
  if (!deps.platforms.get(platform)?.capabilities.thread) return say('err.noTopics');
  const direction = input.direction?.trim() ?? '';
  if (direction.length > ITERATE.directionChars) return say('err.longDirection', { length: direction.length, max: ITERATE.directionChars });
  const at = await findProject(service, input, say);
  if (typeof at === 'string') return at;
  const id = freeId(service);
  const it = newIteration(
    {
      id,
      name: input.name?.trim() || path.posix.basename(at.project.dir),
      project: at.project,
      home: path.posix.join(at.home, '.fleetherd', 'iterate', id),
      platform,
      roles: input.roles,
      settings: input.settings && filled(input.settings),
      direction,
    },
    deps.clock.now()
  );
  const problem = rolesProblem(service, it, { roles: it.roles });
  if (problem) return problem;
  // Looking at the project took a while, and a second request may have been quicker.
  const other = onProject(service, it.project);
  if (other) return say('err.taken', { name: other.name });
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

/** Why one of the roles being changed cannot work here, or undefined. */
function rolesProblem(service: IterateService, it: Pick<Iteration, 'roles' | 'project'>, change: IteratePanelEdit): string | undefined {
  for (const role of ROLES) {
    if (!change.roles?.[role]) continue;
    const r = service.resolve(it as { roles: Record<Role, RoleChoice>; project: Iteration['project'] }, role);
    if (!r.ok) return service.resolveText(r, it, role);
  }
  return undefined;
}

type Op = Exclude<IteratePanelOp, { op: 'delete' }>;
type JobOp = Extract<Op, { op: 'skip' | 'accept' | 'refuse' | 'direction' | 'dismiss' }>;
type ListOp = Extract<Op, { op: 'add' | 'move' | 'cross' }>;
const isJobOp = (op: Op): op is JobOp => op.op === 'skip' || op.op === 'accept' || op.op === 'refuse' || op.op === 'direction' || op.op === 'dismiss';

/** The state change a page asks for, or why not. */
function perform(service: IterateService, it: Iteration, op: Op, say: SayErr): IteratePanelError | undefined | Promise<IteratePanelError | undefined> {
  if (isJobOp(op)) return performOnJob(service, it, op, say);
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
      return it.status === 'running' ? act({ type: op.op }) : no('err.status');
    case 'resume':
      return resume(service, it, say);
    case 'clear':
      return service.clearChat(it.id, 'page').then((error) => (error === undefined ? undefined : { ok: false, error }));
    case 'end':
      if (it.status === 'ended') return no('err.status');
      act({ type: 'end' });
      service.stopTurns(it);
      return undefined;
    case 'add':
    case 'move':
    case 'cross':
      return performOnList(service, it, op, say);
    default: {
      const _exhaustive: never = op;
      throw new Error(`unknown op: ${JSON.stringify(_exhaustive)}`);
    }
  }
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
      return act({ type: 'add', text: op.text.trim() });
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

function performOnJob(service: IterateService, it: Iteration, op: JobOp, say: SayErr): IteratePanelError | undefined {
  const no = (key: IterateMessageKey, params?: Record<string, string | number>): IteratePanelError => ({ ok: false, error: say(key, params) });
  const act = (ev: IterateEvent): undefined => void service.dispatch(it.id, ev);
  switch (op.op) {
    case 'skip': {
      if (!jobOf(it)) return no('err.status');
      const reason = op.reason?.trim();
      // Its turns first: what they end as is then no answer to anything that is due.
      service.stopTurns(it, ['worker', 'reviewer']);
      return act({ type: 'skip', ...(reason ? { reason } : {}) });
    }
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
  // Another one may have taken the project while this one was over.
  const other = onProject(service, it.project, it.id);
  if (it.status === 'ended' && other) return { ok: false, error: say('err.taken', { name: other.name }) };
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

function freeId(service: IterateService): string {
  for (;;) {
    const id = Array.from({ length: 6 }, () => LETTERS[randomInt(LETTERS.length)]).join('');
    if (service.deps.store.free(id)) return id;
  }
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
