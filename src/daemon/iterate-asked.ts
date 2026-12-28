import { findAgent, type Config } from '../config/schema.js';
import { fenced, inlineCode } from '../core/code-fence.js';
import { needsConfirm } from '../core/confirm.js';
import { formatTarget, type ConversationAddress } from '../core/conversation.js';
import { localeOf } from '../core/i18n/index.js';
import { tIterate, type IterateMessageKey } from '../core/i18n/iterate.js';
import { listRefusal, parseHandIn } from '../core/iterate-hand-in.js';
import type { EntryOrigin } from '../core/iterate-list.js';
import { changesOf, isBlock, labelOf, needsTap, OF_COPIES, readTyped, settledWith, typedOf, TYPED, valueText, type Changed, type SettingsEdit, type TypedName } from '../core/iterate-typed.js';
import { DEFAULT_ITERATE_SETTINGS, inPlace, ROLES, type HandIn, type Iteration, type Role } from '../core/iterate.js';
import { DEFAULT_ASK_TIMEOUT_MS, type IterateAskedAction, type IterateListAskedAction, type IterateOp, type IterateTextResult } from '../ipc/protocol.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { IterateTyped } from '../types.js';
import type { ConversationRegistry } from './conversation.js';
import type { CrossSessionDeps, CrossSessionSource } from './cross-session.js';
import { GatewayStopping } from './daemon-context.js';
import type { ExternalTopics } from './external-topics.js';
import { addIteration, editIteration, editProblem, planIteration, resumeIteration, resumeProblem, startIteration, startProblem, type SayErr } from './iterate-edit.js';
import { performOnList, performPanelOp, performPause } from './iterate-panel.js';
import type { IterateService } from './iterate-service.js';

/**
 * `fleetherd iterate set | new | start | resume`: what an agent does with an iteration for the person (AGENTS.md
 * security invariant 6; decided with the operator on 2026-12-25). At once only out of a turn they wrote something in; else, and
 * always for what is run on their machine and for checking nothing, once they tap a card that shows all of it. What is
 * checked of it is the page's own (iterate-edit.ts). Taking work, turning it down, the direction, routines, clearing,
 * ending and deleting are not here, and are not to be.
 */

export interface AskedDeps {
  readonly config: Config;
  readonly platforms: ReadonlyMap<string, PlatformAdapter>;
  readonly registry: Pick<ConversationRegistry, 'askedByPerson' | 'askedByPlugin' | 'boundAgentOf' | 'conversationAt' | 'conversationTitle' | 'scheduledChoices'>;
  readonly externalTopics: Pick<ExternalTopics, 'get'>;
  readonly iterates: IterateService;
  readonly askButtons: CrossSessionDeps['askButtons'];
}

/** What whoever asks may do: `tap`, once the person said yes on a card; `own`, with that iteration alone. */
interface Leave {
  tap: boolean;
  /** Under a coordination topic opened by an external caller: always waits, whatever `delegation.confirm` says (invariant 11). */
  outside?: true;
  own?: string;
}

/** One thing the person is shown, and reads again in the main topic. */
interface Row {
  label: string;
  from?: string;
  to: string;
  /** Both ends stand in blocks of their own. */
  block?: true;
}

type CardDeed = 'set' | 'new' | 'start' | 'resume' | 'add' | 'move' | 'decline' | 'pause';
type PanelDeed = IterateOp['op'];
type Deed = CardDeed | PanelDeed;
type AskedOrListAction = IterateAskedAction | IterateListAskedAction;

/** What is to be done, looked at as things stand now. */
interface Plan {
  /** Its name and where its project is, for the card. */
  name: string;
  at: string;
  /** Entry number for move / decline cards. */
  item?: number;
  rows: Row[];
  /** What tells this from the same again: a pause from the next one. */
  since?: number;
  /** For whoever asks, it waits for a tap. */
  tap: boolean;
  /** Which iteration it was, and what to tell the agent; throws where it did not go through. */
  carryOut(): Promise<{ it: Iteration; done: string; log: string }>;
}

type AskHow = 'tapped' | 'auto' | 'asked';
const HOW_LOG: Record<AskHow, string> = { tapped: 'after a tap', auto: 'confirmation off', asked: 'asked by the person' };
const howOf = (tap: boolean, rawTap: boolean): AskHow => (tap ? 'tapped' : rawTap ? 'auto' : 'asked');

