import type { FleetherdUI } from 'fleetherd-webview-sdk';
import { ic } from './dom.js';
import { extend, type T } from './i18n.js';

extend({
  zh: {
    'fp.cronPh': '0 9 * * 1-5',
    'fp.textPh': '到点要加的任务',
    'fp.addSchedule': '添加定时',
    'fp.remove': '删掉',
    'fp.moveUp': '上移',
    'fp.moveDown': '下移',
    'fp.modelPh': '模型（可选）',
    'fp.effortPh': '思考强度（可选）',
    'fp.followUpPrefixPh': '续聊开头语（可选）',
    'fp.followUpPrefixHint': '给该候选的已有会话发后续消息（如返工、解冲突、重跑或恢复）时，原样加在消息最前面；新会话不加',
    'fp.addCandidate': '添加候选',
    'fp.noAgents': '这台主机上没有可选 agent',
  },
  en: {
    'fp.cronPh': '0 9 * * 1-5',
    'fp.textPh': 'The task to add',
    'fp.addSchedule': 'Add a schedule',
    'fp.remove': 'Remove',
    'fp.moveUp': 'Move up',
    'fp.moveDown': 'Move down',
    'fp.modelPh': 'Model (optional)',
    'fp.effortPh': 'Effort (optional)',
    'fp.followUpPrefixPh': 'Follow-up prefix (optional)',
    'fp.followUpPrefixHint': 'Prepended verbatim to follow-up messages sent to this candidate’s existing session (rework, conflict, retry, resume); omitted on new sessions',
    'fp.addCandidate': 'Add candidate',
    'fp.noAgents': 'No agents available on this host',
  },
});

export interface AgentOption {
  readonly agentId: string;
  readonly host: string;
  readonly availability?: string;
}

export interface Candidate {
  agent: string;
  model?: string;
  effort?: string;
  followUpPrefix?: string;
}

export interface Schedule {
  cron: string;
  text: string;
}

export function mergeHostAgents(
  agents: readonly AgentOption[],
  host: string,
  extraIds: readonly string[] = [],
): AgentOption[] {
  const h = host || 'local';
  const out = agents.filter((a) => (a.host || 'local') === h);
  const seen = new Set(out.map((a) => a.agentId));
  for (const id of extraIds) {
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push({ agentId: id, host: h });
    }
  }
  return out;
}

export function formatCandidates(c: readonly Candidate[] | undefined, emptyLabel: string): string {
  if (!c?.length) return emptyLabel;
  return c.map((x) => [x.agent, x.model, x.effort, x.followUpPrefix].filter(Boolean).join(' · ')).join(', ');
}

export function cleanCandidate(c: Candidate): Candidate {
  const model = c.model?.trim();
  const effort = c.effort?.trim();
  const followUpPrefix = c.followUpPrefix?.trim();
  return {
    agent: c.agent.trim(),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(followUpPrefix ? { followUpPrefix } : {}),
  };
}

export function renderScheduleRows(
  ui: FleetherdUI,
  t: T,
  schedules: readonly Schedule[],
  onChange: (next: Schedule[]) => void,
  disabled = false,
): unknown {
  const edit = (i: number, k: keyof Schedule) => (ev: Event) => {
    const next = schedules.map((item, j) => (j === i ? { ...item, [k]: (ev.target as HTMLInputElement).value } : item));
    onChange(next);
  };
  return ui.html`<div class="itp-sched-editor">
    ${schedules.map(
      (x, i) => ui.html`<div class="itp-sched">
        <input type="text" class="fh-input itp-cron" ?disabled=${disabled} .value=${x.cron} placeholder=${t('fp.cronPh')} aria-label="cron" @input=${edit(i, 'cron')}>
        <input type="text" class="fh-input" ?disabled=${disabled} .value=${x.text} placeholder=${t('fp.textPh')} aria-label=${t('fp.textPh')} @input=${edit(i, 'text')}>
        <button type="button" class="itp-icbtn" ?disabled=${disabled} title=${t('fp.remove')} aria-label=${t('fp.remove')} @click=${() => onChange(schedules.filter((_, j) => j !== i))}>${ic(ui, 'cross')}</button>
      </div>`,
    )}
    <div><button type="button" class="fh-btn fh-btn--secondary" ?disabled=${disabled} @click=${() => onChange([...schedules, { cron: '', text: '' }])}>${ic(ui, 'plus')}<span>${t('fp.addSchedule')}</span></button></div>
  </div>`;
}

