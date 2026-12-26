import { randomInt } from 'node:crypto';
import path from 'node:path';
import { findAgent } from '../config/schema.js';
import { localeOf } from '../core/i18n/index.js';
import { tIterate, type IterateMessageKey } from '../core/i18n/iterate.js';
import { labelOf, notThere } from '../core/iterate-typed.js';
import { cronProblem, nextLook } from '../core/iterate-when.js';
import {
  DEFAULT_ITERATE_SETTINGS,
  inPlace,
  ITERATE,
  needsDirection,
  newIteration,
  ROLES,
  type IterateRules,
  type IterateSettings,
  type IterateSettingsChange,
  type Iteration,
  type Role,
  type RoleChoice,
} from '../core/iterate.js';
import type { IteratePanelEdit, IteratePanelNew } from '../platform/workbench.js';
import type { ConversationId } from '../types.js';
import { inspectProject, scrub } from './iterate-git.js';
import type { IterateService } from './iterate-service.js';

/**
 * Setting an iteration up, changing its settings, starting it and going on with it, with every check there is on
 * that: one place for the page (iterate-panel.ts) and for an agent that does it for the person (iterate-asked.ts).
 * Who may is theirs to say, not this file's.
 */

export type SayErr = (key: IterateMessageKey, params?: Record<string, string | number>) => string;

const LETTERS = 'abcdefghijklmnopqrstuvwxyz0123456789';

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
    const at = input.dir.replace(/^~(?=\/|$)/, home);
    if (input.inPlace) {
      const dir = path.posix.resolve('/', at);
      const st = await machine.ws(dir).stat(dir);
      return st.exists && st.dir ? { project: { host, dir }, home } : say('err.noDir', { dir });
    }
    const found = await inspectProject(machine.ws(at));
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

/** The iteration `input` asks for, checked and not there yet, or why there can be none. */
export async function planIteration(service: IterateService, platform: string, input: IteratePanelNew, say: SayErr): Promise<Iteration | string> {
  const { deps } = service;
  if (!deps.platforms.get(platform)?.capabilities.thread) return say('err.noTopics');
  const never = timesProblem(service, DEFAULT_ITERATE_SETTINGS, input.settings, say) ?? kindProblem(input.inPlace === true, input.settings, service, say);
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
  return rolesProblem(service, it, { roles: it.roles, settings: { verify: it.settings.verify ?? 'all' } }) ?? it;
}

/** There it is, with its main topic; or why not, and then nothing of it is left. */
export async function addIteration(service: IterateService, it: Iteration): Promise<string | undefined> {
  service.add(it);
  try {
    await service.topics.open(it, 'main');
  } catch (e) {
    service.forget(it);
    return message(e);
  }
  service.poke(it.id);
  return undefined;
}

/** Why it cannot be changed so, or undefined. */
export const editProblem = (service: IterateService, it: Iteration, change: IteratePanelEdit, say: SayErr): string | undefined =>
  rolesProblem(service, { ...it, roles: { ...it.roles, ...change.roles } }, change, it.settings.verify) ?? timesProblem(service, it.settings, change.settings, say) ?? kindProblem(inPlace(it), change.settings, service, say);

/** Why such a change says nothing where its jobs are done, or undefined. */
function kindProblem(here: boolean, change: IterateSettingsChange | undefined, service: IterateService, say: SayErr): string | undefined {
  const option = notThere(here, change);
  return option && say(here ? 'err.notInPlace' : 'err.onlyInPlace', { setting: labelOf(option, localeOf(service.deps.config)) });
}

/** Once `editProblem` has nothing against it. */
export function editIteration(service: IterateService, id: string, change: IteratePanelEdit): void {
  service.dispatch(id, { type: 'settings', ...change, ...(change.settings ? { settings: filled(change.settings) } : {}), tz: service.deps.tz });
  service.poke(id);
}

/** Why it cannot be started now, or undefined. */
export function startProblem(it: Iteration, say: SayErr): string | undefined {
  if (it.status !== 'draft') return say('err.status');
  return it.direction.text || !needsDirection(it) ? undefined : say('err.noDirection');
}

/** Once `startProblem` has nothing against it. `from`: the conversation it is started from, whose own turn is not cut off for that. */
export function startIteration(service: IterateService, it: Iteration, from?: ConversationId): void {
  service.stopTurns(it, { but: from });
  service.dispatch(it.id, { type: 'start' });
}

/** Why one of the roles being changed cannot work here, or undefined. Nobody has to be there to check where nothing is checked, and somebody again from when it is. */
function rolesProblem(service: IterateService, it: Pick<Iteration, 'roles' | 'project'>, change: IteratePanelEdit, was?: IterateSettings['verify']): string | undefined {
  const verify = change.settings?.verify ?? was;
  for (const role of ROLES) {
    if (role === 'reviewer' ? verify === 'none' || (!change.roles?.reviewer && was !== 'none') : !change.roles?.[role]) continue;
    const choice = change.roles?.[role];
    // The page does not offer one: what a private agent is told and says is not for the other two.
    if (choice && !choice.follow && findAgent(service.deps.config, choice.agent)?.private) {
      const locale = localeOf(service.deps.config);
      return tIterate(locale, 'agent.private', { role: tIterate(locale, `role.${role}`), agent: choice.agent });
    }
    const r = service.resolve(it as { roles: Record<Role, RoleChoice>; project: Iteration['project'] }, role);
    if (!r.ok) return service.resolveText(r, it, role);
  }
  return undefined;
}

export const cronError = (service: IterateService, cron: string, say: SayErr): string | undefined => {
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

/** Why one that is not paused or over cannot go on. */
export const resumeProblem = (it: Iteration, say: SayErr): string | undefined => (it.status === 'paused' || it.status === 'ended' ? undefined : say('err.status'));

/** It goes on; or why not. */
export async function resumeIteration(service: IterateService, it: Iteration, say: SayErr): Promise<string | undefined> {
  const problem = resumeProblem(it, say);
  if (problem) return problem;
  try {
    // The person may have deleted it, which is one of the things it pauses for.
    await service.topics.open(it, 'main');
  } catch (e) {
    return message(e);
  }
  // What fell in the pause goes on record as that first.
  service.takeDue(it.id);
  service.dispatch(it.id, { type: 'resume' });
  return undefined;
}

const freeId = (service: IterateService): string => newId((id) => service.deps.store.free(id));

export function newId(isFree: (id: string) => boolean): string {
  for (;;) {
    const id = Array.from({ length: 6 }, () => LETTERS[randomInt(LETTERS.length)]).join('');
    if (isFree(id)) return id;
  }
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