function deedOf(action: AskedOrListAction): Deed {
  if (action.kind === 'iterate-hand-in') return action.words[0]!.toLowerCase() as 'add' | 'move' | 'decline' | 'pause';
  if (action.kind === 'iterate-op') return action.op.op;
  return action.kind.slice('iterate-'.length) as 'set' | 'new' | 'start' | 'resume';
}

function checkAskedScope(ctx: AskedDeps, action: AskedOrListAction, leave: Leave, deed: Deed, say: SayErr): void {
  if (leave.own !== undefined && (action.kind === 'iterate-new' || (action.id !== undefined && action.id !== leave.own))) {
    throw new Error(say('asked.own'));
  }
  // Security invariant 6 (operator decision 2026-12-27): panel ops are only available with confirmation off, and never from external coordination topics.
  if (action.kind === 'iterate-op' && (leave.outside || ctx.config.delegation.confirm !== false)) {
    throw new Error(say('refuse.persons', { word: deed }));
  }
}

export async function askIteration(ctx: AskedDeps, action: AskedOrListAction, source: CrossSessionSource): Promise<IterateTextResult> {
  const say: SayErr = (key, params) => tIterate(localeOf(ctx.config), key, params);
  // Before anything is waited for: the turn that asks may be over by then, and another one begun.
  const leave = leaveOf(ctx, source, say);
  const deed = deedOf(action);
  checkAskedScope(ctx, action, leave, deed, say);
  const askedByPerson = source.conversationId !== undefined && ctx.registry.askedByPerson(source.conversationId);
  const look = planner(ctx, action, source, leave, askedByPerson, say);
  const plan = await look();
  const rawTap = leave.tap || plan.tap;
  const tap = leave.outside ? true : needsConfirm(ctx.config.delegation.confirm, rawTap);
  if (tap && action.kind !== 'iterate-op') {
    const cardDeed = deed as CardDeed;
    await tapped(ctx, source, cardOf(ctx, source, cardDeed, plan, say), say(`asked.yes.${cardDeed}`), say);
  }
  try {
    // Up to an hour later: what they said yes to is what the card showed, and nothing else.
    const now = tap ? await look() : plan;
    if (JSON.stringify([now.rows, now.since]) !== JSON.stringify([plan.rows, plan.since])) throw new Error(say('asked.moved', { id: leave.own ?? ('id' in action ? action.id : undefined) ?? '' }).trim());
    const { it, done, log } = await now.carryOut();
    const who = whoOf(ctx, source, it, say);
    const how = howOf(tap, rawTap);
    ctx.iterates.topics.post(it, [say(`asked.note.${deed}`, { who, how: say(`asked.how.${how}`) }), ...rowLines(now.rows, say)].join('\n\n'));
    console.log(`[iterate] ${it.id}: ${deed} by ${agentOf(ctx, source)} in ${source.conversationId}, ${HOW_LOG[how]}: ${log}`);
    return { text: done };
  } catch (e) {
    // They are told where they tapped: whoever asked may have given up waiting long ago.
    if (tap) void source.adapter.sendMessage(source.address, say('asked.failed', { why: messageOf(e) })).catch(() => undefined);
    throw e;
  }
}

// ───────────────────────────── who may ─────────────────────────────

/** The table of security invariant 6. A refusal shows no card: nobody is to be asked again and again for what is not to be. */
function leaveOf(ctx: AskedDeps, source: CrossSessionSource, say: SayErr): Leave {
  const { registry, iterates, externalTopics } = ctx;
  const { conversationId: from, platformId } = source;
  const no = (key: IterateMessageKey): never => {
    throw new Error(say(key));
  };
  if (source.external) no('asked.external');
  if (from === undefined) throw new Error('cannot tell which conversation this came from (conversation expired?)');
  const asked = registry.askedByPerson(from);
  const seat = iterates.roleOf(from);
  const above = ancestors(source);
  const over = seat ?? firstOf(above, (at) => {
    const key = registry.conversationAt(platformId, at)?.key;
    return key === undefined ? undefined : iterates.roleOf(key);
  });
  // A main topic that another took the place of is nobody's desk any more.
  if (over && (over.role !== 'main' || (seat && !iterates.topics.sits(seat, from)))) no('asked.role');
  if (!asked && registry.askedByPlugin(from)) no('asked.plugin');
  // Its words would go to agents that are not private, as with a message or a sub-task of its own.
  if (findAgent(ctx.config, agentOf(ctx, source))?.private) no('asked.private');
  if (seat) return { tap: !asked, own: seat.id };
  // A sub-agent of the main agent has no more to say than any other, and that about this iteration alone.
  if (over) return { tap: true, own: over.id };
  // What a caller from outside opened always waits, as its sub-agents do (security invariant 11).
  const outside = [source.address, ...above].some((at) => externalTopics.get(platformId, at) !== undefined);
  return { tap: !asked || outside, ...(outside ? { outside: true as const } : {}) };
}

