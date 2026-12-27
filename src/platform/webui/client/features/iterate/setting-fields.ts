import type { Role } from '../../../../../core/iterate.js';
import type { IterateHold } from '../../../../../core/iterate-due.js';
import { dailyBudgetStatus, whole, type DailyBudgetStatus } from '../../../../../core/iterate-tally.js';
import type { IteratePanelDetail, IteratePanelForm } from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import type { AgentFieldState, OfflineMarks } from '../../components/agentpicker/index.js';
import { renderNotice, renderSegmented, renderSwitch } from '../../components/index.js';
import type { IconSet } from '../../components/shared.js';
import { t as tr, type MessageKey } from '../../i18n/index.js';
import type { AgentModelChoices } from '../../services/agent-models.js';
import { pad2, zonedParts } from '../schedules/describe.js';
import { agentOf, comboField, defaultFor, defaultName, groupsOn, type IterateFormValues } from './form.js';
import { inZone, stamp } from './when.js';
import { countField, hoursFields, PER_DAY, timesFields } from './when-fields.js';
import { iterateRole } from './words.js';

/** What a setting's sheet has to fill in, for those that are more than a choice (`settings.ts`). */

/** The settings as they are now, of an iteration or for a new one. */
export interface SettingsNow {
  /** Empty for a new one. */
  readonly id: string;
  readonly form: IteratePanelForm;
  readonly values: IterateFormValues;
  /** The other iterations of the project, by name (`besideOf`). */
  readonly beside: readonly string[];
  readonly roles?: IteratePanelDetail['roles'];
  readonly branch?: string;
  readonly detail?: IteratePanelDetail;
}

/** `at`: the field it is said under. */
export interface FieldProblem {
  readonly at: string;
  readonly text: string;
}

export interface FieldView {
  readonly now: SettingsNow;
  /** As they are typed. */
  readonly values: IterateFormValues;
  /** Over the sheet: what its only field is called. */
  readonly title: string;
  readonly problem?: FieldProblem;
  readonly id: (name: string) => string;
  readonly patch: (change: Partial<IterateFormValues>) => void;
  readonly patchRole: (role: Role, change: Partial<IterateFormValues['roles'][Role]>) => void;
  /** The cards of the agents; choosing one is a change of `role`. */
  readonly agents: (role: Role, state: AgentFieldState) => HTMLElement;
  readonly offline: OfflineMarks;
  readonly models: (agent: string) => AgentModelChoices | 'loading' | undefined;
  readonly wantModels: (agent: string) => void;
  /** Whether the person writes the effort themselves. */
  readonly ownEffort: boolean;
  readonly writeEffort: (own: boolean) => void;
}

export const PICKER_ICONS: IconSet = {
  icon: Object.fromEntries((['arrowUp', 'bot', 'check', 'chevronRight', 'folder', 'home', 'offline', 'refresh', 'search'] as const).map((n) => [n, icon(n)])),
};

const valueOf = (ev: Event): string => (ev.currentTarget as HTMLInputElement).value;

const under = ({ problem, id }: FieldView, ...at: readonly string[]): TemplateResult | typeof nothing =>
  problem && at.includes(problem.at) ? html`<p class="it-set-bad" id=${`${id(problem.at)}-bad`} role="alert">${problem.text}</p>` : nothing;
const isBad = ({ problem }: FieldView, at: string): boolean => problem?.at === at;

interface TextOptions {
  readonly placeholder?: string;
  readonly code?: boolean;
  readonly max?: number;
}

