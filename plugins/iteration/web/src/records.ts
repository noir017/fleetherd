import { failure, type HistoryItem } from './api.js';
import { div } from './dom.js';
import { extend, word } from './i18n.js';
import type { TabEnv, TabPart } from './iteration.js';
import { fetchHistoryFirst, fetchUsage, memo } from './memo.js';
import { clock, who } from './model.js';

extend({
  zh: {
    'r.history': '操作记录',
    'r.none': '还没有记录',
    'r.more': '更早的',
    'r.usage': '用量',
    'r.turns': '{n} 轮',
    'r.tokens': '输入 {i} · 输出 {o}',
    'r.unknown': '{n} 轮用量不明',
    'h.created': '创建',
    'h.granted': '授权',
    'h.baseline': '打基线 tag',
    'h.tasks_added': '加任务',
    'h.task_edited': '修改任务',
    'h.task_moved': '调整顺序',
    'h.task_cancelled': '取消任务',
    'h.approved': '批准',
    'h.dispatched': '派工',
    'h.worktree': '建工作树',
    'h.session': '开会话',
    'h.main_topic': '常驻主会话',
    'h.main_inbound': '常驻会话消息',
    'h.manager_woken': '唤醒主 Agent',
    'h.manager_completed': '主 Agent 完成判断',
    'h.sent': '发出任务',
    'h.turn_ended': '一轮结束',
    'h.output': '收到成果',
    'h.text': '纯文字成果',
    'h.git': 'Git 成果',
    'h.verdict': '验收结论',
    'h.accepted': '收下',
    'h.returned': '退回',
    'h.retried': '重试',
    'h.waiting': '等待',
    'h.run_failed': '执行失败',
    'h.review_missing': '验收没交结论',
    'h.rework_limit': '返工到上限',
    'h.review_checkout': '准备验收现场',
    'h.landing': '合入',
    'h.landing_waits': '合入受阻',
    'h.landed': '已合入',
    'h.merge_conflict': '合入冲突，退回执行者',
    'h.landing_conflict': '备用分支冲突，派执行者解决',
    'h.landing_resolved': '备用分支冲突已处理',
    'h.check_passed': '合入前检查通过',
    'h.check_failed': '合入前检查未通过，退回执行者',
    'h.landing_check_failed': '备用分支合入前检查失败，派执行者修复',
    'h.delivered': '已交付',
    'h.tidy': '清理',
    'h.completed': '完成',
    'h.limit_reached': '达到运行限制',
    'h.goal_completed': '目标达成',
    'h.explore_sleeping': '探索休眠',
    'h.plugin': '插件',
    'h.paused': '暂停',
    'h.resumed': '继续',
    'h.terminated': '终止',
    'h.session_taken_over': '接管会话',
    'h.session_handed_back': '交还会话',
    'h.failed': '失败',
    'h.memory_put': '记录记忆',
    'h.memory_archived': '归档记忆',
    'h.memory_restored': '恢复记忆',
    'h.memory_deleted': '删除记忆',
  },
  en: {
    'r.history': 'History',
    'r.none': 'Nothing recorded yet',
    'r.more': 'Older',
    'r.usage': 'Usage',
    'r.turns': '{n} turns',
    'r.tokens': 'in {i} · out {o}',
    'r.unknown': '{n} turns with unknown usage',
    'h.created': 'Created',
    'h.granted': 'Granted',
    'h.baseline': 'Baseline tag',
    'h.tasks_added': 'Tasks added',
    'h.task_edited': 'Task edited',
    'h.task_moved': 'Task moved',
    'h.task_cancelled': 'Task cancelled',
    'h.approved': 'Approved',
    'h.dispatched': 'Dispatched',
    'h.worktree': 'Worktree made',
    'h.session': 'Session opened',
    'h.main_topic': 'Main chat topic',
    'h.main_inbound': 'Main chat message',
    'h.manager_woken': 'Main agent woken',
    'h.manager_completed': 'Main agent completed',
    'h.sent': 'Task sent',
    'h.turn_ended': 'Turn ended',
    'h.output': 'Output received',
    'h.text': 'Text output',
    'h.git': 'Git output',
    'h.verdict': 'Verdict',
    'h.accepted': 'Accepted',
    'h.returned': 'Sent back',
    'h.retried': 'Retried',
    'h.waiting': 'Waiting',
    'h.run_failed': 'Run failed',
    'h.review_missing': 'No verdict given',
    'h.rework_limit': 'Rework limit reached',
    'h.review_checkout': 'Review place readied',
    'h.landing': 'Landing',
    'h.landing_waits': 'Landing blocked',
    'h.landed': 'Landed',
    'h.merge_conflict': 'Merge conflict, returned to worker',
    'h.landing_conflict': 'Fallback conflict, sent to worker',
    'h.landing_resolved': 'Fallback conflict handled',
    'h.check_passed': 'Pre-merge check passed',
    'h.check_failed': 'Pre-merge check failed, returned to worker',
    'h.landing_check_failed': 'Fallback pre-merge check failed, sent to worker',
    'h.delivered': 'Delivered',
    'h.tidy': 'Tidied',
    'h.completed': 'Completed',
    'h.limit_reached': 'Limit reached',
    'h.goal_completed': 'Goal completed',
    'h.explore_sleeping': 'Exploration sleeping',
    'h.plugin': 'Plugin',
    'h.paused': 'Paused',
    'h.resumed': 'Resumed',
    'h.terminated': 'Ended',
    'h.session_taken_over': 'Session taken over',
    'h.session_handed_back': 'Session handed back',
    'h.failed': 'Failed',
    'h.memory_put': 'Memory saved',
    'h.memory_archived': 'Memory archived',
    'h.memory_restored': 'Memory restored',
    'h.memory_deleted': 'Memory deleted',
  },
});

