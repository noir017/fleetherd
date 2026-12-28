import type {
  SchedulePanelAction,
  SchedulePanelSetting,
  SchedulePanelShape,
  SchedulePanelTask,
  SchedulePanelTaskDetail,
} from '../../../../workbench.js';
import { icon } from '../../../icons.js';
import { html, nothing, render, type TemplateResult } from '../../base/html.js';
import { DisposableStore } from '../../base/lifecycle.js';
import {
  openConfirmDialog,
  renderNotice,
  renderSegmented,
  type FhComboboxElement,
  type FhDropdownElement,
  type NoticeTone,
} from '../../components/index.js';
import { t as tr } from '../../i18n/index.js';
import type { PluginContext, TopicInfo } from '../../plugins/api.js';
import { unsafeHTML } from 'lit-html/directives/unsafe-html.js';

function scheduleStateBadge(task: SchedulePanelTask | null | undefined): { readonly label: string; readonly cls: string } {
  const taskState = task?.state ?? 'active';
  const label = taskStateWord({ state: taskState, running: Boolean(task?.running) });
  const cls = task?.running || taskState === 'active' ? 'fh-pill fh-pill--ok' : 'fh-pill fh-pill--neutral';
  return { label, cls };
}
import {
  describeIterate,
  formatStamp,
  parseQuickPreset,
  type QuickPresetKind,
  type QuickPresetState,
  taskStateWord,
} from './describe.js';
import {
  buildTaskEditDiff,
  comesBackLate,
  formatDueIn,
  formatLastRunShort,
  initialFormValues,
  isFormDirty,
  listTimeZones,
  parseTagList,
  resolveFormShape,
  type TaskFormValues,
  taskTags,
} from './helpers.js';
import type { RunStatusFilter } from './runs-table.js';
import type { SchedulesStore } from './store.js';
import { measurePromptFold, renderTaskView } from './task-view.js';
import type { AgentModelChoices } from '../../services/agent-models.js';
import type {
  ScheduleEditorInput,
  ScheduleEditorMode,
  SchedulePanelComponent,
  SchedulePanelInitContext,
  SchedulesPluginDeps,
  TaskPageDetail,
} from './types.js';

interface EditorNotice {
  readonly tone: NoticeTone;
  readonly message: string;
}

function buildCronFromPreset(p: QuickPresetState): string {
  const [rawH = '9', rawM = '0'] = p.time.split(':');
  const h = Math.max(0, Math.min(23, Number(rawH) || 0));
  const m = Math.max(0, Math.min(59, Number(rawM) || 0));
  if (p.kind === 'daily') return `${m} ${h} * * *`;
  if (p.kind === 'weekly') return `${m} ${h} * * ${p.dow}`;
  if (p.kind === 'interval') {
    if (p.unit === 'h') {
      const n = Math.max(1, Math.min(23, Math.round(p.every) || 1));
      return `0 */${n} * * *`;
    }
    const n = Math.max(1, Math.min(59, Math.round(p.every) || 1));
    return `*/${n} * * * *`;
  }
  return '';
}

function renderQuickPresetControls(
  ctx: PluginContext,
  preset: QuickPresetState,
  onPresetChange: (next: QuickPresetState) => void,
): TemplateResult | typeof nothing {
  if (preset.kind === 'cron') return nothing;
  if (preset.kind === 'daily') {
    return html`<div class="tp-quick-row">
      <input
        id="tp-quick-time"
        class="skill-field tp-quick-time"
        type="time"
        aria-label=${ctx.i18n.t('wb.sched.quickDaily')}
        .value=${preset.time}
        @input=${(ev: Event) => onPresetChange({ ...preset, time: (ev.currentTarget as HTMLInputElement).value || '09:00' })}
      />
    </div>`;
  }
  if (preset.kind === 'weekly') {
    return html`<div class="tp-quick-row">
      <fh-dropdown
        id="tp-quick-dow"
        class="skill-field tp-quick-dow"
        aria-label=${ctx.i18n.t('wb.sched.quickWeekly')}
        .value=${preset.dow}
        @change=${(ev: Event) => onPresetChange({ ...preset, dow: (ev.currentTarget as FhDropdownElement).value })}
      >
        ${['1', '2', '3', '4', '5', '6', '0'].map(
          (d) => html`<option value=${d} ?selected=${preset.dow === d}>${ctx.i18n.t(`wb.sched.dow${d}`)}</option>`,
        )}
      </fh-dropdown>
      <input
        id="tp-quick-time"
        class="skill-field tp-quick-time"
        type="time"
        aria-label=${ctx.i18n.t('wb.sched.quickWeekly')}
        .value=${preset.time}
        @input=${(ev: Event) => onPresetChange({ ...preset, time: (ev.currentTarget as HTMLInputElement).value || '09:00' })}
      />
    </div>`;
  }
  return html`<div class="tp-quick-row">
    <span class="tp-quick-lbl">${ctx.i18n.t('wb.sched.quickEvery')}</span>
    <input
      id="tp-quick-every"
      class="skill-field tp-quick-num"
      type="number"
      min="1"
      max=${preset.unit === 'h' ? '23' : '59'}
      aria-label=${ctx.i18n.t('wb.sched.quickInterval')}
      .value=${String(preset.every)}
      @input=${(ev: Event) => {
        const num = Number((ev.currentTarget as HTMLInputElement).value);
        if (Number.isFinite(num) && num >= 1) onPresetChange({ ...preset, every: num });
      }}
    />
    <fh-dropdown
      id="tp-quick-unit"
      class="skill-field tp-quick-unit"
      aria-label=${ctx.i18n.t('wb.sched.quickInterval')}
      .value=${preset.unit}
      @change=${(ev: Event) => {
        const unit = (ev.currentTarget as FhDropdownElement).value === 'h' ? 'h' : 'm';
        const every = unit === 'h' ? Math.min(23, preset.every) : Math.min(59, preset.every);
        onPresetChange({ ...preset, unit, every });
      }}
    >
      <option value="m" ?selected=${preset.unit === 'm'}>${ctx.i18n.t('wb.sched.quickUnitMin')}</option>
      <option value="h" ?selected=${preset.unit === 'h'}>${ctx.i18n.t('wb.sched.quickUnitHour')}</option>
    </fh-dropdown>
  </div>`;
}