function textArea(view: FieldView, key: 'paths' | 'only' | 'checks' | 'after' | 'workRule' | 'checkRule', o: TextOptions & { readonly rows: number; readonly label?: MessageKey }): TemplateResult {
  const id = view.id(key);
  const bad = isBad(view, key);
  return html`<div class="it-set-field">
    ${o.label ? html`<label for=${id}>${tr(o.label)}</label>` : nothing}
    <textarea
      id=${id}
      class=${o.code ? 'tp-text it-code' : 'it-field'}
      rows=${o.rows}
      spellcheck=${o.code ? 'false' : 'true'}
      autocapitalize=${o.code ? 'off' : nothing}
      maxlength=${o.max ?? nothing}
      placeholder=${o.placeholder ?? nothing}
      aria-label=${o.label ? nothing : view.title}
      aria-invalid=${bad ? 'true' : nothing}
      aria-describedby=${bad ? `${id}-bad` : nothing}
      .value=${view.values[key]}
      @input=${(ev: Event) => view.patch({ [key]: valueOf(ev) })}
    ></textarea>
    ${under(view, key)}
  </div>`;
}

/** Files, directories or commands, one a line. */
export const linesField = (view: FieldView, key: 'paths' | 'only' | 'checks', o: { readonly placeholder: string }): TemplateResult => textArea(view, key, { ...o, code: true, rows: 4 });

export const ruleField = (view: FieldView, key: 'workRule' | 'checkRule'): TemplateResult => textArea(view, key, { rows: 8, max: 4000 });

export const ruleFields = (view: FieldView): TemplateResult =>
  html`${textArea(view, 'workRule', { rows: 4, max: 4000, label: 'iterate.set.ruleWork' })}${textArea(view, 'checkRule', { rows: 4, max: 4000, label: 'iterate.set.ruleCheck' })}`;

export function afterFields(view: FieldView): TemplateResult {
  const { after, afterAuto } = view.values;
  const label = tr('iterate.set.afterAuto');
  return html`${textArea(view, 'after', { rows: 3, max: 4000, code: true, placeholder: './deploy.sh' })}
    <div class="it-set-switch">
      <span>${label}</span>
      ${renderSwitch({ id: view.id('after-auto'), checked: after.trim() !== '' && afterAuto, ariaLabel: label, disabled: !after.trim(), onChange: (on) => view.patch({ afterAuto: on }) })}
    </div>`;
}

export function lineField(view: FieldView, key: 'name' | 'setup', o: TextOptions): TemplateResult {
  const id = view.id(key);
  const bad = isBad(view, key);
  return html`<div class="it-set-field">
    <input
      id=${id}
      class=${`skill-field${o.code ? ' tp-mono' : ''}`}
      type="text"
      autocomplete="off"
      autocapitalize="off"
      spellcheck="false"
      maxlength=${o.max ?? nothing}
      placeholder=${o.placeholder ?? nothing}
      aria-label=${view.title}
      aria-invalid=${bad ? 'true' : nothing}
      aria-describedby=${bad ? `${id}-bad` : nothing}
      .value=${view.values[key]}
      @input=${(ev: Event) => view.patch({ [key]: valueOf(ev) })}
    />
    ${under(view, key)}
  </div>`;
}

export function timeField(view: FieldView): TemplateResult {
  return html`<div class="it-set-field">
    <input id=${view.id('card')} class="skill-field" type="time" aria-label=${view.title} aria-invalid=${isBad(view, 'card') ? 'true' : nothing} .value=${view.values.cardAt} @input=${(ev: Event) => view.patch({ cardAt: valueOf(ev) })} />
    ${under(view, 'card')}
  </div>`;
}

export function quotaField(view: FieldView): TemplateResult {
  return html`<div class="it-set-field">
    <span class="it-unit">
      <input
        id=${view.id('quota')}
        class="skill-field"
        type="number"
        inputmode="numeric"
        min="0"
        max="90"
        aria-label=${view.title}
        aria-invalid=${isBad(view, 'quota') ? 'true' : nothing}
        .value=${view.values.quotaFloor}
        @input=${(ev: Event) => view.patch({ quotaFloor: valueOf(ev) })}
      /><span>%</span>
    </span>
    ${under(view, 'quota')}
  </div>`;
}

export const MAX_DAILY_BUDGET = 1_000_000_000_000;

