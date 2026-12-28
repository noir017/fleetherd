import type { IterateSettings, IterateSettingsChange, Role, RoleChoice } from '../../../../../core/iterate.js';
import type { IteratePanelDetail, IteratePanelEdit, IteratePanelForm, IteratePanelNew, IteratePanelRow } from '../../../../workbench.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import type { LaunchGroup } from '../../components/agentpicker/index.js';
import { renderNotice, renderSegmented, type FhDropdownElement } from '../../components/index.js';
import type { WorkdirFieldController } from '../../components/workdirpicker/index.js';
import { t as tr, type MessageKey } from '../../i18n/index.js';
import type { CheckRule } from './check.js';
import { whenGiven, whenSettings, whenValues, type WhenValues } from './when-fields.js';

/** An iteration and its settings as the page has them: strings as they are typed, `agent` empty for a role that follows the default. */
export interface IterateFormValues extends WhenValues {
  /** Its jobs are done in the directory itself. */
  readonly inPlace: boolean;
  readonly host: string;
  readonly dir: string;
  readonly name: string;
  readonly direction: string;
  readonly roles: Readonly<Record<Role, { readonly agent: string; readonly model: string; readonly effort: string }>>;
  readonly merge: IterateSettings['merge'];
  readonly paths: string;
  readonly only: string;
  readonly quotaFloor: string;
  readonly cardAt: string;
  readonly checks: string;
  readonly setup: string;
  readonly workRule: string;
  readonly checkRule: string;
  readonly after: string;
  readonly afterAuto: boolean;
  readonly lines: string;
  readonly verify: CheckRule;
  readonly dailyTokenBudget: string;
}

// Types only from core/iterate.ts: its values would bring the config, and node's modules, into the page.
const ROLES: readonly Role[] = ['main', 'worker', 'reviewer'];
export const LOCAL = '';
/** How many jobs an iteration can do at a time. */
export const LINES = [1, 2, 3] as const satisfies ReadonlyArray<IterateSettings['lines']>;

const roleValues = (choice: RoleChoice): IterateFormValues['roles'][Role] =>
  choice.follow ? { agent: '', model: '', effort: '' } : { agent: choice.agent, model: choice.model ?? '', effort: choice.effort ?? '' };

export const settingValues = (s: IterateSettings | Required<IterateSettingsChange>): Omit<IterateFormValues, 'inPlace' | 'host' | 'dir' | 'name' | 'direction' | 'roles'> => ({
  ...whenValues(s),
  merge: s.merge,
  paths: (s.paths ?? []).join('\n'),
  only: (s.only ?? []).join('\n'),
  quotaFloor: String(s.quotaFloor),
  cardAt: s.cardAt,
  checks: s.checks.join('\n'),
  setup: s.setup ?? '',
  workRule: s.rules?.work ?? '',
  checkRule: s.rules?.check ?? '',
  after: s.after ?? '',
  afterAuto: s.afterAuto === true,
  lines: String(s.lines ?? 1),
  verify: s.verify ?? 'all',
  dailyTokenBudget: s.dailyTokenBudget !== undefined && s.dailyTokenBudget !== null ? String(s.dailyTokenBudget) : '',
});

/** A new iteration's form, on the machine the main agent's default runs on. */
export function newValues(form: IteratePanelForm): IterateFormValues {
  const follow: RoleChoice = { follow: true };
  return {
    inPlace: false,
    host: hostOf(form, form.defaults.main.agent) ?? LOCAL,
    dir: '',
    name: '',
    direction: '',
    roles: { main: roleValues(follow), worker: roleValues(follow), reviewer: roleValues(follow) },
    ...settingValues(form.settings),
  };
}

/** What those are for one whose jobs are done in place, and for one with copies: what the other has says nothing there. */
export const kindValues = (inPlace: boolean, form: IteratePanelForm): Partial<IterateFormValues> => {
  const { merge, paths, only, checks, setup, after, afterAuto, lines, verify, look } = settingValues(form.settings);
  return { inPlace, paths, only, checks, setup, after, afterAuto, lines, ...(inPlace ? { merge: 'all', verify: 'none', look: 'never' } : { merge, verify, look }) };
};

export function valuesOf(detail: IteratePanelDetail): IterateFormValues {
  const { row, roles, settings, direction } = detail;
  return {
    inPlace: row.project.branch === undefined,
    host: row.project.host ?? LOCAL,
    dir: row.project.dir,
    name: row.name,
    direction: direction.text,
    roles: { main: roleValues(roles.main.choice), worker: roleValues(roles.worker.choice), reviewer: roleValues(roles.reviewer.choice) },
    ...settingValues(settings),
  };
}

