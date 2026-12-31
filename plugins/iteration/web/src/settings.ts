import { failure, type Summary } from './api.js';
import { div } from './dom.js';
import { extend, word } from './i18n.js';
import type { TabEnv, TabPart } from './iteration.js';
import { mountMemory } from './memory.js';
import { short } from './model.js';
import { OPTIONS, type OptionKey } from './options.js';

extend({
  zh: {
    's.roles': '角色',
    's.run': '运行规则',
    's.mode': '运行模式',
    's.mode.list': '固定清单',
    's.mode.goal': '目标驱动',
    's.mode.explore': '持续探索',
    's.goalCriteria': '完成条件',
    's.constraints': '约束与边界',
    's.place': '位置',
    's.grant': '授权',
    's.host': '主机',
    's.root': '原仓库',
    's.branch': '目标分支',
    's.workspace': '工作方式',
    's.ws.worktree': '每件一个 git worktree',
    's.ws.dir': '目录，一件接一件',
    's.dir': '目录',
    's.instructions': '给主 Agent 的话',
    's.wake': '叫醒间隔',
    's.wakeEvery': '每 {n} 分钟',
    's.wakeNever': '只在启动和清单做完时',
    's.reviewTasks': '按件复盘',
    's.reviewTasksEvery': '每完成 {n} 件',
    's.reviewOff': '已关闭',
    's.wakeStuck': '返工疑难唤醒',
    's.on': '开启',
    's.off': '关闭',
    's.tag': '基线',
    's.state': '状态',
    's.gs.active': '有效',
    's.gs.revoked': '已撤销',
    's.gs.missing': '没有',
    's.roots': '目录',
    's.agents': 'agent',
    's.purposes': '用途',
    's.commands': '命令',
    's.checkCommands': '合并前检查命令',
    's.checkCommandsPh': '每行一条，合并前在隔离工作树对候选版本执行（留空表示不跑检查）',
    's.save': '保存',
    's.edit': '修改',
    's.preview': '预览改动',
    's.apply': '应用',
    's.regrant': '补授权',
    's.applied': '已应用',
    's.issues': '先处理这些',
    's.grantChange': '授权会变成',
    's.readonly': '插件还不能在这里修改设置',
    's.none': '无',
  },
  en: {
    's.roles': 'Roles',
    's.run': 'Rules',
    's.mode': 'Mode',
    's.mode.list': 'Fixed list',
    's.mode.goal': 'Goal-driven',
    's.mode.explore': 'Continuous exploration',
    's.goalCriteria': 'Completion criteria',
    's.constraints': 'Constraints',
    's.place': 'Where',
    's.grant': 'Grant',
    's.host': 'Host',
    's.root': 'Repository',
    's.branch': 'Target branch',
    's.workspace': 'Workspace',
    's.ws.worktree': 'A git worktree per task',
    's.ws.dir': 'A folder, one task after another',
    's.dir': 'Folder',
    's.instructions': 'Main agent instructions',
    's.wake': 'Wake-up interval',
    's.wakeEvery': 'every {n} min',
    's.wakeNever': 'only at start and when the list is done',
    's.reviewTasks': 'Task retrospective',
    's.reviewTasksEvery': 'every {n} completed tasks',
    's.reviewOff': 'disabled',
    's.wakeStuck': 'Wake on rework limit',
    's.on': 'on',
    's.off': 'off',
    's.tag': 'Baseline',
    's.state': 'State',
    's.gs.active': 'active',
    's.gs.revoked': 'revoked',
    's.gs.missing': 'none',
    's.roots': 'Folders',
    's.agents': 'Agents',
    's.purposes': 'Purposes',
    's.commands': 'Commands',
    's.checkCommands': 'Pre-merge check commands',
    's.checkCommandsPh': 'One command per line; runs on the merged candidate in an isolated worktree (leave empty to disable)',
    's.save': 'Save',
    's.edit': 'Edit',
    's.preview': 'Preview changes',
    's.apply': 'Apply',
    's.regrant': 'Grant again',
    's.applied': 'Applied',
    's.issues': 'Fix these first',
    's.grantChange': 'The grant becomes',
    's.readonly': 'The plugin cannot change settings here yet',
    's.none': 'none',
  },
});

interface Candidate {
  readonly agent: string;
  readonly model?: string;
  readonly effort?: string;
}

interface Manager extends Candidate {
  readonly instructions?: string;
  readonly wakeEveryMinutes?: number;
  readonly reviewEveryTasks?: number;
  readonly wakeOnStuck?: boolean;
}

