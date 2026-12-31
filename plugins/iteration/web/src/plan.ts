import { failure, requestId, type Board, type TaskRow } from './api.js';
import { div, type Ctx } from './dom.js';
import { extend, word } from './i18n.js';
import type { TabEnv, TabPart } from './iteration.js';
import { fetchSettings, memo } from './memo.js';
import { isFinished } from './model.js';

extend({
  zh: {
    'p.goal': '目标与做法',
    'p.direction': '方向',
    'p.goalCriteria': '完成条件',
    'p.constraints': '约束与边界',
    'p.method': '做法',
    'p.noGoal': '创建时没写方向、完成条件、约束或做法',
    'p.pending': '等你批准的任务',
    'p.noPending': '没有等批准的任务',
    'p.approve': '批准所选',
    'p.approved': '已批准 {n} 件',
    'p.deps': '依赖',
    'p.noDeps': '任务之间没有依赖',
    'p.from': '来自 {who}',
  },
  en: {
    'p.goal': 'Goal and method',
    'p.direction': 'Direction',
    'p.goalCriteria': 'Completion criteria',
    'p.constraints': 'Constraints',
    'p.method': 'Method',
    'p.noGoal': 'No direction, completion criteria, constraints, or method was given',
    'p.pending': 'Tasks waiting for your approval',
    'p.noPending': 'Nothing waits for approval',
    'p.approve': 'Approve selected',
    'p.approved': '{n} approved',
    'p.deps': 'Dependencies',
    'p.noDeps': 'No task depends on another',
    'p.from': 'from {who}',
  },
});

interface Settings {
  readonly config?: {
    readonly direction?: string;
    readonly goalCriteria?: string;
    readonly constraints?: string;
    readonly method?: string;
  };
}

const picked = new Map<string, Set<string>>();

export function mount(env: TabEnv, host: HTMLElement): TabPart {
  const ctx: Ctx = env.ctx;
  const { ui, t, api } = ctx;
  const root = div('itp-plan-tab');
  host.replaceChildren(root);
  let settings: Settings | undefined = memo.settings.get(env.iteration)?.data as Settings | undefined;
  let board: Board | undefined = env.board();
  let loadedSeq = memo.settings.get(env.iteration)?.seq ?? -1;
  const chosen = picked.get(env.iteration) ?? new Set<string>();
  picked.set(env.iteration, chosen);

  async function approve(rows: readonly TaskRow[]): Promise<void> {
    try {
      await api.call('ui.iteration.tasks.approve', { iteration: env.iteration, tasks: rows.map((r) => r.id), requestId: requestId() });
      ui.showToast(t('p.approved', { n: rows.length }), { tone: 'ok' });
      chosen.clear();
      env.reload();
    } catch (err) {
      ui.showToast(api.has('ui.iteration.tasks.approve') ? failure(err, t).message : t('notYet'), { tone: 'err' });
    }
  }

  function draw(): void {
    const tasks = board?.tasks ?? [];
    const byId = new Map(tasks.map((r) => [r.id, r]));
    const pending = tasks.filter((r) => !r.approved && !isFinished(r));
    for (const id of [...chosen]) if (!pending.some((r) => r.id === id)) chosen.delete(id);
    const deps = tasks.filter((r) => (r.needs ?? []).length);
    const cfg = settings?.config;
    const goalItems = (
      [
        ['p.direction', cfg?.direction],
        ['p.goalCriteria', cfg?.goalCriteria],
        ['p.constraints', cfg?.constraints],
        ['p.method', cfg?.method],
      ] as const
    ).flatMap(([key, raw]) => (raw?.trim() ? [{ label: t(key), value: raw }] : []));
    const canApprove = api.has('ui.iteration.tasks.approve');
    ui.render(
      ui.html`<section class="itp-sect">
          <h3 class="itp-group-title">${t('p.goal')}</h3>
          ${goalItems.length
            ? ui.html`${goalItems.map(
                (item) => ui.html`<div class="itp-sub">${item.label}</div><div class="itp-pre-wrap">${item.value}</div>`,
              )}`
            : ui.html`<div class="itp-muted">${settings ? t('p.noGoal') : api.has('ui.iteration.settings.get') ? t('loading') : t('notYet')}</div>`}
        </section>
        <section class="itp-sect">
          <h3 class="itp-group-title">${t('p.pending')}<span class=${`itp-count${pending.length ? ' is-attn' : ''}`}>${pending.length}</span></h3>
          ${pending.length
            ? ui.html`${pending.map(
                (r) => ui.html`<label class="itp-plan-row">
                  ${canApprove ? ui.html`<input type="checkbox" .checked=${chosen.has(r.id)} @change=${(ev: Event) => {
                    if ((ev.target as HTMLInputElement).checked) chosen.add(r.id);
                    else chosen.delete(r.id);
                    draw();
                  }}>` : ui.nothing}
                  <span class="itp-id">${r.id}</span><span>${r.title}</span>
                  ${r.source ? ui.html`<span class="itp-muted">${t('p.from', { who: r.source.agent ?? word(t, 'by', r.source.kind) })}</span>` : ui.nothing}
                </label>`,
              )}
              ${canApprove ? ui.html`<div class="itp-acts"><button type="button" class="fh-btn fh-btn--primary" ?disabled=${!chosen.size} @click=${() => void approve(pending.filter((r) => chosen.has(r.id)))}>${t('p.approve')}</button></div>` : ui.nothing}`
            : ui.html`<div class="itp-muted">${t('p.noPending')}</div>`}
        </section>
        <section class="itp-sect">
          <h3 class="itp-group-title">${t('p.deps')}</h3>
          ${deps.length
            ? ui.html`<ul class="itp-deps">${deps.map(
                (r) => ui.html`<li><span class="itp-id">${r.id}</span> ${r.title}<div class="itp-muted">← ${(r.needs ?? []).map((id) => `${id} ${byId.get(id)?.title ?? ''}`.trim()).join(' · ')}</div></li>`,
              )}</ul>`
            : ui.html`<div class="itp-muted">${t('p.noDeps')}</div>`}
        </section>`,
      root,
    );
  }

  async function loadSettings(): Promise<void> {
    const seq = board?.seq ?? 0;
    try {
      settings = await fetchSettings<Settings>(api, env.iteration, seq);
      loadedSeq = seq;
    } catch {
      if (!settings) settings = undefined;
    }
    draw();
  }

  draw();
  void loadSettings();
  return {
    update(b) {
      const changed = b.seq !== loadedSeq;
      board = b;
      draw();
      if (changed) void loadSettings();
    },
  };
}