export function parseBudget(raw: string): number | null | 'bad' {
  const s = raw.trim();
  if (!s) return null;
  if (!/^\d+$/.test(s)) return 'bad';
  const n = Number(s);
  return Number.isSafeInteger(n) && n >= 1 && n <= MAX_DAILY_BUDGET ? n : 'bad';
}

export function todayBudgetStatus(now: SettingsNow, limitOverride?: number | null): DailyBudgetStatus | undefined {
  if (!now.detail) return undefined;
  const tz = now.detail.row.tz || now.form.tz;
  const p = zonedParts(Date.now(), tz);
  const day = `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
  const limit = limitOverride === undefined ? now.detail.settings.dailyTokenBudget : (limitOverride ?? undefined);
  return dailyBudgetStatus(now.detail.spent, limit, day);
}

function holdText(h: IterateHold, nowMs: number, tz: string): string {
  const time = h.until !== undefined ? inZone(stamp(h.until, nowMs, tz), tz) : '';
  switch (h.why) {
    case 'paused':
    case 'draft':
    case 'ended':
    case 'machine':
      return tr(`iterate.hold.${h.why}`);
    case 'budget':
    case 'hours':
    case 'fruitless':
    case 'none':
    case 'trouble':
      return tr(`iterate.hold.${h.why}`, { time });
    case 'quota':
      return tr('iterate.hold.quota', { who: iterateRole(h.role === 'pick' ? 'main' : h.role), time });
    default: {
      const _exhaustive: never = h.why;
      return String(_exhaustive);
    }
  }
}

export function dailyBudgetField(view: FieldView): TemplateResult {
  const { now, values } = view;
  const tz = now.detail?.row.tz || now.form.tz;
  const nowMs = Date.now();
  const status = todayBudgetStatus(now);
  const parsed = parseBudget(values.dailyTokenBudget);
  const lowers = status !== undefined && typeof parsed === 'number' && status.used > 0 && parsed <= status.used;
  const holds = now.detail?.holds ?? [];
  const budgetHold = holds.find((h) => h.why === 'budget');
  return html`<div class="it-set-field">
    <input
      id=${view.id('budget')}
      class="skill-field"
      type="number"
      inputmode="numeric"
      min="1"
      step="1"
      placeholder=${tr('iterate.set.budgetPlaceholder')}
      aria-label=${view.title}
      aria-invalid=${isBad(view, 'budget') ? 'true' : nothing}
      .value=${values.dailyTokenBudget}
      @input=${(ev: Event) => view.patch({ dailyTokenBudget: valueOf(ev) })}
    />
    ${under(view, 'budget')}
    ${lowers
      ? html`<div data-it-budget-lower>${renderNotice({
          tone: 'warn',
          message: tr('iterate.set.budgetLowerWarn', { limit: whole(parsed), used: whole(status.used) }),
        })}</div>`
      : nothing}
    ${status
      ? html`<div class="tp-hint" data-it-budget-detail>
          <div>${tr(status.incomplete ? 'iterate.set.budgetUsedShort' : 'iterate.set.budgetUsed', { used: whole(status.used) })}</div>
          ${status.over > 0 ? html`<div>${tr('iterate.set.budgetOver', { over: whole(status.over) })}</div>` : nothing}
          ${budgetHold?.until !== undefined ? html`<div>${tr('iterate.set.budgetReset', { time: inZone(stamp(budgetHold.until, nowMs, tz), tz) })}</div>` : nothing}
          ${holds.length
            ? html`<div data-it-budget-holds>
                <div>${tr('iterate.set.budgetHolds')}</div>
                <ul>${holds.map((h) => html`<li>${holdText(h, nowMs, tz)}</li>`)}</ul>
              </div>`
            : nothing}
        </div>`
      : nothing}
  </div>`;
}

export const cappedField = (view: FieldView): TemplateResult =>
  html`${countField(view.id('per-day'), 'iterate.when.perDay', view.values.perDay, { max: PER_DAY, none: '' }, (perDay) => view.patch({ perDay }))}${under(view, 'per-day')}`;

const whenView = ({ id, values, now, patch }: FieldView) => ({ id, values, tz: now.form.tz, patch });

export const timesField = (view: FieldView): TemplateResult => html`${timesFields(whenView(view))}${under(view, 'look-at', 'look-max')}`;

export const hoursField = (view: FieldView): TemplateResult =>
  html`${hoursFields(whenView(view))}${under(view, 'from', 'to')}
    <div class="tp-hint">${tr('iterate.when.zone', { tz: view.now.form.tz })}</div>`;

// ── An agent, its model and its effort ──

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_NAME: Readonly<Record<string, MessageKey>> = { low: 'iterate.set.effort.low', medium: 'iterate.set.effort.medium', high: 'iterate.set.effort.high', xhigh: 'iterate.set.effort.xhigh', max: 'iterate.set.effort.max' };
const OWN = 'own';

function effortField(view: FieldView, role: Role): TemplateResult {
  const { effort } = view.values.roles[role];
  const id = view.id(`${role}-effort`);
  const own = view.ownEffort || (effort !== '' && !EFFORTS.includes(effort));
  const set = (value: string): void => view.patchRole(role, { effort: value });
  return html`<div class="it-set-field" data-it-effort>
    <label for=${own ? id : nothing}>${tr('iterate.effort')}</label>
    ${renderSegmented({
      kind: 'value',
      value: own ? OWN : effort,
      ariaLabel: tr('iterate.effort'),
      options: [
        { value: '', label: tr('iterate.set.effort.default') },
        ...EFFORTS.map((value) => ({ value, label: tr(EFFORT_NAME[value]!) })),
        { value: OWN, label: tr('iterate.set.effort.own') },
      ],
      onChange: (value) => {
        view.writeEffort(value === OWN);
        if (value !== OWN) set(value);
      },
    })}
    ${own
      ? html`<input id=${id} class="skill-field" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="64" placeholder=${tr('iterate.asSet')} .value=${effort} @input=${(ev: Event) => set(valueOf(ev))} />`
      : nothing}
  </div>`;
}

function modelField(view: FieldView, role: Role): TemplateResult {
  const { agent, model } = view.values.roles[role];
  const id = view.id(`${role}-model`);
  const models = view.models(agent);
  const options = models && models !== 'loading' && models.ok ? models.options : [];
  return html`<div class="it-set-field">
    <label for=${id}>${tr('taskPage.model')}</label>
    ${comboField(id, model, tr('iterate.asSet'), options, (value) => view.patchRole(role, { model: value }), () => view.wantModels(agent))}
    ${models === 'loading' ? html`<div class="tp-hint">${tr('taskPage.modelLoading')}</div>` : nothing}
  </div>`;
}

export function agentFields(view: FieldView, role: Role): TemplateResult {
  const { now: { form }, values } = view;
  const own = values.roles[role];
  const byDefault = defaultFor(form, role, values.host);
  const used = agentOf(form, values, role);
  const alike = role === 'reviewer' && used !== undefined && used === agentOf(form, values, 'worker');
  return html`<div class="it-set-field" data-role=${role}>
      <label for=${view.id(role)}>agent</label>
      ${view.agents(role, {
        id: view.id(role),
        label: view.title,
        groups: groupsOn(form, values.host),
        offline: view.offline,
        current: own.agent,
        none: {
          text: tr(byDefault ? 'iterate.follow' : 'iterate.followElsewhere', { agent: defaultName(form, role) }),
          harness: form.groups.flatMap((g) => g.agents).find((a) => a.id === form.defaults[role].agent)?.harness,
          disabled: !byDefault,
        },
      })}
      ${under(view, role)}
    </div>
    ${own.agent ? html`${modelField(view, role)}${effortField(view, role)}` : nothing}
    ${form.agents.find((a) => a.id === used)?.asks ? html`<div class="tp-hint it-warn">${tr('iterate.agentAsks', { agent: used ?? '' })}</div>` : nothing}
    ${alike ? html`<div class="tp-hint" data-it-alike>${tr('iterate.agentsAlike')}</div>` : nothing}`;
}