/** The topics above this one, nearest first; a record that loops ends. */
function ancestors({ adapter, address }: CrossSessionSource, limit = 64): ConversationAddress[] {
  const out: ConversationAddress[] = [];
  for (let at = adapter.topics?.parentOf(address); at !== undefined && out.length < limit; at = adapter.topics?.parentOf(at)) out.push(at);
  return out;
}

function firstOf<T, R>(list: readonly T[], of: (x: T) => R | undefined): R | undefined {
  for (const x of list) {
    const found = of(x);
    if (found !== undefined) return found;
  }
  return undefined;
}

const agentOf = (ctx: AskedDeps, { conversationId }: CrossSessionSource): string => (conversationId && ctx.registry.boundAgentOf(conversationId)) ?? ctx.config.routing.default;

// ───────────────────────────── what is to be done ─────────────────────────────

/** Looks at the action as things stand whenever it is called: once before the person is asked, and once after. */
function planner(ctx: AskedDeps, action: AskedOrListAction, source: CrossSessionSource, leave: Leave, askedByPerson: boolean, say: SayErr): () => Promise<Plan> {
  const models = modelsOf(ctx, source);
  if (action.kind === 'iterate-new') return () => planNew(ctx, action, source, models, say);
  const id = action.id ?? leave.own;
  if (id === undefined) throw new Error(say(action.kind === 'iterate-op' ? 'asked.whichOp' : 'asked.which'));
  const found = (): Iteration => {
    const it = ctx.iterates.get(id);
    if (!it) throw new Error(say('err.gone'));
    return it;
  };
  if (action.kind === 'iterate-hand-in') return async () => planList(ctx, found(), action, source, askedByPerson, say);
  if (action.kind === 'iterate-op') return async () => planOp(ctx, found(), action.op, say);
  if (action.kind === 'iterate-set') return () => planSet(ctx, found, action.typed, models, say);
  return async () => (action.kind === 'iterate-start' ? planStart(ctx, found(), source, say) : planResume(ctx, found(), say));
}

type Models = (edit: SettingsEdit) => Promise<SettingsEdit>;

/** The page has a list to choose a model from. Whoever types one is told of a slip while they can still put it right, and what they typed by its title is kept by its id. */
function modelsOf(ctx: AskedDeps, source: CrossSessionSource): Models {
  const known = new Map<string, string>();
  return async (edit) => {
    const roles = { ...edit.roles };
    for (const role of ROLES) {
      const choice = roles[role];
      if (!choice || choice.follow || !choice.model) continue;
      const key = JSON.stringify([choice.agent, choice.model]);
      if (!known.has(key)) {
        const r = await ctx.registry.scheduledChoices(choice.agent, { model: choice.model }, source.conversationId);
        if (!r.ok) throw new Error(r.error);
        known.set(key, r.value.model ?? choice.model);
      }
      roles[role] = { ...choice, model: known.get(key)! };
    }
    return edit.roles ? { ...edit, roles } : edit;
  };
}

function read(typed: IterateTyped, now: Parameters<typeof readTyped>[1], ctx: AskedDeps): SettingsEdit {
  const r = readTyped(typed, now, localeOf(ctx.config));
  if (!r.ok) throw new Error(r.error);
  // Security invariant 6: dailyTokenBudget may only be set, raised, or cleared by a person on the page.
  if (r.edit.settings?.dailyTokenBudget !== undefined) throw new Error('dailyTokenBudget can only be changed on the web UI settings page');
  return r.edit;
}

async function planSet(ctx: AskedDeps, found: () => Iteration, typed: IterateTyped, models: Models, say: SayErr): Promise<Plan> {
  if (!Object.keys(typed).length) throw new Error(say('asked.nothing'));
  const { iterates } = ctx;
  const checked = (): SettingsEdit => {
    const edit = read(typed, found(), ctx);
    const problem = editProblem(iterates, found(), edit, say);
    if (problem) throw new Error(problem);
    return edit;
  };
  const { roles } = await models(checked());
  // An agent may have taken its time to tell its models: half of a setting that stays is as it is now.
  const it = found();
  const edit = { ...checked(), ...(roles ? { roles } : {}) };
  const changes = changesOf(it, settledWith(it, edit));
  if (!changes.length) throw new Error(say('asked.same'));
  return {
    name: it.name,
    at: placeOf(it),
    rows: changes.map((c) => rowOf(ctx, it, c, edit)),
    tap: needsTap(changes),
    carryOut: async () => {
      editIteration(iterates, it.id, edit);
      const now = iterates.get(it.id) ?? it;
      const lines = changes.map(({ option, from, to }) => `- ${option}: ${flat(from)} → ${flat(to)}`).join('\n');
      return { it: now, done: say('asked.done.set', { name: now.name, id: it.id, changes: lines }), log: logOf(changes) };
    },
  };
}