function parseInput(raw: unknown): { id: string | null; mode: ScheduleEditorMode; title?: string } {
  if (!raw || typeof raw !== 'object') return { id: null, mode: 'new' };
  const rec = raw as ScheduleEditorInput;
  const id = typeof rec.id === 'string' && rec.id ? rec.id : null;
  const mode: ScheduleEditorMode =
    rec.mode === 'new' || (!id && rec.mode !== 'edit')
      ? 'new'
      : rec.mode === 'edit'
        ? 'edit'
        : 'view';
  return { id, mode, title: typeof rec.title === 'string' ? rec.title : undefined };
}

function taskMoved(next: SchedulePanelTask, prev: SchedulePanelTask): boolean {
  return (
    next.runs !== prev.runs ||
    Boolean(next.running) !== Boolean(prev.running) ||
    next.state !== prev.state ||
    (next.last?.at ?? 0) !== (prev.last?.at ?? 0)
  );
}

function sessionHintText(shape: SchedulePanelShape): string {
  if (shape === 'fixed') return tr('taskPage.sessionFixedHint');
  if (shape === 'daily') return tr('taskPage.sessionDailyHint');
  return tr('taskPage.sessionNewHint');
}

function targetHintText(other: boolean, shape: SchedulePanelShape): string {
  if (other) return tr('taskPage.targetOtherHint');
  if (shape === 'bash') return tr('taskPage.targetBashHint');
  if (shape === 'fixed') return tr('taskPage.targetFixedHint');
  return tr('taskPage.targetNewHint');
}

function renderViewActions(
  detail: SchedulePanelTaskDetail,
  busy: boolean,
  onAction: (action: 'edit' | 'pause' | 'resume' | 'run' | 'remove') => void,
  variant: 'desktop' | 'mobile' = 'desktop',
): TemplateResult {
  const t = detail.task;
  const taskState = t.state || 'active';
  const cls = variant === 'mobile' ? 'tp-acts tp-acts--mobile' : 'tp-acts tp-acts--head';
  return html`<div class=${cls}>
    ${taskState === 'active'
      ? html`<button type="button" class="fh-btn fh-btn--secondary" data-tp-act="pause" ?disabled=${busy} @click=${() => onAction('pause')}>
          <span>${tr('sched.pause')}</span>
        </button>`
      : nothing}
    ${taskState === 'paused'
      ? html`<button type="button" class="fh-btn fh-btn--secondary" data-tp-act="resume" ?disabled=${busy} @click=${() => onAction('resume')}>
          <span>${tr('sched.resume')}</span>
        </button>`
      : nothing}
    ${taskState === 'active' || taskState === 'paused'
      ? html`<button
          type="button"
          class="fh-btn fh-btn--secondary"
          data-tp-act="run"
          ?disabled=${busy || t.running}
          title=${t.running ? tr('sched.runNowBusyTitle') : tr('sched.runNowTitle')}
          @click=${() => onAction('run')}
        ><span>${tr('sched.runNow')}</span></button>`
      : nothing}
    ${!detail.locked
      ? html`<button type="button" class="fh-btn fh-btn--primary" data-tp-act="edit" ?disabled=${busy} @click=${() => onAction('edit')}>
          <span>${tr('common.edit')}</span>
        </button>`
      : nothing}
    <button
      type="button"
      class=${variant === 'mobile' ? 'fh-btn fh-btn--danger tp-del-btn' : 'fh-btn fh-btn--ghost fh-btn--icon tp-del-btn'}
      data-tp-act="remove"
      title=${tr('common.delete')}
      aria-label=${tr('common.delete')}
      ?disabled=${busy}
      @click=${() => onAction('remove')}
    >
      ${unsafeHTML(icon('trash'))}
    </button>
  </div>`;
}

/** The model field's list for the form's agent: not asked for yet, on its way, or the answer. */
interface ModelField {
  readonly list: AgentModelChoices | 'loading' | undefined;
  /** Ask for the list. It starts a session of the agent, so only once the field is in use. */
  readonly want: () => void;
}

const MODEL_INPUT_IDS: readonly string[] = ['tp-model', 'tp-wake-model'];

/** A text field with the agent's models as suggestions: a pick fills in the id, and anything typed is sent as typed. */
function renderModelInput(
  id: string,
  cls: string,
  placeholder: string,
  values: TaskFormValues,
  models: ModelField,
  onPatch: (patch: Partial<TaskFormValues>) => void,
): TemplateResult {
  const options = models.list && models.list !== 'loading' && models.list.ok ? models.list.options : [];
  return html`<fh-combobox>
    <input
      id=${id}
      class=${cls}
      type="text"
      placeholder=${placeholder}
      autocomplete="off"
      spellcheck="false"
      .value=${values.model}
      @focus=${models.want}
      @input=${(ev: Event) => onPatch({ model: (ev.currentTarget as HTMLInputElement).value })}
    />
    <datalist>${options.map((o) => html`<option value=${o.value}>${o.name}</option>`)}</datalist>
  </fh-combobox>`;
}

/** What the field's hint says while its list is asked for, or why there is none; `fallback` otherwise. */
function modelHint(models: ModelField, fallback: string): string {
  if (models.list === 'loading') return tr('taskPage.modelLoading');
  if (models.list && !models.list.ok) return models.list.text;
  return fallback;
}

