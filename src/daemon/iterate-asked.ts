import { findAgent, type Config } from '../config/schema.js';
import { fenced, inlineCode } from '../core/code-fence.js';
import { needsConfirm } from '../core/confirm.js';
import { formatTarget, type ConversationAddress } from '../core/conversation.js';
import { localeOf } from '../core/i18n/index.js';
import { tIterate, type IterateMessageKey } from '../core/i18n/iterate.js';
import { changesOf, isBlock, labelOf, needsTap, OF_COPIES, readTyped, settledWith, typedOf, TYPED, valueText, type Changed, type SettingsEdit, type TypedName } from '../core/iterate-typed.js';
import { DEFAULT_ITERATE_SETTINGS, inPlace, ROLES, type Iteration, type Role } from '../core/iterate.js';
import { DEFAULT_ASK_TIMEOUT_MS, type IterateAskedAction, type IterateTextResult } from '../ipc/protocol.js';
import type { PlatformAdapter } from '../platform/adapter.js';
import type { IterateTyped } from '../types.js';
import type { ConversationRegistry } from './conversation.js';
import type { CrossSessionDeps, CrossSessionSource } from './cross-session.js';
import { GatewayStopping } from './daemon-context.js';
import type { ExternalTopics } from './external-topics.js';
import { addIteration, editIteration, editProblem, planIteration, resumeIteration, resumeProblem, startIteration, startProblem, type SayErr } from './iterate-edit.js';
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

type Deed = 'set' | 'new' | 'start' | 'resume';

/** What is to be done, looked at as things stand now. */
interface Plan {
  /** Its name and where its project is, for the card. */
  name: string;
  at: string;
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

export async function askIteration(ctx: AskedDeps, action: IterateAskedAction, source: CrossSessionSource): Promise<IterateTextResult> {
  const say: SayErr = (key, params) => tIterate(localeOf(ctx.config), key, params);
  // Before anything is waited for: the turn that asks may be over by then, and another one begun.
  const leave = leaveOf(ctx, source, say);
  const deed = action.kind.slice('iterate-'.length) as Deed;
  if (leave.own !== undefined && (action.kind === 'iterate-new' || (action.id !== undefined && action.id !== leave.own))) throw new Error(say('asked.own'));
  const look = planner(ctx, action, source, leave, say);
  const plan = await look();
  const rawTap = leave.tap || plan.tap;
  const tap = leave.outside ? true : needsConfirm(ctx.config.delegation.confirm, rawTap);
  if (tap) await tapped(ctx, source, cardOf(ctx, source, deed, plan, say), say(`asked.yes.${deed}`), say);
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
function planner(ctx: AskedDeps, action: IterateAskedAction, source: CrossSessionSource, leave: Leave, say: SayErr): () => Promise<Plan> {
  const models = modelsOf(ctx, source);
  if (action.kind === 'iterate-new') return () => planNew(ctx, action, source, models, say);
  const id = action.id ?? leave.own;
  if (id === undefined) throw new Error(say('asked.which'));
  const found = (): Iteration => {
    const it = ctx.iterates.get(id);
    if (!it) throw new Error(say('err.gone'));
    return it;
  };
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

function cardOf(ctx: AskedDeps, source: CrossSessionSource, deed: Deed, plan: Plan, say: SayErr): string {
  const head = say(`asked.card.${deed}`, { who: agentOf(ctx, source), name: plan.name, at: `\`${plan.at}\`` });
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