async function planNew(ctx: AskedDeps, action: Extract<IterateAskedAction, { kind: 'iterate-new' }>, source: CrossSessionSource, models: Models, say: SayErr): Promise<Plan> {
  const { iterates } = ctx;
  const platform = roomOf(ctx, source);
  if (platform === undefined) throw new Error(say('err.noTopics'));
  const blank = { name: '', roles: { main: { follow: true }, worker: { follow: true }, reviewer: { follow: true } }, settings: DEFAULT_ITERATE_SETTINGS } as const;
  const edit = read(action.typed, blank, ctx);
  const here = action.inPlace === true;
  const host = action.host ?? findAgent(ctx.config, agentOf(ctx, source))?.host ?? 'local';
  const input = { ...edit, dir: action.dir, ...(here ? { inPlace: true } : {}), ...(host !== 'local' && host !== 'gateway' ? { host } : {}), ...(action.direction !== undefined ? { direction: action.direction.replace(/\r/g, '') } : {}) };
  const checked = await planIteration(iterates, platform, input, say);
  if (typeof checked === 'string') throw new Error(checked);
  const it = { ...checked, roles: { ...checked.roles, ...(await models(edit)).roles } };
  const changes = changesOf({ ...blank, name: it.name }, it);
  // Which agents it will have is said whether they were chosen or not.
  const rows = [
    settingRow(ctx, 'name', it.name),
    ...(here ? [placeRow(say)] : []),
    ...ROLES.map((role) => ({ label: labelOf(role, localeOf(ctx.config)), to: roleText(ctx, it, role) })),
    ...changes.filter(({ option }) => !(ROLES as readonly TypedName[]).includes(option)).map(({ option, to }) => settingRow(ctx, option, to)),
    directionRow(it, say),
  ];
  return {
    name: it.name,
    at: placeOf(it),
    rows,
    // Nothing its agents do there waits for the person, or can be taken back.
    tap: here || needsTap(changes),
    carryOut: async () => {
      const error = await addIteration(iterates, it);
      if (error) throw new Error(error);
      const now = iterates.get(it.id) ?? it;
      const topic = now.topics.main ? formatTarget(now.platform, now.topics.main) : '';
      return { it: now, done: say(it.direction.text ? 'asked.done.new' : 'asked.done.draft', { name: it.name, id: it.id, at: placeOf(it), topic }), log: `${placeOf(it)}; ${logOf(changes)}` };
    },
  };
}

function planStart(ctx: AskedDeps, it: Iteration, source: CrossSessionSource, say: SayErr): Plan {
  const problem = startProblem(it, say);
  if (problem) throw new Error(problem);
  const typed = typedOf(it);
  return {
    name: it.name,
    at: placeOf(it),
    rows: [
      ...(inPlace(it) ? [placeRow(say)] : []),
      ...ROLES.map((role) => ({ label: labelOf(role, localeOf(ctx.config)), to: roleText(ctx, it, role) })),
      ...TYPED.filter((option) => option !== 'name' && !(inPlace(it) && OF_COPIES.has(option)) && !(ROLES as readonly TypedName[]).includes(option)).map((option) => settingRow(ctx, option, typed[option])),
      directionRow(it, say),
    ],
    tap: false,
    carryOut: async () => {
      startIteration(ctx.iterates, it, source.conversationId);
      ctx.iterates.poke(it.id);
      return { it: ctx.iterates.get(it.id) ?? it, done: say('asked.done.start', { name: it.name, id: it.id }), log: 'draft → running' };
    },
  };
}