interface Config {
  readonly workers?: readonly Candidate[];
  readonly reviewers?: readonly Candidate[];
  readonly manager?: Manager;
  readonly schedules?: readonly { readonly cron: string; readonly text: string }[];
  readonly concurrency?: number;
  readonly verification?: string;
  readonly acceptance?: string;
  readonly reworkLimit?: number;
  readonly planReview?: string;
  readonly collab?: string;
  readonly stop?: string;
  readonly direction?: string;
  readonly goalCriteria?: string;
  readonly constraints?: string;
  readonly workspace?: string;
  readonly host?: string;
  readonly root?: string;
  readonly targetBranch?: string;
  readonly commands?: { readonly prepare?: readonly string[]; readonly check?: readonly string[]; readonly post?: readonly string[] };
}

interface Grant {
  readonly state?: string;
  readonly roots?: readonly string[];
  readonly agents?: readonly string[];
  readonly purposes?: readonly string[];
  readonly commands?: { readonly prepare?: readonly string[]; readonly check?: readonly string[]; readonly post?: readonly string[] };
}

interface Settings {
  readonly revision: number;
  readonly config: Config;
  readonly grant?: Grant;
}

interface SettingsPreview {
  readonly previewId?: string;
  readonly ok: boolean;
  readonly issues?: readonly string[];
  readonly grantChange?: { readonly after?: Grant };
}

type Patch = Partial<Record<OptionKey, string>> & { concurrency?: number; reworkLimit?: number };

