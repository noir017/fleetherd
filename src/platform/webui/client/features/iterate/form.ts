import type { IterateSettings, IterateSettingsChange, Role, RoleChoice } from '../../../../../core/iterate.js';
import { projectPath } from '../../../../../core/project-path.js';
import type { IteratePanelDetail, IteratePanelEdit, IteratePanelForm, IteratePanelNew, IteratePanelRow } from '../../../../workbench.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import type { AgentFieldController, LaunchGroup, OfflineMarks } from '../../components/agentpicker/index.js';
import { renderNotice, type FhDropdownElement } from '../../components/index.js';
import type { WorkdirFieldController } from '../../components/workdirpicker/index.js';
import { t as tr, type MessageKey } from '../../i18n/index.js';
import type { AgentModelChoices } from '../../services/agent-models.js';
import { checkField, type CheckRule } from './check.js';
import { ON_WHEN, whenFields, whenGiven, whenLine, whenProblem, whenSettings, whenValues, type WhenValues } from './when-fields.js';

/** What the form holds: strings as they are typed, `agent` empty for a role that follows the default. */
export interface IterateFormValues extends WhenValues {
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
}

// Types only from core/iterate.ts: its values would bring the config, and node's modules, into the page.
const ROLES: readonly Role[] = ['main', 'worker', 'reviewer'];
export const LOCAL = '';
/** How many jobs an iteration can do at a time. */
const LINES = [1, 2, 3] as const satisfies ReadonlyArray<IterateSettings['lines']>;
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

const roleValues = (choice: RoleChoice): IterateFormValues['roles'][Role] =>
  choice.follow ? { agent: '', model: '', effort: '' } : { agent: choice.agent, model: choice.model ?? '', effort: choice.effort ?? '' };

const settingValues = (s: IterateSettings): Omit<IterateFormValues, 'host' | 'dir' | 'name' | 'direction' | 'roles'> => ({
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
});

/** A new iteration's form, on the machine the main agent's default runs on. */
export function newValues(form: IteratePanelForm): IterateFormValues {
  const follow: RoleChoice = { follow: true };
  return {
    host: hostOf(form, form.defaults.main.agent) ?? LOCAL,
    dir: '',
    name: '',
    direction: '',
    roles: { main: roleValues(follow), worker: roleValues(follow), reviewer: roleValues(follow) },
    ...settingValues(form.settings),
  };
}

