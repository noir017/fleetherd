import type { IterateSettings, Role, RoleChoice } from '../../../../../core/iterate.js';
import type { IteratePanelDetail, IteratePanelForm } from '../../../../workbench.js';
import { html, nothing, type TemplateResult } from '../../base/html.js';
import { renderNotice } from '../../components/index.js';
import { t as tr, type MessageKey } from '../../i18n/index.js';
import { defaultName, type IterateFormValues, linesOf, LOCAL, machinesOf, settingValues } from './form.js';
import { hoursText, lookText, whenValues } from './when-fields.js';

const ROLES: readonly Role[] = ['main', 'worker', 'reviewer'];

const ROLE_LABEL: Readonly<Record<Role, MessageKey>> = {
  main: 'iterate.role.main',
  worker: 'iterate.role.worker',
  reviewer: 'iterate.role.reviewer',
};

const VERIFY_LABEL: Readonly<Record<'all' | 'some' | 'none', MessageKey>> = {
  all: 'iterate.set.check.all',
  some: 'iterate.set.check.some',
  none: 'iterate.set.check.none',
};

const MERGE_LABEL: Readonly<Record<IterateSettings['merge'], MessageKey>> = {
  ask: 'iterate.set.merge.ask',
  docs: 'iterate.set.merge.docs',
  paths: 'iterate.set.merge.paths',
  all: 'iterate.here.merge.all',
};

/** Optional items the user can include or omit when duplicating an iteration. */
export interface DuplicatePicks {
  readonly workRule: boolean;
  readonly checkRule: boolean;
  readonly hours: boolean;
  readonly look: boolean;
  readonly direction: boolean;
}

export type DuplicatePickKey = keyof DuplicatePicks;

export const defaultDuplicatePicks = (): DuplicatePicks => ({
  workRule: true,
  checkRule: true,
  hours: true,
  look: true,
  direction: false,
});

export type RoleHostCheck =
  | { readonly ok: true; readonly agent: string; readonly model?: string; readonly effort?: string; readonly follow: boolean }
  | { readonly ok: false; readonly why: 'missing' | 'elsewhere'; readonly agent: string; readonly onHost?: string };

const roleFormOf = (choice: RoleChoice): IterateFormValues['roles'][Role] =>
  choice.follow ? { agent: '', model: '', effort: '' } : { agent: choice.agent, model: choice.model ?? '', effort: choice.effort ?? '' };

/** Checks whether the chosen or default agent for `role` exists and runs on `host`. */
export function checkRoleOnHost(form: IteratePanelForm, choice: IterateFormValues['roles'][Role], role: Role, host: string): RoleHostCheck {
  const follow = !choice.agent;
  const def = form.defaults[role];
  const agent = follow ? def.agent : choice.agent;
  const found = form.agents.find((a) => a.id === agent);
  if (!found) return { ok: false, why: 'missing', agent };
  const onHost = found.host ?? LOCAL;
  if (onHost !== host) return { ok: false, why: 'elsewhere', agent, onHost };
  const model = follow ? def.model : choice.model || undefined;
  const effort = follow ? def.effort : choice.effort || undefined;
  return { ok: true, agent, ...(model ? { model } : {}), ...(effort ? { effort } : {}), follow };
}

/** Builds initial safe draft form values cloned from `source` (same kind, commands & grants reset). */
export function duplicateValues(source: IteratePanelDetail, form: IteratePanelForm, picks: DuplicatePicks = defaultDuplicatePicks()): IterateFormValues {
  const inPlace = source.row.project.branch === undefined;
  const sourceHost = source.row.project.host ?? LOCAL;
  const machines = machinesOf(form);
  const host = machines.includes(sourceHost) ? sourceHost : (machines[0] ?? LOCAL);
  const base = settingValues(source.settings);
  const safeWhen = whenValues({
    look: picks.look ? source.settings.look : { when: inPlace ? 'never' : 'always' },
    hours: picks.hours ? source.settings.hours : undefined,
  });
  return {
    ...base,
    ...safeWhen,
    inPlace,
    host,
    dir: '',
    name: '',
    direction: picks.direction ? source.direction.text : '',
    roles: {
      main: roleFormOf(source.roles.main.choice),
      worker: roleFormOf(source.roles.worker.choice),
      reviewer: roleFormOf(source.roles.reviewer.choice),
    },
    merge: 'ask',
    paths: '',
    only: '',
    checks: '',
    setup: '',
    after: '',
    afterAuto: false,
    lines: inPlace ? '1' : String(source.settings.lines ?? 1),
    verify: 'all',
    workRule: picks.workRule ? (source.settings.rules?.work ?? '') : '',
    checkRule: picks.checkRule ? (source.settings.rules?.check ?? '') : '',
  };
}

