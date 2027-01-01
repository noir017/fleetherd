import { failure, requestId } from './api.js';
import { div, ic, type Ctx } from './dom.js';
import { renderScheduleRows, type AgentOption, type Schedule } from './form-parts.js';
import { extend, say, word, type Said } from './i18n.js';
import { fetchCreateMeta, memo } from './memo.js';
import { short } from './model.js';
import { OPTIONS } from './options.js';

extend({
  zh: {
    'c.title': '新建迭代',
    'c.work': '工作内容',
    'c.name': '名称',
    'c.namePh': '比如：清理配置加载',
    'c.mode.list': '导入清单',
    'c.mode.goal': '只写目标',
    'c.mode.explore': '持续探索',
    'c.tasks': '任务清单',
    'c.tasksPh': '每行一件，缩进的行是上一件的说明',
    'c.goal': '目标',
    'c.goalPh': '想要达成什么结果',
    'c.goalCriteria': '完成条件',
    'c.goalCriteriaPh': '做到什么程度算达成（主 Agent 会据此核对实际成果）',
    'c.exploreDir': '探索方向',
    'c.exploreDirPh': '围绕什么方向持续发现、验证与改进',
    'c.constraints': '约束与边界',
    'c.constraintsPh': '范围限制、禁止事项或资源约束（可选）',
    'c.place': '位置',
    'c.host': '主机',
    'c.root': '原仓库目录',
    'c.rootPh': '/path/to/repo',
    'c.branch': '目标分支',
    'c.worktree': '每件任务在原仓库 .worktrees/ 下用自己的 git worktree 和分支，不克隆仓库',
    'c.dir': '目录',
    'c.dirPh': '/path/to/folder',
    'c.dirHint': '会话直接在这个目录里工作，任务一件接一件地跑，成果就是回复；不打 tag、不建 worktree、不合并',
    'c.manager': '主 Agent',
    'c.managerHint': '启动时、清单做完、任务卡住需要处理或达到复盘条件时用临时会话叫醒它；常驻主会话留给用户对话',
    'c.instructions': '给它的话',
    'c.instructionsPh': '比如：清单做完后看一遍测试覆盖，缺的补成任务',
    'c.wake': '按时间复盘：每隔几分钟（留空或 0 关闭，建议 360）',
    'c.reviewTasks': '按进度复盘：每完成几件任务（留空或 0 关闭，建议 10）',
    'c.wakeStuck': '任务卡住需要处理时唤醒主 Agent',
    'c.idleReset': '空闲多久后清空上下文（分钟，留空或 0 不清空）',
    'c.idleResetBad': '空闲清空上下文分钟数请填大于等于 0 的整数',
    'c.schedules': '定时',
    'c.schedulesHint': '每次到点加一件任务',
    'c.addSchedule': '添加定时',
    'c.cronPh': '0 9 * * 1-5',
    'c.textPh': '到点要加的任务',
    'c.remove': '删掉',
    'c.workers': '执行者',
    'c.workersHint': '按勾选顺序排候选，首选忙或不可用时顺延',
    'c.noAgents': '这台主机上没有 agent',
    'c.more': '更多设置',
    'c.direction': '方向',
    'c.method': '做法',
    'c.methodPh': '比如：按模块分批，每批结束集中查一次回归',
    'c.checkCommands': '合并前检查命令',
    'c.checkCommandsPh': '每行一条，合并前在隔离工作树对候选版本执行（可选，如 go test ./...）',
    'c.preview': '预览',
    'c.start': '启动',
    'c.starting': '启动中…',
    'c.issues': '先处理这些',
    'c.will': '启动后',
    'c.repo': '仓库',
    'c.from': '起点',
    'c.tag': '基线 tag',
    'c.trees': '工作树',
    'c.agents': '授权的 agent',
    'c.purposes': '用途',
    'c.commands': '经你批准的命令',
    'c.git': 'Git 权限',
    'c.taskCount': '{n} 件任务',
    'c.changedForm': '表单改过了，再预览一次',
    'c.branchMoved': '目标分支在预览后变了，看一下新的预览',
    'c.existing': '这张表已经启动过一个迭代',
    'c.open': '打开',
  },
  en: {
    'c.title': 'New iteration',
    'c.work': 'Work',
    'c.name': 'Name',
    'c.namePh': 'e.g. Clean up config loading',
    'c.mode.list': 'Import a list',
    'c.mode.goal': 'Just a goal',
    'c.mode.explore': 'Continuous exploration',
    'c.tasks': 'Tasks',
    'c.tasksPh': 'One per line; indented lines describe the one above',
    'c.goal': 'Goal',
    'c.goalPh': 'What outcome you want to reach',
    'c.goalCriteria': 'Completion criteria',
    'c.goalCriteriaPh': 'How the main agent verifies the goal is met against actual outcomes',
    'c.exploreDir': 'Exploration direction',
    'c.exploreDirPh': 'What direction to keep exploring and improving',
    'c.constraints': 'Constraints',
    'c.constraintsPh': 'Scope limits, boundaries, or guardrails (optional)',
    'c.place': 'Where',
    'c.host': 'Host',
    'c.root': 'Repository',
    'c.rootPh': '/path/to/repo',
    'c.branch': 'Target branch',
    'c.worktree': 'Each task gets its own git worktree and branch under the repository’s .worktrees/; nothing is cloned',
    'c.dir': 'Folder',
    'c.dirPh': '/path/to/folder',
    'c.dirHint': 'Sessions work right in this folder, one task after another, and the reply is the output: no tag, no worktree, no merge',
    'c.manager': 'Main agent',
    'c.managerHint': 'Woken in a fresh temporary session at start, when the list is done, when a task gets stuck needing attention, or when retrospective conditions are met; the persistent main chat stays open for user conversation',
    'c.instructions': 'Instructions',
    'c.instructionsPh': 'e.g. When the list is done, look over test coverage and add tasks for the gaps',
    'c.wake': 'Time retrospective: every N minutes (empty or 0 to disable, e.g. 360)',
    'c.reviewTasks': 'Task retrospective: every N completed tasks (empty or 0 to disable, e.g. 10)',
    'c.wakeStuck': 'Wake main agent when a task gets stuck',
    'c.idleReset': 'Auto-clear context after idle (minutes, empty or 0 to disable)',
    'c.idleResetBad': 'Enter a whole number 0 or greater for idle reset minutes',
    'c.schedules': 'Schedules',
    'c.schedulesHint': 'Each time it comes round, one task is added',
    'c.addSchedule': 'Add a schedule',
    'c.cronPh': '0 9 * * 1-5',
    'c.textPh': 'The task to add',
    'c.remove': 'Remove',
    'c.workers': 'Workers',
    'c.workersHint': 'Tried in the order ticked; the next one takes over when one is busy or down',
    'c.noAgents': 'No agent on this host',
    'c.more': 'More settings',
    'c.direction': 'Direction',
    'c.method': 'Method',
    'c.methodPh': 'e.g. Batch by module; check for regressions after each batch',
    'c.checkCommands': 'Pre-merge check commands',
    'c.checkCommandsPh': 'One per line; runs on the merged candidate in an isolated worktree before moving the branch (optional)',
    'c.preview': 'Preview',
    'c.start': 'Start',
    'c.starting': 'Starting…',
    'c.issues': 'Fix these first',
    'c.will': 'Starting will use',
    'c.repo': 'Repository',
    'c.from': 'From',
    'c.tag': 'Baseline tag',
    'c.trees': 'Worktrees',
    'c.agents': 'Agents granted',
    'c.purposes': 'Purposes',
    'c.commands': 'Commands you approve',
    'c.git': 'Git rights',
    'c.taskCount': '{n} tasks',
    'c.changedForm': 'The form changed since the preview; preview again',
    'c.branchMoved': 'The target branch moved after the preview; check the new one',
    'c.existing': 'This form already started an iteration',
    'c.open': 'Open',
  },
});