function renderFormRuntimeFields(
  detail: TaskPageDetail,
  values: TaskFormValues,
  keeps: readonly SchedulePanelSetting[],
  models: ModelField,
  onPatch: (patch: Partial<TaskFormValues>) => void,
): TemplateResult {
  const has = (k: SchedulePanelSetting): boolean => keeps.includes(k);
  const agents =
    detail.agents.includes(values.agent) || !values.agent
      ? detail.agents
      : [values.agent, ...detail.agents];
  const machine =
    (values.kind === 'bash' ? values.host : detail.agentHosts[values.agent]) ||
    tr('taskPage.gatewayMachine');

  return html`${has('agent')
      ? html`<label class="tp-label" for="tp-agent">${tr('taskPage.agent')}</label>
          <fh-dropdown
            id="tp-agent"
            class="skill-field"
            .value=${values.agent}
            @change=${(ev: Event) => onPatch({ agent: (ev.currentTarget as FhDropdownElement).value })}
          >
            ${agents.map(
              (ag) => html`<option value=${ag} ?selected=${ag === values.agent}>
                ${ag}${detail.agentHosts[ag] ? ` \u00b7 ${detail.agentHosts[ag]}` : ''}
              </option>`,
            )}
          </fh-dropdown>`
      : nothing}
    ${has('model')
      ? html`<label class="tp-label" for="tp-model">${tr('taskPage.model')}</label>
          ${renderModelInput('tp-model', 'skill-field', tr('taskPage.modelPlaceholder'), values, models, onPatch)}
          <div class="tp-hint">${modelHint(models, tr('taskPage.modelHint'))}</div>`
      : nothing}
    ${has('host')
      ? html`<label class="tp-label" for="tp-host">${tr('taskPage.machine')}</label>
          <fh-dropdown
            id="tp-host"
            class="skill-field"
            .value=${values.host}
            @change=${(ev: Event) => onPatch({ host: (ev.currentTarget as FhDropdownElement).value })}
          >
            <option value="" ?selected=${values.host === ''}>${tr('taskPage.gatewayMachineCap')}</option>
            ${detail.hosts.map((host) => html`<option value=${host} ?selected=${host === values.host}>${host}</option>`)}
          </fh-dropdown>`
      : nothing}
    ${has('cwd')
      ? html`<label class="tp-label" for="tp-cwd">${tr('taskPage.directory')}</label>
          <input
            id="tp-cwd"
            class="skill-field tp-mono"
            type="text"
            placeholder=${tr('taskPage.dirPlaceholder')}
            autocomplete="off"
            spellcheck="false"
            .value=${values.cwd}
            @input=${(ev: Event) => onPatch({ cwd: (ev.currentTarget as HTMLInputElement).value })}
          />
          <div class="tp-hint">${tr('taskPage.cwdHint', { machine })}</div>`
      : nothing}
    ${has('timeout')
      ? html`<label class="tp-label" for="tp-timeout">${tr('taskPage.timeout')}</label>
          <input
            id="tp-timeout"
            class="skill-field"
            type="text"
            placeholder="10m"
            autocomplete="off"
            spellcheck="false"
            .value=${values.timeout}
            @input=${(ev: Event) => onPatch({ timeout: (ev.currentTarget as HTMLInputElement).value })}
          />
          <div class="tp-hint">${tr('taskPage.timeoutHint')}</div>`
      : nothing}
    ${has('wake') ? renderBashNotifyAndWakeFields(values, agents, models, onPatch) : nothing}`;
}

function renderBashNotifyAndWakeFields(
  values: TaskFormValues,
  agents: readonly string[],
  models: ModelField,
  onPatch: (patch: Partial<TaskFormValues>) => void,
): TemplateResult {
  return html`<label class="tp-label" for="tp-wake">
            <input
              id="tp-wake"
              type="checkbox"
              .checked=${values.wake}
              @change=${(ev: Event) => onPatch({ wake: (ev.currentTarget as HTMLInputElement).checked })}
            />
            ${tr('taskPage.wakeAgent')}
          </label>
          <div class="tp-hint">${tr('taskPage.wakeHint')}</div>
          <div class="tp-row2">
            <div>
              <label class="tp-label" for="tp-bash-session">${tr('taskPage.bashSession')}</label>
              <select
                id="tp-bash-session"
                class="skill-field"
                .value=${values.bashSession}
                @change=${(ev: Event) =>
                  onPatch({ bashSession: (ev.currentTarget as HTMLSelectElement).value as TaskFormValues['bashSession'] })}
              >
                <option value="">${tr('taskPage.bashSessionDirect')}</option>
                <option value="new">${tr('taskPage.sessionNew')}</option>
                <option value="daily">${tr('taskPage.sessionDaily')}</option>
                ${values.wake ? html`<option value="fixed">${tr('taskPage.sessionFixed')}</option>` : nothing}
              </select>
            </div>
            <div>
              <label class="tp-label" for="tp-notify">${tr('taskPage.notifyRule')}</label>
              <input
                id="tp-notify"
                class="skill-field tp-mono"
                type="text"
                placeholder="always"
                autocomplete="off"
                spellcheck="false"
                .value=${values.notify}
                @input=${(ev: Event) => onPatch({ notify: (ev.currentTarget as HTMLInputElement).value })}
              />
            </div>
          </div>
          <div class="tp-hint">${tr('taskPage.notifyRuleHint')}</div>
          <label class="tp-label" for="tp-notify-channels">${tr('taskPage.notifyChannels')}</label>
          <input
            id="tp-notify-channels"
            class="skill-field tp-mono"
            type="text"
            placeholder="fs:oc_..., tg:123"
            autocomplete="off"
            spellcheck="false"
            .value=${values.notifyChannels}
            @input=${(ev: Event) => onPatch({ notifyChannels: (ev.currentTarget as HTMLInputElement).value })}
          />
          ${values.wake
            ? html`<div class="tp-row2">
                  <div>
                    <label class="tp-label" for="tp-wake-on">${tr('taskPage.wakeOn')}</label>
                    <input
                      id="tp-wake-on"
                      class="skill-field tp-mono"
                      type="text"
                      placeholder="any"
                      autocomplete="off"
                      spellcheck="false"
                      .value=${values.wakeOn}
                      @input=${(ev: Event) => onPatch({ wakeOn: (ev.currentTarget as HTMLInputElement).value })}
                    />
                  </div>
                  <div>
                    <label class="tp-label" for="tp-wake-max">${tr('taskPage.wakeMax')}</label>
                    <input
                      id="tp-wake-max"
                      class="skill-field"
                      type="number"
                      min="1"
                      max="100"
                      placeholder=${values.bashSession === 'new' || values.bashSession === 'daily' ? '∞' : '3'}
                      .value=${values.wakeMax}
                      @input=${(ev: Event) => onPatch({ wakeMax: (ev.currentTarget as HTMLInputElement).value })}
                    />
                  </div>
                </div>
                ${values.bashSession === 'new' || values.bashSession === 'daily'
                  ? html`<div class="tp-row2">
                        <div>
                          <label class="tp-label" for="tp-wake-agent">${tr('taskPage.agent')}</label>
                          <select
                            id="tp-wake-agent"
                            class="skill-field"
                            .value=${values.agent}
                            @change=${(ev: Event) => onPatch({ agent: (ev.currentTarget as HTMLSelectElement).value })}
                          >
                            ${agents.map((a) => html`<option value=${a}>${a}</option>`)}
                          </select>
                        </div>
                        <div>
                          <label class="tp-label" for="tp-wake-model">${tr('taskPage.model')}</label>
                          ${renderModelInput('tp-wake-model', 'skill-field tp-mono', '', values, models, onPatch)}
                          ${modelHint(models, '') ? html`<div class="tp-hint">${modelHint(models, '')}</div>` : nothing}
                        </div>
                      </div>`
                  : nothing}
                <label class="tp-label" for="tp-wake-prompt">${tr('taskPage.wakePrompt')}</label>
                <textarea
                  id="tp-wake-prompt"
                  class="skill-field"
                  rows="2"
                  .value=${values.wakePrompt}
                  @input=${(ev: Event) => onPatch({ wakePrompt: (ev.currentTarget as HTMLTextAreaElement).value })}
                ></textarea>
                <div class="tp-hint">${tr('taskPage.wakeRuleHint')}</div>`
            : nothing}`;
}

