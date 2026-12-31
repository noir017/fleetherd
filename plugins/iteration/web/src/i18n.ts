import { CODES } from './codes.js';

type Table = Record<string, string>;

const zh: Table = {
  iterations: '迭代',
  new: '新建',
  decide: '等我定',
  none: '还没有迭代',
  noneHint: '新建一个，选好仓库和执行者，启动一次就会一直推进。',
  loading: '正在读取…',
  retry: '重试',
  refreshFailed: '刷新失败：{msg}',
  notYet: '插件还没有这个功能',
  needsN: '{n} 件等你',
  doneOf: '{done}/{total}',
  now: '正在做',

  'tab.tasks': '任务',
  'tab.plan': '计划',
  'tab.records': '记录',
  'tab.settings': '设置',
  mainTopic: '主对话',
  pause: '暂停',
  pauseAfter: '做完手上的再停',
  pauseNow: '立即暂停',
  resume: '继续',
  terminate: '终止',
  terminateAsk: '终止后不再派新任务。在途的会话照常跑完，结果照记，但不再收下或合入；重启和定时都不会让它再跑。',
  terminateTitle: '终止「{name}」？',
  more: '更多',
  baseline: '基线',
  search: '搜索任务',
  addTask: '添加任务',
  addHint: '每行一件，缩进的行是上一件的说明',
  add: '添加',
  cancel: '取消',
  added: '已添加 {n} 件',

  'group.needs': '需要你处理',
  'group.working': '正在进行',
  'group.queued': '排队中',
  'group.done': '已完成',
  emptyTasks: '还没有任务',
  emptyTasksHint: '添加任务后，有空位就会派给执行者。',
  noMatch: '没有匹配的任务',
  selected: '已选 {n} 件',
  acceptSelected: '收下所选',
  clearSelection: '取消选择',
  batchDone: '收下 {ok} 件，{bad} 件没收下',

  'state.creating': '创建中',
  'state.running': '运行中',
  'state.draining': '收尾中',
  'state.paused': '已暂停',
  'state.completed': '已完成',
  'state.terminated': '已终止',

  'phase.work': '执行中',
  'phase.review': '验收中',
  'phase.accept': '待收下',
  'phase.deliver': '合回中',
  'phase.done': '已完成',
  'phase.skipped': '已跳过',
  'phase.cancelled': '已取消',
  queued: '排队中',
  notApproved: '计划待批',
  waitingFor: '等待 {ids}',
  until: '约 {time} 恢复',

  'run.preparing': '准备工作区',
  'run.opening': '开会话',
  'run.sending': '发送任务',
  'run.working': '执行中',
  'run.paused': '已暂停',
  'run.collecting': '收取成果',
  'run.collected': '已收取',
  'run.failed': '失败',
  'run.cancelled': '已取消',
  'role.work': '执行',
  'role.review': '验收',
  'role.plan': '主 Agent',
  'role.manager': '主 Agent',
  'role.landing': '合入冲突',
  resolvingConflict: '解决合入冲突中',
  conflictQueued: '待解决合入冲突',
  deliveryConflict: '合入 {target} 冲突（{files}），已退回执行者处理',
  deliveryConflictNoFiles: '合入 {target} 冲突，已退回执行者处理',
  landingResolving: '{n} 件在 {branch}，{agent} 正在解决合入冲突',
  landingResolvingNoAgent: '{n} 件在 {branch}，正在派执行者解决合入冲突',

  'wait.run_failed': '执行没成功',
  'wait.needs_decision': '成果要你看一下',
  'wait.human_accept': '等你收下',
  'wait.merge_blocked': '已收下，没能合入',
  'wait.merge_conflict': '合入有冲突',
  'wait.review_missing': '验收会话没交结论',
  'wait.rework_limit': '返工到上限',
  'wait.grant': '授权不够',
  'wait.brief_too_long': '说明太长，没有发出',
  'wait.quota': '等额度',
  'wait.window': '等工作时段',
  'wait.waiting_agent': '等候选可用',
  'wait.agents_unavailable': '候选都不可用，等恢复',
  'wait.taken_over': '你接管了',
  'wait.inputs_unavailable': '前置成果读不到',
  'wait.approve': '计划待批',
  'wait.landing': '已收下，尚未合入',
  'landing.merge_blocked': '合入被挡住',
  'landing.merge_conflict': '合入冲突，执行者处理中',
  landingN: '{n} 件已收下、尚未合入，在 {branch}',
  'act.retry_landing': '重试合入',
  staleInput: '用的是 {task} 的第 {used} 版，现在是第 {now} 版',
  briefAt: '说明太长，写在 {path}',
  'gap.reply_none': '没有回复（核对已有成果读出）',
  'gap.reply_complete': '有回复',
  inspected: '核对已有成果读出',
  rejectedBy: '{who}退回',
  acceptedAnyway: '{who}照样收下',
  askPerson: '请人看',
  onFallback: '在备用分支 {branch}，尚未合入',

  'gap.uncommitted_changes': '工作树有没提交的改动',
  'gap.reply_unavailable': '读不到回复',
  'gap.reply_truncated': '回复被截断',
  'gap.reply_empty': '回复是空的',
  'gap.nothing': '既没有提交也没有回复',
  'gap.no_commits': '没有新提交',
  'gap.nothing_delivered': '既没有提交也没有回复',
  'gap.operation_conflict': '和另一个操作冲突',
  'gap.turn_ended': '这一轮已结束',

  'verdict.pass': '通过',
  'verdict.reject': '退回',
  'by.human': '人',
  'by.self': '自验',
  'by.agent': '其他 agent',
  'by.plugin': '插件',
  'by.auto': '自动',
  'by.schedule': '定时',
  reviewing: '验收中',
  reviewWaiting: '待验收',

  'act.chat': '执行对话',
  'act.reviewChat': '验收对话',
  'act.diff': '查看改动',
  'act.accept': '收下',
  'act.accept_anyway': '照样收下',
  'act.reject': '退回',
  'act.verify': '给结论',
  'act.retry': '重试',
  'act.skip': '跳过',
  'act.inspect': '核对成果',
  'act.approve': '批准',
  'act.edit': '编辑要求',
  'act.takeover': '接管',
  'act.handback': '交还',
  'act.require': '要验收',
  'act.waive': '免验',
  'act.default': '按设置验收',
  'act.moveTop': '移到最前',
  'act.moveUp': '上移',
  'act.moveDown': '下移',
  'act.moveBottom': '移到最后',
  rejectReason: '退回理由（会原样发给执行者）',
  rejectSend: '退回',
  editBody: '任务正文（留空表示清空）',
  editCriteria: '完成标准（留空表示清空）',
  save: '保存',
  basis: '依据（通过和退回都要写）',
  pass: '通过',
  rejectIt: '退回',
  stale: '这一件刚变过，已重新读取，请再看一眼。',
  draftKept: '这一件刚有变化，你写的内容还在；现在提交仍针对你看的那一版，会被拒。',
  rebind: '改为针对第 {n} 版',
  rebindTask: '改为针对最新版本',
  doneToast: '已处理',

  expand: '展开',
  collapse: '收起',
  requirement: '要求',
  criteria: '完成标准',
  needsList: '依赖',
  runs: '执行与验收',
  outputs: '成果',
  rev: '第 {n} 版',
  commits: '{n} 个提交',
  files: '{n} 个文件',
  replyChars: '回复 {n} 字',
  noReply: '没有回复',
  textOutput: '纯文字成果',
  landed: '已合入 {to}',
  landingPending: '已收下，尚未合入',
  acceptedBy: '{who}收下',
  noTopic: '有执行记录，但没有对话可打开',
  source: '来自 {who}',
  readReply: '看回复全文',
  agentSays: 'Agent 自报',
  error: '错误',
  reworks: '返工 {n} 次',
};