interface Meta {
  readonly agents: readonly AgentOption[];
  readonly defaults: Readonly<Record<string, unknown>>;
  readonly roots?: readonly { host: string; path: string }[];
}

interface Grant {
  readonly host?: string;
  readonly roots?: readonly string[];
  readonly agents?: readonly string[];
  readonly purposes?: readonly string[];
  readonly commands?: { readonly prepare?: readonly string[]; readonly check?: readonly string[] };
  readonly git?: unknown;
}

interface Preview {
  readonly previewId?: string;
  readonly iterationId: string;
  readonly ok: boolean;
  readonly issues: readonly Said[];
  readonly repo?: Readonly<Record<string, string>>;
  readonly tag?: string;
  readonly worktrees?: string;
  readonly grant?: Grant;
  readonly tasks: readonly { title: string }[];
  readonly existing?: { id: string; state: string; reason?: Said };
}

interface Started {
  readonly iterationId?: string;
  readonly state?: string;
  readonly reason?: Said;
  readonly changed?: boolean;
  readonly preview?: Preview;
}

interface Form {
  createKey: string;
  title: string;
  mode: 'list' | 'goal' | 'explore';
  workspace: string;
  manager: string;
  instructions: string;
  wakeEveryMinutes: number | undefined;
  reviewEveryTasks: number | undefined;
  wakeOnStuck: boolean;
  idleResetRaw: string;
  schedules: Schedule[];
  tasksText: string;
  direction: string;
  goalCriteria: string;
  constraints: string;
  method: string;
  checkCommands: string;
  host: string;
  root: string;
  targetBranch: string;
  workers: string[];
  reviewers: string[];
  workerPrefixes: Record<string, string>;
  reviewerPrefixes: Record<string, string>;
  concurrency: number;
  verification: string;
  acceptance: string;
  reworkLimit: number;
  planReview: string;
  more: boolean;
}