function planResume(ctx: AskedDeps, it: Iteration, say: SayErr): Plan {
  const problem = resumeProblem(it, say);
  if (problem) throw new Error(problem);
  const why = it.pause ? [say(`pause.${it.pause.why}`), it.pause.note ?? ''].filter(Boolean).join(': ') : '';
  const was = why ? `${it.status} (${why})` : it.status;
  return {
    name: it.name,
    at: placeOf(it),
    rows: [{ label: say('asked.status'), from: was, to: 'running' }],
    since: it.pause?.at,
    tap: false,
    carryOut: async () => {
      const error = await resumeIteration(ctx.iterates, it, say);
      if (error) throw new Error(error);
      ctx.iterates.poke(it.id);
      return { it: ctx.iterates.get(it.id) ?? it, done: say('asked.done.resume', { name: it.name, id: it.id }), log: `${it.status} → running` };
    },
  };
}

/** The web UI an iteration's topics are on: the one it is asked for on, or the first there is. */
function roomOf(ctx: AskedDeps, { adapter, platformId }: CrossSessionSource): string | undefined {
  return adapter.platformType === 'webui' ? platformId : [...ctx.platforms].find(([, a]) => a.platformType === 'webui')?.[0];
}

const placeOf = ({ project }: Pick<Iteration, 'project'>): string => `${project.host === 'local' ? '' : `${project.host}:`}${project.dir}`;

// ───────────────────────────── what the person reads ─────────────────────────────

/** Who a role is, and for one that follows the default who that is now: on a card they say yes to somebody. */
function roleText(ctx: AskedDeps, it: Pick<Iteration, 'roles' | 'project'>, role: Role): string {
  const locale = localeOf(ctx.config);
  const typed = typedOf({ name: '', roles: it.roles, settings: DEFAULT_ITERATE_SETTINGS })[role];
  const now = ctx.iterates.roleNow(it, role);
  const value = valueText(role, typed, locale);
  return typed === now ? value : tIterate(locale, 'value.now', { value, now: inlineCode(now) });
}

function rowOf(ctx: AskedDeps, it: Iteration, { option, from, to }: Changed, edit: SettingsEdit): Row {
  const label = labelOf(option, localeOf(ctx.config));
  if (option === 'main' || option === 'worker' || option === 'reviewer') {
    return { label, from: roleText(ctx, it, option), to: roleText(ctx, { ...it, roles: { ...it.roles, ...edit.roles } }, option) };
  }
  return { ...settingRow(ctx, option, to), from: said(ctx, option, from) };
}

const said = (ctx: AskedDeps, option: TypedName, value: string): string => (isBlock(option) && value ? value : valueText(option, value, localeOf(ctx.config)));

const settingRow = (ctx: AskedDeps, option: TypedName, to: string): Row => ({ label: labelOf(option, localeOf(ctx.config)), to: said(ctx, option, to), ...(isBlock(option) ? { block: true as const } : {}) });

const placeRow = (say: SayErr): Row => ({ label: say('setting.place'), to: say('value.place.here') });

const directionRow = (it: Pick<Iteration, 'direction'>, say: SayErr): Row => ({ label: say('asked.direction'), to: it.direction.text || say('asked.direction.none'), block: true });

/** What others wrote cannot pass for a line of the card: a text stands in a block nothing in it closes, and the rest on one line. */
function rowLines(rows: readonly Row[], say: SayErr): string[] {
  const lines = rows.map(({ label, from, to, block }) => {
    if (!block) return `**${label}**: ${from === undefined ? '' : `${flat(from)} → `}${flat(to)}`;
    return from === undefined ? `**${label}**:\n${shown(to)}` : `**${label}**, ${say('asked.was')}:\n${shown(from)}\n${say('asked.becomes')}:\n${shown(to)}`;
  });
  const folded = rows.some(({ from = '', to, block }) => block && (folds(from) !== from || folds(to) !== to));
  return folded ? [...lines, say('asked.goesOn')] : lines;
}

const shown = (text: string): string => fenced(folds(text));

/** How wide a line of a block may be. */
const COLUMNS = 60;

/** A block does not wrap, and nobody says yes to what is out of sight to its right: a long line goes on in the next, under a mark. */
function folds(text: string): string {
  return text.split('\n').map((line) => {
    let [out, at] = ['', 0];
    for (const ch of line) {
      const wide = ch === '\t' ? 4 : ch > '\u2e7f' ? 2 : 1;
      if (at + wide > COLUMNS) [out, at] = [`${out}\n↪ `, 2];
      out += ch;
      at += wide;
    }
    return out;
  }).join('\n');
}

const flat = (text: string): string => text.replace(/\s*\n\s*/g, ' ⏎ ') || '""';
const logOf = (changes: readonly Changed[]): string => changes.map(({ option, from, to }) => `${option} ${JSON.stringify(from)} → ${JSON.stringify(to)}`).join(', ') || 'as by default';