const hostOf = (form: IteratePanelForm, agent: string): string | undefined => form.agents.find((a) => a.id === agent)?.host;

/** A role's default as the person knows it: `cc · opus · high`. */
export function defaultName(form: IteratePanelForm, role: Role): string {
  const { agent, model, effort } = form.defaults[role];
  return [agent, model, effort].filter(Boolean).join(' · ');
}

export function machinesOf(form: IteratePanelForm): string[] {
  return [...new Set(form.agents.map((a) => a.host ?? LOCAL))];
}

/** The default of a role, when an iteration on `host` can use it: all three work in directories there. */
export function defaultFor(form: IteratePanelForm, role: Role, host: string): string | undefined {
  const agent = form.agents.find((a) => a.id === form.defaults[role].agent);
  return agent && (agent.host ?? LOCAL) === host ? agent.id : undefined;
}

/** The agents an iteration on `host` can have, as the cards show them. */
export function groupsOn(form: IteratePanelForm, host: string): LaunchGroup[] {
  const here = new Set(form.agents.filter((a) => (a.host ?? LOCAL) === host).map((a) => a.id));
  return form.groups.map((g) => ({ name: g.name, agents: g.agents.filter((a) => here.has(a.id)) })).filter((g) => g.agents.length > 0);
}

export const agentOf = (form: IteratePanelForm, v: IterateFormValues, role: Role): string | undefined => {
  const chosen = v.roles[role].agent;
  if (!chosen) return defaultFor(form, role, v.host);
  const found = form.agents.find((a) => a.id === chosen);
  return found && (found.host ?? LOCAL) === v.host ? chosen : undefined;
};

export const roleChoice = ({ agent, model, effort }: IterateFormValues['roles'][Role]): RoleChoice =>
  agent
    ? { follow: false, agent, ...(model.trim() ? { model: model.trim() } : {}), ...(effort.trim() ? { effort: effort.trim() } : {}) }
    : { follow: true };

const rolesOf = ({ roles }: IterateFormValues): Record<Role, RoleChoice> => ({ main: roleChoice(roles.main), worker: roleChoice(roles.worker), reviewer: roleChoice(roles.reviewer) });

export const linesOf = (text: string): string[] => text.split('\n').map((l) => l.trim()).filter(Boolean);

function rulesOf({ workRule, checkRule }: IterateFormValues): NonNullable<IterateSettings['rules']> {
  const [work, check] = [workRule.trim(), checkRule.trim()];
  return { ...(work ? { work } : {}), ...(check ? { check } : {}) };
}

export function settingsOf(v: IterateFormValues): Required<IterateSettingsChange> {
  const budgetRaw = v.dailyTokenBudget.trim();
  const budgetNum = /^\d+$/.test(budgetRaw) ? Number(budgetRaw) : NaN;
  return {
    ...whenSettings(v),
    merge: v.merge,
    paths: linesOf(v.paths),
    only: linesOf(v.only),
    quotaFloor: Math.max(0, Math.min(90, Math.round(Number(v.quotaFloor)) || 0)),
    cardAt: v.cardAt || '09:00',
    checks: linesOf(v.checks),
    setup: v.setup.trim(),
    rules: rulesOf(v),
    after: v.after.trim(),
    afterAuto: v.after.trim() !== '' && v.afterAuto,
    lines: LINES.find((n) => String(n) === v.lines) ?? 1,
    verify: v.verify,
    dailyTokenBudget: Number.isSafeInteger(budgetNum) && budgetNum >= 1 ? budgetNum : null,
  };
}

/** `v` with what an edit would set of an iteration, and nothing of what else was typed on the way to it. */
export function withEdit(v: IterateFormValues, { name = v.name, roles = {}, settings }: IteratePanelEdit): IterateFormValues {
  const set = Object.entries(roles).map(([role, choice]) => [role, roleValues(choice)]);
  return { ...v, name, roles: { ...v.roles, ...Object.fromEntries(set) }, ...settingValues({ ...settingsOf(v), ...settings }) };
}

/** Why a new one cannot be made yet, in one sentence. Its settings are checked where each is set. */
export function newProblem(form: IteratePanelForm, v: IterateFormValues): string | undefined {
  if (!v.dir.trim()) return tr('iterate.needDir');
  const role = ROLES.find((r) => !(r === 'reviewer' && v.verify === 'none') && !agentOf(form, v, r));
  return role && tr('iterate.needAgent', { role: tr(ROLE_NAME[role]) });
}