function renderFormScheduleFields(
  ctx: PluginContext,
  detail: TaskPageDetail,
  values: TaskFormValues,
  preset: QuickPresetState,
  shape: SchedulePanelShape,
  supportsAt: boolean,
  topics: readonly TopicInfo[],
  timeZones: readonly string[],
  onPatch: (patch: Partial<TaskFormValues>) => void,
  onPresetChange: (next: QuickPresetState) => void,
): TemplateResult {
  const ownTopic = detail.task?.targetTopic ?? '';
  const selectableTopics = topics.filter((t) => (!t.scheduled && !t.parent) || t.id === ownTopic);
  const effectiveWhenMode = supportsAt ? values.whenMode : 'cron';
  const activeSeg = effectiveWhenMode === 'at' ? 'at' : preset.kind;
  const whenOptions = [
    { value: 'daily', label: ctx.i18n.t('wb.sched.quickDaily') },
    { value: 'weekly', label: ctx.i18n.t('wb.sched.quickWeekly') },
    { value: 'interval', label: ctx.i18n.t('wb.sched.quickInterval') },
    { value: 'cron', label: ctx.i18n.t('wb.sched.quickCron') },
    ...(supportsAt ? [{ value: 'at', label: tr('taskPage.once') }] : []),
  ];

  return html`<div class="tp-label">${tr('taskPage.when')}</div>
    <div data-quick-preset>
      ${renderSegmented({
      kind: 'value',
      value: activeSeg,
      ariaLabel: tr('taskPage.whenAria'),
      options: whenOptions,
      onChange: (v) => {
        if (v === 'at') {
          onPatch({ whenMode: 'at' });
          return;
        }
        const nextKind: QuickPresetKind =
          v === 'daily' || v === 'weekly' || v === 'interval' ? v : 'cron';
        onPresetChange({ ...preset, kind: nextKind });
      },
      })}
    </div>
    ${effectiveWhenMode === 'cron' ? renderQuickPresetControls(ctx, preset, onPresetChange) : nothing}
    <div class="tp-row2">
      <div>
        ${effectiveWhenMode === 'at'
          ? html`<input
              id="tp-at"
              class="skill-field"
              type="datetime-local"
              step="1"
              aria-label=${tr('taskPage.atAria')}
              .value=${values.at}
              @input=${(ev: Event) => onPatch({ at: (ev.currentTarget as HTMLInputElement).value })}
            />`
          : html`<input
              id="tp-cron"
              class="skill-field tp-mono"
              type="text"
              placeholder="0 8 * * *"
              aria-label=${tr('taskPage.cronAria')}
              autocomplete="off"
              spellcheck="false"
              .value=${values.cron}
              @input=${(ev: Event) => onPatch({ cron: (ev.currentTarget as HTMLInputElement).value })}
            />`}
      </div>
      <fh-combobox>
        <input
          id="tp-tz"
          class="skill-field"
          type="text"
          aria-label=${tr('taskPage.tzAria')}
          autocomplete="off"
          spellcheck="false"
          .value=${values.tz}
          @input=${(ev: Event) => onPatch({ tz: (ev.currentTarget as HTMLInputElement).value })}
        />
        <datalist>
          ${timeZones.map((tz) => html`<option value=${tz}></option>`)}
        </datalist>
      </fh-combobox>
    </div>
    <div class="tp-hint">${effectiveWhenMode === 'at' ? tr('taskPage.atHint') : tr('taskPage.cronHint')}</div>
    <label class="tp-label" for="tp-target">${tr('taskPage.postsTo')}</label>
    <fh-dropdown
      id="tp-target"
      class="skill-field"
      .value=${values.targetKind}
      @change=${(ev: Event) => onPatch({ targetKind: (ev.currentTarget as FhDropdownElement).value })}
    >
      ${selectableTopics.map(
        (t) => html`<option value=${`topic:${t.id}`} ?selected=${values.targetKind === `topic:${t.id}`}>
          ${t.title || tr('common.untitled')}
        </option>`,
      )}
      <option value="other" ?selected=${values.targetKind === 'other'}>${tr('taskPage.anotherChat')}</option>
    </fh-dropdown>
    ${values.targetKind === 'other'
      ? html`<fh-combobox>
          <input
            id="tp-target-other"
            class="skill-field tp-mono"
            type="text"
            placeholder="channel-id"
            aria-label=${tr('taskPage.targetOtherAria')}
            autocomplete="off"
            spellcheck="false"
            .value=${values.targetOther}
            @input=${(ev: Event) => onPatch({ targetOther: (ev.currentTarget as HTMLInputElement).value })}
          />
          <datalist>
            ${detail.channels.map((ch) => html`<option value=${ch.id}>${ch.title}</option>`)}
          </datalist>
        </fh-combobox>`
      : nothing}
    <div class="tp-hint">${targetHintText(values.targetKind === 'other', shape)}</div>
    ${renderIterateField(detail, values, onPatch)}
    ${renderLabelFields(values, onPatch)}`;
}

/** Which iteration the results go to as well. The one it has stays among them once that is over, or nobody could see what to take away. */
function renderIterateField(detail: TaskPageDetail, values: TaskFormValues, onPatch: (patch: Partial<TaskFormValues>) => void): TemplateResult | typeof nothing {
  const open = detail.iterates ?? [];
  const own = detail.task?.iterate;
  const over = own && !open.some((it) => it.id === own.id) ? own : undefined;
  if (!open.length && !over) return nothing;
  const option = (id: string, text: string): TemplateResult => html`<option value=${id} ?selected=${values.iterate === id}>${text}</option>`;
  return html`<label class="tp-label" for="tp-iterate">${tr('taskPage.iterate')}</label>
    <fh-dropdown
      id="tp-iterate"
      class="skill-field"
      .value=${values.iterate}
      @change=${(ev: Event) => onPatch({ iterate: (ev.currentTarget as FhDropdownElement).value })}
    >
      ${option('', tr('taskPage.iterateNone'))}${over ? option(over.id, describeIterate(over)) : nothing}${open.map((it) => option(it.id, `${it.name} \u00b7 ${it.project}`))}
    </fh-dropdown>
    <div class="tp-hint">${tr('taskPage.iterateHint')}</div>`;
}

