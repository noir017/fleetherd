import { failure, requestId, type Board, type Changed, type Summary, type TaskInput, type TaskRow } from './api.js';
import { act, refreshDetail, renderIterationDecision, renderRow, RowState, type RowHost } from './card.js';
import { div, ic, Keyed, place, type Ctx } from './dom.js';
import { say, word } from './i18n.js';
import { blockers, clock, GROUPS, grouped, isActiveRun, isAgentWait, matches, type Group } from './model.js';

/** What the task list remembers for the life of the page, per iteration. */
export class TasksState {
  readonly rows = new RowState();
  q = '';
  doneOpen = false;
  adding = false;
  addText = '';
  addAgent = '';
  addModel = '';
  addMethod = '';
  addKey = requestId();
}

const states = new Map<string, TasksState>();
export function tasksState(iteration: string): TasksState {
  let s = states.get(iteration);
  if (!s) {
    s = new TasksState();
    states.set(iteration, s);
  }
  return s;
}

export interface TasksEnv {
  readonly ctx: Ctx;
  readonly iteration: string;
  reload(): void;
  applied(res: Changed | undefined): void;
}

/** The default tab: what needs the person, what is going on, what is queued, and what is done (folded). */
export class TasksTab implements RowHost {
  readonly ctx: Ctx;
  readonly state: RowState;
  private readonly s: TasksState;
  private board: Board | undefined;
  private index = new Map<string, TaskRow>();
  private readonly drawn = new Map<string, string>();
  private readonly toolbar = div('itp-toolbar');
  private readonly batch = div('itp-batch');
  private readonly empty = div('itp-empty');
  private readonly itDecision = div('itp-itdec');
  private readonly sections = new Map<Group, { el: HTMLElement; head: HTMLElement; list: HTMLElement }>();
  private readonly rowEls = new Keyed(() => div('itp-row-slot'));

  constructor(
    private readonly env: TasksEnv,
    host: HTMLElement,
  ) {
    this.ctx = env.ctx;
    this.s = tasksState(env.iteration);
    this.state = this.s.rows;
    const groups = div('itp-groups');
    for (const g of GROUPS) {
      const el = div(`itp-group is-${g}`);
      const head = div('itp-group-head');
      const list = div('itp-group-list');
      el.append(head, list);
      groups.append(el);
      this.sections.set(g, { el, head, list });
    }
    host.replaceChildren(this.toolbar, this.batch, this.itDecision, this.empty, groups);
  }

  byId(): ReadonlyMap<string, TaskRow> {
    return this.index;
  }

  order(): readonly string[] {
    return (this.board?.tasks ?? []).filter((r) => r.phase === 'work' && !isActiveRun(r)).map((r) => r.id);
  }

  iterationSummary(): Summary | undefined {
    return this.board?.iteration;
  }

  redraw(_iteration: string, task: string): void {
    if (!task) {
      this.drawBatch();
      return;
    }
    const row = this.index.get(task);
    if (row) this.drawRow(row, true);
    this.drawBatch();
  }

  changed(_iteration: string, res: Changed | undefined): void {
    this.env.applied(res);
  }

  reload(): void {
    this.env.reload();
  }

  update(board: Board): void {
    this.board = board;
    this.index = new Map(board.tasks.map((r) => [r.id, r]));
    for (const id of [...this.state.checked]) if (!this.index.has(id)) this.state.checked.delete(id);
    this.rowEls.keep(this.index.keys());
    for (const id of [...this.drawn.keys()]) if (!this.index.has(id)) this.drawn.delete(id);
    this.draw();
    for (const row of board.tasks) refreshDetail(this, this.env.iteration, row);
  }

  private drawRow(row: TaskRow, force = false): HTMLElement {
    const el = this.rowEls.get(row.id);
    const sig = JSON.stringify(row) + blockers(row, this.index).join(',');
    if (force || this.drawn.get(row.id) !== sig) {
      this.ctx.ui.render(renderRow(this, this.env.iteration, row, { selectable: true, card: false }), el);
      this.drawn.set(row.id, sig);
    }
    return el;
  }