const blank = (d: Readonly<Record<string, unknown>> = {}, keep?: Form): Form => ({
  createKey: requestId(),
  title: '',
  mode: 'list',
  workspace: keep?.workspace ?? String(d.workspace ?? 'worktree'),
  manager: '',
  instructions: '',
  wakeEveryMinutes: undefined,
  reviewEveryTasks: undefined,
  wakeOnStuck: true,
  idleResetRaw: '',
  schedules: [],
  tasksText: '',
  direction: '',
  goalCriteria: '',
  constraints: '',
  method: '',
  checkCommands: '',
  host: keep?.host ?? String(d.host ?? 'local'),
  root: keep?.root ?? '',
  targetBranch: keep?.targetBranch ?? String(d.targetBranch ?? 'main'),
  workers: keep?.workers ?? [],
  reviewers: keep?.reviewers ?? [],
  workerPrefixes: keep?.workerPrefixes ? { ...keep.workerPrefixes } : {},
  reviewerPrefixes: keep?.reviewerPrefixes ? { ...keep.reviewerPrefixes } : {},
  concurrency: Number(d.concurrency ?? 2),
  verification: String(d.verification ?? 'none'),
  acceptance: String(d.acceptance ?? 'auto'),
  reworkLimit: Number(d.reworkLimit ?? 3),
  planReview: String(d.planReview ?? 'first'),
  more: false,
});

function parseIdleReset(raw: string): { valid: boolean; value?: number } {
  const trimmed = raw.trim();
  if (!trimmed) return { valid: true };
  if (!/^\d+$/.test(trimmed)) return { valid: false };
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 0) return { valid: false };
  return { valid: true, value: n > 0 ? n : undefined };
}

/** The form outlives the view: closing the tab by mistake loses nothing typed. */
let form: Form | undefined;
let preview: Preview | undefined;
let previewed = '';