/** What sorts a task among the others: its tags (the list's filter) and its priority (the sessions' order). */
function renderLabelFields(values: TaskFormValues, onPatch: (patch: Partial<TaskFormValues>) => void): TemplateResult {
  return html`<label class="tp-label" for="tp-tags">${tr('sched.tags')}</label>
    <input
      id="tp-tags"
      class="skill-field"
      type="text"
      placeholder="ci, ops"
      autocomplete="off"
      spellcheck="false"
      .value=${values.tags}
      @input=${(ev: Event) => onPatch({ tags: (ev.currentTarget as HTMLInputElement).value })}
    />
    <div class="tp-hint">${tr('taskPage.tagsHint')}</div>
    <label class="tp-label" for="tp-priority">${tr('sched.priority')}</label>
    <input
      id="tp-priority"
      class="skill-field tp-priority"
      type="number"
      step="1"
      placeholder="0"
      autocomplete="off"
      .value=${values.priority}
      @input=${(ev: Event) => onPatch({ priority: (ev.currentTarget as HTMLInputElement).value })}
    />
    <div class="tp-hint">${tr('taskPage.priorityHint')}</div>`;
}

function renderFormContent(
  ctx: PluginContext,
  detail: TaskPageDetail,
  values: TaskFormValues,
  preset: QuickPresetState,
  isNew: boolean,
  saving: boolean,
  topics: readonly TopicInfo[],
  timeZones: readonly string[],
  models: ModelField,
  late: boolean,
  onPatch: (patch: Partial<TaskFormValues>) => void,
  onPresetChange: (next: QuickPresetState) => void,
  onSubmit: () => void,
  onCancel: () => void,
): TemplateResult {
  const shape = resolveFormShape(values.kind, values.session);
  const keeps = detail.shapes[shape] ?? [];
  const saveLabel = saving
    ? isNew
      ? tr('common.adding')
      : tr('common.saving')
    : isNew
      ? tr('common.add')
      : tr('common.save');

  return html`<form
    id="tp-form"
    class="fh-pcol fh-task-form"
    novalidate
    @submit=${(ev: Event) => {
      ev.preventDefault();
      onSubmit();
    }}
  >
    <div class="fh-fld">
      <label class="fh-fld-label" for="tp-name">${tr('taskPage.name')}</label>
      <input
        id="tp-name"
        class="skill-field fh-inp fh-inp--name"
        type="text"
        autocomplete="off"
        spellcheck="false"
        placeholder=${isNew ? tr('taskPage.namePlaceholder') : ''}
        .value=${values.name}
        @input=${(ev: Event) => onPatch({ name: (ev.currentTarget as HTMLInputElement).value })}
      />
    </div>
    <div class="fh-fld">
      <div class="fh-fld-label">${tr('taskPage.runs')}</div>
      <div class="fh-frow">
        ${renderSegmented({
          kind: 'value',
          value: values.kind,
          ariaLabel: tr('taskPage.runsAria'),
          options: [
            { value: 'agent', label: tr('taskPage.agentPrompt') },
            { value: 'bash', label: tr('taskPage.bashCommand') },
          ],
          onChange: (v) => onPatch({ kind: v === 'bash' ? 'bash' : 'agent' }),
        })}
      </div>
      ${!isNew ? html`<div class="tp-hint">${tr('taskPage.editKeepHint')}</div>` : nothing}
      <label class="tp-label" for="tp-text">${values.kind === 'bash' ? tr('taskPage.command') : tr('taskPage.prompt')}</label>
      <textarea
        id="tp-text"
        class="tp-text"
        spellcheck="false"
        .value=${values.text}
        @input=${(ev: Event) => onPatch({ text: (ev.currentTarget as HTMLTextAreaElement).value })}
      ></textarea>
      ${keeps.includes('host') ? html`<div class="tp-hint">${tr('taskPage.bashHint')}</div>` : nothing}
    </div>
    <div class="fh-fld">
      ${values.kind === 'agent'
        ? html`<div class="fh-fld-label">${tr('taskPage.session')}</div>
            <div class="fh-frow">
              ${renderSegmented({
                kind: 'value',
                value: values.session,
                ariaLabel: tr('taskPage.session'),
                options: [
                  { value: 'new', label: tr('taskPage.sessionNew') },
                  { value: 'daily', label: tr('taskPage.sessionDaily') },
                  { value: 'fixed', label: tr('taskPage.sessionFixed') },
                ],
                onChange: (v) => onPatch({ session: v === 'daily' || v === 'fixed' ? v : 'new' }),
              })}
            </div>
            <div class="tp-hint">${sessionHintText(shape)}</div>
            ${late ? html`<div class="tp-hint tp-late">${tr('taskPage.sessionLateHint')}</div>` : nothing}`
        : nothing}
      ${renderFormRuntimeFields(detail, values, keeps, models, onPatch)}
    </div>
    <div class="fh-fld">
      ${renderFormScheduleFields(ctx, detail, values, preset, shape, keeps.includes('at'), topics, timeZones, onPatch, onPresetChange)}
    </div>
    <div class="tp-acts editor">
      <button type="submit" class="fh-btn fh-btn--primary" data-tp-act="save" ?disabled=${saving}>
        ${saveLabel}
      </button>
      <button type="button" class="fh-btn fh-btn--secondary" data-tp-act="cancel" ?disabled=${saving} @click=${onCancel}>
        ${tr('common.cancel')}
      </button>
    </div>
  </form>`;
}

/** `next Thu Dec 11, 10:30 (in 1d 18h) · last ok 3h ago` — the state itself is the badge beside the name. */
export function formatEditorSubline(task: SchedulePanelTask | null, nowMs: number): string {
  if (!task) return '';
  const taskState = task.state || 'active';
  const bits: string[] = [];
  if (task.running) {
    bits.push(tr('sched.runningNow'));
  } else if (taskState === 'active' && task.nextAt) {
    bits.push(tr('sched.nextFull', { when: formatStamp(task.nextAt, nowMs, task.tz), left: formatDueIn(task.nextAt, nowMs) }));
  } else if (taskState === 'expired' && task.expiresAt !== undefined) {
    bits.push(tr('taskPage.until', { when: formatStamp(task.expiresAt, nowMs, task.tz) }));
  }
  const last = formatLastRunShort(task, nowMs);
  if (last) bits.push(last);
  return bits.join(' \u00b7 ');
}