  private draw(): void {
    const { ui, t, locale } = this.ctx;
    const tasks = this.board?.tasks ?? [];
    const shown = tasks.filter((r) => matches(r, this.s.q));
    const groups = grouped(shown);
    this.drawToolbar();
    this.drawBatch();
    const landing = this.board?.iteration.landing;
    ui.render(
      landing
        ? isAgentWait(landing.reason)
          ? ui.html`<div class="itp-row is-working"><div class="itp-card is-soft">
              <div class="itp-reason">${t('landingN', { n: landing.pending, branch: landing.branch })} · ${word(t, 'landing', landing.reason!)}${landing.waitUntil ? ` · ${t('until', { time: clock(landing.waitUntil, locale) })}` : ` · ${t('untilUnknown')}`}</div>
              ${landing.detail ? ui.html`<div class="itp-why">${say(t, landing.detail)}</div>` : ui.nothing}
            </div></div>`
          : landing.resolving || landing.reason === 'merge_conflict' || landing.reason === 'check_failed'
          ? ui.html`<div class="itp-row is-working"><div class="itp-card is-soft">
              <div class="itp-reason">${landing.reason === 'check_failed'
                ? landing.agent
                  ? t('landingFixingCheck', { n: landing.pending, branch: landing.branch, agent: landing.agent })
                  : t('landingFixingCheckNoAgent', { n: landing.pending, branch: landing.branch })
                : landing.agent
                  ? t('landingResolving', { n: landing.pending, branch: landing.branch, agent: landing.agent })
                  : t('landingResolvingNoAgent', { n: landing.pending, branch: landing.branch })}</div>
              ${landing.detail ? ui.html`<div class="itp-why">${say(t, landing.detail)}</div>` : ui.nothing}
              ${landing.topicId ? ui.html`<div class="itp-acts"><button type="button" class="fh-btn fh-btn--secondary" @click=${() => this.ctx.client.openTopic(landing.topicId!)}>${ic(ui, 'chat')}<span>${t('act.chat')}</span></button></div>` : ui.nothing}
            </div></div>`
          : landing.managerHandling
          ? ui.html`<div class="itp-row is-working"><div class="itp-card is-soft">
              <div class="itp-reason">${t('managerHandling')} · ${t('landingN', { n: landing.pending, branch: landing.branch })}${landing.reason ? ` · ${word(t, 'landing', landing.reason)}` : ''}</div>
              ${landing.detail ? ui.html`<div class="itp-why">${say(t, landing.detail)}</div>` : ui.nothing}
            </div></div>`
          : renderIterationDecision(
              this.ctx,
              {
                iteration: this.env.iteration,
                kind: 'landing',
                summary: t('landingN', { n: landing.pending, branch: landing.branch }) + (landing.reason ? ` · ${word(t, 'landing', landing.reason)}` : ''),
                ...(landing.detail ? { detail: landing.detail } : {}),
                actions: this.board?.iteration.actions ?? [],
              },
              () => this.env.reload(),
            )
        : ui.nothing,
      this.itDecision,
    );
    ui.render(
      tasks.length === 0
        ? ui.renderEmptyState({ icon: ui.icon('goal'), title: t('emptyTasks'), description: t('emptyTasksHint'), action: this.addable() ? { label: t('addTask'), onClick: () => this.openAdd() } : undefined })
        : shown.length === 0
          ? ui.html`<div class="itp-muted itp-pad">${t('noMatch')}</div>`
          : ui.nothing,
      this.empty,
    );
    for (const g of GROUPS) {
      const sec = this.sections.get(g)!;
      const rows = groups[g];
      const onlyDone = groups.needs.length + groups.working.length + groups.queued.length === 0;
      const folded = g === 'done' && !this.s.doneOpen && !this.s.q && !onlyDone;
      sec.el.hidden = rows.length === 0;
      ui.render(
        g === 'done'
          ? ui.html`<button type="button" class="itp-group-toggle" aria-expanded=${folded ? 'false' : 'true'} @click=${() => {
              this.s.doneOpen = !this.s.doneOpen;
              this.draw();
            }}>${ic(ui, folded ? 'chevronRight' : 'chevronDown')}<span>${t('group.done')}</span><span class="itp-count">${rows.length}</span></button>`
          : ui.html`<h3 class="itp-group-title">${t(`group.${g}`)}<span class=${`itp-count${g === 'needs' ? ' is-attn' : ''}`}>${rows.length}</span></h3>`,
        sec.head,
      );
      place(sec.list, folded ? [] : rows.map((r) => this.drawRow(r)));
    }
  }

  private addable(): boolean {
    return this.ctx.api.has('ui.iteration.tasks.add');
  }

  private openAdd(): void {
    this.s.adding = true;
    this.drawToolbar();
    this.toolbar.querySelector('textarea')?.focus();
  }

  private async submitAdd(): Promise<void> {
    const text = this.s.addText.trim();
    if (!text) return;
    const agent = this.s.addAgent.trim();
    const model = this.s.addModel.trim();
    const method = this.s.addMethod.trim();
    const payload =
      agent || model || method
        ? { iteration: this.env.iteration, tasks: parseTaskLines(text, { agent, model, method }), requestId: this.s.addKey }
        : { iteration: this.env.iteration, text, requestId: this.s.addKey };
    try {
      const res = await this.ctx.api.call<{ tasks?: TaskRow[] }>('ui.iteration.tasks.add', payload);
      this.ctx.ui.showToast(this.ctx.t('added', { n: res.tasks?.length ?? 0 }), { tone: 'ok' });
      this.s.adding = false;
      this.s.addText = '';
      this.s.addAgent = '';
      this.s.addModel = '';
      this.s.addMethod = '';
      this.s.addKey = requestId();
      this.env.reload();
    } catch (err) {
      this.ctx.ui.showToast(failure(err, this.ctx.t).message, { tone: 'err' });
    }
    this.drawToolbar();
  }

