import { failure, type Summary } from './api.js';
import { div } from './dom.js';
import { extend } from './i18n.js';
import type { TabEnv, TabPart } from './iteration.js';
import { short } from './model.js';
import { OPTIONS, type OptionKey } from './options.js';

extend({
  zh: {
    's.roles': '角色',
    's.run': '运行规则',
    's.place': '位置',
    's.grant': '授权',
    's.host': '主机',
    's.root': '原仓库',
    's.dir': '目录',
    's.branch': '目标分支',
    's.tag': '基线',
    's.state': '状态',
    's.gs.active': '有效',
    's.gs.revoked': '已撤销',
    's.gs.missing': '没有',
    's.roots': '目录',
    's.agents': 'agent',
    's.purposes': '用途',
    's.commands': '命令',
    's.none': '无',
    's.instructions': '给主 Agent 的话',
    's.wake': '叫醒间隔',
    's.wakeEvery': '每 {n} 分钟',
    's.wakeNever': '只在启动和清单做完时',
  },
  en: {
    's.roles': 'Roles',
    's.run': 'Rules',
    's.place': 'Where',
    's.grant': 'Grant',
    's.host': 'Host',
    's.root': 'Repository',
    's.dir': 'Folder',
    's.branch': 'Target branch',
    's.tag': 'Baseline',
    's.state': 'State',
    's.gs.active': 'active',
    's.gs.revoked': 'revoked',
    's.gs.missing': 'none',
    's.roots': 'Folders',
    's.agents': 'Agents',
    's.purposes': 'Purposes',
    's.commands': 'Commands',
    's.none': 'none',
    's.instructions': 'Main agent instructions',
    's.wake': 'Wake-up interval',
    's.wakeEvery': 'every {n} min',
    's.wakeNever': 'only at start and when the list is done',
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
  readonly workspace?: string;
  readonly host?: string;
  readonly root?: string;
  readonly targetBranch?: string;
}

interface Grant {
  readonly state?: string;
  readonly roots?: readonly string[];
  readonly agents?: readonly string[];
  readonly purposes?: readonly string[];
  readonly commands?: { readonly prepare?: readonly string[] };
}

interface Settings {
  readonly config: Config;
  readonly grant?: Grant;
}

/** The iteration's settings as it was made. Read only: settings are chosen once, on the new-iteration page. */
export function mount(env: TabEnv, host: HTMLElement): TabPart {
  const { ui, t, api } = env.ctx;
  const root = div('itp-settings');
  host.replaceChildren(root);
  let settings: Settings | undefined;
  let summary: Summary | undefined;
  let error = '';

  const cands = (c?: readonly Candidate[]): string => (c?.length ? c.map((x) => [x.agent, x.model, x.effort].filter(Boolean).join(' · ')).join(', ') : t('s.none'));
  const info = (label: string, v: unknown) => ui.renderFieldRow({ label, control: ui.html`<span class="itp-val">${v}</span>`, inline: true });
  const option = (k: OptionKey, v: string | undefined) => info(t(`o.${k}`), v && (OPTIONS[k] as readonly string[]).includes(v) ? t(`o.${k}.${v}`) : (v ?? '—'));

  function managerBlock(m: Manager | undefined): unknown {
    if (!m) return info(t('o.manager'), t('o.noManager'));
    return ui.html`${info(t('o.manager'), cands([m]))}
      ${info(t('s.wake'), m.wakeEveryMinutes ? t('s.wakeEvery', { n: m.wakeEveryMinutes }) : t('s.wakeNever'))}
      ${m.instructions ? ui.html`<div class="itp-sub">${t('s.instructions')}</div><div class="itp-pre-wrap">${m.instructions}</div>` : ui.nothing}`;
  }

  function grantBlock(g: Grant | undefined): unknown {
    if (!g) return ui.nothing;
    return ui.html`<section class="itp-sect"><h3 class="itp-group-title">${t('s.grant')}</h3>
      ${g.state ? info(t('s.state'), t(`s.gs.${g.state}`)) : ui.nothing}
      ${g.roots?.length ? info(t('s.roots'), g.roots.join(', ')) : ui.nothing}
      ${g.agents?.length ? info(t('s.agents'), g.agents.join(', ')) : ui.nothing}
      ${g.purposes?.length ? info(t('s.purposes'), g.purposes.join(', ')) : ui.nothing}
      ${g.commands?.prepare?.length ? info(t('s.commands'), ui.html`${g.commands.prepare.map((c) => ui.html`<code class="itp-cmd">${c}</code>`)}`) : ui.nothing}
    </section>`;
  }

  function draw(): void {
    const c = settings?.config ?? {};
    const s = summary;
    const dir = (c.workspace ?? s?.workspace) === 'dir';
    ui.render(
      ui.html`${error ? ui.renderNotice({ tone: 'warn', message: error }) : ui.nothing}
        <section class="itp-sect"><h3 class="itp-group-title">${t('s.place')}</h3>
          ${info(t('o.workspace'), t(`o.workspace.${dir ? 'dir' : 'worktree'}`))}
          ${info(t('s.host'), c.host ?? s?.host ?? '')}
          ${info(dir ? t('s.dir') : t('s.root'), c.root ?? s?.root ?? '')}
          ${dir ? ui.nothing : info(t('s.branch'), c.targetBranch ?? s?.targetBranch ?? '')}
          ${s?.tag ? info(t('s.tag'), ui.html`<code>${s.tag}</code>${s.baselineOid ? ui.html` @ <code title=${s.baselineOid}>${short(s.baselineOid)}</code>` : ui.nothing}`) : ui.nothing}
        </section>
        <section class="itp-sect"><h3 class="itp-group-title">${t('s.roles')}</h3>
          ${info(t('o.workers'), cands(c.workers))}
          ${info(t('o.reviewers'), cands(c.reviewers))}
          ${settings ? managerBlock(c.manager) : ui.nothing}
        </section>
        <section class="itp-sect"><h3 class="itp-group-title">${t('s.run')}</h3>
          ${info(t('o.concurrency'), c.concurrency ?? s?.concurrency ?? '—')}
          ${option('verification', c.verification ?? s?.verification)}
          ${option('acceptance', c.acceptance ?? s?.acceptance)}
          ${info(t('o.reworkLimit'), c.reworkLimit ?? s?.reworkLimit ?? '—')}
          ${c.planReview ? option('planReview', c.planReview) : ui.nothing}
          ${c.collab ? option('collab', c.collab) : ui.nothing}
        </section>
        <section class="itp-sect"><h3 class="itp-group-title">${t('o.schedules')}</h3>
          ${c.schedules?.length
            ? ui.html`<ul class="itp-scheds">${c.schedules.map((x) => ui.html`<li><code>${x.cron}</code><span class="itp-pre-wrap">${x.text}</span></li>`)}</ul>`
            : ui.html`<div class="itp-muted">${t('s.none')}</div>`}
        </section>
        ${grantBlock(settings?.grant)}`,
      root,
    );
  }

  async function load(): Promise<void> {
    try {
      settings = await api.call<Settings>('ui.iteration.settings.get', { iteration: env.iteration });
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
      draw();
    },
  };
}