export function renderCandidateEditor(
  ui: FleetherdUI,
  t: T,
  list: readonly Candidate[],
  agents: readonly AgentOption[],
  onChange: (next: Candidate[]) => void,
  opts: { readonly disabled?: boolean; readonly fieldName: string },
): unknown {
  const disabled = !!opts.disabled;
  const move = (i: number, delta: -1 | 1): void => {
    const j = i + delta;
    if (j < 0 || j >= list.length) return;
    const next = [...list];
    const tmp = next[i]!;
    next[i] = next[j]!;
    next[j] = tmp;
    onChange(next);
  };
  const update = (i: number, patch: Partial<Candidate>): void => {
    onChange(list.map((c, j) => (j === i ? { ...c, ...patch } : c)));
  };
  const addDefault = (): void => {
    const used = new Set(list.map((c) => c.agent));
    const pick = agents.find((a) => !used.has(a.agentId)) ?? agents[0];
    if (!pick) return;
    onChange([...list, { agent: pick.agentId }]);
  };
  const optionsFor = (current: string) => {
    const base = agents.map((a) => ({
      value: a.agentId,
      label: a.availability && a.availability !== 'available' ? `${a.agentId} (${a.availability})` : a.agentId,
    }));
    if (current && !base.some((o) => o.value === current)) {
      base.push({ value: current, label: current });
    }
    return base;
  };
  return ui.html`<div class="itp-cand-editor" data-field=${opts.fieldName}>
    ${list.map(
      (c, i) => ui.html`<div class="itp-cand-row">
        <span class="itp-cand-idx">${i + 1}</span>
        <div class="itp-cand-agent">${ui.renderSelect({
          value: c.agent,
          options: optionsFor(c.agent),
          disabled,
          onChange: (v) => update(i, { agent: v }),
        })}</div>
        <input type="text" class="fh-input itp-cand-opt" ?disabled=${disabled} .value=${c.model ?? ''} placeholder=${t('fp.modelPh')} aria-label=${t('fp.modelPh')} @input=${(ev: Event) => update(i, { model: (ev.target as HTMLInputElement).value })}>
        <input type="text" class="fh-input itp-cand-opt" ?disabled=${disabled} .value=${c.effort ?? ''} placeholder=${t('fp.effortPh')} aria-label=${t('fp.effortPh')} @input=${(ev: Event) => update(i, { effort: (ev.target as HTMLInputElement).value })}>
        <div class="itp-cand-btns">
          <button type="button" class="itp-icbtn" ?disabled=${disabled || i === 0} title=${t('fp.moveUp')} aria-label=${t('fp.moveUp')} @click=${() => move(i, -1)}>${ic(ui, 'arrowUp')}</button>
          <button type="button" class="itp-icbtn" ?disabled=${disabled || i === list.length - 1} title=${t('fp.moveDown')} aria-label=${t('fp.moveDown')} @click=${() => move(i, 1)}>${ic(ui, 'arrowDown')}</button>
          <button type="button" class="itp-icbtn" ?disabled=${disabled} title=${t('fp.remove')} aria-label=${t('fp.remove')} @click=${() => onChange(list.filter((_, j) => j !== i))}>${ic(ui, 'cross')}</button>
        </div>
        <input type="text" class="fh-input itp-cand-prefix" name="followUpPrefix" ?disabled=${disabled} .value=${c.followUpPrefix ?? ''} placeholder=${t('fp.followUpPrefixPh')} aria-label=${t('fp.followUpPrefixPh')} @input=${(ev: Event) => update(i, { followUpPrefix: (ev.target as HTMLInputElement).value })}>
      </div>`,
    )}
    <div class="itp-muted">${t('fp.followUpPrefixHint')}</div>
    ${agents.length
      ? ui.html`<div><button type="button" class="fh-btn fh-btn--secondary" ?disabled=${disabled} @click=${addDefault}>${ic(ui, 'plus')}<span>${t('fp.addCandidate')}</span></button></div>`
      : ui.html`<div class="itp-muted">${t('fp.noAgents')}</div>`}
  </div>`;
}