const en: Table = {
  iterations: 'Iterations',
  new: 'New',
  decide: 'Needs you',
  none: 'No iterations yet',
  noneHint: 'Make one: pick a repository and the agents, start it once, and it keeps going.',
  loading: 'Loading…',
  retry: 'Retry',
  refreshFailed: 'Could not refresh: {msg}',
  notYet: 'The plugin cannot do this yet',
  needsN: '{n} need you',
  doneOf: '{done}/{total}',
  now: 'Now',

  'tab.tasks': 'Tasks',
  'tab.plan': 'Plan',
  'tab.records': 'Records',
  'tab.settings': 'Settings',
  mainTopic: 'Main chat',
  pause: 'Pause',
  pauseAfter: 'Pause after current',
  pauseNow: 'Pause now',
  resume: 'Resume',
  terminate: 'End',
  terminateAsk: 'No new tasks are handed out. Sessions under way finish and their results are recorded, but nothing more is accepted or landed; neither a restart nor a schedule brings it back.',
  terminateTitle: 'End “{name}”?',
  more: 'More',
  baseline: 'Baseline',
  search: 'Search tasks',
  addTask: 'Add tasks',
  addHint: 'One per line; indented lines describe the one above',
  add: 'Add',
  cancel: 'Cancel',
  added: '{n} added',

  'group.needs': 'Needs you',
  'group.working': 'In progress',
  'group.queued': 'Queued',
  'group.done': 'Done',
  emptyTasks: 'No tasks yet',
  emptyTasksHint: 'Add some: each goes to a worker as soon as there is room.',
  noMatch: 'No task matches',
  selected: '{n} selected',
  acceptSelected: 'Accept selected',
  clearSelection: 'Clear',
  batchDone: '{ok} accepted, {bad} not',

  'state.creating': 'Creating',
  'state.running': 'Running',
  'state.draining': 'Finishing',
  'state.paused': 'Paused',
  'state.completed': 'Completed',
  'state.terminated': 'Ended',

  'phase.work': 'Working',
  'phase.review': 'Reviewing',
  'phase.accept': 'To accept',
  'phase.deliver': 'Landing',
  'phase.done': 'Done',
  'phase.skipped': 'Skipped',
  'phase.cancelled': 'Cancelled',
  queued: 'Queued',
  notApproved: 'Plan to approve',
  waitingFor: 'Waits for {ids}',
  until: 'back around {time}',

  'run.preparing': 'Preparing',
  'run.opening': 'Opening a session',
  'run.sending': 'Sending',
  'run.working': 'Working',
  'run.paused': 'Paused',
  'run.collecting': 'Collecting',
  'run.collected': 'Collected',
  'run.failed': 'Failed',
  'run.cancelled': 'Cancelled',
  'role.work': 'Work',
  'role.review': 'Review',
  'role.plan': 'Main agent',
  'role.manager': 'Main agent',
  'role.landing': 'Landing',
  resolvingConflict: 'Resolving merge conflict',
  conflictQueued: 'Queued to resolve conflict',
  deliveryConflict: 'Conflict merging into {target} ({files}); returned to worker',
  deliveryConflictNoFiles: 'Conflict merging into {target}; returned to worker',
  landingResolving: '{n} on {branch}; {agent} resolving merge conflict',
  landingResolvingNoAgent: '{n} on {branch}; sending to worker to resolve merge conflict',

  'wait.run_failed': 'The run did not succeed',
  'wait.needs_decision': 'The output needs a look',
  'wait.human_accept': 'Waiting for you to accept',
  'wait.merge_blocked': 'Accepted, not landed',
  'wait.merge_conflict': 'Landing hit a conflict',
  'wait.review_missing': 'The reviewer gave no verdict',
  'wait.rework_limit': 'Rework limit reached',
  'wait.grant': 'Not granted',
  'wait.brief_too_long': 'Brief too long, not sent',
  'wait.quota': 'Waiting for quota',
  'wait.window': 'Waiting for working hours',
  'wait.waiting_agent': 'Waiting for an agent',
  'wait.agents_unavailable': 'No candidate is available; waiting',
  'wait.taken_over': 'You took it over',
  'wait.inputs_unavailable': 'Inputs unreadable',
  'wait.approve': 'Plan to approve',
  'wait.landing': 'Accepted, not landed',
  'landing.merge_blocked': 'landing was blocked',
  'landing.merge_conflict': 'conflict, worker resolving',
  landingN: '{n} accepted but not landed, kept on {branch}',
  'act.retry_landing': 'Retry landing',
  staleInput: 'Used version {used} of {task}; it is at version {now} now',
  briefAt: 'Brief too long; written to {path}',
  'gap.reply_none': 'no reply (read by Check output)',
  'gap.reply_complete': 'replied',
  inspected: 'read by Check output',
  rejectedBy: 'sent back by {who}',
  acceptedAnyway: 'accepted anyway by {who}',
  askPerson: 'asks a person',
  onFallback: 'on the fallback branch {branch}, not landed',

  'gap.uncommitted_changes': 'Uncommitted changes in the worktree',
  'gap.reply_unavailable': 'Reply unreadable',
  'gap.reply_truncated': 'Reply truncated',
  'gap.reply_empty': 'Empty reply',
  'gap.nothing': 'No commit and no reply',
  'gap.no_commits': 'No new commits',
  'gap.nothing_delivered': 'No commit and no reply',
  'gap.operation_conflict': 'Clashed with another operation',
  'gap.turn_ended': 'The turn ended',

  'verdict.pass': 'Passed',
  'verdict.reject': 'Rejected',
  'by.human': 'person',
  'by.self': 'self-checked',
  'by.agent': 'another agent',
  'by.plugin': 'plugin',
  'by.auto': 'automatically',
  'by.schedule': 'a schedule',
  reviewing: 'Reviewing',
  reviewWaiting: 'To review',

  'act.chat': 'Work chat',
  'act.reviewChat': 'Review chat',
  'act.diff': 'Changes',
  'act.accept': 'Accept',
  'act.accept_anyway': 'Accept anyway',
  'act.reject': 'Send back',
  'act.verify': 'Give verdict',
  'act.retry': 'Retry',
  'act.skip': 'Skip',
  'act.inspect': 'Check output',
  'act.approve': 'Approve',
  'act.edit': 'Edit task',
  'act.takeover': 'Take over',
  'act.handback': 'Hand back',
  'act.require': 'Review it',
  'act.waive': 'No review',
  'act.default': 'Review by setting',
  'act.moveTop': 'Move to top',
  'act.moveUp': 'Move up',
  'act.moveDown': 'Move down',
  'act.moveBottom': 'Move to bottom',
  rejectReason: 'Why (sent to the worker as written)',
  rejectSend: 'Send back',
  editBody: 'Task body (leave empty to clear)',
  editCriteria: 'Done when / acceptance criteria (leave empty to clear)',
  save: 'Save',
  basis: 'Basis (needed to pass or reject)',
  pass: 'Pass',
  rejectIt: 'Reject',
  stale: 'This task just changed and was read again; have another look.',
  draftKept: 'This task just changed; what you wrote is kept. Sending now still names the version you were looking at and will be refused.',
  rebind: 'Make it about version {n}',
  rebindTask: 'Use latest revision',
  doneToast: 'Done',

  expand: 'Expand',
  collapse: 'Collapse',
  requirement: 'Requirement',
  criteria: 'Done when',
  needsList: 'Needs',
  runs: 'Runs and reviews',
  outputs: 'Outputs',
  rev: 'version {n}',
  commits: '{n} commits',
  files: '{n} files',
  replyChars: 'reply {n} chars',
  noReply: 'no reply',
  textOutput: 'text output',
  landed: 'landed on {to}',
  landingPending: 'Accepted, not landed yet',
  acceptedBy: 'accepted by {who}',
  noTopic: 'It ran, but there is no chat to open',
  source: 'from {who}',
  readReply: 'Full reply',
  agentSays: 'Agent says',
  error: 'Error',
  reworks: 'reworked {n}×',
};