/** Applies a single pick checkbox toggle to `values`, restoring from `source` when checked. */
export function applyDuplicatePick(
  values: IterateFormValues,
  source: IteratePanelDetail,
  key: DuplicatePickKey,
  checked: boolean,
): Partial<IterateFormValues> {
  const inPlace = source.row.project.branch === undefined;
  switch (key) {
    case 'workRule':
      return { workRule: checked ? (source.settings.rules?.work ?? '') : '' };
    case 'checkRule':
      return { checkRule: checked ? (source.settings.rules?.check ?? '') : '' };
    case 'direction':
      return { direction: checked ? source.direction.text : '' };
    case 'hours': {
      const { inHours, from, to, days } = whenValues({ hours: checked ? source.settings.hours : undefined });
      return { inHours, from, to, days };
    }
    case 'look': {
      const { look, perDay, lookCron, lookRaw, max } = whenValues({
        look: checked ? source.settings.look : { when: inPlace ? 'never' : 'always' },
      });
      return { look, perDay, lookCron, lookRaw, max };
    }
    default: {
      const _exhaustive: never = key;
      return _exhaustive;
    }
  }
}

/** Why a duplicated iteration cannot be created yet, or undefined when ready. */
export function duplicateProblem(form: IteratePanelForm, values: IterateFormValues): string | undefined {
  if (!values.dir.trim()) return tr('iterate.needDir');
  for (const role of ROLES) {
    if (role === 'reviewer' && values.verify === 'none') continue;
    const check = checkRoleOnHost(form, values.roles[role], role, values.host);
    if (!check.ok) return tr('iterate.needAgent', { role: tr(ROLE_LABEL[role]) });
  }
  return undefined;
}

export interface DuplicateCarryItem {
  readonly label: string;
  readonly value: string;
  readonly pick?: DuplicatePickKey;
  readonly checked?: boolean;
  readonly hint?: string;
}

export interface DuplicateReselectItem {
  readonly label: string;
  readonly detail: string;
  readonly role?: Role;
}

export interface DuplicateDroppedItem {
  readonly label: string;
  readonly detail: string;
  readonly diff?: boolean;
}

export interface DuplicatePreview {
  readonly carry: readonly DuplicateCarryItem[];
  readonly reselect: readonly DuplicateReselectItem[];
  readonly dropped: readonly DuplicateDroppedItem[];
}

const hostLabel = (host: string | undefined): string => host || tr('taskPage.gatewayMachineCap');

function roleSummary(form: IteratePanelForm, role: Role, check: Extract<RoleHostCheck, { ok: true }>): string {
  if (check.follow) return tr('iterate.set.default', { agent: defaultName(form, role) });
  return [check.agent, check.model, check.effort].filter(Boolean).join(' · ');
}

function buildOptionalCarryItems(source: IteratePanelDetail, form: IteratePanelForm, inPlace: boolean, picks: DuplicatePicks): DuplicateCarryItem[] {
  const items: DuplicateCarryItem[] = [];
  const work = source.settings.rules?.work?.trim();
  if (work) {
    items.push({ label: tr(inPlace ? 'iterate.here.how' : 'iterate.set.ruleWork'), value: linesOf(work)[0] ?? work, pick: 'workRule', checked: picks.workRule });
  }
  const checkRule = source.settings.rules?.check?.trim();
  if (checkRule) {
    items.push({ label: tr(inPlace ? 'iterate.here.check' : 'iterate.set.ruleCheck'), value: linesOf(checkRule)[0] ?? checkRule, pick: 'checkRule', checked: picks.checkRule });
  }
  if (source.settings.hours) {
    items.push({ label: tr('iterate.set.hours'), value: hoursText(whenValues({ hours: source.settings.hours }), form.tz), pick: 'hours', checked: picks.hours });
  }
  items.push({
    label: tr('iterate.when.look'),
    value: lookText(whenValues({ look: source.settings.look }), form.tz),
    pick: 'look',
    checked: picks.look,
  });
  const dirText = source.direction.text.trim();
  if (dirText) {
    items.push({
      label: tr('iterate.dup.pickDirection'),
      value: linesOf(dirText)[0] ?? dirText,
      pick: 'direction',
      checked: picks.direction,
      hint: tr('iterate.dup.directionHint'),
    });
  }
  return items;
}