function body(f: Form): Record<string, unknown> {
  const cand = (ids: readonly string[], prefixes: Readonly<Record<string, string>>) =>
    ids.map((agent) => {
      const followUpPrefix = prefixes[agent]?.trim();
      return { agent, ...(followUpPrefix ? { followUpPrefix } : {}) };
    });
  const git = f.workspace !== 'dir';
  const schedules = f.schedules.map((x) => ({ cron: x.cron.trim(), text: x.text.trim() })).filter((x) => x.cron || x.text);
  const check = git
    ? f.checkCommands
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean)
    : [];
  const idleReset = parseIdleReset(f.idleResetRaw);
  return {
    createKey: f.createKey,
    title: f.title.trim(),
    workspace: f.workspace,
    host: f.host,
    root: f.root.trim(),
    ...(git ? { targetBranch: f.targetBranch.trim(), concurrency: f.concurrency } : {}),
    workers: cand(f.workers, f.workerPrefixes),
    ...(f.manager
      ? {
          manager: {
            agent: f.manager,
            instructions: f.instructions.trim(),
            ...(f.wakeEveryMinutes ? { wakeEveryMinutes: f.wakeEveryMinutes } : {}),
            ...(f.reviewEveryTasks ? { reviewEveryTasks: f.reviewEveryTasks } : {}),
            ...(!f.wakeOnStuck ? { wakeOnStuck: false } : {}),
            ...(idleReset.valid && idleReset.value ? { idleResetMinutes: idleReset.value } : {}),
          },
        }
      : {}),
    ...(schedules.length ? { schedules } : {}),
    tasksText: f.mode === 'list' ? f.tasksText : '',
    stop: f.mode,
    ...(f.direction.trim() ? { direction: f.direction.trim() } : {}),
    ...(f.mode === 'goal' && f.goalCriteria.trim() ? { goalCriteria: f.goalCriteria.trim() } : {}),
    ...(f.mode !== 'list' && f.constraints.trim() ? { constraints: f.constraints.trim() } : {}),
    ...(f.method.trim() ? { method: f.method.trim() } : {}),
    ...(check.length ? { commands: { check } } : {}),
    verification: f.verification,
    acceptance: f.acceptance,
    planReview: f.planReview,
    reworkLimit: f.reworkLimit,
    ...(f.verification !== 'none' && f.reviewers.length ? { reviewers: cand(f.reviewers, f.reviewerPrefixes) } : {}),
  };
}