interface Usage {
  readonly rows: readonly { agent: string; role?: string; turns: number; inputTokens?: number; outputTokens?: number }[];
  readonly unknown?: number;
}

export function mount(env: TabEnv, host: HTMLElement): TabPart {
  const { ui, t, api, locale } = env.ctx;
  const root = div('itp-records');
  host.replaceChildren(root);
  const cachedHist = memo.history.get(env.iteration);
  const cachedUsage = memo.usage.get(env.iteration);
  let items: HistoryItem[] = cachedHist ? [...cachedHist.items] : [];
  let next: number | undefined = cachedHist?.next;
  let seq = cachedHist?.seq ?? -1;
  let error = '';
  let loaded = !!cachedHist;
  let usage: Usage | undefined = cachedUsage?.data as Usage | undefined;

  const brief = (h: HistoryItem): string => {
    if (h.text) return h.text;
    if (!h.data || typeof h.data !== 'object') return '';
    return Object.entries(h.data as Record<string, unknown>)
      .filter(([, v]) => v !== null && v !== undefined && v !== false && v !== '' && typeof v !== 'object')
      .map(([k, v]) => (v === true ? k : `${k} ${String(v)}`))
      .join(' · ');
  };

  function draw(): void {
    const has = api.has('ui.iteration.history.list');
    ui.render(
      ui.html`${usage?.rows.length
          ? ui.html`<section class="itp-sect"><h3 class="itp-group-title">${t('r.usage')}</h3><ul class="itp-usage">${usage.rows.map(
              (r) => ui.html`<li><b>${r.agent}</b>${r.role ? ` · ${word(t, 'role', r.role)}` : ''} · ${t('r.turns', { n: r.turns })}${r.inputTokens !== undefined ? ` · ${t('r.tokens', { i: r.inputTokens, o: r.outputTokens ?? 0 })}` : ''}</li>`,
            )}</ul>${usage.unknown ? ui.html`<div class="itp-muted">${t('r.unknown', { n: usage.unknown })}</div>` : ui.nothing}</section>`
          : ui.nothing}
        <section class="itp-sect">
          <h3 class="itp-group-title">${t('r.history')}</h3>
          ${error ? ui.renderNotice({ tone: 'warn', message: error }) : ui.nothing}
          ${!has ? ui.html`<div class="itp-muted">${t('notYet')}</div>` : !loaded ? ui.html`<div class="itp-muted">${t('loading')}</div>` : items.length === 0 ? ui.html`<div class="itp-muted">${t('r.none')}</div>` : ui.nothing}
          <ol class="itp-history">${items.map(
            (h) => ui.html`<li>
              <span class="itp-h-time">${clock(h.at, locale)}</span>
              <span class="itp-h-kind">${word(t, 'h', h.kind)}</span>
              ${h.task ? ui.html`<span class="itp-id">${h.task}</span>` : ui.nothing}
              ${h.actor ? ui.html`<span class="itp-muted">${who(h.actor, false, t)}${h.actor.agent && h.actor.kind !== 'agent' ? ` ${h.actor.agent}` : ''}</span>` : ui.nothing}
              <span class="itp-h-text">${brief(h)}</span>
            </li>`,
          )}</ol>
          ${next !== undefined ? ui.html`<button type="button" class="fh-btn fh-btn--secondary" @click=${() => void page(next)}>${t('r.more')}</button>` : ui.nothing}
        </section>`,
      root,
    );
  }

  /** The newest page, or the one before `before`; a fresh first page keeps what was already paged in below it. */
  async function page(before?: number): Promise<void> {
    try {
      const curSeq = env.board()?.seq ?? (seq >= 0 ? seq : 0);
      const res =
        before === undefined
          ? await fetchHistoryFirst(api, env.iteration, curSeq)
          : await api.optional<{ items: HistoryItem[]; next?: number }>('ui.iteration.history.list', { iteration: env.iteration, before, limit: 50 });
      if (res) {
        if (before === undefined) {
          const seen = new Set(res.items.map((h) => h.seq));
          const lowest = res.items.at(-1)?.seq ?? Infinity;
          items = [...res.items, ...items.filter((h) => !seen.has(h.seq) && h.seq < lowest)];
          if (items.length === res.items.length) next = res.next;
        } else {
          items = [...items, ...res.items];
          next = res.next;
        }
      }
      error = '';
    } catch (err) {
      error = failure(err, t).message;
    }
    loaded = true;
    draw();
  }

  async function loadUsage(): Promise<void> {
    try {
      const curSeq = env.board()?.seq ?? (seq >= 0 ? seq : 0);
      usage = await fetchUsage<Usage>(api, env.iteration, curSeq);
    } catch {
      if (!usage) usage = undefined;
    }
    draw();
  }

  draw();
  void page();
  void loadUsage();
  return {
    update(b) {
      if (b.seq !== seq) {
        const first = seq === -1;
        seq = b.seq;
        if (!first) {
          void page();
          void loadUsage();
        }
      }
    },
    shown() {
      const curSeq = env.board()?.seq ?? seq;
      if (!loaded || memo.history.get(env.iteration)?.seq !== curSeq) void page();
    },
  };
}