function originOf(ctx: AskedDeps, source: CrossSessionSource): EntryOrigin {
  const { conversationId, platformId, address, adapter } = source;
  const title = conversationId ? ctx.registry.conversationTitle(conversationId)?.trim() : undefined;
  return {
    agent: agentOf(ctx, source),
    topic: formatTarget(platformId, address),
    ...(adapter.platformType === 'webui' && address.thread ? { thread: address.thread } : {}),
    ...(title ? { title } : {}),
  };
}

function planList(ctx: AskedDeps, it: Iteration, action: IterateListAskedAction, source: CrossSessionSource, askedByPerson: boolean, say: SayErr): Plan {
  if (it.status === 'ended') throw new Error(say('refuse.ended'));
  const locale = localeOf(ctx.config);
  const word = action.words[0]?.toLowerCase();
  if (word === 'add' && action.each) return planAddEach(ctx, it, action.text, source, askedByPerson, say);
  const parsed = parseHandIn(action.words, action.text, locale, inPlace(it));
  if (!parsed.ok) throw new Error(parsed.error);
  const { hand } = parsed;
  if (hand.kind === 'add') return planAdd(ctx, it, hand, source, askedByPerson, say);
  if (hand.kind === 'move') return planMove(ctx, it, hand, say);
  if (hand.kind === 'decline') return planDecline(ctx, it, hand, say);
  if (hand.kind === 'pause') return planPause(ctx, it, hand, say);
  throw new Error(say('refuse.action', { word: word ?? '' }));
}

function planAddEach(ctx: AskedDeps, it: Iteration, raw: string, source: CrossSessionSource, askedByPerson: boolean, say: SayErr): Plan {
  const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) throw new Error(say('refuse.empty'));
  const entrySource = askedByPerson ? 'person' : 'main';
  const origin = originOf(ctx, source);
  return {
    name: it.name,
    at: placeOf(it),
    rows: [{ label: say('asked.yes.add'), to: lines.join('\n'), block: true }],
    tap: false,
    carryOut: async () => {
      const before = it.items;
      const err = performOnList(ctx.iterates, it, { op: 'add', text: raw, each: true, source: entrySource, origin }, say);
      if (err) throw new Error(err.error);
      ctx.iterates.poke(it.id);
      const now = ctx.iterates.get(it.id) ?? it;
      const ids = Array.from({ length: now.items - before }, (_, i) => `#${before + i + 1}`);
      const summary = ids.length === 1 ? say('took.rough', { n: now.items }) : say('took.addedMany', { count: ids.length, ids: ids.join(', ') });
      return { it: now, done: say('asked.done.list', { name: now.name, id: it.id, summary }), log: `add ${ids.join(', ')}` };
    },
  };
}

function planAdd(ctx: AskedDeps, it: Iteration, hand: Extract<HandIn, { kind: 'add' }>, source: CrossSessionSource, askedByPerson: boolean, say: SayErr): Plan {
  const entrySource = askedByPerson ? 'person' : 'main';
  const origin = originOf(ctx, source);
  const preview = hand.job ? hand.job.what : (hand.text ?? '');
  return {
    name: it.name,
    at: placeOf(it),
    rows: [{ label: say('asked.yes.add'), to: preview, block: true }],
    tap: false,
    carryOut: async () => {
      const err = performOnList(
        ctx.iterates,
        it,
        { op: 'add', ...(hand.job ? { job: hand.job } : { text: hand.text ?? '' }), source: entrySource, origin },
        say
      );
      if (err) throw new Error(err.error);
      ctx.iterates.poke(it.id);
      const now = ctx.iterates.get(it.id) ?? it;
      const n = now.items;
      const summary = say(hand.job || inPlace(now) ? 'took.queued' : 'took.rough', { n });
      return { it: now, done: say('asked.done.list', { name: now.name, id: it.id, summary }), log: `add #${n}` };
    },
  };
}