function buildCarryItems(
  source: IteratePanelDetail,
  form: IteratePanelForm,
  values: IterateFormValues,
  picks: DuplicatePicks,
  roleChecks: Readonly<Record<Role, RoleHostCheck>>,
): DuplicateCarryItem[] {
  const inPlace = values.inPlace;
  const items: DuplicateCarryItem[] = [
    { label: tr('iterate.kind'), value: tr(inPlace ? 'iterate.kind.place' : 'iterate.kind.copies') },
  ];
  for (const role of ROLES) {
    const check = roleChecks[role];
    if (check.ok) items.push({ label: tr(ROLE_LABEL[role]), value: roleSummary(form, role, check) });
  }
  if (!inPlace) {
    const n = Number(values.lines);
    items.push({ label: tr('iterate.set.lines'), value: tr(n === 1 ? 'iterate.set.oneJob' : 'iterate.set.jobs', { count: n }) });
  }
  return [...items, ...buildOptionalCarryItems(source, form, inPlace, picks)];
}

function buildReselectItems(values: IterateFormValues, roleChecks: Readonly<Record<Role, RoleHostCheck>>): DuplicateReselectItem[] {
  const items: DuplicateReselectItem[] = [];
  if (!values.dir.trim()) {
    items.push({ label: tr('iterate.dir'), detail: tr('iterate.dup.needDir') });
  }
  for (const role of ROLES) {
    if (role === 'reviewer' && values.verify === 'none') continue;
    const check = roleChecks[role];
    if (check.ok) continue;
    const detail =
      check.why === 'missing'
        ? tr('iterate.dup.roleMissing', { agent: check.agent })
        : tr('iterate.dup.roleElsewhere', { agent: check.agent, host: hostLabel(check.onHost) });
    items.push({ label: tr(ROLE_LABEL[role]), detail, role });
  }
  return items;
}

function buildCommandDrops(s: IterateSettings): DuplicateDroppedItem[] {
  const items: DuplicateDroppedItem[] = [];
  if (s.setup?.trim()) items.push({ label: tr('iterate.set.setup'), detail: `${s.setup.trim()} → ${tr('iterate.set.none')}`, diff: true });
  if (s.checks.length) items.push({ label: tr('iterate.set.checks'), detail: tr('iterate.dup.checksCount', { count: s.checks.length }), diff: true });
  if (s.after?.trim()) items.push({ label: tr('iterate.after.label'), detail: `${s.after.trim()} → ${tr('iterate.set.none')}`, diff: true });
  if (s.afterAuto) items.push({ label: tr('iterate.set.afterAuto'), detail: tr('iterate.dup.afterAutoOff'), diff: true });
  if (!items.length) items.push({ label: tr('iterate.set.commands'), detail: tr('iterate.dup.commandsNone') });
  return items;
}

function buildSafetyDrops(s: IterateSettings, inPlace: boolean): DuplicateDroppedItem[] {
  const items: DuplicateDroppedItem[] = [];
  if (inPlace) {
    if (s.merge !== 'ask') {
      items.push({
        label: tr('iterate.here.merge'),
        detail: `${tr('iterate.here.merge.all')} → ${tr('iterate.here.merge.ask')}`,
        diff: true,
      });
    }
  } else if (s.merge !== 'ask') {
    const from = s.merge === 'paths' ? tr('iterate.set.merge.places', { count: s.paths?.length ?? 0 }) : tr(MERGE_LABEL[s.merge]);
    items.push({
      label: tr('iterate.set.merge'),
      detail: `${from} → ${tr('iterate.set.merge.ask')}`,
      diff: true,
    });
  }
  if (!inPlace && s.only?.length) {
    items.push({ label: tr('iterate.set.only'), detail: tr('iterate.dup.onlyReset', { count: s.only.length }), diff: true });
  }
  const verify = s.verify ?? 'all';
  if (verify !== 'all') {
    items.push({
      label: tr('iterate.set.check'),
      detail: `${tr(VERIFY_LABEL[verify])} → ${tr(VERIFY_LABEL.all)}`,
      diff: true,
    });
  }
  return items;
}

/** Computes the three-group preview: will carry over, needs re-selection, and won't carry over. */
export function buildDuplicatePreview(
  source: IteratePanelDetail,
  form: IteratePanelForm,
  values: IterateFormValues,
  picks: DuplicatePicks,
): DuplicatePreview {
  const roleChecks: Record<Role, RoleHostCheck> = {
    main: checkRoleOnHost(form, values.roles.main, 'main', values.host),
    worker: checkRoleOnHost(form, values.roles.worker, 'worker', values.host),
    reviewer: checkRoleOnHost(form, values.roles.reviewer, 'reviewer', values.host),
  };
  const dropped: DuplicateDroppedItem[] = [
    ...buildCommandDrops(source.settings),
    ...buildSafetyDrops(source.settings, values.inPlace),
    { label: tr('iterate.dup.schedules'), detail: '' },
    { label: source.routines.length ? tr('iterate.dup.routines', { count: source.routines.length }) : tr('iterate.dup.routinesNone'), detail: '' },
    { label: tr('iterate.dup.history'), detail: '' },
  ];
  return {
    carry: buildCarryItems(source, form, values, picks, roleChecks),
    reselect: buildReselectItems(values, roleChecks),
    dropped,
  };
}