/** What is set for one whose jobs are done in place: nothing of what is about copies. */
function placeSettings(v: IterateFormValues): IterateSettingsChange {
  const { merge, verify, look, rules, quotaFloor, cardAt, dailyTokenBudget } = settingsOf(v);
  return {
    merge,
    verify,
    look,
    quotaFloor,
    cardAt,
    ...(dailyTokenBudget !== null ? { dailyTokenBudget } : {}),
    ...(rules?.work || rules?.check ? { rules } : {}),
    ...(v.inHours ? { hours: whenGiven(v).hours } : {}),
  };
}

function copySettings(v: IterateFormValues): IterateSettingsChange {
  const { setup, paths, only, rules, after, afterAuto, verify, lines, dailyTokenBudget, look: _look, hours: _hours, ...settings } = settingsOf(v);
  return {
    ...settings,
    ...(dailyTokenBudget !== null ? { dailyTokenBudget } : {}),
    ...(paths?.length ? { paths } : {}),
    ...(only?.length ? { only } : {}),
    ...(setup ? { setup } : {}),
    ...(rules?.work || rules?.check ? { rules } : {}),
    ...(after ? { after, ...(afterAuto ? { afterAuto } : {}) } : {}),
    ...(verify === 'all' ? {} : { verify }),
    ...(lines && lines > 1 ? { lines } : {}),
    ...whenGiven(v),
  };
}

export function newRequest(v: IterateFormValues): IteratePanelNew {
  return {
    dir: v.dir.trim(),
    ...(v.inPlace ? { inPlace: true } : {}),
    ...(v.host ? { host: v.host } : {}),
    ...(v.name.trim() ? { name: v.name.trim() } : {}),
    ...(v.direction.trim() ? { direction: v.direction.trim() } : {}),
    roles: rolesOf(v),
    settings: v.inPlace ? placeSettings(v) : copySettings(v),
  };
}

const ROLE_NAME = { main: 'iterate.role.main', worker: 'iterate.role.worker', reviewer: 'iterate.role.reviewer' } as const satisfies Record<Role, MessageKey>;

/** The top of a new one's form: what its settings (`settings.ts`) do not have. */
export interface NewFormView {
  readonly form: IteratePanelForm;
  readonly values: IterateFormValues;
  readonly dir: WorkdirFieldController;
  /** The other iterations of this project, by name (`besideOf`). */
  readonly beside: readonly string[];
  /** Directories to suggest for a path being typed, best first. */
  readonly dirs: readonly { readonly path: string; readonly detail?: string }[];
  readonly wantDirs: (typed: string) => void;
  readonly patch: (change: Partial<IterateFormValues>) => void;
  /** Optional custom handler when switching target machine (e.g. duplicate mode keeps roles for re-checking). */
  readonly onHostChange?: (host: string) => void;
}

/**
 * The iterations that work on the project in `dir`, but for this one. The directory may be any in the repository, and
 * be typed from the home directory, which only the daemon knows: it is a reminder, and goes by how the paths look.
 */
export function besideOf(rows: readonly IteratePanelRow[] | null, { id, host, dir }: { id: string; host: string; dir: string }): string[] {
  const at = dir.trim().replace(/\/+$/, '');
  const same = (project: string): boolean => (at.startsWith('~/') ? project.endsWith(at.slice(1)) : at === project || at.startsWith(`${project}/`));
  return (rows ?? []).filter((r) => r.id !== id && r.status !== 'ended' && (r.project.host ?? LOCAL) === host && same(r.project.dir)).map((r) => r.name);
}

export function besideNote({ beside }: NewFormView): TemplateResult | typeof nothing {
  if (!beside.length) return nothing;
  const text = tr(beside.length > 1 ? 'iterate.besideMany' : 'iterate.besideOne', { names: beside.join(', ') });
  return html`<div class="fh-fld" data-it-beside>${renderNotice({ tone: 'info', message: text })}</div>`;
}

/** `iteration` empty for a new one: several can be on the page, and a label finds its field by id. */
export const fieldId = (iteration: string, name: string): string => `it-${iteration || 'new'}-${name}`;

const valueOf = (ev: Event): string => (ev.currentTarget as HTMLInputElement).value;