function planMove(ctx: AskedDeps, it: Iteration, hand: Extract<HandIn, { kind: 'move' }>, say: SayErr): Plan {
  const locale = localeOf(ctx.config);
  const refused = listRefusal(hand, it.entries, 'chat', locale, ctx.config.delegation.confirm);
  if (refused) throw new Error(refused);
  const entry = it.entries.find((e) => e.n === hand.n)!;
  const where = hand.to === 'first' ? say('asked.move.first') : hand.to === 'last' ? say('asked.move.last') : say('asked.move.before', { n: hand.to.before });
  const before = hand.to === 'first' ? 'first' : hand.to === 'last' ? null : hand.to.before;
  return {
    name: it.name,
    at: placeOf(it),
    item: hand.n,
    rows: [{ label: say('asked.yes.move'), to: `${say('asked.list.item', { n: entry.n, title: entry.title })} → ${where}` }],
    tap: false,
    carryOut: async () => {
      const err = performOnList(ctx.iterates, it, { op: 'move', item: hand.n, before }, say);
      if (err) throw new Error(err.error);
      ctx.iterates.poke(it.id);
      const now = ctx.iterates.get(it.id) ?? it;
      const summary = say('took.move', { n: hand.n });
      return { it: now, done: say('asked.done.list', { name: now.name, id: it.id, summary }), log: `move #${hand.n} ${where}` };
    },
  };
}

function planDecline(ctx: AskedDeps, it: Iteration, hand: Extract<HandIn, { kind: 'decline' }>, say: SayErr): Plan {
  if (hand.n === undefined) throw new Error(say('refuse.number', { word: hand.title ?? '' }));
  const locale = localeOf(ctx.config);
  const refused = listRefusal(hand, it.entries, 'chat', locale, ctx.config.delegation.confirm);
  if (refused) throw new Error(refused);
  const entry = it.entries.find((e) => e.n === hand.n)!;
  const n = hand.n;
  return {
    name: it.name,
    at: placeOf(it),
    item: n,
    rows: [
      { label: say('asked.yes.decline'), to: say('asked.list.item', { n: entry.n, title: entry.title }) },
      { label: say('asked.list.why', { why: '' }).replace(/[:：]\s*$/, ''), to: hand.why, block: true },
    ],
    tap: false,
    carryOut: async () => {
      const err = performOnList(ctx.iterates, it, { op: 'cross', item: n, reason: hand.why, byAgent: true }, say);
      if (err) throw new Error(err.error);
      ctx.iterates.poke(it.id);
      const now = ctx.iterates.get(it.id) ?? it;
      const summary = say('took.crossed', { n });
      return { it: now, done: say('asked.done.list', { name: now.name, id: it.id, summary }), log: `decline #${n}` };
    },
  };
}

function planPause(ctx: AskedDeps, it: Iteration, hand: Extract<HandIn, { kind: 'pause' }>, say: SayErr): Plan {
  if (it.status === 'paused') throw new Error(say('refuse.paused'));
  if (it.status !== 'running') throw new Error(say('err.status'));
  const rows: Row[] = [
    { label: say('asked.status'), from: it.status, to: 'paused' },
    ...(hand.why ? [{ label: say('asked.list.why', { why: '' }).replace(/[:：]\s*$/, ''), to: hand.why, block: true as const }] : []),
  ];
  return {
    name: it.name,
    at: placeOf(it),
    rows,
    tap: false,
    carryOut: async () => {
      const err = performPause(ctx.iterates, it, say, hand.why);
      if (err) throw new Error(err.error);
      ctx.iterates.poke(it.id);
      const now = ctx.iterates.get(it.id) ?? it;
      const summary = say('took.pause');
      return { it: now, done: say('asked.done.list', { name: now.name, id: it.id, summary }), log: 'running → paused' };
    },
  };
}