export function mount(ctx: Ctx, host: HTMLElement): { refresh(): Promise<void> } {
  const { ui, t, api } = ctx;
  let meta: Meta | undefined = memo.createMeta as Meta | undefined;
  let note = '';
  let busy = false;
  const root = div('itp-create');
  host.replaceChildren(root);
  ctx.client.setTitle(t('c.title'));
  const initForm = (m: Meta): void => {
    if (form) return;
    form = blank(m.defaults);
    const here = m.agents.filter((a) => a.host === form!.host);
    if (here[0]) form.workers = [here[0].agentId];
    const other = here.find((a) => a.agentId !== here[0]?.agentId) ?? here[0];
    if (other) form.reviewers = [other.agentId];
  };
  if (meta) initForm(meta);

  const touch = (): void => {
    draw();
  };
  const set = <K extends keyof Form>(k: K, v: Form[K]): void => {
    form![k] = v;
    touch();
  };

  async function doPreview(): Promise<void> {
    if (!form) return;
    if (form.manager && !parseIdleReset(form.idleResetRaw).valid) {
      note = t('c.idleResetBad');
      preview = undefined;
      draw();
      return;
    }
    busy = true;
    note = '';
    draw();
    try {
      const sent = body(form);
      preview = await api.call<Preview>('ui.create.preview', sent);
      previewed = JSON.stringify(sent);
    } catch (err) {
      note = failure(err, t).message;
    }
    busy = false;
    draw();
  }

  async function doStart(): Promise<void> {
    if (!form || !preview?.previewId) return;
    if (form.manager && !parseIdleReset(form.idleResetRaw).valid) {
      note = t('c.idleResetBad');
      draw();
      return;
    }
    busy = true;
    note = '';
    draw();
    try {
      const res = await api.call<Started>('ui.create.start', { createKey: form.createKey, previewId: preview.previewId });
      if (res.changed) {
        note = t('c.branchMoved');
        if (res.preview) preview = { ...preview, ...res.preview, ok: false };
      } else if (res.iterationId) {
        const title = form.title || res.iterationId;
        note = say(t, res.reason);
        if (!res.reason) {
          form = blank(meta?.defaults, form);
          preview = undefined;
          previewed = '';
        }
        ctx.openIteration(res.iterationId, title);
      }
    } catch (err) {
      note = failure(err, t).message;
    }
    busy = false;
    draw();
  }

  function field(label: string, control: unknown, hint?: string): unknown {
    return ui.renderFieldRow({ label, control, ...(hint ? { hint } : {}) });
  }

  function text(k: 'title' | 'root' | 'targetBranch', ph: string, list?: string): unknown {
    return ui.html`<input type="text" class="fh-input" .value=${form![k]} placeholder=${ph} list=${list ?? ui.nothing} @input=${(ev: Event) => {
      form![k] = (ev.target as HTMLInputElement).value;
      touch();
    }}>`;
  }

  function area(k: 'tasksText' | 'direction' | 'goalCriteria' | 'constraints' | 'method' | 'instructions' | 'checkCommands', ph: string, rows: number): unknown {
    return ui.html`<textarea class="fh-input itp-text" rows=${rows} placeholder=${ph} .value=${form![k]} @input=${(ev: Event) => {
      form![k] = (ev.target as HTMLTextAreaElement).value;
      touch();
    }}></textarea>`;
  }

  function seg(k: 'verification' | 'acceptance' | 'planReview' | 'mode' | 'workspace', values: readonly string[], prefix: string): unknown {
    return ui.renderSegmentedField({ value: String(form![k]), options: values.map((v) => ({ value: v, label: t(`${prefix}.${v}`) })), onChange: (v) => set(k, v as never) });
  }

  function num(k: 'concurrency' | 'reworkLimit', min: number, max: number): unknown {
    return ui.html`<input type="number" class="fh-input itp-num" min=${min} max=${max} .value=${String(form![k])} @input=${(ev: Event) => {
      const n = Math.round(Number((ev.target as HTMLInputElement).value));
      if (Number.isFinite(n)) form![k] = Math.min(max, Math.max(min, n));
      touch();
    }}>`;
  }

  function managerBlock(agents: readonly AgentOption[]): unknown {
    const f = form!;
    const options = [{ value: '', label: t('o.noManager') }, ...agents.map((a) => ({ value: a.agentId, label: a.agentId }))];
    return ui.html`<section class="itp-form">
      <h3>${t('c.manager')}</h3>
      ${ui.renderSelect({ value: f.manager, options, onChange: (v) => set('manager', v) })}
      ${f.manager
        ? ui.html`${field(t('c.instructions'), area('instructions', t('c.instructionsPh'), 4))}
            ${field(t('c.wake'), ui.html`<input type="number" class="fh-input itp-num" min="1" .value=${f.wakeEveryMinutes ? String(f.wakeEveryMinutes) : ''} @input=${(ev: Event) => {
              const n = Math.round(Number((ev.target as HTMLInputElement).value));
              f.wakeEveryMinutes = Number.isFinite(n) && n > 0 ? n : undefined;
              touch();
            }}>`)}
            ${field(t('c.reviewTasks'), ui.html`<input type="number" class="fh-input itp-num" min="1" .value=${f.reviewEveryTasks ? String(f.reviewEveryTasks) : ''} @input=${(ev: Event) => {
              const n = Math.round(Number((ev.target as HTMLInputElement).value));
              f.reviewEveryTasks = Number.isFinite(n) && n > 0 ? n : undefined;
              touch();
            }}>`)}
            ${field('', ui.html`<label class="itp-check"><input type="checkbox" .checked=${f.wakeOnStuck} @change=${(ev: Event) => {
              f.wakeOnStuck = (ev.target as HTMLInputElement).checked;
              touch();
            }}><span>${t('c.wakeStuck')}</span></label>`)}
            ${field(t('c.idleReset'), ui.html`<input type="text" inputmode="numeric" class="fh-input itp-num" name="idleResetMinutes" .value=${f.idleResetRaw} @input=${(ev: Event) => {
              f.idleResetRaw = (ev.target as HTMLInputElement).value;
              touch();
            }}>${!parseIdleReset(f.idleResetRaw).valid ? ui.html`<div class="itp-err" role="alert">${t('c.idleResetBad')}</div>` : ui.nothing}`)}`
        : ui.nothing}
      <div class="itp-muted">${t('c.managerHint')}</div>
    </section>`;
  }

  function schedulesBlock(): unknown {
    const f = form!;
    return ui.html`<section class="itp-form">
      <h3>${t('c.schedules')}</h3>
      ${renderScheduleRows(ui, t, f.schedules, (next) => set('schedules', next))}
      <div class="itp-muted">${t('c.schedulesHint')}</div>
    </section>`;
  }

  function picks(k: 'workers' | 'reviewers', agents: readonly AgentOption[]): unknown {
    if (!agents.length) return ui.html`<div class="itp-muted">${t('c.noAgents')}</div>`;
    const chosen = form![k];
    const prefixes = k === 'workers' ? form!.workerPrefixes : form!.reviewerPrefixes;
    return ui.html`<div class="itp-picks">${agents.map((a) => {
      const at = chosen.indexOf(a.agentId);
      return ui.html`<label class=${`itp-pick${at >= 0 ? ' is-on' : ''}`}>
        <input type="checkbox" .checked=${at >= 0} @change=${(ev: Event) => {
          const on = (ev.target as HTMLInputElement).checked;
          form![k] = on ? [...chosen.filter((x) => x !== a.agentId), a.agentId] : chosen.filter((x) => x !== a.agentId);
          touch();
        }}>
        <span class="itp-pick-n">${at >= 0 ? at + 1 : ''}</span>
        <span>${a.agentId}</span>
        ${a.availability && a.availability !== 'available' ? ui.html`<span class="itp-muted">${a.availability}</span>` : ui.nothing}
      </label>`;
    })}</div>${chosen.length
      ? ui.html`<div class="itp-pick-prefixes" data-role=${k}>
          ${chosen.map(
            (agentId) => ui.html`<div class="itp-pick-prefix-row">
              <span class="itp-pick-prefix-agent">${agentId}</span>
              <input type="text" class="fh-input itp-pick-prefix" data-role=${k} data-agent=${agentId} .value=${prefixes[agentId] ?? ''} placeholder=${t('fp.followUpPrefixPh')} aria-label=${`${agentId} ${t('fp.followUpPrefixPh')}`} @input=${(ev: Event) => {
                prefixes[agentId] = (ev.target as HTMLInputElement).value;
                touch();
              }}>
            </div>`,
          )}
          <div class="itp-muted">${t('fp.followUpPrefixHint')}</div>
        </div>`
      : ui.nothing}`;
  }

  function previewBlock(): unknown {
    if (!preview) return ui.nothing;
    const p = preview;
    if (p.existing) {
      return ui.renderNotice({
        tone: 'info',
        message: t('c.existing'),
        actions: ui.html`<button type="button" class="fh-btn fh-btn--secondary" @click=${() => ctx.openIteration(p.existing!.id, form?.title || p.existing!.id)}>${t('c.open')}</button>`,
      });
    }
    if (p.issues.length) {
      return ui.renderNotice({ tone: 'warn', title: t('c.issues'), message: ui.html`<ul class="itp-issues">${p.issues.map((i) => ui.html`<li>${say(t, i)}</li>`)}</ul>` });
    }
    const g = p.grant ?? {};
    const row = (k: string, v: unknown) => ui.html`<dt>${t(k)}</dt><dd>${v}</dd>`;
    const gitRights = g.git && typeof g.git === 'object' ? Object.entries(g.git as Record<string, unknown>).filter(([, v]) => v).map(([k]) => k).join(', ') : '';
    return ui.html`<section class="itp-preview">
      <h3>${t('c.will')}</h3>
      <dl>
        ${row(p.repo?.baseline ? 'c.repo' : 'c.dir', `${p.repo?.host && p.repo.host !== 'local' ? `${p.repo.host}:` : ''}${p.repo?.root ?? ''}`)}
        ${p.repo?.baseline ? row('c.from', ui.html`${p.repo.targetBranch ?? ''} @ <code>${short(p.repo.baseline)}</code>`) : ui.nothing}
        ${p.tag ? row('c.tag', ui.html`<code>${p.tag}</code>`) : ui.nothing}
        ${p.worktrees ? row('c.trees', ui.html`<code>${p.worktrees}</code>`) : ui.nothing}
        ${row('c.agents', (g.agents ?? []).join(', '))}
        ${g.purposes?.length ? row('c.purposes', g.purposes.map((x) => word(t, 'role', x)).join(', ')) : ui.nothing}
        ${g.commands?.prepare?.length || g.commands?.check?.length
          ? row(
              'c.commands',
              ui.html`${[...(g.commands?.prepare ?? []), ...(g.commands?.check ?? [])].map((c) => ui.html`<code class="itp-cmd">${c}</code>`)}`,
            )
          : ui.nothing}
        ${gitRights ? row('c.git', gitRights) : ui.nothing}
      </dl>
      ${p.tasks.length ? ui.html`<div class="itp-sub">${t('c.taskCount', { n: p.tasks.length })}</div><ol class="itp-plan">${p.tasks.map((x) => ui.html`<li>${x.title}</li>`)}</ol>` : ui.nothing}
    </section>`;
  }

  function draw(): void {
    if (!form || !meta) {
      ui.render(note ? ui.renderNotice({ tone: 'err', message: note }) : ui.html`<div class="itp-muted itp-pad">${t('loading')}</div>`, root);
      return;
    }
    const f = form;
    const hosts = [...new Set([f.host, ...meta.agents.map((a) => a.host)])];
    const here = meta.agents.filter((a) => a.host === f.host);
    const roots = (meta.roots ?? []).filter((r) => r.host === f.host);
    const git = f.workspace !== 'dir';
    const idleResetBad = !!f.manager && !parseIdleReset(f.idleResetRaw).valid;
    const stale = !!preview && previewed !== JSON.stringify(body(f));
    const canStart = !!preview?.ok && !!preview.previewId && !stale && !busy && !idleResetBad;
    ui.render(
      ui.html`<div class="itp-create-col">
        <h2>${t('c.title')}</h2>
        <section class="itp-form">
          <h3>${t('c.work')}</h3>
          ${field(t('c.name'), text('title', t('c.namePh')))}
          ${seg('mode', ['list', 'goal', 'explore'], 'c.mode')}
          ${f.mode === 'list'
            ? field(t('c.tasks'), area('tasksText', t('c.tasksPh'), 8))
            : f.mode === 'goal'
              ? ui.html`${field(t('c.goal'), area('direction', t('c.goalPh'), 4))}
                  ${field(t('c.goalCriteria'), area('goalCriteria', t('c.goalCriteriaPh'), 3))}
                  ${field(t('c.constraints'), area('constraints', t('c.constraintsPh'), 2))}`
              : ui.html`${field(t('c.exploreDir'), area('direction', t('c.exploreDirPh'), 4))}
                  ${field(t('c.constraints'), area('constraints', t('c.constraintsPh'), 3))}`}
        </section>
        <section class="itp-form">
          <h3>${t('c.place')}</h3>
          ${field(t('o.workspace'), seg('workspace', OPTIONS.workspace, 'o.workspace'))}
          ${field(t('c.host'), ui.renderSelect({ value: f.host, options: hosts.map((h) => ({ value: h, label: h })), onChange: (v) => set('host', v) }))}
          ${git
            ? field(t('c.root'), ui.html`${text('root', t('c.rootPh'), roots.length ? 'itp-roots' : undefined)}${roots.length ? ui.html`<datalist id="itp-roots">${roots.map((r) => ui.html`<option value=${r.path}></option>`)}</datalist>` : ui.nothing}`)
            : field(t('c.dir'), text('root', t('c.dirPh')))}
          ${git ? field(t('c.branch'), text('targetBranch', 'main')) : ui.nothing}
          <div class="itp-muted">${git ? t('c.worktree') : t('c.dirHint')}</div>
        </section>
        <section class="itp-form">
          <h3>${t('c.workers')}</h3>
          ${picks('workers', here)}
          <div class="itp-muted">${t('c.workersHint')}</div>
          ${field(t('o.verification'), seg('verification', OPTIONS.verification, 'o.verification'))}
          ${f.verification !== 'none' ? field(t('o.reviewers'), picks('reviewers', here)) : ui.nothing}
        </section>
        ${managerBlock(here)}
        ${schedulesBlock()}
        <section class="itp-form">
          <button type="button" class="itp-group-toggle" aria-expanded=${f.more ? 'true' : 'false'} @click=${() => set('more', !f.more)}>${ic(ui, f.more ? 'chevronDown' : 'chevronRight')}<span>${t('c.more')}</span></button>
          ${f.more
            ? ui.html`
              ${git ? field(t('o.concurrency'), num('concurrency', 1, 16)) : ui.nothing}
              ${field(t('o.acceptance'), seg('acceptance', OPTIONS.acceptance, 'o.acceptance'))}
              ${field(t('o.reworkLimit'), num('reworkLimit', 0, 20))}
              ${field(t('o.planReview'), seg('planReview', OPTIONS.planReview, 'o.planReview'))}
              ${f.mode === 'list' ? field(t('c.direction'), area('direction', '', 3)) : ui.nothing}
              ${field(t('c.method'), area('method', t('c.methodPh'), 3))}
              ${git ? field(t('c.checkCommands'), area('checkCommands', t('c.checkCommandsPh'), 3)) : ui.nothing}`
            : ui.nothing}
        </section>
        <div class="itp-acts itp-create-acts">
          <button type="button" class="fh-btn fh-btn--secondary" ?disabled=${busy} @click=${() => void doPreview()}>${ic(ui, 'eye')}<span>${t('c.preview')}</span></button>
          <button type="button" class="fh-btn fh-btn--primary" ?disabled=${!canStart} @click=${() => void doStart()}>${ic(ui, 'play')}<span>${busy && preview?.ok ? t('c.starting') : t('c.start')}</span></button>
        </div>
        ${stale ? ui.renderNotice({ tone: 'info', message: t('c.changedForm') }) : ui.nothing}
        ${note ? ui.renderNotice({ tone: 'warn', message: note }) : ui.nothing}
        ${previewBlock()}
      </div>`,
      root,
    );
  }

  async function refresh(): Promise<void> {
    try {
      meta = await fetchCreateMeta<Meta>(api);
      initForm(meta);
      note = '';
    } catch (err) {
      note = failure(err, t).message;
    }
    draw();
  }

  draw();
  if (!meta || Date.now() - memo.createMetaAt >= 1000) void refresh();
  return { refresh };
}