export function valuesOf(detail: IteratePanelDetail): IterateFormValues {
  const { row, roles, settings, direction } = detail;
  return {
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
function groupsOn(form: IteratePanelForm, host: string): LaunchGroup[] {
  const here = new Set(form.agents.filter((a) => (a.host ?? LOCAL) === host).map((a) => a.id));
  return form.groups.map((g) => ({ name: g.name, agents: g.agents.filter((a) => here.has(a.id)) })).filter((g) => g.agents.length > 0);
}

const agentOf = (form: IteratePanelForm, v: IterateFormValues, role: Role): string | undefined =>
  v.roles[role].agent || defaultFor(form, role, v.host);

function rolesOf(v: IterateFormValues): Record<Role, RoleChoice> {
  const choice = ({ agent, model, effort }: IterateFormValues['roles'][Role]): RoleChoice =>
    agent
      ? { follow: false, agent, ...(model.trim() ? { model: model.trim() } : {}), ...(effort.trim() ? { effort: effort.trim() } : {}) }
      : { follow: true };
  return { main: choice(v.roles.main), worker: choice(v.roles.worker), reviewer: choice(v.roles.reviewer) };
}

const linesOf = (text: string): string[] => text.split('\n').map((l) => l.trim()).filter(Boolean);

function rulesOf({ workRule, checkRule }: IterateFormValues): NonNullable<IterateSettings['rules']> {
  const [work, check] = [workRule.trim(), checkRule.trim()];
  return { ...(work ? { work } : {}), ...(check ? { check } : {}) };
}

function settingsOf(v: IterateFormValues): IterateSettingsChange {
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
  };
}

/** What the settings page holds of these: a direction is a page of its own, and a project stays where it is. */
const ON_SETTINGS = ['name', 'only', 'merge', 'paths', 'quotaFloor', 'cardAt', 'checks', 'setup', 'workRule', 'checkRule', 'after', 'afterAuto', 'verify', 'lines', ...ON_WHEN] as const satisfies ReadonlyArray<keyof IterateFormValues>;

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

export function sameSettings(a: IterateFormValues, b: IterateFormValues): boolean {
  return ON_SETTINGS.every((k) => a[k] === b[k]) && same(a.roles, b.roles);
}

/** `theirs` with what is `mine` that is not as it was `read`. */
export function mergedSettings(theirs: IterateFormValues, mine: IterateFormValues, read: IterateFormValues): IterateFormValues {
  const changed = Object.fromEntries(ON_SETTINGS.filter((k) => mine[k] !== read[k]).map((k) => [k, mine[k]]));
  const role = (r: Role): IterateFormValues['roles'][Role] => (same(mine.roles[r], read.roles[r]) ? theirs : mine).roles[r];
  return { ...theirs, ...changed, roles: { main: role('main'), worker: role('worker'), reviewer: role('reviewer') } };
}

/** What is wrong with the form, if anything is, in one sentence. */
export function formProblem(form: IteratePanelForm, v: IterateFormValues): string | undefined {
  if (!v.dir.trim()) return tr('iterate.needDir');
  const role = ROLES.find((r) => !(r === 'reviewer' && v.verify === 'none') && !agentOf(form, v, r));
  if (role) return tr('iterate.needAgent', { role: tr(ROLE_NAME[role]) });
  const paths = linesOf(v.paths);
  if (v.merge === 'paths' && !paths.length) return tr('iterate.needPaths');
  const bad = [...linesOf(v.only), ...paths].find((p) => projectPath(p) === undefined);
  return bad !== undefined ? tr('iterate.badPath', { path: bad }) : whenProblem(v);
}

export function newRequest(v: IterateFormValues): IteratePanelNew {
  const { setup, paths, only, rules, after, afterAuto, verify, lines, look: _look, hours: _hours, ...settings } = settingsOf(v);
  return {
    dir: v.dir.trim(),
    ...(v.host ? { host: v.host } : {}),
    ...(v.name.trim() ? { name: v.name.trim() } : {}),
    ...(v.direction.trim() ? { direction: v.direction.trim() } : {}),
    roles: rolesOf(v),
    settings: { ...settings, ...(paths?.length ? { paths } : {}), ...(only?.length ? { only } : {}), ...(setup ? { setup } : {}), ...(rules?.work || rules?.check ? { rules } : {}), ...(after ? { after, ...(afterAuto ? { afterAuto } : {}) } : {}), ...(verify === 'all' ? {} : { verify }), ...(lines && lines > 1 ? { lines } : {}), ...whenGiven(v) },
  };
}

export function editRequest(v: IterateFormValues): IteratePanelEdit {
  return { ...(v.name.trim() ? { name: v.name.trim() } : {}), roles: rolesOf(v), settings: settingsOf(v) };
}

export const ROLE_NAME = { main: 'iterate.role.main', worker: 'iterate.role.worker', reviewer: 'iterate.role.reviewer' } as const satisfies Record<Role, MessageKey>;
const ROLE_HINT = { main: 'iterate.role.mainHint', worker: 'iterate.role.workerHint', reviewer: 'iterate.role.reviewerHint' } as const satisfies Record<Role, MessageKey>;

export interface IterateFormView {
  /** The iteration, empty for a new one: several forms can be on the page, and a label finds its field by id. */
  readonly id: string;
  readonly form: IteratePanelForm;
  readonly values: IterateFormValues;
  readonly agents: Readonly<Record<Role, AgentFieldController>>;
  readonly offline: OfflineMarks;
  readonly dir: WorkdirFieldController;
  /** The other iterations of this project, by name (`besideOf`). */
  readonly beside: readonly string[];
  /** Directories to suggest for a path being typed, best first. */
  readonly dirs: readonly { readonly path: string; readonly detail?: string }[];
  readonly models: (agent: string) => AgentModelChoices | 'loading' | undefined;
  readonly wantModels: (agent: string) => void;
  readonly wantDirs: (typed: string) => void;
  readonly patch: (change: Partial<IterateFormValues>) => void;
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

export function besideNote({ beside }: IterateFormView): TemplateResult | typeof nothing {
  if (!beside.length) return nothing;
  const text = tr(beside.length > 1 ? 'iterate.besideMany' : 'iterate.besideOne', { names: beside.join(', ') });
  return html`<div class="fh-fld" data-it-beside>${renderNotice({ tone: 'info', message: text })}</div>`;
}

export const fieldId = (iteration: string, name: string): string => `it-${iteration || 'new'}-${name}`;

const valueOf = (ev: Event): string => (ev.currentTarget as HTMLInputElement).value;

function comboField(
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

function roleFields(view: IterateFormView, role: Role): TemplateResult {
  const { form, values, patch } = view;
  const id = (name: string): string => fieldId(view.id, name);
  const own = values.roles[role];
  const set = (change: Partial<typeof own>): void => patch({ roles: { ...values.roles, [role]: { ...own, ...change } } });
  const byDefault = defaultFor(form, role, values.host);
  const used = agentOf(form, values, role);
  const models = own.agent ? view.models(own.agent) : undefined;
  const options = models && models !== 'loading' && models.ok ? models.options : [];
  const asks = form.agents.find((a) => a.id === used)?.asks === true;
  // There is nothing for it to do: what was chosen stays, for when there is.
  const idle = role === 'reviewer' && values.verify === 'none';
  const alike = role === 'reviewer' && used !== undefined && used === agentOf(form, values, 'worker');
  return html`<div class=${`fh-fld it-role${idle ? ' is-idle' : ''}`} data-role=${role}>
    <label class="fh-fld-label" for=${id(role)}>${tr(ROLE_NAME[role])}</label>
    <div class="tp-hint it-lead">${tr(idle ? 'iterate.check.idle' : ROLE_HINT[role])}</div>
    <div class="it-role-of" ?inert=${idle}>${view.agents[role].update({
      id: id(role),
      label: tr(ROLE_NAME[role]),
      groups: groupsOn(form, values.host),
      offline: view.offline,
      current: own.agent,
      none: {
        text: tr(byDefault ? 'iterate.follow' : 'iterate.followElsewhere', { agent: defaultName(form, role) }),
        harness: form.groups.flatMap((g) => g.agents).find((a) => a.id === form.defaults[role].agent)?.harness,
        disabled: !byDefault,
      },
    })}
    ${own.agent
      ? html`<div class="tp-row2">
          <div>
            <label class="tp-label" for=${id(`${role}-model`)}>${tr('taskPage.model')}</label>
            ${comboField(id(`${role}-model`), own.model, tr('iterate.asSet'), options, (model) => set({ model }), () => view.wantModels(own.agent))}
          </div>
          <div>
            <label class="tp-label" for=${id(`${role}-effort`)}>${tr('iterate.effort')}</label>
            ${comboField(id(`${role}-effort`), own.effort, tr('iterate.asSet'), EFFORTS.map((value) => ({ value })), (effort) => set({ effort }))}
          </div>
        </div>
        ${models === 'loading' ? html`<div class="tp-hint">${tr('taskPage.modelLoading')}</div>` : nothing}`
      : nothing}
    ${asks ? html`<div class="tp-hint it-warn">${tr('iterate.agentAsks', { agent: used ?? '' })}</div>` : nothing}
    ${alike ? html`<div class="tp-hint">${tr('iterate.agentsAlike')}</div>` : nothing}</div>
  </div>`;
}

/** A path can be typed as well as clicked together: the field for it is there while the folders are. */
function pathField(view: IterateFormView): TemplateResult {
  const { values, patch } = view;
  const id = fieldId(view.id, 'dir');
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

export function projectFields(view: IterateFormView): TemplateResult {
  const { form, values, patch } = view;
  const id = (name: string): string => fieldId(view.id, name);
  const machines = machinesOf(form);
  const folders = view.dir.update(values.host, values.dir.trim());
  return html`<div class="fh-fld">
    ${machines.length > 1
      ? html`<label class="fh-fld-label" for=${id('host')}>${tr('taskPage.machine')}</label>
          <fh-dropdown
            id=${id('host')}
            class="skill-field it-host"
            .value=${values.host}
            @change=${(ev: Event) => {
              const own = { agent: '', model: '', effort: '' };
              patch({ host: (ev.currentTarget as FhDropdownElement).value, dir: '', roles: { main: own, worker: own, reviewer: own } });
            }}
          >
            ${machines.map((m) => html`<option value=${m} ?selected=${m === values.host}>${m || tr('taskPage.gatewayMachineCap')}</option>`)}
          </fh-dropdown>`
      : nothing}
    <label class="fh-fld-label" for=${id('dir')}>${tr('iterate.dir')}</label>
    <div class="it-dir" role="group" aria-label=${tr('iterate.dir')}>${view.dir.isOpen ? pathField(view) : nothing}${folders}</div>
    <div class="tp-hint">${tr('iterate.dirHint')}</div>
  </div>`;
}

export function agentFields(view: IterateFormView): TemplateResult {
  const check = checkField({ id: fieldId(view.id, 'check'), value: view.values.verify, onChange: (verify) => view.patch({ verify }) });
  return html`${ROLES.map((role) => html`${role === 'reviewer' ? check : nothing}${roleFields(view, role)}`)}`;
}

export function nameField(view: IterateFormView): TemplateResult {
  const id = fieldId(view.id, 'name');
  return html`<div class="fh-fld">
    <label class="fh-fld-label" for=${id}>${tr('taskPage.name')}</label>
    <input
      id=${id}
      class="skill-field"
      type="text"
      autocomplete="off"
      maxlength="100"
      placeholder=${tr('iterate.nameHint')}
      .value=${view.values.name}
      @input=${(ev: Event) => view.patch({ name: valueOf(ev) })}
    />
  </div>`;
}

const MERGES = ['docs', 'paths', 'ask'] as const satisfies ReadonlyArray<IterateSettings['merge']>;
const MERGE_NAME = { docs: 'iterate.mergeDocs', paths: 'iterate.mergePaths', ask: 'iterate.mergeAsk' } as const satisfies Record<IterateSettings['merge'], MessageKey>;

function pathsField(view: IterateFormView): TemplateResult {
  const id = fieldId(view.id, 'paths');
  return html`<label class="tp-label" for=${id}>${tr('iterate.paths')}</label>
    <textarea
      id=${id}
      class="tp-text it-code"
      rows="3"
      spellcheck="false"
      autocapitalize="off"
      placeholder="src/strategies/lab"
      .value=${view.values.paths}
      @input=${(ev: Event) => view.patch({ paths: valueOf(ev) })}
    ></textarea>
    <div class="tp-hint">${tr('iterate.pathsHint')}</div>`;
}

function onlyField(view: IterateFormView): TemplateResult {
  const id = fieldId(view.id, 'only');
  return html`<div class="fh-fld">
    <label class="fh-fld-label" for=${id}>${tr('iterate.only')}</label>
    <textarea
      id=${id}
      class="tp-text it-code"
      rows="2"
      spellcheck="false"
      autocapitalize="off"
      placeholder=${tr('iterate.onlyAll')}
      .value=${view.values.only}
      @input=${(ev: Event) => view.patch({ only: valueOf(ev) })}
    ></textarea>
    <div class="tp-hint">${tr('iterate.onlyHint')}</div>
  </div>`;
}

function ruleField(view: IterateFormView, key: 'workRule' | 'checkRule', label: MessageKey, hint: MessageKey): TemplateResult {
  const id = fieldId(view.id, key);
  return html`<div class="fh-fld">
    <label class="fh-fld-label" for=${id}>${tr(label)}</label>
    <textarea
      id=${id}
      class="it-field"
      rows="4"
      maxlength="4000"
      .value=${view.values[key]}
      @input=${(ev: Event) => view.patch({ [key]: valueOf(ev) })}
    ></textarea>
    <div class="tp-hint">${tr(hint)}</div>
  </div>`;
}

/** How many jobs at a time: more is quicker, and costs the machine and the quota as many times as much at once. */
function linesField(view: IterateFormView): TemplateResult {
  const id = fieldId(view.id, 'lines');
  return html`<div class="fh-fld" data-it-set="lines">
    <label class="fh-fld-label" for=${id}>${tr('iterate.lines')}</label>
    <fh-dropdown id=${id} class="skill-field" .value=${view.values.lines} @change=${(ev: Event) => view.patch({ lines: (ev.currentTarget as FhDropdownElement).value })}>
      ${LINES.map((n) => html`<option value=${n} ?selected=${view.values.lines === String(n)}>${tr(n === 1 ? 'iterate.linesOne' : 'iterate.linesMany', { count: n })}</option>`)}
    </fh-dropdown>
    ${view.values.lines === '1' ? nothing : html`<div class="tp-hint">${tr('iterate.linesHint')}</div>`}
  </div>`;
}

/** What runs once work is in: a person's alone to write, so it says when, where and as whom. */
function afterField(view: IterateFormView): TemplateResult {
  const { values, patch } = view;
  const id = fieldId(view.id, 'after');
  return html`<div class="fh-fld" data-it-set="after">
    <label class="fh-fld-label" for=${id}>${tr('iterate.after.label')}</label>
    <textarea
      id=${id}
      class="tp-text it-code"
      rows="3"
      spellcheck="false"
      autocapitalize="off"
      maxlength="4000"
      placeholder="./deploy.sh"
      .value=${values.after}
      @input=${(ev: Event) => patch({ after: valueOf(ev) })}
    ></textarea>
    <div class="tp-hint">${tr('iterate.after.hint')}</div>
    ${values.after.trim()
      ? html`<label class="it-tick it-tick-line">
          <input
            type="checkbox"
            class="it-check"
            id=${`${id}-auto`}
            .checked=${values.afterAuto}
            @change=${(ev: Event) => patch({ afterAuto: (ev.currentTarget as HTMLInputElement).checked })}
          />${tr('iterate.after.auto')}
        </label>`
      : nothing}
  </div>`;
}

export function settingFields(view: IterateFormView): TemplateResult {
  const { values, patch } = view;
  const id = (name: string): string => fieldId(view.id, name);
  return html`${whenFields({ id, values, tz: view.form.tz, patch })}${linesField(view)}${onlyField(view)}<div class="fh-fld">
      <label class="fh-fld-label" for=${id('merge')}>${tr('iterate.merge')}</label>
      <fh-dropdown
        id=${id('merge')}
        class="skill-field"
        .value=${values.merge}
        @change=${(ev: Event) => patch({ merge: MERGES.find((m) => m === (ev.currentTarget as FhDropdownElement).value) ?? 'docs' })}
      >
        ${MERGES.map((m) => html`<option value=${m} ?selected=${values.merge === m}>${tr(MERGE_NAME[m])}</option>`)}
      </fh-dropdown>
      ${values.merge === 'paths' ? pathsField(view) : nothing}
    </div>
    <div class="fh-fld">
      <label class="fh-fld-label" for=${id('checks')}>${tr('iterate.checks')}</label>
      <textarea
        id=${id('checks')}
        class="tp-text it-code"
        rows="3"
        spellcheck="false"
        autocapitalize="off"
        placeholder="npm test"
        .value=${values.checks}
        @input=${(ev: Event) => patch({ checks: valueOf(ev) })}
      ></textarea>
      <div class="tp-hint">${tr('iterate.checksHint')}</div>
      <label class="tp-label" for=${id('setup')}>${tr('iterate.setup')}</label>
      <input
        id=${id('setup')}
        class="skill-field tp-mono"
        type="text"
        autocomplete="off"
        autocapitalize="off"
        spellcheck="false"
        placeholder="npm ci"
        .value=${values.setup}
        @input=${(ev: Event) => patch({ setup: valueOf(ev) })}
      />
      <div class="tp-hint">${tr('iterate.setupHint')}</div>
    </div>
    ${afterField(view)}${ruleField(view, 'workRule', 'iterate.ruleWork', 'iterate.ruleWorkHint')}${ruleField(view, 'checkRule', 'iterate.ruleCheck', 'iterate.ruleCheckHint')}
    <div class="fh-fld it-pair">
      <div>
        <label class="fh-fld-label" for=${id('card')}>${tr('iterate.cardAt')}</label>
        <input id=${id('card')} class="skill-field" type="time" .value=${values.cardAt} @input=${(ev: Event) => patch({ cardAt: valueOf(ev) })} />
      </div>
      <div>
        <label class="fh-fld-label" for=${id('quota')}>${tr('iterate.quota')}</label>
        <span class="it-unit">
          <input
            id=${id('quota')}
            class="skill-field"
            type="number"
            min="0"
            max="90"
            .value=${values.quotaFloor}
            @input=${(ev: Event) => patch({ quotaFloor: valueOf(ev) })}
          /><span>%</span>
        </span>
      </div>
    </div>`;
}

/** The new form's folded settings in one line, so a person knows what they accept without opening them. */
export function settingsLine(v: IterateFormValues): string {
  return [
    ...whenLine(whenGiven(v)),
    ...(v.lines === '1' ? [] : [tr('iterate.linesMany', { count: v.lines })]),
    ...(v.only.trim() ? [tr('iterate.onlyLine', { paths: linesOf(v.only).join(', ') })] : []),
    tr(MERGE_NAME[v.merge]),
    tr('iterate.cardLine', { time: v.cardAt }),
    ...(Number(v.quotaFloor) > 0 ? [tr('iterate.quotaLine', { percent: v.quotaFloor })] : []),
  ].join(' · ');
}