export interface ScheduleEditorController extends SchedulePanelComponent {
  refreshLocale(): void;
  refreshTopics(): void;
}

class ScheduleEditor implements ScheduleEditorController {
  readonly element: HTMLElement;
  private readonly _ctx: PluginContext;
  private readonly _store: SchedulesStore;
  private readonly _deps: SchedulesPluginDeps;
  private readonly _doc: Document;
  private readonly _now: () => number;
  private readonly _disposables = new DisposableStore();
  private readonly _timeZones: readonly string[];
  private _panelCtx: SchedulePanelInitContext | null = null;
  private _taskId: string | null = null;
  private _mode: ScheduleEditorMode = 'view';
  private _detail: TaskPageDetail | null = null;
  private _formValues: TaskFormValues | null = null;
  /** What the form was filled in with. */
  private _formRead: TaskFormValues | null = null;
  private _preset: QuickPresetState = { kind: 'daily', time: '09:00', dow: '1', every: 30, unit: 'm' };
  private _notice: EditorNotice | null = null;
  private _runFilter: RunStatusFilter = 'all';
  private _expandedRuns = new Set<string>();
  private _loading = false;
  private _saving = false;
  private _seq = 0;
  private _disposed = false;
  private _promptOpen = false;
  private readonly _modelLists = new Map<string, AgentModelChoices | 'loading'>();
  /** The last answer of `comesBackLate`, and what it was asked. */
  private _late: { readonly asked: string; readonly late: boolean } | null = null;

  constructor(ctx: PluginContext, store: SchedulesStore, deps: SchedulesPluginDeps) {
    this._ctx = ctx;
    this._store = store;
    this._deps = deps;
    this._doc = deps.doc ?? document;
    this._now = deps.now ?? (() => Date.now());
    this._timeZones = listTimeZones();
    this.element = this._doc.createElement('div');
    this.element.className = 'fh-schedule-editor';
    this._disposables.add(this._store.onDidChange(() => this._followStore()));
  }

  init(params: unknown, ctxInit: SchedulePanelInitContext): void {
    this._panelCtx = ctxInit;
    this._disposables.add(
      ctxInit.api.onDidVisibilityChange((visible) => {
        if (visible && this._mode !== 'view' && this._formValues) void this._readChoices();
      }),
    );
    this._applyParams(params);
  }

  update(params: unknown): void {
    this._applyParams(params);
  }

  focus(): void {
    this.element.querySelector<HTMLElement>('input, textarea, button, [tabindex="0"]')?.focus();
  }

  refreshLocale(): void {
    this._paint();
  }

  refreshTopics(): void {
    if (this._mode === 'view') this._paint();
  }

  /** As Cancel has it, but for a form nobody touched: the task and the topics it is compared with move on under it. */
  unsaved(): string | null {
    const { _detail: detail, _formValues: values } = this;
    if (this._mode === 'view' || !detail || !values) return null;
    if (JSON.stringify(values) === JSON.stringify(this._formRead)) return null;
    const isNew = this._mode === 'new';
    if (!isFormDirty(detail, values, isNew, this._ctx.topics.list())) return null;
    return isNew ? tr('taskPage.discardNew') : tr('files.confirmDiscard', { name: detail.task?.name || detail.task?.id || tr('taskPage.title') });
  }

  dispose(): void {
    this._disposed = true;
    this._seq++;
    this._disposables.dispose();
    render(nothing, this.element);
    this.element.remove();
  }

  private _updatePanelTitle(): void {
    if (!this._panelCtx) return;
    if (this._mode === 'new') {
      this._panelCtx.api.setTitle(tr('taskPage.newTitle'));
      return;
    }
    const task = this._detail?.task ?? this._store.getTask(this._taskId);
    this._panelCtx.api.setTitle(task?.name || tr('taskPage.title'));
  }

  private _applyParams(params: unknown): void {
    const parsed = parseInput(params);
    const sameId = parsed.id !== null && parsed.id === this._taskId;
    this._taskId = parsed.id;
    this._mode = parsed.mode;
    this._notice = null;
    if (!sameId) {
      this._detail = null;
      this._formValues = null;
      this._formRead = null;
      this._runFilter = 'all';
      this._expandedRuns.clear();
      this._promptOpen = false;
    }
    if (this._mode === 'new') {
      void this._loadNewForm();
      return;
    }
    if (this._taskId) {
      void this._loadDetail(this._taskId);
      return;
    }
    this._seq++;
    this._loading = false;
    this._paint();
  }

  private _followStore(): void {
    if (!this._taskId || this._mode === 'new') return;
    const latest = this._store.getTask(this._taskId);
    if (!latest && this._store.snapshot().tasks !== null) {
      if (!this._detail?.archived) void this._followOutOfList(this._taskId);
      return;
    }
    if (latest && this._detail?.task) {
      const moved = taskMoved(latest, this._detail.task);
      this._detail.task = latest;
      this._paint();
      if (moved && this._mode === 'view') void this._loadDetail(this._taskId);
    }
  }

  /** Out of the list: archived, and the page stays, or deleted, and it closes. */
  private async _followOutOfList(id: string): Promise<void> {
    const mySeq = ++this._seq;
    const res = await this._store.fetchTaskDetail(id);
    if (this._disposed || mySeq !== this._seq || this._taskId !== id) return;
    this._loading = false;
    if (res.ok) {
      this._detail = res.detail;
      this._mode = 'view';
      this._notice = null;
      this._paint();
    } else if (res.gone) {
      this._panelCtx?.api.close();
    } else if (!this._detail) {
      this._notice = { tone: 'err', message: res.error };
      this._paint();
    }
  }

  private async _loadDetail(id: string): Promise<void> {
    const mySeq = ++this._seq;
    this._loading = true;
    if (!this._detail) this._notice = null;
    this._paint();
    const res = await this._store.fetchTaskDetail(id);
    if (this._disposed || mySeq !== this._seq || this._taskId !== id) return;
    this._loading = false;
    if (res.ok) {
      this._detail = res.detail;
      if (this._mode === 'edit' && !res.detail.locked) {
        this._formValues = this._formRead = initialFormValues(this._detail, this._ctx.topics.list(), this._ctx.topics.active()?.id);
        this._preset = parseQuickPreset(this._formValues.cron);
      } else if (res.detail.locked) {
        this._mode = 'view';
      }
      this._notice = null;
    } else {
      this._notice = { tone: 'err', message: res.error };
    }
    this._paint();
  }