export interface DuplicatePreviewView {
  readonly source: IteratePanelDetail;
  readonly preview: DuplicatePreview;
  readonly onPick: (key: DuplicatePickKey, checked: boolean) => void;
  readonly onChooseRole: (role: Role) => void;
}

export function duplicateBanner(source: IteratePanelDetail): TemplateResult {
  const inPlace = source.row.project.branch === undefined;
  return html`<div class="fh-fld" data-it-dup-banner>
    ${renderNotice({
      tone: 'info',
      message: tr('iterate.dup.from', { name: source.row.name, kind: tr(inPlace ? 'iterate.kind.place' : 'iterate.kind.copies') }),
    })}
  </div>`;
}

export function duplicateConflictNote(beside: readonly string[]): TemplateResult | typeof nothing {
  if (!beside.length) return nothing;
  const text = tr(beside.length > 1 ? 'iterate.dup.dirConflictMany' : 'iterate.dup.dirConflictOne', { names: beside.join(', ') });
  return html`<div class="fh-fld" data-it-dup-conflict>${renderNotice({ tone: 'warn', message: text })}</div>`;
}

export function renderDuplicatePreview({ preview, onPick, onChooseRole }: DuplicatePreviewView): TemplateResult {
  return html`<div class="it-dup-preview" data-it-dup-preview>
    <section class="it-dup-group" data-it-dup-group="carry">
      <h4 class="it-dup-title">${tr('iterate.dup.carryTitle')}</h4>
      <ul class="it-dup-list">
        ${preview.carry.map((item) =>
          item.pick
            ? html`<li class="it-dup-item is-pick">
                <label class="it-dup-check">
                  <input
                    type="checkbox"
                    data-it-dup-pick=${item.pick}
                    .checked=${Boolean(item.checked)}
                    @change=${(ev: Event) => onPick(item.pick!, (ev.currentTarget as HTMLInputElement).checked)}
                  />
                  <span class="it-dup-body">
                    <span class="it-dup-label">${item.label}</span>
                    <span class="it-dup-val">${item.value}</span>
                    ${item.hint ? html`<span class="it-dup-hint">${item.hint}</span>` : nothing}
                  </span>
                </label>
              </li>`
            : html`<li class="it-dup-item">
                <span class="it-dup-label">${item.label}</span>
                <span class="it-dup-val">${item.value}</span>
              </li>`,
        )}
      </ul>
    </section>

    <section class=${`it-dup-group${preview.reselect.length ? ' is-warn' : ''}`} data-it-dup-group="reselect">
      <h4 class="it-dup-title">${tr('iterate.dup.reselectTitle')}</h4>
      ${preview.reselect.length
        ? html`<ul class="it-dup-list">
            ${preview.reselect.map(
              (item) => html`<li class="it-dup-item is-reselect">
                <div class="it-dup-body">
                  <span class="it-dup-label">${item.label}</span>
                  <span class="it-dup-detail is-err">${item.detail}</span>
                </div>
                ${item.role
                  ? html`<button type="button" class="fh-btn fh-btn--secondary it-dup-choose" data-it-dup-choose=${item.role} @click=${() => onChooseRole(item.role!)}>
                      ${tr('iterate.dup.chooseRole')}
                    </button>`
                  : nothing}
              </li>`,
            )}
          </ul>`
        : html`<p class="it-dup-empty">${tr('iterate.dup.reselectNone')}</p>`}
    </section>

    <section class="it-dup-group is-drop" data-it-dup-group="dropped">
      <h4 class="it-dup-title">${tr('iterate.dup.droppedTitle')}</h4>
      <ul class="it-dup-list">
        ${preview.dropped.map(
          (item) => html`<li class=${`it-dup-item${item.diff ? ' is-diff' : ''}`}>
            <span class="it-dup-label">${item.label}</span>
            ${item.detail ? html`<span class="it-dup-detail">${item.detail}</span>` : nothing}
          </li>`,
        )}
      </ul>
    </section>
    <p class="tp-hint it-dup-foot">${tr('iterate.dup.draftNote')}</p>
  </div>`;
}