function planOp(ctx: AskedDeps, it: Iteration, op: IterateOp, say: SayErr): Plan {
  const labelOfItem = (n: number): string => {
    const entry = it.entries.find((e) => e.n === n);
    return entry ? say('asked.list.item', { n: entry.n, title: entry.title }) : `#${n}`;
  };
  const whyLabel = (): string => say('asked.list.why', { why: '' }).replace(/[:：]\s*$/, '');
  const rowsOf = (): Row[] => {
    switch (op.op) {
      case 'accept':
        return [{ label: say('asked.op.accept'), to: op.items.map((n) => `#${n}`).join(', ') }];
      case 'refuse':
        return [
          { label: say('asked.op.refuse'), to: labelOfItem(op.item) },
          { label: whyLabel(), to: op.reason.trim(), block: true },
        ];
      case 'back':
        return [
          { label: say('asked.op.back'), to: labelOfItem(op.item) },
          { label: say('asked.op.backText'), to: op.text.trim(), block: true },
        ];
      case 'skip': {
        const target = op.item ?? (it.lines.length === 1 ? it.lines[0]!.n : undefined);
        return [
          { label: say('asked.op.skip'), to: target !== undefined ? labelOfItem(target) : say('asked.op.all') },
          ...(op.reason?.trim() ? [{ label: whyLabel(), to: op.reason.trim(), block: true as const }] : []),
        ];
      }
      case 'go':
        return [{ label: say('asked.op.go'), to: op.item !== undefined ? labelOfItem(op.item) : say('asked.op.all') }];
      case 'after':
        return [{ label: say('asked.op.after'), to: it.settings.after ?? '', block: true }];
      default: {
        const _exhaustive: never = op;
        throw new Error(`unknown op: ${JSON.stringify(_exhaustive)}`);
      }
    }
  };
  return {
    name: it.name,
    at: placeOf(it),
    rows: rowsOf(),
    tap: true,
    carryOut: async () => {
      const skippedN = op.op === 'skip' ? (op.item ?? (it.lines.length === 1 ? it.lines[0]!.n : undefined)) : undefined;
      const err = await performPanelOp(ctx.iterates, it, op, say, true);
      if (err) throw new Error(err.error);
      const now = ctx.iterates.get(it.id) ?? it;
      switch (op.op) {
        case 'accept': {
          const items = op.items.map((n) => `#${n}`).join(', ');
          return { it: now, done: say('asked.done.accept', { name: now.name, id: it.id, items }), log: `accept ${items}` };
        }
        case 'refuse':
          return { it: now, done: say('asked.done.refuse', { name: now.name, id: it.id, n: op.item }), log: `refuse #${op.item}` };
        case 'back':
          return { it: now, done: say('asked.done.back', { name: now.name, id: it.id, n: op.item }), log: `back #${op.item}` };
        case 'skip':
          return { it: now, done: say('asked.done.skip', { name: now.name, id: it.id, n: skippedN ?? 0 }), log: `skip #${skippedN ?? ''}` };
        case 'go':
          return {
            it: now,
            done: op.item !== undefined ? say('asked.done.goItem', { name: now.name, id: it.id, n: op.item }) : say('asked.done.go', { name: now.name, id: it.id }),
            log: op.item !== undefined ? `go #${op.item}` : 'go',
          };
        case 'after':
          return { it: now, done: say('asked.done.after', { name: now.name, id: it.id }), log: 'after' };
        default: {
          const _exhaustive: never = op;
          throw new Error(`unknown op: ${JSON.stringify(_exhaustive)}`);
        }
      }
    },
  };
}

function cardOf(ctx: AskedDeps, source: CrossSessionSource, deed: CardDeed, plan: Plan, say: SayErr): string {
  const head = say(`asked.card.${deed}`, {
    who: agentOf(ctx, source),
    name: plan.name,
    at: `\`${plan.at}\``,
    ...(plan.item !== undefined ? { n: plan.item } : {}),
  });
  return [head, ...rowLines(plan.rows, say), say('asked.card.foot')].join('\n\n');
}

/** Which agent did it, and in which topic, with a link where that is on the web UI. */
function whoOf(ctx: AskedDeps, source: CrossSessionSource, it: Iteration, say: SayErr): string {
  const { conversationId, platformId, address, adapter } = source;
  if (conversationId !== undefined && ctx.iterates.roleOf(conversationId)?.id === it.id) return say('asked.who.main');
  const title = ((conversationId && ctx.registry.conversationTitle(conversationId)) || formatTarget(platformId, address)).replace(/[[\]\n]/g, ' ');
  return say('asked.who', { agent: agentOf(ctx, source), topic: adapter.platformType === 'webui' && address.thread ? `[${title}](?t=${address.thread})` : title });
}

/** Returns once the person said yes. Buttons alone count, and everything but the one is a no: a failure to ask among it. */
async function tapped(ctx: AskedDeps, source: CrossSessionSource, card: string, yes: string, say: SayErr): Promise<void> {
  const { adapter, address, conversationId } = source;
  if (!address.channel || !adapter.capabilities.buttons) throw new Error(say('asked.noCard', { why: '' }));
  const outcome = await ctx.askButtons(adapter, address, card, [yes, say('asked.cancel')], DEFAULT_ASK_TIMEOUT_MS, conversationId, { acceptsText: false }).catch((e: unknown) => {
    if (e instanceof GatewayStopping) throw e;
    throw new Error(say('asked.noCard', { why: `: ${messageOf(e)}` }));
  });
  if (outcome?.kind === 'option' && outcome.labels[0] === yes) return;
  throw new Error(say(outcome?.kind === 'timeout' ? 'asked.late' : 'asked.no'));
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