  private drawToolbar(): void {
    const { ui, t } = this.ctx;
    const s = this.s;
    const workers = this.board?.iteration.workers ?? [];
    ui.render(
      ui.html`<div class="itp-toolbar-row">
          <fh-search class="itp-search"><input type="search" placeholder=${t('search')} aria-label=${t('search')} .value=${s.q}
            @input=${(ev: Event) => {
              s.q = (ev.target as HTMLInputElement).value;
              this.draw();
            }}></fh-search>
          ${this.addable() && !s.adding ? ui.html`<button type="button" class="fh-btn fh-btn--secondary" @click=${() => this.openAdd()}>${ic(ui, 'plus')}<span>${t('addTask')}</span></button>` : ui.nothing}
        </div>
        ${s.adding
          ? ui.html`<div class="itp-add">
              <textarea class="fh-input itp-text" rows="4" placeholder=${t('addHint')} .value=${s.addText} @input=${(ev: Event) => {
                s.addText = (ev.target as HTMLTextAreaElement).value;
              }}></textarea>
              <div class="itp-override-row">
                <select class="fh-input" data-field="add-agent" aria-label=${t('editAgent')} .value=${s.addAgent}
                  @change=${(ev: Event) => {
                    s.addAgent = (ev.target as HTMLSelectElement).value;
                  }}>
                  <option value="">${t('useDefault')}${workers[0] ? ` (${workers[0].agent})` : ''}</option>
                  ${workers.map((w) => ui.html`<option value=${w.agent} ?selected=${s.addAgent === w.agent}>${w.agent}</option>`)}
                </select>
                <input type="text" class="fh-input" data-field="add-model" placeholder=${t('editModel')} .value=${s.addModel}
                  @input=${(ev: Event) => {
                    s.addModel = (ev.target as HTMLInputElement).value;
                  }}>
              </div>
              <textarea class="fh-input itp-text" rows="2" data-field="add-method" placeholder=${t('editMethod')} .value=${s.addMethod}
                @input=${(ev: Event) => {
                  s.addMethod = (ev.target as HTMLTextAreaElement).value;
                }}></textarea>
              <div class="itp-acts">
                <button type="button" class="fh-btn fh-btn--primary" @click=${() => void this.submitAdd()}>${t('add')}</button>
                <button type="button" class="fh-btn fh-btn--ghost" @click=${() => {
                  s.adding = false;
                  this.drawToolbar();
                }}>${t('cancel')}</button>
              </div>
            </div>`
          : ui.nothing}`,
      this.toolbar,
    );
  }

  private drawBatch(): void {
    const { ui, t } = this.ctx;
    const picked = [...this.state.checked].map((id) => this.index.get(id)).filter((r): r is TaskRow => !!r);
    ui.render(
      picked.length
        ? ui.html`<div class="fh-list-batch itp-batchbar" role="toolbar">
            <span class="fh-list-batch-count">${t('selected', { n: picked.length })}</span>
            <div class="fh-list-batch-actions">
              <button type="button" class="fh-btn fh-btn--primary" @click=${() => void this.acceptPicked(picked)}>${t('acceptSelected')}</button>
              <button type="button" class="fh-btn fh-btn--ghost" @click=${() => {
                this.state.checked.clear();
                this.draw();
              }}>${t('clearSelection')}</button>
            </div>
          </div>`
        : ui.nothing,
      this.batch,
    );
  }

  /** Each one on its own: one that moved since it was ticked is not accepted, and the count says so. */
  private async acceptPicked(rows: readonly TaskRow[]): Promise<void> {
    let ok = 0;
    for (const row of rows) {
      if (await act(this, this.env.iteration, row, 'accept')) {
        ok++;
        this.state.checked.delete(row.id);
      }
    }
    this.ctx.ui.showToast(this.ctx.t('batchDone', { ok, bad: rows.length - ok }), { tone: ok === rows.length ? 'ok' : 'warn' });
    this.env.reload();
  }
}

function stripListMark(line: string): string {
  for (const p of ['- [ ] ', '- [x] ', '* [ ] ', '- ', '* ', '+ ']) {
    if (line.startsWith(p)) return line.slice(p.length).trim();
  }
  return line.replace(/^\d+[.)]\s+/, '').trim();
}

function parseTaskLines(text: string, overrides: { agent: string; model: string; method: string }): TaskInput[] {
  const out: { title: string; body: string; agent?: string; model?: string; method?: string }[] = [];
  for (const line of text.replaceAll('\r\n', '\n').split('\n')) {
    if (!line.trim()) continue;
    if ((line[0] === ' ' || line[0] === '\t') && out.length > 0) {
      const last = out.at(-1)!;
      last.body = [last.body, line.trim()].filter(Boolean).join('\n');
      continue;
    }
    out.push({
      title: stripListMark(line.trim()),
      body: '',
      ...(overrides.agent ? { agent: overrides.agent } : {}),
      ...(overrides.model ? { model: overrides.model } : {}),
      ...(overrides.method ? { method: overrides.method } : {}),
    });
  }
  return out.map(({ body, ...rest }) => (body ? { ...rest, body } : rest));
}