  /** The iterations and the limit on long gaps as they are by now: the page may have been open since before either changed. Nothing typed is touched. */
  private async _readChoices(): Promise<void> {
    const { _taskId: id, _mode: mode } = this;
    const res = await this._store.fetchNewForm();
    if (this._disposed || !res.ok || !this._detail || this._taskId !== id || this._mode !== mode) return;
    const { iterates: _before, ...detail } = this._detail;
    const { iterates, keepContextMs } = res.detail;
    this._detail = { ...detail, keepContextMs, ...(iterates ? { iterates } : {}) };
    this._paint();
  }

  /** Remembered for the minute: a cron costs some 15 ms to go through, more on a phone, and every key typed paints. */
  private _comesBackLate(detail: TaskPageDetail, values: TaskFormValues, topics: readonly TopicInfo[], nowMs: number): boolean {
    const { kind, session, whenMode, cron, at, tz, targetKind, targetOther } = values;
    const minute = Math.floor(nowMs / 60_000);
    const asked = JSON.stringify([detail.keepContextMs, detail.task?.expiresAt, kind, session, whenMode, cron, at, tz, targetKind, targetOther, minute]);
    if (this._late?.asked !== asked) this._late = { asked, late: comesBackLate(detail, values, topics, nowMs) };
    return this._late.late;
  }

  private async _loadNewForm(): Promise<void> {
    const mySeq = ++this._seq;
    this._loading = true;
    this._notice = null;
    this._paint();
    const res = await this._store.fetchNewForm();
    if (this._disposed || mySeq !== this._seq || this._mode !== 'new') return;
    this._loading = false;
    if (res.ok) {
      this._detail = res.detail;
      this._formValues = this._formRead = initialFormValues(this._detail, this._ctx.topics.list(), this._ctx.topics.active()?.id);
      this._preset = parseQuickPreset(this._formValues.cron);
      this._notice = null;
    } else {
      this._notice = { tone: 'err', message: res.error };
    }
    this._paint();
  }

  private _retryLoad(): void {
    if (this._loading || this._detail) return;
    if (this._mode === 'new') void this._loadNewForm();
    else if (this._taskId) void this._loadDetail(this._taskId);
  }

  private async _handleOp(action: SchedulePanelAction, tags?: readonly string[]): Promise<void> {
    if (!this._taskId) return;
    const res = await this._store.runOp(this._taskId, action, tags);
    if (this._disposed) return;
    if (!res.ok) {
      this._notice = { tone: 'err', message: res.error || tr('common.didNotWork') };
      this._paint();
      return;
    }
    if (action === 'remove') {
      this._panelCtx?.api.close();
      return;
    }
    void this._loadDetail(this._taskId);
  }

  private _handleViewAction(action: 'edit' | 'pause' | 'resume' | 'run' | 'remove'): void {
    const task = this._detail?.task;
    if (!task) return;
    if (action === 'edit') {
      this._mode = 'edit';
      this._formValues = this._formRead = this._detail
        ? initialFormValues(this._detail, this._ctx.topics.list(), this._ctx.topics.active()?.id)
        : null;
      if (this._formValues) this._preset = parseQuickPreset(this._formValues.cron);
      this._notice = null;
      this._paint();
      void this._readChoices();
      return;
    }
    if (action === 'remove') {
      void openConfirmDialog({
        title: tr('common.delete'),
        body: tr('sched.confirmDeleteTask', { name: task.name || task.id }),
        confirmLabel: tr('common.delete'),
        danger: true,
        overlays: this._deps.overlays,
        doc: this._doc,
      }).then((confirmed) => {
        if (confirmed && !this._disposed) void this._handleOp('remove');
      });
      return;
    }
    void this._handleOp(action);
  }

  private async _handleSave(): Promise<void> {
    if (this._saving || !this._detail || !this._formValues) return;
    const isNew = this._mode === 'new';
    const diff = buildTaskEditDiff(this._detail, this._formValues, isNew, this._ctx.topics.list());
    if ('error' in diff) {
      this._notice = { tone: 'err', message: diff.error };
      this._paint();
      return;
    }
    if (!isNew && Object.keys(diff.edit).length === 0) {
      this._mode = 'view';
      this._notice = { tone: 'info', message: tr('taskPage.nothingChanged') };
      this._paint();
      return;
    }
    this._saving = true;
    this._notice = null;
    this._paint();
    const res = await this._store.saveTask(this._taskId, isNew, diff.edit);
    if (this._disposed) return;
    this._saving = false;
    if (res.ok) {
      this._taskId = res.detail.task.id;
      this._detail = res.detail;
      this._mode = 'view';
      this._formValues = null;
      this._notice = { tone: 'ok', message: isNew ? tr('taskPage.addedNote') : tr('taskPage.savedNote') };
    } else {
      this._notice = { tone: 'err', message: res.error };
    }
    this._paint();
  }

  private _handleCancel(): void {
    const isNew = this._mode === 'new';
    const dirty = Boolean(
      this._detail && this._formValues && isFormDirty(this._detail, this._formValues, isNew, this._ctx.topics.list()),
    );
    const finish = (): void => {
      if (isNew) {
        this._panelCtx?.api.close();
        return;
      }
      this._mode = 'view';
      this._formValues = null;
      this._notice = null;
      this._paint();
    };
    if (!dirty) {
      finish();
      return;
    }
    const discard = isNew ? tr('taskPage.discardNewDo') : tr('files.discardChanges');
    void openConfirmDialog({
      title: discard,
      body: isNew ? tr('taskPage.discardNew') : tr('taskPage.discardEdit'),
      confirmLabel: discard,
      danger: true,
      overlays: this._deps.overlays,
      doc: this._doc,
    }).then((confirmed) => {
      if (confirmed && !this._disposed) finish();
    });
  }

