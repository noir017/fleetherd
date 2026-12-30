export interface TaskRow {
  readonly id: string;
  readonly title: string;
  readonly phase: string;
  readonly waitReason?: string;
  readonly waitDetail?: string;
  readonly approved: boolean;
  readonly outputRev?: number;
  readonly agent?: string;
  readonly workTopicId?: string;
  readonly runState?: string;
  readonly gaps?: readonly string[];
  readonly review?: { readonly decision: string; readonly self?: boolean; readonly by: { readonly kind: string; readonly id: string } };
  readonly delivery?: { readonly kind: string; readonly method?: string; readonly to?: string };
}

const zh: Record<string, string> = {
  new: '新建',
  iterations: '迭代',
  none: '还没有迭代',
  title: '标题',
  root: '仓库目录',
  host: '主机',
  branch: '目标分支',
  worker: '执行者',
  concurrency: '并发',
  tasks: '任务（每行一件，缩进行是说明）',
  preview: '预览',
  start: '启动',
  starting: '启动中…',
  issues: '先处理这些',
  willDo: '启动后会做的事',
  tag: '基线 tag',
  baseline: '起点',
  worktrees: '每件的工作树',
  commands: '获准命令',
  agents: '授权的 agent',
  state: '状态',
  'state.creating': '创建中',
  'state.running': '进行中',
  'state.paused': '已暂停',
  'state.draining': '收尾中',
  'state.completed': '已完成',
  'state.terminated': '已终止',
  'phase.work': '执行中',
  'phase.review': '待验收',
  'phase.accept': '待收下',
  'phase.deliver': '合回中',
  'phase.done': '已完成',
  'phase.skipped': '已跳过',
  'phase.cancelled': '已取消',
  queued: '排队中',
  waiting: '等人',
  notApproved: '待批准',
  selfCheck: '自验',
  pass: '通过',
  reject: '退回',
  output: '成果',
  open: '打开对话',
};

const en: Record<string, string> = {
  new: 'New',
  iterations: 'Iterations',
  none: 'No iterations yet',
  title: 'Title',
  root: 'Repository',
  host: 'Host',
  branch: 'Target branch',
  worker: 'Worker',
  concurrency: 'At a time',
  tasks: 'Tasks (one per line; indented lines are details)',
  preview: 'Preview',
  start: 'Start',
  starting: 'Starting…',
  issues: 'Fix these first',
  willDo: 'Starting will',
  tag: 'Baseline tag',
  baseline: 'From',
  worktrees: 'Worktree per task',
  commands: 'Approved commands',
  agents: 'Agents granted',
  state: 'State',
  'state.creating': 'Creating',
  'state.running': 'Running',
  'state.paused': 'Paused',
  'state.draining': 'Finishing',
  'state.completed': 'Completed',
  'state.terminated': 'Ended',
  'phase.work': 'Working',
  'phase.review': 'To review',
  'phase.accept': 'To accept',
  'phase.deliver': 'Landing',
  'phase.done': 'Done',
  'phase.skipped': 'Skipped',
  'phase.cancelled': 'Cancelled',
  queued: 'Queued',
  waiting: 'Needs someone',
  notApproved: 'Not approved',
  selfCheck: 'self-checked',
  pass: 'passed',
  reject: 'rejected',
  output: 'Output',
  open: 'Open chat',
};

export type T = (key: string) => string;

export function translator(locale: string): T {
  const table = locale.toLowerCase().startsWith('zh') ? zh : en;
  return (key) => table[key] ?? en[key] ?? key;
}

/** Where a task stands, in one short phrase: waiting beats phase, and a task nobody works on yet is queued. */
export function standing(row: TaskRow, t: T): string {
  if (!row.approved) return t('notApproved');
  if (row.waitReason) return `${t('waiting')}: ${row.waitReason}${row.waitDetail ? ` (${row.waitDetail})` : ''}`;
  if (row.phase === 'work' && !row.runState) return t('queued');
  return t(`phase.${row.phase}`);
}

export function verdict(row: TaskRow, t: T): string {
  if (!row.review) return '';
  const who = row.review.self ? t('selfCheck') : `${row.review.by.kind}:${row.review.by.id}`;
  return `${t(row.review.decision === 'pass' ? 'pass' : 'reject')} · ${who}`;
}