export function mount(env: TabEnv, host: HTMLElement): TabPart {
  const { ui, t, api } = env.ctx;
  const root = div('itp-settings');
  const main = div('itp-settings-main');
  const memHost = div('itp-settings-mem');
  root.append(main, memHost);
  host.replaceChildren(root);
  const mem = mountMemory(env, memHost);
  let settings: Settings | undefined;
  let summary: Summary | undefined;
  let error = '';
  let editing = false;
  let editingChecks = false;
  let checksDraft = '';
  let patch: Patch = {};
  let preview: SettingsPreview | undefined;
  let busy = false;

  const offers = (action: string): boolean => !!summary?.actions?.includes(action);
  const editable = (): boolean => offers('settings') && api.has('ui.iteration.settings.preview') && api.has('ui.iteration.settings.apply') && !!settings;
  const checksEditable = (): boolean => !!settings && summary?.state !== 'terminated' && !api.missing.has('ui.iteration.settings');
  const cands = (c?: readonly Candidate[]): string => (c?.length ? c.map((x) => [x.agent, x.model, x.effort].filter(Boolean).join(' · ')).join(', ') : t('s.none'));

  async function saveChecks(): Promise<void> {
    if (!settings) return;
    busy = true;
    draw();
    const check = checksDraft
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      const res = await api.call<{ ok: boolean; issues?: readonly { code: string }[] }>('ui.iteration.settings', {
        iteration: env.iteration,
        commands: { check },
      });
      if (!res.ok) {
        ui.showToast(t('s.issues'), { tone: 'err' });
      } else {
        ui.showToast(t('s.applied'), { tone: 'ok' });
        editingChecks = false;
        await load();
      }
    } catch (err) {
      ui.showToast(failure(err, t).message, { tone: 'err' });
    }
    busy = false;
    draw();
  }

  async function doPreview(p: Patch): Promise<void> {
    if (!settings) return;
    busy = true;
    draw();
    try {
      preview = await api.call<SettingsPreview>('ui.iteration.settings.preview', { iteration: env.iteration, revision: settings.revision, patch: p });
    } catch (err) {
      ui.showToast(failure(err, t).message, { tone: 'err' });
    }
    busy = false;
    draw();
  }

  async function doApply(): Promise<void> {
    if (!preview?.previewId) return;
    busy = true;
    draw();
    try {
      const res = await api.call<{ iteration?: Summary }>('ui.iteration.settings.apply', { iteration: env.iteration, previewId: preview.previewId });
      ui.showToast(t('s.applied'), { tone: 'ok' });
      editing = false;
      patch = {};
      preview = undefined;
      env.applied(res.iteration ? { iteration: res.iteration } : undefined);
      await load();
    } catch (err) {
      ui.showToast(failure(err, t).message, { tone: 'err' });
    }
    busy = false;
    draw();
  }

  function value(k: OptionKey): string {
    return patch[k] ?? settings?.config[k] ?? (summary as unknown as Record<string, string> | undefined)?.[k] ?? '';
  }

  function optionRow(k: OptionKey): unknown {
    const v = value(k);
    const control = editing
      ? ui.renderSelect({ value: v, options: OPTIONS[k].map((o) => ({ value: o, label: t(`o.${k}.${o}`) })), onChange: (nv) => { patch = { ...patch, [k]: nv }; preview = undefined; draw(); } })
      : ui.html`<span>${v ? t(`o.${k}.${v}`) : '—'}</span>`;
    return ui.renderFieldRow({ label: t(`o.${k}`), control, inline: true });
  }

  function numRow(k: 'concurrency' | 'reworkLimit', min: number, max: number): unknown {
    const v = patch[k] ?? settings?.config[k] ?? (k === 'concurrency' ? summary?.concurrency : undefined);
    const control = editing
      ? ui.html`<input type="number" class="fh-input itp-num" min=${min} max=${max} .value=${String(v ?? '')} @input=${(ev: Event) => {
          const n = Math.round(Number((ev.target as HTMLInputElement).value));
          if (Number.isFinite(n)) patch = { ...patch, [k]: Math.min(max, Math.max(min, n)) };
          preview = undefined;
        }} @change=${() => draw()}>`
      : ui.html`<span>${v ?? '—'}</span>`;
    return ui.renderFieldRow({ label: t(`o.${k}`), control, inline: true });
  }

  const info = (label: string, v: unknown) => ui.renderFieldRow({ label, control: ui.html`<span class="itp-val">${v}</span>`, inline: true });

  function managerRows(m: Manager | undefined): unknown {
    if (!m) return info(t('o.manager'), t('o.noManager'));
    return ui.html`${info(t('o.manager'), cands([m]))}
      ${info(t('s.wake'), m.wakeEveryMinutes ? t('s.wakeEvery', { n: m.wakeEveryMinutes }) : t('s.reviewOff'))}
      ${info(t('s.reviewTasks'), m.reviewEveryTasks ? t('s.reviewTasksEvery', { n: m.reviewEveryTasks }) : t('s.reviewOff'))}
      ${info(t('s.wakeStuck'), m.wakeOnStuck === false ? t('s.off') : t('s.on'))}
      ${m.instructions ? ui.html`<div class="itp-sub">${t('s.instructions')}</div><div class="itp-pre-wrap">${m.instructions}</div>` : ui.nothing}`;
  }

  function grantBlock(g: Grant | undefined, title: string): unknown {
    if (!g) return ui.nothing;
    return ui.html`<section class="itp-sect"><h3 class="itp-group-title">${title}</h3>
      ${g.state ? info(t('s.state'), t(`s.gs.${g.state}`)) : ui.nothing}
      ${g.roots?.length ? info(t('s.roots'), g.roots.join(', ')) : ui.nothing}
      ${g.agents?.length ? info(t('s.agents'), g.agents.join(', ')) : ui.nothing}
      ${g.purposes?.length ? info(t('s.purposes'), g.purposes.map((p) => word(t, 'role', p)).join(', ')) : ui.nothing}
      ${g.commands?.prepare?.length || g.commands?.check?.length
        ? info(t('s.commands'), ui.html`${[...(g.commands?.prepare ?? []), ...(g.commands?.check ?? [])].map((c) => ui.html`<code class="itp-cmd">${c}</code>`)}`)
        : ui.nothing}
      ${g.state && g.state !== 'active' && offers('regrant') && editable() ? ui.html`<div class="itp-acts"><button type="button" class="fh-btn fh-btn--primary" ?disabled=${busy} @click=${() => void doPreview({})}>${t('s.regrant')}</button></div>` : ui.nothing}
    </section>`;
  }

  function draw(): void {
    const c = settings?.config;
    const s = summary;
    const workspace = c?.workspace ?? s?.workspace ?? 'worktree';
    ui.render(
      ui.html`${error ? ui.renderNotice({ tone: 'warn', message: error }) : ui.nothing}
        ${!settings && api.missing.has('ui.iteration.settings.get') ? ui.renderNotice({ tone: 'info', message: t('s.readonly') }) : ui.nothing}
        ${c ? ui.html`<section class="itp-sect"><h3 class="itp-group-title">${t('s.roles')}</h3>
              ${info(t('o.workers'), cands(c.workers))}
              ${info(t('o.reviewers'), cands(c.reviewers))}
              ${managerRows(c.manager)}
            </section>
            <section class="itp-sect"><h3 class="itp-group-title">${t('o.schedules')}</h3>
              ${c.schedules?.length
                ? ui.html`<ul class="itp-scheds">${c.schedules.map((x) => ui.html`<li><code>${x.cron}</code><span class="itp-pre-wrap">${x.text}</span></li>`)}</ul>`
                : ui.html`<div class="itp-muted">${t('s.none')}</div>`}
            </section>` : ui.nothing}
        <section class="itp-sect"><h3 class="itp-group-title">${t('s.run')}
            ${editable() && !editing ? ui.html`<button type="button" class="fh-btn fh-btn--secondary itp-push" @click=${() => { editing = true; draw(); }}>${t('s.edit')}</button>` : ui.nothing}</h3>
          ${info(t('s.mode'), t(`s.mode.${c?.stop ?? s?.stop ?? 'list'}`))}
          ${c?.goalCriteria ? ui.html`<div class="itp-sub">${t('s.goalCriteria')}</div><div class="itp-pre-wrap">${c.goalCriteria}</div>` : ui.nothing}
          ${c?.constraints ? ui.html`<div class="itp-sub">${t('s.constraints')}</div><div class="itp-pre-wrap">${c.constraints}</div>` : ui.nothing}
          ${numRow('concurrency', 1, 16)}
          ${optionRow('verification')}
          ${optionRow('acceptance')}
          ${c ? numRow('reworkLimit', 0, 20) : ui.nothing}
          ${c ? optionRow('planReview') : ui.nothing}
          ${c ? optionRow('collab') : ui.nothing}
          ${editing
            ? ui.html`<div class="itp-acts">
                <button type="button" class="fh-btn fh-btn--secondary" ?disabled=${busy || !Object.keys(patch).length} @click=${() => void doPreview(patch)}>${t('s.preview')}</button>
                <button type="button" class="fh-btn fh-btn--ghost" @click=${() => { editing = false; patch = {}; preview = undefined; draw(); }}>${t('cancel')}</button>
              </div>`
            : ui.nothing}
        </section>
        ${preview
          ? ui.html`<section class="itp-sect itp-preview">
              ${preview.issues?.length ? ui.renderNotice({ tone: 'warn', title: t('s.issues'), message: ui.html`<ul class="itp-issues">${preview.issues.map((i) => ui.html`<li>${i}</li>`)}</ul>` }) : ui.nothing}
              ${grantBlock(preview.grantChange?.after, t('s.grantChange'))}
              ${preview.ok ? ui.html`<div class="itp-acts"><button type="button" class="fh-btn fh-btn--primary" ?disabled=${busy} @click=${() => void doApply()}>${t('s.apply')}</button></div>` : ui.nothing}
            </section>`
          : ui.nothing}
        <section class="itp-sect"><h3 class="itp-group-title">${t('s.place')}</h3>
          ${info(t('s.host'), c?.host ?? s?.host ?? '')}
          ${info(workspace === 'dir' ? t('s.dir') : t('s.root'), c?.root ?? s?.root ?? '')}
          ${workspace === 'dir' ? ui.nothing : info(t('s.branch'), c?.targetBranch ?? s?.targetBranch ?? '')}
          ${info(t('s.workspace'), t(`s.ws.${workspace}`))}
          ${s?.tag ? info(t('s.tag'), ui.html`<code>${s.tag}</code>${s.baselineOid ? ui.html` @ <code title=${s.baselineOid}>${short(s.baselineOid)}</code>` : ui.nothing}`) : ui.nothing}
        </section>
        ${workspace !== 'dir' && c
          ? ui.html`<section class="itp-sect"><h3 class="itp-group-title">${t('s.checkCommands')}
              ${checksEditable() && !editingChecks
                ? ui.html`<button type="button" class="fh-btn fh-btn--secondary itp-push" @click=${() => { editingChecks = true; checksDraft = (c.commands?.check ?? []).join('\n'); draw(); }}>${t('s.edit')}</button>`
                : ui.nothing}</h3>
              ${editingChecks
                ? ui.html`<textarea class="fh-textarea" rows="3" placeholder=${t('s.checkCommandsPh')} .value=${checksDraft} @input=${(ev: Event) => { checksDraft = (ev.target as HTMLTextAreaElement).value; }}></textarea>
                  <div class="itp-acts">
                    <button type="button" class="fh-btn fh-btn--primary" ?disabled=${busy} @click=${() => void saveChecks()}>${t('s.save')}</button>
                    <button type="button" class="fh-btn fh-btn--ghost" ?disabled=${busy} @click=${() => { editingChecks = false; draw(); }}>${t('cancel')}</button>
                  </div>`
                : c.commands?.check?.length
                  ? ui.html`<ul class="itp-scheds">${c.commands.check.map((cmd) => ui.html`<li><code class="itp-cmd">${cmd}</code></li>`)}</ul>`
                  : ui.html`<div class="itp-muted">${t('s.none')}</div>`}
            </section>`
          : ui.nothing}
        ${grantBlock(settings?.grant, t('s.grant'))}`,
      main,
    );
  }

  async function load(): Promise<void> {
    try {
      settings = await api.optional<Settings>('ui.iteration.settings.get', { iteration: env.iteration });
      error = '';
    } catch (err) {
      error = failure(err, t).message;
    }
    draw();
  }

  draw();
  void load();
  return {
    update(b) {
      summary = b.iteration;
      if (!editing) draw();
      mem.update(b.iteration, b.seq);
    },
    shown() {
      mem.shown();
    },
  };
}