  private _paintFormHeader(isNew: boolean, task: SchedulePanelTask | null): TemplateResult {
    const titleText = isNew
      ? tr('taskPage.newTitle')
      : this._ctx.i18n.t('wb.sched.editPrefix', { name: task?.name || tr('taskPage.title') });
    const saveLabel = this._saving
      ? isNew
        ? tr('common.adding')
        : tr('common.saving')
      : isNew
        ? tr('common.add')
        : tr('common.save');
    return html`<div class="fh-schedule-editor-head">
      <span class="fh-schedule-editor-title">${titleText}</span>
      <span class="fh-head-spacer"></span>
      <div class="tp-acts tp-acts--head">
        <button type="button" class="fh-btn fh-btn--secondary" ?disabled=${this._saving} @click=${() => this._handleCancel()}>
          ${tr('common.cancel')}
        </button>
        <button
          type="button"
          class="fh-btn fh-btn--primary"
          ?disabled=${this._saving || !this._detail || !this._formValues}
          @click=${() => void this._handleSave()}
        >
          ${saveLabel}
        </button>
      </div>
    </div>`;
  }

  private _paintHeader(nowMs: number): TemplateResult {
    const isNew = this._mode === 'new';
    const task = this._detail?.task ?? this._store.getTask(this._taskId);
    if (isNew || (this._mode === 'edit' && !this._detail?.locked)) return this._paintFormHeader(isNew, task);
    const { label: badgeLabel, cls: pillCls } = scheduleStateBadge(task);
    const subline = formatEditorSubline(task, nowMs);
    return html`<div class="fh-schedule-editor-head has-sub">
      <div class="fh-schedule-editor-heading">
        <div class="fh-schedule-editor-title-row">
          <span class="fh-schedule-editor-title">${task?.name || tr('taskPage.title')}</span>
          ${task ? html`<span class=${pillCls}>${badgeLabel}</span>` : nothing}
        </div>
        ${subline ? html`<div class="fh-schedule-editor-sub" title=${subline}>${subline}</div>` : nothing}
      </div>
      ${this._detail?.task
        ? renderViewActions(
            this._detail as SchedulePanelTaskDetail,
            this._store.snapshot().busy,
            (act) => this._handleViewAction(act),
            'desktop',
          )
        : nothing}
    </div>`;
  }

  private _paintBody(nowMs: number): TemplateResult | typeof nothing {
    if (!this._detail) {
      if (this._loading) return html`<div class="tp-empty">${tr('common.loading')}</div>`;
      return html`<div class="tp-empty tp-retry">
        <button
          type="button"
          class="fh-btn fh-btn--secondary"
          data-tp-act="retry"
          @click=${() => this._retryLoad()}
        >${tr('common.retry')}</button>
      </div>`;
    }
    const topics = this._ctx.topics.list();
    const isForm = this._mode === 'new' || (this._mode === 'edit' && !this._detail.locked);
    if (isForm && this._formValues) {
      return renderFormContent(
        this._ctx,
        this._detail,
        this._formValues,
        this._preset,
        this._mode === 'new',
        this._saving,
        topics,
        this._timeZones,
        this._modelField(this._formValues.agent),
        this._comesBackLate(this._detail, this._formValues, topics, nowMs),
        (patch) => {
          if (!this._formValues) return;
          this._formValues = { ...this._formValues, ...patch };
          if (patch.cron !== undefined) {
            this._preset = parseQuickPreset(patch.cron);
          }
          this._paint();
        },
        (nextPreset) => {
          if (!this._formValues) return;
          this._preset = nextPreset;
          const generated = buildCronFromPreset(nextPreset);
          this._formValues = {
            ...this._formValues,
            whenMode: 'cron',
            ...(generated ? { cron: generated } : {}),
          };
          this._paint();
        },
        () => void this._handleSave(),
        () => this._handleCancel(),
      );
    }
    if (!this._detail.task) return nothing;
    const detail = this._detail as SchedulePanelTaskDetail;
    return renderTaskView({
      ctx: this._ctx,
      detail,
      topics,
      nowMs,
      actions: renderViewActions(detail, this._store.snapshot().busy, (act) => this._handleViewAction(act), 'mobile'),
      runFilter: this._runFilter,
      expandedRuns: this._expandedRuns,
      promptOpen: this._promptOpen,
      onRunFilterChange: (next) => {
        this._runFilter = next;
        this._paint();
      },
      onToggleRunOutput: (key) => {
        if (this._expandedRuns.has(key)) this._expandedRuns.delete(key);
        else this._expandedRuns.add(key);
        this._paint();
      },
      onRemoveTag: (tag) => {
        const task = this._detail?.task;
        if (task) void this._handleOp('tags', taskTags(task).filter((x) => x !== tag));
      },
      onAddTags: (raw, input) => {
        const task = this._detail?.task;
        const added = parseTagList(raw);
        if (!task || added.length === 0) return;
        input.value = '';
        void this._handleOp('tags', taskTags(task).concat(added));
      },
      onOpenTopic: (tid) => this._ctx.topics.open(tid),
      onOpenIterate: (id) => void this._ctx.commands.execute('iterate.open', id, 'list'),
      onTogglePrompt: () => {
        this._promptOpen = !this._promptOpen;
        this._paint();
      },
    });
  }

  private _modelField(agent: string): ModelField {
    return { list: this._modelLists.get(agent), want: () => this._wantModels(agent) };
  }

  /** Ask for `agent`'s models unless they are here or on their way; open the list if its field is still in use. */
  private _wantModels(agent: string): void {
    const known = this._modelLists.get(agent);
    if (!agent || known === 'loading' || known?.ok) return;
    this._modelLists.set(agent, 'loading');
    this._paint();
    void this._store.modelChoices(agent).then((list) => {
      if (this._disposed) return;
      this._modelLists.set(agent, list);
      this._paint();
      const active = this._doc.activeElement;
      if (!list.ok || this._formValues?.agent !== agent || !active || !MODEL_INPUT_IDS.includes(active.id)) return;
      active.closest<FhComboboxElement>('fh-combobox')?.open();
    });
  }

  private _paint(): void {
    if (this._disposed) return;
    this._updatePanelTitle();
    const nowMs = this._now();
    render(
      html`${this._paintHeader(nowMs)}
        <div class="fh-schedule-editor-body">
          ${this._notice
            ? renderNotice({
                tone: this._notice.tone,
                message: this._notice.message,
                dismissible: true,
                dismissIcon: icon('cross'),
                onDismiss: () => {
                  this._notice = null;
                  this._paint();
                },
              })
            : nothing}
          ${this._paintBody(nowMs)}
        </div>`,
      this.element,
    );
    measurePromptFold(this.element);
  }
}

export function createScheduleEditorComponent(
  ctx: PluginContext,
  store: SchedulesStore,
  deps: SchedulesPluginDeps,
): ScheduleEditorController {
  return new ScheduleEditor(ctx, store, deps);
}