export type T = (key: string, vars?: Record<string, string | number>) => string;

const tables = { zh: { ...CODES.zh, ...zh }, en: { ...CODES.en, ...en } };

/** A page part loaded later brings its own words. */
export function extend(more: { zh: Table; en: Table }): void {
  Object.assign(tables.zh, more.zh);
  Object.assign(tables.en, more.en);
}

export function isZh(locale: string): boolean {
  return locale.toLowerCase().startsWith('zh');
}

export function translator(locale: string): T {
  const table = isZh(locale) ? tables.zh : tables.en;
  return (key, vars) => {
    let s = table[key] ?? tables.en[key] ?? key;
    if (vars) for (const [k, v] of Object.entries(vars)) s = s.replaceAll(`{${k}}`, String(v));
    return s;
  };
}

/** A code the plugin sent, in words if the page knows it, else the code itself. */
export function word(t: T, prefix: string, code: string): string {
  const key = `${prefix}.${code}`;
  const s = t(key);
  return s === key ? code.replaceAll('_', ' ') : s;
}

/** A sentence the plugin sends as a code and its values, for the page to put in words. */
export interface Coded {
  readonly code: string;
  readonly params?: Readonly<Record<string, string | number>>;
}
export type Said = string | Coded;

export const isCoded = (v: unknown): v is Coded => !!v && typeof v === 'object' && typeof (v as { code?: unknown }).code === 'string';

/** Values that are lists of codes, each put in words under its prefix. */
const LISTS: Record<string, string> = { gaps: 'gap' };

function value(t: T, name: string, v: string | number): string | number {
  const list = LISTS[name];
  if (list) return String(v).split(',').map((c) => c.trim()).filter(Boolean).map((c) => word(t, list, c)).join(t('sep'));
  const key = `pv.${name}.${v}`;
  const s = t(key);
  return s === key ? v : s;
}

/** The plugin's sentence in the page's language. Plain text (a git error, a person's words) is shown as it is. */
export function say(t: T, v: Said | undefined): string {
  if (v === undefined) return '';
  if (!isCoded(v)) return v;
  const params = Object.fromEntries(Object.entries(v.params ?? {}).map(([k, x]) => [k, value(t, k, x)]));
  for (const key of [...Object.keys(params).map((k) => `msg.${v.code}+${k}`), `msg.${v.code}`]) {
    const s = t(key, params);
    if (s !== key) return s;
  }
  const vals = Object.entries(params).map(([k, x]) => `${k}: ${x}`);
  return vals.length ? `${word(t, 'msg', v.code)} (${vals.join(', ')})` : word(t, 'msg', v.code);
}