export function comboField(
  id: string,
  value: string,
  placeholder: string,
  options: readonly { readonly value: string; readonly name?: string }[],
  onInput: (value: string) => void,
  onFocus?: () => void,
): TemplateResult {
  return html`<fh-combobox>
    <input
      id=${id}
      class="skill-field"
      type="text"
      autocomplete="off"
      autocapitalize="off"
      spellcheck="false"
      placeholder=${placeholder}
      .value=${value}
      @focus=${() => onFocus?.()}
      @input=${(ev: Event) => onInput(valueOf(ev))}
    />
    <datalist>${options.map((o) => html`<option value=${o.value}>${o.name ?? ''}</option>`)}</datalist>
  </fh-combobox>`;
}

/** A path can be typed as well as clicked together: the field for it is there while the folders are. */
function pathField(view: NewFormView): TemplateResult {
  const { values, patch } = view;
  const id = fieldId('', 'dir');
  const take = (): void => {
    if (values.dir.trim()) view.dir.close();
  };
  return html`<div
    class="it-path"
    @keydown=${(ev: KeyboardEvent) => {
      if (ev.key !== 'Enter' || ev.isComposing || (ev.target as Element).id !== id) return;
      ev.preventDefault();
      take();
    }}
  >
    ${comboField(
      id,
      values.dir,
      '/home/me/projects/app',
      view.dirs.map((d) => ({ value: d.path, name: d.detail })),
      (dir) => {
        patch({ dir });
        view.wantDirs(dir);
      },
      () => view.wantDirs(values.dir),
    )}
    <button type="button" class="fh-btn fh-btn--secondary" data-it-act="use-dir" ?disabled=${!values.dir.trim()} @click=${take}>${tr('workdir.choose')}</button>
  </div>`;
}

/** First of all: the settings below are other ones for each. It cannot be changed later. */
export function kindField({ form, values, patch }: NewFormView): TemplateResult {
  return html`<div class="fh-fld" data-it-kind>
    <span class="fh-fld-label">${tr('iterate.kind')}</span>
    ${renderSegmented({
      kind: 'value',
      value: values.inPlace ? 'place' : 'copies',
      ariaLabel: tr('iterate.kind'),
      options: [
        { value: 'place', label: tr('iterate.kind.place') },
        { value: 'copies', label: tr('iterate.kind.copies') },
      ],
      onChange: (kind) => patch(kindValues(kind === 'place', form)),
    })}
    <div class="tp-hint">${tr(values.inPlace ? 'iterate.kind.placeHint' : 'iterate.kind.copiesHint')}</div>
  </div>`;
}

export function projectFields(view: NewFormView): TemplateResult {
  const { form, values, patch } = view;
  const machines = machinesOf(form);
  const folders = view.dir.update(values.host, values.dir.trim());
  return html`<div class="fh-fld">
    ${machines.length > 1
      ? html`<label class="fh-fld-label" for=${fieldId('', 'host')}>${tr('taskPage.machine')}</label>
          <fh-dropdown
            id=${fieldId('', 'host')}
            class="skill-field it-host"
            .value=${values.host}
            @change=${(ev: Event) => {
              const nextHost = (ev.currentTarget as FhDropdownElement).value;
              if (view.onHostChange) {
                view.onHostChange(nextHost);
                return;
              }
              const own = { agent: '', model: '', effort: '' };
              patch({ host: nextHost, dir: '', roles: { main: own, worker: own, reviewer: own } });
            }}
          >
            ${machines.map((m) => html`<option value=${m} ?selected=${m === values.host}>${m || tr('taskPage.gatewayMachineCap')}</option>`)}
          </fh-dropdown>`
      : nothing}
    <label class="fh-fld-label" for=${fieldId('', 'dir')}>${tr('iterate.dir')}</label>
    <div class="it-dir" role="group" aria-label=${tr('iterate.dir')}>${view.dir.isOpen ? pathField(view) : nothing}${folders}</div>
    <div class="tp-hint">${tr(values.inPlace ? 'iterate.here.dirHint' : 'iterate.dirHint')}</div>
  </div>`;
}

/** One page that says where it should go. It can wait: the main agent drafts one where there is none. */
export function directionField({ values, patch }: NewFormView): TemplateResult {
  const id = fieldId('', 'direction');
  return html`<div class="fh-fld">
    <label class="fh-fld-label" for=${id}>${tr('iterate.tab.direction')}</label>
    <textarea
      id=${id}
      class="it-field"
      rows="4"
      maxlength="8000"
      placeholder=${tr(values.inPlace && values.look === 'never' ? 'iterate.here.firstHint' : 'iterate.firstHint')}
      .value=${values.direction}
      @input=${(ev: Event) => patch({ direction: valueOf(ev) })}
    ></textarea>
  </div>`;
}
