import type { UiGroupedListItem } from 'fleetherd-webview-sdk';
import { failure, type LimitsConfig, type LimitsStatus, type Summary } from './api.js';
import { div } from './dom.js';
import {
  cleanCandidate,
  formatCandidates,
  mergeHostAgents,
  renderCandidateEditor,
  renderScheduleRows,
  type AgentOption,
  type Candidate,
  type Schedule,
} from './form-parts.js';
import { extend, word, type Said } from './i18n.js';
import type { TabEnv, TabPart } from './iteration.js';
import { bindApi, fetchCreateMetaOptional, fetchSettings, memo } from './memo.js';
import { clock, short } from './model.js';
import { OPTIONS, type OptionKey } from './options.js';
import { openSettingSheet, type SettingItem, type SettingSheet, type SettingSheetHost, type SheetSaveResult } from './setting-sheet.js';

extend({
  zh: {
    's.grp.roles': '谁来做',
    's.grp.rules': '节奏与规则',
    's.grp.limits': '运行限制',
    's.lim.unlimited': '不限',
    's.lim.window': '允许时段',
    's.lim.windowCross': '{start}–{end}（跨日）',
    's.lim.windowRange': '{start}–{end}',
    's.lim.windowStart': '开始时间',
    's.lim.windowEnd': '结束时间',
    's.lim.windowHint': '每天允许派发新任务的时段（支持跨日，如 23:00–07:00）；留空表示不限',
    's.lim.windowBad': '请填写有效的 HH:MM 开始和结束时间，且两者不能相同',
    's.lim.deadline': '截止时间',
    's.lim.deadlineHint': '到达截止时间后停止派新任务并收尾；留空表示不限',
    's.lim.deadlineBad': '请选择有效的截止时间',
    's.lim.maxTasks': '最多做多少件',
    's.lim.maxTasksVal': '{n} 件',
    's.lim.maxTasksHint': '已完成任务数达到上限后停止派新任务并收尾（0 或留空表示不限）',
    's.lim.maxTasksProgress': '已完成 {done} / {limit} 件',
    's.lim.dailyTokens': '每日 Token 上限',
    's.lim.dailyTokensVal': '{n} tokens',
    's.lim.dailyTokensHint': '按统计时区每日零点重置；达到上限后停派新任务，次日零点自动恢复（0 或留空表示不限）',
    's.lim.quotaReserve': '额度保护',
    's.lim.quotaReserveVal': '低于 {pct}% 停派',
    's.lim.quotaReserveHint': 'Agent 剩余额度低于该百分比时不再向其派单（1–99，0 或留空表示不限）；网关拿不到额度时会标明未知',
    's.lim.quotaReserveBad': '请输入 0 到 99 之间的整数',
    's.lim.quotaUnknown': '剩余额度未知（网关未上报）',
    's.lim.quotaAgentOk': '{agent} {pct}%',
    's.lim.quotaAgentLow': '{agent} {pct}%（已拦）',
    's.lim.quotaAgentUnknown': '{agent} 未知',
    's.lim.timezone': '统计时区',
    's.lim.timezoneDefault': '默认（{tz}）',
    's.lim.timezoneHint': '用于计算每日允许时段和零点重置的 IANA 时区（如 Asia/Shanghai、America/New_York），留空使用主机本地时区',
    's.lim.clear': '设为不限',
    's.lim.nonNegBad': '请输入大于等于 0 的整数',
    's.lim.blockedBanner': '当前被「{reason}」拦住，暂停派发新任务',
    's.lim.blockedResume': '预计 {time} 恢复',
    's.grp.about': '方向与做法',
    's.grp.place': '位置与命令',
    's.mode': '运行模式',
    's.mode.list': '固定清单',
    's.mode.goal': '目标驱动',
    's.mode.explore': '持续探索',
    's.goalCriteria': '完成条件',
    's.constraints': '约束与边界',
    's.grant': '授权',
    's.title': '名称',
    's.titlePh': '给迭代起个名字',
    's.direction': '方向',
    's.directionPh': '想要什么结果、做到什么程度算完成',
    's.method': '做法',
    's.methodPh': '比如：按模块分批，每批结束集中查一次回归',
    's.host': '主机',
    's.root': '原仓库',
    's.branch': '目标分支',
    's.branchHint': '改目标分支不会移动已有任务的工作树，新派发的任务从新分支开始',
    's.workspace': '工作方式',
    's.ws.worktree': '每件一个 git worktree',
    's.ws.dir': '目录，一件接一件',
    's.dir': '目录',
    's.placeFixed': '主机、目录与工作方式在创建时固定，无法在这里更改',
    's.concurrencyDirHint': '目录模式固定串行执行（并发 1）',
    's.conc.n': '同时 {n} 件',
    's.conc.1Hint': '一件做完再派下一件',
    's.conc.nHint': '最多同时推进 {n} 个任务工作树',
    's.conc.custom': '自定义数量',
    's.conc.customHint': '输入 1 到 16 之间的数字',
    's.conc.bad': '请输入 1 到 16 之间的整数',
    's.rework.val': '最多 {n} 次',
    's.rework.zero': '不自动返工',
    's.rework.hint': '单件任务验收不通过时的自动返工次数上限（0 到 100）',
    's.rework.bad': '请输入 0 到 100 之间的整数',
    's.ver.allHint': '每件任务做完都交给验收者独立检查',
    's.ver.pickHint': '由主 Agent 或任务决定是否需要验收',
    's.ver.noneHint': '做完直接进入收下环节，不经独立验收',
    's.ver.unseen': '都不验收且全自动收下，改动未经第二人检查就会直接合并',
    's.acc.autoHint': '通过验收和检查后直接合入目标分支',
    's.acc.pickHint': '常规改动自动收下，标记项等你确认',
    's.acc.allHint': '每件任务完成后都等你确认再收下',
    's.plan.firstHint': '仅第一批计划等你确认，后续自动推进',
    's.plan.eachHint': '主 Agent 每次提出新计划都先等你确认',
    's.plan.autoHint': '主 Agent 排好计划后直接开始执行',
    's.idle': '用不到',
    's.instructions': '给主 Agent 的话',
    's.instructionsPh': '比如：清单做完后看一遍测试覆盖，缺的补成任务',
    's.wake': '叫醒间隔',
    's.wakeInput': '每隔几分钟叫醒（0 或留空表示不按间隔叫醒）',
    's.wakeEvery': '每 {n} 分钟',
    's.wakeNever': '只在启动和清单做完时',
    's.wakeBad': '请输入大于等于 0 的整数',
    's.model': '模型',
    's.effort': '思考强度',
    's.reviewTasks': '按件复盘',
    's.reviewTasksEvery': '每完成 {n} 件',
    's.reviewTasksInput': '每完成多少件任务唤醒主 Agent 复盘（0 或留空表示关闭）',
    's.reviewOff': '已关闭',
    's.wakeStuck': '任务卡住时唤醒',
    's.wakeStuckOnHint': '任务停下需要处理时唤醒主 Agent（不含自动恢复的等待和指定用户收下）',
    's.wakeStuckOffHint': '任务卡住时不自动唤醒主 Agent',
    's.idleReset': '空闲多久后清空上下文',
    's.idleResetInput': '主对话空闲超过多少分钟后，下次发消息前自动清空上下文（留空或 0 表示不清空）',
    's.idleResetAfter': '空闲 {n} 分钟后清空',
    's.idleResetOff': '不自动清空',
    's.idleResetBad': '请输入大于等于 0 的整数',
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
    's.checkFirst': '{first} 等 {count} 条',
    's.schedCount': '{count} 条定时',
    's.nextEffect': '改动从下一次派发或唤醒生效，不会中断正在执行的任务',
    's.managerEffect': '切换主 Agent 后，下一次唤醒会为新 Agent 开启新话题',
    's.agentUnavailable': '以下 Agent 当前不可用：{agents}',
    's.noReviewersWarn': '已开启独立验收，但尚未配置验收者',
    's.terminatedReadonly': '迭代已终止，设置仅可查看，不能再修改',
    's.readonly': '插件还不能在这里修改设置',
    's.none': '无',
  },
  en: {
    's.grp.roles': 'Who does it',
    's.grp.rules': 'Pace & rules',
    's.grp.limits': 'Running limits',
    's.lim.unlimited': 'Unlimited',
    's.lim.window': 'Allowed window',
    's.lim.windowCross': '{start}–{end} (overnight)',
    's.lim.windowRange': '{start}–{end}',
    's.lim.windowStart': 'Start',
    's.lim.windowEnd': 'End',
    's.lim.windowHint': 'Daily window for dispatching new work (supports overnight, e.g. 23:00–07:00); leave empty for unlimited',
    's.lim.windowBad': 'Enter valid HH:MM start and end times that are not identical',
    's.lim.deadline': 'Deadline',
    's.lim.deadlineHint': 'Stop dispatching new tasks and wind down after this time; leave empty for unlimited',
    's.lim.deadlineBad': 'Choose a valid deadline',
    's.lim.maxTasks': 'Max tasks',
    's.lim.maxTasksVal': '{n} tasks',
    's.lim.maxTasksHint': 'Wind down once this many tasks complete (0 or empty for unlimited)',
    's.lim.maxTasksProgress': 'Completed {done} / {limit}',
    's.lim.dailyTokens': 'Daily token limit',
    's.lim.dailyTokensVal': '{n} tokens',
    's.lim.dailyTokensHint': 'Resets at 00:00 in the configured timezone and auto-resumes next day (0 or empty for unlimited)',
    's.lim.quotaReserve': 'Quota reserve',
    's.lim.quotaReserveVal': 'Hold below {pct}%',
    's.lim.quotaReserveHint': 'Stop dispatching to an agent when remaining quota drops below this % (1–99; 0 or empty disables)',
    's.lim.quotaReserveBad': 'Enter a whole number between 0 and 99',
    's.lim.quotaUnknown': 'Remaining quota unknown (not reported by gateway)',
    's.lim.quotaAgentOk': '{agent} {pct}%',
    's.lim.quotaAgentLow': '{agent} {pct}% (held)',
    's.lim.quotaAgentUnknown': '{agent} unknown',
    's.lim.timezone': 'Timezone',
    's.lim.timezoneDefault': 'Default ({tz})',
    's.lim.timezoneHint': 'IANA timezone for daily window and midnight reset (e.g. Asia/Shanghai, America/New_York); empty uses host local time',
    's.lim.clear': 'Clear limit',
    's.lim.nonNegBad': 'Enter a whole number 0 or greater',
    's.lim.blockedBanner': 'Blocked by "{reason}"; new dispatch paused',
    's.lim.blockedResume': 'Resumes ~{time}',
    's.grp.about': 'Direction & method',
    's.grp.place': 'Where & commands',
    's.mode': 'Mode',
    's.mode.list': 'Fixed list',
    's.mode.goal': 'Goal-driven',
    's.mode.explore': 'Continuous exploration',
    's.goalCriteria': 'Completion criteria',
    's.constraints': 'Constraints',
    's.grant': 'Grant',
    's.title': 'Name',
    's.titlePh': 'Iteration name',
    's.direction': 'Direction',
    's.directionPh': 'What you want and how far is far enough',
    's.method': 'Method',
    's.methodPh': 'e.g. Batch by module; check for regressions after each batch',
    's.host': 'Host',
    's.root': 'Repository',
    's.branch': 'Target branch',
    's.branchHint': 'Changing the target branch does not move existing worktrees; new tasks branch from it',
    's.workspace': 'Workspace',
    's.ws.worktree': 'A git worktree per task',
    's.ws.dir': 'A folder, one task after another',
    's.dir': 'Folder',
    's.placeFixed': 'Host, path, and workspace mode are fixed when created and cannot be changed here',
    's.concurrencyDirHint': 'Folder mode always runs one task at a time (concurrency 1)',
    's.conc.n': '{n} at a time',
    's.conc.1Hint': 'Finish one task before starting the next',
    's.conc.nHint': 'Run up to {n} task worktrees in parallel',
    's.conc.custom': 'Custom',
    's.conc.customHint': 'Enter a number between 1 and 16',
    's.conc.bad': 'Enter a whole number between 1 and 16',
    's.rework.val': 'Up to {n}',
    's.rework.zero': 'No auto-rework',
    's.rework.hint': 'Max automatic rework attempts when review fails (0 to 100)',
    's.rework.bad': 'Enter a whole number between 0 and 100',
    's.ver.allHint': 'Every completed task is independently reviewed',
    's.ver.pickHint': 'Main agent or task decides whether review is needed',
    's.ver.noneHint': 'Skip independent review and go straight to acceptance',
    's.ver.unseen': 'With review off and automatic acceptance, changes merge without a second pair of eyes',
    's.acc.autoHint': 'Merge automatically once review and checks pass',
    's.acc.pickHint': 'Auto-accept routine work; ask on flagged items',
    's.acc.allHint': 'Wait for your approval on every completed task',
    's.plan.firstHint': 'Ask your approval on the first batch only',
    's.plan.eachHint': 'Ask your approval every time the main agent proposes a plan',
    's.plan.autoHint': 'Start executing plans without waiting for approval',
    's.idle': 'Not used',
    's.instructions': 'Main agent instructions',
    's.instructionsPh': 'e.g. When the list is done, look over test coverage and add tasks for the gaps',
    's.wake': 'Wake-up interval',
    's.wakeInput': 'Wake every N minutes (0 or empty for start and list-done only)',
    's.wakeEvery': 'every {n} min',
    's.wakeNever': 'only at start and when the list is done',
    's.wakeBad': 'Enter a whole number 0 or greater',
    's.model': 'Model',
    's.effort': 'Effort',
    's.reviewTasks': 'Task retrospective',
    's.reviewTasksEvery': 'every {n} completed tasks',
    's.reviewTasksInput': 'Wake main agent for a retrospective every N completed tasks (0 or empty to disable)',
    's.reviewOff': 'disabled',
    's.wakeStuck': 'Wake on stuck task',
    's.wakeStuckOnHint': 'Wake the main agent when a task stops and needs attention (excludes auto-recovering waits and human-only acceptance)',
    's.wakeStuckOffHint': 'Do not automatically wake the main agent when a task gets stuck',
    's.idleReset': 'Auto-clear context after idle',
    's.idleResetInput': 'Clear main chat context before the next message after N idle minutes (0 or empty to disable)',
    's.idleResetAfter': 'after {n} min idle',
    's.idleResetOff': 'never',
    's.idleResetBad': 'Enter a whole number 0 or greater',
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
    's.checkFirst': '{first} (+{count} more)',
    's.schedCount': '{count} schedules',
    's.nextEffect': 'Changes apply from the next dispatch or wake without interrupting in-flight tasks',
    's.managerEffect': 'Switching the main agent starts a new topic on the next wake',
    's.agentUnavailable': 'Unavailable right now: {agents}',
    's.noReviewersWarn': 'Independent review is enabled, but no reviewers are configured',
    's.terminatedReadonly': 'This iteration is terminated; settings are read-only',
    's.readonly': 'The plugin cannot change settings here yet',
    's.none': 'none',
  },
});

interface Manager extends Candidate {
  readonly instructions?: string;
  readonly wakeEveryMinutes?: number;
  readonly reviewEveryTasks?: number;
  readonly wakeOnStuck?: boolean;
  readonly idleResetMinutes?: number;
}

interface Config {
  readonly title?: string;
  readonly direction?: string;
  readonly method?: string;
  readonly workers?: readonly Candidate[];
  readonly reviewers?: readonly Candidate[];
  readonly manager?: Manager;
  readonly schedules?: readonly Schedule[];
  readonly concurrency?: number;
  readonly verification?: string;
  readonly acceptance?: string;
  readonly reworkLimit?: number;
  readonly planReview?: string;
  readonly stop?: string;
  readonly goalCriteria?: string;
  readonly constraints?: string;
  readonly workspace?: string;
  readonly host?: string;
  readonly root?: string;
  readonly targetBranch?: string;
  readonly commands?: {
    readonly check?: readonly string[];
  };
  readonly limits?: LimitsConfig;
}

interface Grant {
  readonly state?: string;
  readonly roots?: readonly string[];
  readonly agents?: readonly string[];
  readonly purposes?: readonly string[];
  readonly commands?: {
    readonly prepare?: readonly string[];
    readonly check?: readonly string[];
  };
}

interface Settings {
  readonly revision: number;
  readonly config: Config;
  readonly grant?: Grant;
  readonly limitsStatus?: LimitsStatus;
}

interface SettingsSaveResult extends Settings {
  readonly ok: boolean;
  readonly issues?: readonly Said[];
  readonly changed?: readonly string[];
}

function isStaleError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { rpcCode?: unknown; code?: unknown; data?: unknown };
  const data = e.data && typeof e.data === 'object' ? (e.data as { reason?: unknown; code?: unknown }) : undefined;
  return (
    data?.reason === 'stale' ||
    data?.code === 'stale_settings' ||
    data?.code === 'stale_iteration' ||
    e.rpcCode === -32004 ||
    e.code === -32004
  );
}

function firstLine(text: string | undefined, empty: string): string {
  const line = (text ?? '')
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  return line ?? empty;
}

function normLines(text: string): string[] {
  return text
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean);
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

const PRESET_CONCURRENCY = ['1', '2', '3', '4'] as const;

interface ManagerDraft {
  readonly agent: string;
  readonly model: string;
  readonly effort: string;
}

export function mount(env: TabEnv, host: HTMLElement): TabPart {
  const { ui, t, api } = env.ctx;
  const root = div('itp-settings');
  const main = div('itp-settings-list');
  root.append(main);
  host.replaceChildren(root);
  bindApi(api);
  const cachedSettings = memo.settings.get(env.iteration);
  const cachedMeta = memo.createMeta as { agents?: readonly AgentOption[] } | undefined;

  let settings: Settings | undefined = cachedSettings?.data as Settings | undefined;
  let summary: Summary | undefined = env.board()?.iteration;
  let loadedSeq = cachedSettings?.seq ?? -1;
  let agents: AgentOption[] = cachedMeta?.agents ? [...cachedMeta.agents] : [];
  let agentsLoaded = !!cachedMeta?.agents;
  let loadError = '';
  let activeSheet: SettingSheet | null = null;

  const isTerminated = (): boolean => summary?.state === 'terminated';
  const canEdit = (): boolean =>
    !!settings &&
    !isTerminated() &&
    api.has('ui.iteration.settings') &&
    (!summary?.actions || summary.actions.includes('settings'));

  const hostName = (s?: Settings): string => s?.config.host ?? summary?.host ?? 'local';

  const hostAgents = (extras: readonly string[] = []): AgentOption[] => mergeHostAgents(agents, hostName(settings), extras);

  function unavailableAgents(ids: readonly string[], s: Settings): string[] {
    if (!agentsLoaded || !ids.length) return [];
    const h = hostName(s);
    const map = new Map<string, AgentOption>();
    for (const a of agents) {
      if ((a.host || 'local') === h) map.set(a.agentId, a);
    }
    const bad: string[] = [];
    for (const id of ids) {
      if (!id) continue;
      const found = map.get(id);
      if (!found || (found.availability && found.availability !== 'available')) {
        if (!bad.includes(id)) bad.push(id);
      }
    }
    return bad;
  }

  function managerPayload(c: Config, override: Partial<Manager>): Manager | null {
    const agent = (override.agent ?? c.manager?.agent ?? '').trim();
    if (!agent) return null;
    const model = (override.model ?? c.manager?.model ?? '').trim();
    const effort = (override.effort ?? c.manager?.effort ?? '').trim();
    const instructions = (override.instructions ?? c.manager?.instructions ?? '').trim();
    const wake = override.wakeEveryMinutes ?? c.manager?.wakeEveryMinutes ?? 0;
    const reviewTasks = override.reviewEveryTasks ?? c.manager?.reviewEveryTasks ?? 0;
    const wakeOnStuck = override.wakeOnStuck ?? c.manager?.wakeOnStuck;
    const idleReset = override.idleResetMinutes ?? c.manager?.idleResetMinutes ?? 0;
    return {
      agent,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      instructions,
      wakeEveryMinutes: wake,
      ...(reviewTasks ? { reviewEveryTasks: reviewTasks } : { reviewEveryTasks: 0 }),
      ...(wakeOnStuck !== undefined ? { wakeOnStuck } : {}),
      ...(idleReset ? { idleResetMinutes: idleReset } : { idleResetMinutes: 0 }),
    };
  }

  const sheetHost: SettingSheetHost<Settings> = {
    state: () => settings,
    revisionOf: (s) => s.revision,
    async readLatest() {
      try {
        const got = await api.optional<Settings>('ui.iteration.settings.get', { iteration: env.iteration });
        if (!got) return { ok: false, error: t('s.readonly') };
        settings = got;
        loadedSeq = env.board()?.seq ?? loadedSeq;
        memo.settings.set(env.iteration, { seq: loadedSeq, data: got });
        draw();
        return { ok: true, state: got };
      } catch (err) {
        return { ok: false, error: failure(err, t).message };
      }
    },
    async save(patch, revision): Promise<SheetSaveResult<Settings>> {
      try {
        const res = await api.call<SettingsSaveResult>('ui.iteration.settings', {
          iteration: env.iteration,
          ...(revision > 0 ? { expectedRevision: revision } : {}),
          ...patch,
        });
        if (!res.ok) {
          return { ok: false, issues: res.issues ?? [] };
        }
        const next: Settings = {
          revision: res.revision,
          config: res.config,
          ...(res.grant ? { grant: res.grant } : {}),
          ...(res.limitsStatus ? { limitsStatus: res.limitsStatus } : {}),
        };
        settings = next;
        loadedSeq = env.board()?.seq ?? loadedSeq;
        memo.settings.set(env.iteration, { seq: loadedSeq, data: next });
        draw();
        env.applied(undefined);
        return { ok: true, state: next };
      } catch (err) {
        if (isStaleError(err)) return { ok: false, stale: true };
        return { ok: false, error: failure(err, t).message };
      }
    },
  };

  function limitsPayload(c: Config, override: Partial<Omit<LimitsConfig, 'window'>> & { window?: { start: string; end: string } | null }): LimitsConfig | null {
    const cur = c.limits ?? {};
    const tz = (override.timezone !== undefined ? override.timezone : cur.timezone ?? '').trim();
    const rawWin = override.window !== undefined ? override.window : cur.window ?? null;
    const win = rawWin && rawWin.start.trim() && rawWin.end.trim() ? { start: rawWin.start.trim(), end: rawWin.end.trim() } : undefined;
    const deadline = override.deadline !== undefined ? override.deadline : cur.deadline ?? 0;
    const maxTasks = override.maxTasks !== undefined ? override.maxTasks : cur.maxTasks ?? 0;
    const dailyTokenLimit = override.dailyTokenLimit !== undefined ? override.dailyTokenLimit : cur.dailyTokenLimit ?? 0;
    const quotaReservePct = override.quotaReservePct !== undefined ? override.quotaReservePct : cur.quotaReservePct ?? 0;
    const out: LimitsConfig = {
      ...(tz ? { timezone: tz } : {}),
      ...(win ? { window: win } : {}),
      ...(deadline > 0 ? { deadline } : {}),
      ...(maxTasks > 0 ? { maxTasks } : {}),
      ...(dailyTokenLimit > 0 ? { dailyTokenLimit } : {}),
      ...(quotaReservePct > 0 ? { quotaReservePct } : {}),
    };
    return Object.keys(out).length ? out : null;
  }

  function toLocalInputValue(ms?: number): string {
    if (!ms || ms <= 0) return '';
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function formatDeadline(ms?: number): string {
    if (!ms || ms <= 0) return t('s.lim.unlimited');
    return new Intl.DateTimeFormat(env.ctx.locale, {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(ms));
  }

  function limitsWindowItem(): SettingItem<Settings, { readonly start: string; readonly end: string }> {
    return {
      id: 'limitsWindow',
      label: t('s.lim.window'),
      read: (s) => ({ start: s.config.limits?.window?.start ?? '', end: s.config.limits?.window?.end ?? '' }),
      same: (a, b) => a.start.trim() === b.start.trim() && a.end.trim() === b.end.trim(),
      whole: (s) => {
        const w = s.config.limits?.window;
        if (!w) return t('s.lim.unlimited');
        return w.start > w.end ? t('s.lim.windowCross', { start: w.start, end: w.end }) : t('s.lim.windowRange', { start: w.start, end: w.end });
      },
      fields: ({ draft, busy, update }) => ui.html`
        <div class="itp-lim-row">
          ${ui.renderFieldRow({
            label: t('s.lim.windowStart'),
            control: ui.html`<input type="time" class="fh-input" name="limitWindowStart" ?disabled=${busy} .value=${draft.start} @input=${(ev: Event) => update({ ...draft, start: (ev.target as HTMLInputElement).value })}>`,
          })}
          ${ui.renderFieldRow({
            label: t('s.lim.windowEnd'),
            control: ui.html`<input type="time" class="fh-input" name="limitWindowEnd" ?disabled=${busy} .value=${draft.end} @input=${(ev: Event) => update({ ...draft, end: (ev.target as HTMLInputElement).value })}>`,
          })}
        </div>
        ${draft.start || draft.end
          ? ui.html`<div class="itp-acts"><button type="button" class="fh-btn fh-btn--secondary" ?disabled=${busy} @click=${() => update({ start: '', end: '' })}>${t('s.lim.clear')}</button></div>`
          : ui.nothing}
      `,
      foot: () => t('s.lim.windowHint'),
      validate: (draft) => {
        const s = draft.start.trim();
        const e = draft.end.trim();
        if (!s && !e) return undefined;
        const re = /^([01]\d|2[0-3]):[0-5]\d$/;
        if (!re.test(s) || !re.test(e) || s === e) return t('s.lim.windowBad');
        return undefined;
      },
      patch: (draft, s) => ({
        limits: limitsPayload(s.config, { window: draft.start.trim() && draft.end.trim() ? { start: draft.start.trim(), end: draft.end.trim() } : null }),
      }),
    };
  }

  function limitsDeadlineItem(): SettingItem<Settings, string> {
    return {
      id: 'limitsDeadline',
      label: t('s.lim.deadline'),
      read: (s) => toLocalInputValue(s.config.limits?.deadline),
      same: (a, b) => a.trim() === b.trim(),
      whole: (s) => formatDeadline(s.config.limits?.deadline),
      fields: ({ draft, busy, update }) => ui.html`
        <input type="datetime-local" class="fh-input" name="limitDeadline" ?disabled=${busy} .value=${draft} @input=${(ev: Event) => update((ev.target as HTMLInputElement).value)}>
        ${draft ? ui.html`<div class="itp-acts"><button type="button" class="fh-btn fh-btn--secondary" ?disabled=${busy} @click=${() => update('')}>${t('s.lim.clear')}</button></div>` : ui.nothing}
      `,
      foot: () => t('s.lim.deadlineHint'),
      validate: (draft) => {
        const v = draft.trim();
        if (!v) return undefined;
        const ms = Date.parse(v);
        return Number.isFinite(ms) && ms > 0 ? undefined : t('s.lim.deadlineBad');
      },
      patch: (draft, s) => {
        const v = draft.trim();
        return { limits: limitsPayload(s.config, { deadline: v ? Date.parse(v) : 0 }) };
      },
    };
  }

  function limitsIntItem(opts: {
    id: string;
    field: 'maxTasks' | 'dailyTokenLimit' | 'quotaReservePct';
    label: string;
    hint: string;
    max?: number;
    badMsg: string;
    format: (n: number) => string;
  }): SettingItem<Settings, string> {
    return {
      id: opts.id,
      label: opts.label,
      read: (s) => {
        const v = s.config.limits?.[opts.field];
        return v && v > 0 ? String(v) : '';
      },
      same: (a, b) => (Number(a.trim() || '0') || 0) === (Number(b.trim() || '0') || 0),
      whole: (s) => {
        const v = s.config.limits?.[opts.field];
        return v && v > 0 ? opts.format(v) : t('s.lim.unlimited');
      },
      fields: ({ draft, busy, update }) => ui.html`
        <input type="number" class="fh-input itp-num" name=${opts.id} min="0" max=${opts.max ?? ui.nothing} step="1" ?disabled=${busy} .value=${draft} @input=${(ev: Event) => update((ev.target as HTMLInputElement).value)}>
      `,
      foot: () => opts.hint,
      validate: (draft) => {
        const trimmed = draft.trim();
        if (!trimmed) return undefined;
        const n = Number(trimmed);
        if (!Number.isInteger(n) || n < 0 || (opts.max !== undefined && n > opts.max)) return opts.badMsg;
        return undefined;
      },
      patch: (draft, s) => {
        const n = draft.trim() ? Math.trunc(Number(draft.trim())) : 0;
        return { limits: limitsPayload(s.config, { [opts.field]: n }) };
      },
    };
  }

  function limitsTimezoneItem(): SettingItem<Settings, string> {
    return {
      id: 'limitsTimezone',
      label: t('s.lim.timezone'),
      read: (s) => s.config.limits?.timezone ?? '',
      same: (a, b) => a.trim() === b.trim(),
      whole: (s) => s.config.limits?.timezone || t('s.lim.timezoneDefault', { tz: s.limitsStatus?.timezone || 'Local' }),
      fields: ({ draft, busy, update }) => ui.html`
        <input type="text" class="fh-input" name="limitTimezone" list="itp-tz-presets" placeholder="Asia/Shanghai" ?disabled=${busy} .value=${draft} @input=${(ev: Event) => update((ev.target as HTMLInputElement).value)}>
        <datalist id="itp-tz-presets">
          <option value="Asia/Shanghai"></option>
          <option value="UTC"></option>
          <option value="America/New_York"></option>
          <option value="America/Los_Angeles"></option>
          <option value="Europe/London"></option>
          <option value="Asia/Tokyo"></option>
        </datalist>
      `,
      foot: () => t('s.lim.timezoneHint'),
      patch: (draft, s) => ({ limits: limitsPayload(s.config, { timezone: draft.trim() }) }),
    };
  }

  function openItem<TDraft>(item: SettingItem<Settings, TDraft>): void {
    if (!canEdit() || activeSheet) return;
    activeSheet = openSettingSheet(item, sheetHost, {
      ui,
      t,
      onClosed: () => {
        activeSheet = null;
      },
    });
  }

  // ── Item definitions ──

  function managerItem(): SettingItem<Settings, ManagerDraft> {
    return {
      id: 'manager',
      label: t('o.manager'),
      read: (s) => ({
        agent: s.config.manager?.agent ?? '',
        model: s.config.manager?.model ?? '',
        effort: s.config.manager?.effort ?? '',
      }),
      same: (a, b) => a.agent.trim() === b.agent.trim() && a.model.trim() === b.model.trim() && a.effort.trim() === b.effort.trim(),
      whole: (s) => (s.config.manager ? formatCandidates([s.config.manager], t('o.noManager')) : t('o.noManager')),
      fields: ({ draft, busy, update }) => {
        const avail = hostAgents(draft.agent ? [draft.agent] : []);
        const options = [
          { value: '', label: t('o.noManager') },
          ...avail.map((a) => ({
            value: a.agentId,
            label: a.availability && a.availability !== 'available' ? `${a.agentId} (${a.availability})` : a.agentId,
          })),
        ];
        return ui.html`
          ${ui.renderFieldRow({
            label: t('o.manager'),
            control: ui.renderSelect({
              value: draft.agent,
              disabled: busy,
              options,
              onChange: (v) => update({ agent: v, model: v ? draft.model : '', effort: v ? draft.effort : '' }),
            }),
          })}
          ${draft.agent
            ? ui.html`<div class="itp-mgr-opts">
                ${ui.renderFieldRow({
                  label: t('s.model'),
                  control: ui.html`<input type="text" class="fh-input" name="managerModel" ?disabled=${busy} .value=${draft.model} placeholder=${t('fp.modelPh')} @input=${(ev: Event) => update({ ...draft, model: (ev.target as HTMLInputElement).value })}>`,
                })}
                ${ui.renderFieldRow({
                  label: t('s.effort'),
                  control: ui.html`<input type="text" class="fh-input" name="managerEffort" ?disabled=${busy} .value=${draft.effort} placeholder=${t('fp.effortPh')} @input=${(ev: Event) => update({ ...draft, effort: (ev.target as HTMLInputElement).value })}>`,
                })}
              </div>`
            : ui.nothing}
        `;
      },
      foot: () => t('s.managerEffect'),
      patch: (draft, s) => ({ manager: managerPayload(s.config, { agent: draft.agent, model: draft.model, effort: draft.effort }) }),
    };
  }

  function managerInstructionsItem(): SettingItem<Settings, string> {
    return {
      id: 'managerInstructions',
      label: t('s.instructions'),
      read: (s) => s.config.manager?.instructions ?? '',
      same: (a, b) => a.trim() === b.trim(),
      whole: (s) => s.config.manager?.instructions?.trim() || t('s.none'),
      fields: ({ draft, busy, update }) =>
        ui.html`<textarea class="fh-input itp-text" name="managerInstructions" rows="5" ?disabled=${busy} placeholder=${t('s.instructionsPh')} .value=${draft} @input=${(ev: Event) => update((ev.target as HTMLTextAreaElement).value)}></textarea>`,
      foot: () => t('s.nextEffect'),
      patch: (draft, s) => ({ manager: managerPayload(s.config, { instructions: draft }) }),
    };
  }

  function managerWakeItem(): SettingItem<Settings, string> {
    return {
      id: 'managerWake',
      label: t('s.wake'),
      read: (s) => (s.config.manager?.wakeEveryMinutes ? String(s.config.manager.wakeEveryMinutes) : ''),
      same: (a, b) => (Number(a.trim() || '0') || 0) === (Number(b.trim() || '0') || 0),
      whole: (s) => (s.config.manager?.wakeEveryMinutes ? t('s.wakeEvery', { n: s.config.manager.wakeEveryMinutes }) : t('s.wakeNever')),
      fields: ({ draft, busy, update }) =>
        ui.html`<input type="number" class="fh-input itp-num" name="managerWake" min="0" step="1" ?disabled=${busy} .value=${draft} @input=${(ev: Event) => update((ev.target as HTMLInputElement).value)}>`,
      foot: () => t('s.wakeInput'),
      validate: (draft) => {
        const trimmed = draft.trim();
        if (!trimmed) return undefined;
        const n = Number(trimmed);
        return Number.isInteger(n) && n >= 0 ? undefined : t('s.wakeBad');
      },
      patch: (draft, s) => {
        const n = draft.trim() ? Math.trunc(Number(draft.trim())) : 0;
        return { manager: managerPayload(s.config, { wakeEveryMinutes: n }) };
      },
    };
  }

  function managerReviewTasksItem(): SettingItem<Settings, string> {
    return {
      id: 'managerReviewTasks',
      label: t('s.reviewTasks'),
      read: (s) => (s.config.manager?.reviewEveryTasks ? String(s.config.manager.reviewEveryTasks) : ''),
      same: (a, b) => (Number(a.trim() || '0') || 0) === (Number(b.trim() || '0') || 0),
      whole: (s) => (s.config.manager?.reviewEveryTasks ? t('s.reviewTasksEvery', { n: s.config.manager.reviewEveryTasks }) : t('s.reviewOff')),
      fields: ({ draft, busy, update }) =>
        ui.html`<input type="number" class="fh-input itp-num" name="managerReviewTasks" min="0" step="1" ?disabled=${busy} .value=${draft} @input=${(ev: Event) => update((ev.target as HTMLInputElement).value)}>`,
      foot: () => t('s.reviewTasksInput'),
      validate: (draft) => {
        const trimmed = draft.trim();
        if (!trimmed) return undefined;
        const n = Number(trimmed);
        return Number.isInteger(n) && n >= 0 ? undefined : t('s.wakeBad');
      },
      patch: (draft, s) => {
        const n = draft.trim() ? Math.trunc(Number(draft.trim())) : 0;
        return { manager: managerPayload(s.config, { reviewEveryTasks: n }) };
      },
    };
  }

  function managerWakeStuckItem(): SettingItem<Settings, string> {
    return {
      id: 'managerWakeStuck',
      label: t('s.wakeStuck'),
      read: (s) => (s.config.manager?.wakeOnStuck === false ? 'off' : 'on'),
      same: (a, b) => a === b,
      whole: (s) => (s.config.manager?.wakeOnStuck === false ? t('s.off') : t('s.on')),
      choices: () => [
        { id: 'on', label: t('s.on'), hint: t('s.wakeStuckOnHint'), apply: () => 'on' },
        { id: 'off', label: t('s.off'), hint: t('s.wakeStuckOffHint'), apply: () => 'off' },
      ],
      chosen: (draft) => draft,
      foot: () => t('s.nextEffect'),
      patch: (draft, s) => ({ manager: managerPayload(s.config, { wakeOnStuck: draft !== 'off' }) }),
    };
  }

  function managerIdleResetItem(): SettingItem<Settings, string> {
    const norm = (v: string): string => {
      const trimmed = v.trim();
      if (!trimmed) return '0';
      return /^\d+$/.test(trimmed) ? String(Number(trimmed)) : `raw:${trimmed}`;
    };
    return {
      id: 'managerIdleReset',
      label: t('s.idleReset'),
      read: (s) => (s.config.manager?.idleResetMinutes ? String(s.config.manager.idleResetMinutes) : ''),
      same: (a, b) => norm(a) === norm(b),
      whole: (s) => (s.config.manager?.idleResetMinutes ? t('s.idleResetAfter', { n: s.config.manager.idleResetMinutes }) : t('s.idleResetOff')),
      fields: ({ draft, busy, update }) =>
        ui.html`<input type="text" inputmode="numeric" class="fh-input itp-num" name="managerIdleReset" ?disabled=${busy} .value=${draft} @input=${(ev: Event) => update((ev.target as HTMLInputElement).value)}>`,
      foot: () => t('s.idleResetInput'),
      validate: (draft) => {
        const trimmed = draft.trim();
        if (!trimmed) return undefined;
        if (!/^\d+$/.test(trimmed)) return t('s.idleResetBad');
        const n = Number(trimmed);
        return Number.isSafeInteger(n) && n >= 0 ? undefined : t('s.idleResetBad');
      },
      patch: (draft, s) => {
        const n = draft.trim() ? Math.trunc(Number(draft.trim())) : 0;
        return { manager: managerPayload(s.config, { idleResetMinutes: n }) };
      },
    };
  }

  function candidatesItem(key: 'workers' | 'reviewers'): SettingItem<Settings, Candidate[]> {
    return {
      id: key,
      label: t(`o.${key}`),
      read: (s) =>
        (s.config[key] ?? []).map((x) => ({
          agent: x.agent,
          ...(x.model ? { model: x.model } : {}),
          ...(x.effort ? { effort: x.effort } : {}),
          ...(x.followUpPrefix ? { followUpPrefix: x.followUpPrefix } : {}),
        })),
      same: (a, b) => sameJson(a.map(cleanCandidate), b.map(cleanCandidate)),
      whole: (s) => formatCandidates(s.config[key], t('s.none')),
      fields: ({ draft, busy, update }) =>
        renderCandidateEditor(
          ui,
          t,
          draft,
          hostAgents(draft.map((x) => x.agent)),
          (next) => update(next),
          { disabled: busy, fieldName: key },
        ),
      foot: () => t('s.nextEffect'),
      patch: (draft) => ({ [key]: draft.map(cleanCandidate) }),
    };
  }

  function concurrencyItem(): SettingItem<Settings, string> {
    return {
      id: 'concurrency',
      label: t('o.concurrency'),
      read: (s) => String(s.config.concurrency ?? summary?.concurrency ?? 1),
      same: (a, b) => a.trim() === b.trim(),
      whole: (s) => t('s.conc.n', { n: s.config.concurrency ?? 1 }),
      choices: () => [
        ...PRESET_CONCURRENCY.map((n) => ({
          id: n,
          label: t('s.conc.n', { n }),
          hint: n === '1' ? t('s.conc.1Hint') : t('s.conc.nHint', { n }),
          apply: () => n,
        })),
        {
          id: 'custom',
          label: t('s.conc.custom'),
          hint: t('s.conc.customHint'),
          apply: (cur: string) => cur,
          fields: ({ draft, busy, update }) =>
            ui.html`<input type="number" class="fh-input itp-num" name="concurrency" min="1" max="16" step="1" ?disabled=${busy} .value=${draft} @input=${(ev: Event) => update((ev.target as HTMLInputElement).value)}>`,
        },
      ],
      chosen: (draft) => ((PRESET_CONCURRENCY as readonly string[]).includes(draft.trim()) ? draft.trim() : 'custom'),
      validate: (draft) => {
        const n = Number(draft.trim());
        return Number.isInteger(n) && n >= 1 && n <= 16 ? undefined : t('s.conc.bad');
      },
      foot: () => t('s.nextEffect'),
      patch: (draft) => ({ concurrency: Math.trunc(Number(draft.trim())) }),
    };
  }

  function radioOptionItem(
    key: Exclude<OptionKey, 'workspace'>,
    hintMap: Readonly<Record<string, string>>,
    warnValue?: string,
  ): SettingItem<Settings, string> {
    return {
      id: key,
      label: t(`o.${key}`),
      read: (s) => (s.config[key] as string | undefined) ?? '',
      same: (a, b) => a === b,
      whole: (s) => {
        const v = (s.config[key] as string | undefined) ?? '';
        return v ? t(`o.${key}.${v}`) : '—';
      },
      choices: () =>
        OPTIONS[key].map((opt) => ({
          id: opt,
          label: t(`o.${key}.${opt}`),
          hint: hintMap[opt] ? t(hintMap[opt]!) : undefined,
          ...(warnValue === opt ? { warn: true as const } : {}),
          apply: () => opt,
        })),
      chosen: (draft) => draft,
      patch: (draft) => ({ [key]: draft }),
    };
  }

  function reworkLimitItem(): SettingItem<Settings, string> {
    return {
      id: 'reworkLimit',
      label: t('o.reworkLimit'),
      read: (s) => String(s.config.reworkLimit ?? summary?.reworkLimit ?? 3),
      same: (a, b) => a.trim() === b.trim(),
      whole: (s) => {
        const n = s.config.reworkLimit ?? 3;
        return n === 0 ? t('s.rework.zero') : t('s.rework.val', { n });
      },
      fields: ({ draft, busy, update }) =>
        ui.html`<input type="number" class="fh-input itp-num" name="reworkLimit" min="0" max="100" step="1" ?disabled=${busy} .value=${draft} @input=${(ev: Event) => update((ev.target as HTMLInputElement).value)}>`,
      foot: () => t('s.rework.hint'),
      validate: (draft) => {
        const trimmed = draft.trim();
        if (!trimmed) return t('s.rework.bad');
        const n = Number(trimmed);
        return Number.isInteger(n) && n >= 0 && n <= 100 ? undefined : t('s.rework.bad');
      },
      patch: (draft) => ({ reworkLimit: Math.trunc(Number(draft.trim())) }),
    };
  }

  function schedulesItem(): SettingItem<Settings, Schedule[]> {
    const clean = (list: readonly Schedule[]) =>
      list.map((x) => ({ cron: x.cron.trim(), text: x.text.trim() })).filter((x) => x.cron || x.text);
    return {
      id: 'schedules',
      label: t('o.schedules'),
      read: (s) => (s.config.schedules ?? []).map((x) => ({ cron: x.cron, text: x.text })),
      same: (a, b) => sameJson(clean(a), clean(b)),
      whole: (s) => (s.config.schedules?.length ? s.config.schedules.map((x) => `${x.cron} ${x.text}`).join('\n') : t('s.none')),
      fields: ({ draft, busy, update }) => renderScheduleRows(ui, t, draft, (next) => update(next), busy),
      patch: (draft) => ({ schedules: clean(draft) }),
    };
  }

  function textItem(key: 'title' | 'direction' | 'method' | 'targetBranch', opts: { readonly multiline?: boolean; readonly placeholder: string; readonly foot?: string }): SettingItem<Settings, string> {
    const labelKey = key === 'targetBranch' ? 's.branch' : `s.${key}`;
    return {
      id: key,
      label: t(labelKey),
      read: (s) => (s.config[key] ?? (key === 'title' ? summary?.title : key === 'targetBranch' ? summary?.targetBranch : '') ?? ''),
      same: (a, b) => a.trim() === b.trim(),
      whole: (s) => (s.config[key] ?? '').trim() || t('s.none'),
      fields: ({ draft, busy, update }) =>
        opts.multiline
          ? ui.html`<textarea class="fh-input itp-text" name=${key} rows="5" ?disabled=${busy} placeholder=${opts.placeholder} .value=${draft} @input=${(ev: Event) => update((ev.target as HTMLTextAreaElement).value)}></textarea>`
          : ui.html`<input type="text" class="fh-input" name=${key} ?disabled=${busy} placeholder=${opts.placeholder} .value=${draft} @input=${(ev: Event) => update((ev.target as HTMLInputElement).value)}>`,
      ...(opts.foot ? { foot: () => opts.foot! } : {}),
      patch: (draft) => ({ [key]: draft.trim() }),
    };
  }

  function checkCommandsItem(): SettingItem<Settings, string> {
    return {
      id: 'checkCommands',
      label: t('s.checkCommands'),
      read: (s) => (s.config.commands?.check ?? []).join('\n'),
      same: (a, b) => sameJson(normLines(a), normLines(b)),
      whole: (s) => (s.config.commands?.check ?? []).join('\n') || t('s.none'),
      fields: ({ draft, busy, update }) =>
        ui.html`<textarea class="fh-input itp-text itp-code" name="checkCommands" rows="4" spellcheck="false" ?disabled=${busy} placeholder=${t('s.checkCommandsPh')} .value=${draft} @input=${(ev: Event) => update((ev.target as HTMLTextAreaElement).value)}></textarea>`,
      foot: () => t('s.checkCommandsPh'),
      patch: (draft) => ({ commands: { check: normLines(draft) } }),
    };
  }

  // ── Row builders ──

  function row(opts: {
    readonly id: string;
    readonly label: string;
    readonly value: string;
    readonly own?: boolean;
    readonly idle?: boolean;
    readonly code?: boolean;
    readonly note?: UiGroupedListItem['note'];
    readonly onOpen?: () => void;
  }): UiGroupedListItem {
    const editable = canEdit() && !!opts.onOpen && !opts.idle;
    const cls = `itp-set-row${opts.idle ? ' is-idle' : opts.own ? ' is-own' : ''}${opts.code ? ' is-code' : ''}`;
    return {
      id: opts.id,
      label: opts.label,
      value: opts.value,
      ...(opts.note ? { note: opts.note } : {}),
      className: cls,
      ...(editable
        ? {
            chevron: true,
            dialog: true,
            onClick: opts.onOpen,
          }
        : {}),
    };
  }

  function grantGroup(g: Grant | undefined): unknown {
    if (!g) return ui.nothing;
    const items: UiGroupedListItem[] = [];
    if (g.state) items.push(row({ id: 'grant-state', label: t('s.state'), value: t(`s.gs.${g.state}`) }));
    if (g.roots?.length) items.push(row({ id: 'grant-roots', label: t('s.roots'), value: g.roots.join(', '), code: true }));
    if (g.agents?.length) items.push(row({ id: 'grant-agents', label: t('s.agents'), value: g.agents.join(', ') }));
    if (g.purposes?.length) items.push(row({ id: 'grant-purposes', label: t('s.purposes'), value: g.purposes.map((p) => word(t, 'role', p)).join(', ') }));
    const cmds = [...(g.commands?.prepare ?? []), ...(g.commands?.check ?? [])];
    if (cmds.length) {
      const summaryCmd = cmds.length > 1 ? t('s.checkFirst', { first: cmds[0]!, count: cmds.length }) : cmds[0]!;
      items.push(row({ id: 'grant-cmds', label: t('s.commands'), value: summaryCmd, code: true }));
    }
    if (!items.length) return ui.nothing;
    return ui.renderGroupedList({ header: t('s.grant'), items });
  }

  function draw(): void {
    const cur = settings;
    const c = cur?.config;
    const s = summary;
    const workspace = c?.workspace ?? s?.workspace ?? 'worktree';
    const isDir = workspace === 'dir';
    const verification = c?.verification ?? s?.verification ?? 'all';
    const acceptance = c?.acceptance ?? s?.acceptance ?? 'auto';
    const planReview = c?.planReview ?? 'first';
    const concurrency = c?.concurrency ?? s?.concurrency ?? 1;
    const reworkLimit = c?.reworkLimit ?? s?.reworkLimit ?? 3;

    const badWorkers = cur ? unavailableAgents((c?.workers ?? []).map((w) => w.agent), cur) : [];
    const badReviewers = cur && verification !== 'none' ? unavailableAgents((c?.reviewers ?? []).map((r) => r.agent), cur) : [];
    const badManager = cur && c?.manager?.agent ? unavailableAgents([c.manager.agent], cur) : [];

    const hasMgr = !!c?.manager?.agent;
    const revIdle = verification === 'none';
    const scheds = c?.schedules ?? [];
    const schedText = !scheds.length
      ? t('s.none')
      : scheds.length === 1
        ? `${scheds[0]!.cron} · ${scheds[0]!.text}`
        : t('s.schedCount', { count: scheds.length });
    const checks = c?.commands?.check ?? [];
    const checksText = !checks.length
      ? t('s.none')
      : checks.length === 1
        ? checks[0]!
        : t('s.checkFirst', { first: checks[0]!, count: checks.length });

    const rolesGroup = c
      ? ui.renderGroupedList({
          header: t('s.grp.roles'),
          items: [
            row({
              id: 'manager',
              label: t('o.manager'),
              value: c.manager ? formatCandidates([c.manager], t('o.noManager')) : t('o.noManager'),
              own: hasMgr,
              note: badManager.length ? { tone: 'err', text: t('s.agentUnavailable', { agents: badManager.join(', ') }) } : undefined,
              onOpen: () => openItem(managerItem()),
            }),
            row({
              id: 'managerInstructions',
              label: t('s.instructions'),
              value: hasMgr ? firstLine(c.manager?.instructions, t('s.none')) : t('s.idle'),
              own: hasMgr && !!c.manager?.instructions?.trim(),
              idle: !hasMgr,
              onOpen: () => openItem(managerInstructionsItem()),
            }),
            row({
              id: 'managerWake',
              label: t('s.wake'),
              value: hasMgr
                ? c.manager?.wakeEveryMinutes
                  ? t('s.wakeEvery', { n: c.manager.wakeEveryMinutes })
                  : t('s.wakeNever')
                : t('s.idle'),
              own: hasMgr && !!c.manager?.wakeEveryMinutes,
              idle: !hasMgr,
              onOpen: () => openItem(managerWakeItem()),
            }),
            ...(hasMgr
              ? [
                  row({
                    id: 'managerReviewTasks',
                    label: t('s.reviewTasks'),
                    value: c.manager?.reviewEveryTasks
                      ? t('s.reviewTasksEvery', { n: c.manager.reviewEveryTasks })
                      : t('s.reviewOff'),
                    own: !!c.manager?.reviewEveryTasks,
                    onOpen: () => openItem(managerReviewTasksItem()),
                  }),
                  row({
                    id: 'managerWakeStuck',
                    label: t('s.wakeStuck'),
                    value: c.manager?.wakeOnStuck === false ? t('s.off') : t('s.on'),
                    own: c.manager?.wakeOnStuck === false,
                    onOpen: () => openItem(managerWakeStuckItem()),
                  }),
                  row({
                    id: 'managerIdleReset',
                    label: t('s.idleReset'),
                    value: c.manager?.idleResetMinutes
                      ? t('s.idleResetAfter', { n: c.manager.idleResetMinutes })
                      : t('s.idleResetOff'),
                    own: !!c.manager?.idleResetMinutes,
                    onOpen: () => openItem(managerIdleResetItem()),
                  }),
                ]
              : []),
            row({
              id: 'workers',
              label: t('o.workers'),
              value: formatCandidates(c.workers, t('s.none')),
              own: !!(c.workers?.length),
              note: badWorkers.length ? { tone: 'err', text: t('s.agentUnavailable', { agents: badWorkers.join(', ') }) } : undefined,
              onOpen: () => openItem(candidatesItem('workers')),
            }),
            row({
              id: 'reviewers',
              label: t('o.reviewers'),
              value: revIdle ? t('s.idle') : formatCandidates(c.reviewers, t('s.none')),
              own: !revIdle && !!(c.reviewers?.length),
              idle: revIdle,
              note: badReviewers.length
                ? { tone: 'err', text: t('s.agentUnavailable', { agents: badReviewers.join(', ') }) }
                : !revIdle && !c.reviewers?.length
                  ? { tone: 'warn', text: t('s.noReviewersWarn') }
                  : undefined,
              onOpen: () => openItem(candidatesItem('reviewers')),
            }),
          ],
        })
      : ui.nothing;

    const rulesGroup = ui.renderGroupedList({
      header: t('s.grp.rules'),
      items: [
        row({
          id: 'concurrency',
          label: t('o.concurrency'),
          value: t('s.conc.n', { n: concurrency }),
          own: concurrency !== 1,
          note: isDir ? { tone: 'info', text: t('s.concurrencyDirHint') } : undefined,
          ...(isDir ? {} : { onOpen: () => openItem(concurrencyItem()) }),
        }),
        row({
          id: 'verification',
          label: t('o.verification'),
          value: t(`o.verification.${verification}`),
          own: verification !== 'all',
          note: verification === 'none' && acceptance === 'auto' ? { tone: 'warn', text: t('s.ver.unseen') } : undefined,
          onOpen: () =>
            openItem(
              radioOptionItem(
                'verification',
                { all: 's.ver.allHint', pick: 's.ver.pickHint', none: 's.ver.noneHint' },
                'none',
              ),
            ),
        }),
        row({
          id: 'acceptance',
          label: t('o.acceptance'),
          value: t(`o.acceptance.${acceptance}`),
          own: acceptance !== 'auto',
          onOpen: () =>
            openItem(
              radioOptionItem('acceptance', {
                auto: 's.acc.autoHint',
                pick: 's.acc.pickHint',
                all: 's.acc.allHint',
              }),
            ),
        }),
        ...(c
          ? [
              row({
                id: 'reworkLimit',
                label: t('o.reworkLimit'),
                value: reworkLimit === 0 ? t('s.rework.zero') : t('s.rework.val', { n: reworkLimit }),
                own: reworkLimit !== 3,
                onOpen: () => openItem(reworkLimitItem()),
              }),
              row({
                id: 'planReview',
                label: t('o.planReview'),
                value: t(`o.planReview.${planReview}`),
                own: planReview !== 'first',
                onOpen: () =>
                  openItem(
                    radioOptionItem('planReview', {
                      first: 's.plan.firstHint',
                      each: 's.plan.eachHint',
                      auto: 's.plan.autoHint',
                    }),
                  ),
              }),
              row({
                id: 'schedules',
                label: t('o.schedules'),
                value: schedText,
                own: scheds.length > 0,
                onOpen: () => openItem(schedulesItem()),
              }),
            ]
          : []),
      ],
    });

    const limCfg = c?.limits;
    const limSt = settings?.limitsStatus ?? s?.limits;
    const winVal = limCfg?.window
      ? limCfg.window.start > limCfg.window.end
        ? t('s.lim.windowCross', { start: limCfg.window.start, end: limCfg.window.end })
        : t('s.lim.windowRange', { start: limCfg.window.start, end: limCfg.window.end })
      : t('s.lim.unlimited');
    const todayUsageNote = (() => {
      if (!limSt || (limSt.todayTurns === 0 && !limCfg?.dailyTokenLimit)) return undefined;
      const usedText = limSt.unknownTurns && limSt.todayTokens === 0
        ? t('limit.todayUnknownOnly', { unknown: limSt.unknownTurns })
        : limSt.unknownTurns
          ? t('limit.todayUsedUnknown', { used: limSt.todayTokens.toLocaleString(env.ctx.locale), unknown: limSt.unknownTurns })
          : t('limit.todayUsed', { used: limSt.todayTokens.toLocaleString(env.ctx.locale) });
      return { tone: limSt.blockedBy === 'daily_tokens' ? ('warn' as const) : ('info' as const), text: usedText };
    })();
    const quotaNote = (() => {
      if (!limCfg?.quotaReservePct) return undefined;
      const agentsInfo = limSt?.quotaAgents ?? [];
      if (!agentsInfo.length || limSt?.quotaStatus === 'unknown') {
        const parts = agentsInfo.map((a) =>
          a.status === 'unknown'
            ? t('s.lim.quotaAgentUnknown', { agent: a.agent })
            : a.status === 'below_reserve'
              ? t('s.lim.quotaAgentLow', { agent: a.agent, pct: a.remainingPct ?? 0 })
              : t('s.lim.quotaAgentOk', { agent: a.agent, pct: a.remainingPct ?? 0 }),
        );
        return { tone: 'info' as const, text: parts.length ? parts.join(' · ') : t('s.lim.quotaUnknown') };
      }
      const parts = agentsInfo.map((a) =>
        a.status === 'unknown'
          ? t('s.lim.quotaAgentUnknown', { agent: a.agent })
          : a.status === 'below_reserve'
            ? t('s.lim.quotaAgentLow', { agent: a.agent, pct: a.remainingPct ?? 0 })
            : t('s.lim.quotaAgentOk', { agent: a.agent, pct: a.remainingPct ?? 0 }),
      );
      return { tone: limSt?.quotaStatus === 'below_reserve' ? ('warn' as const) : ('info' as const), text: parts.join(' · ') };
    })();
    const limBanner = limSt?.blockedBy
      ? ui.renderNotice({
          tone: 'warn',
          message:
            t('s.lim.blockedBanner', { reason: t(`limit.blockedBy.${limSt.blockedBy}`) }) +
            (limSt.resumeAt ? ` · ${t('s.lim.blockedResume', { time: clock(limSt.resumeAt, env.ctx.locale) })}` : ''),
        })
      : ui.nothing;
    const limitsGroup = c
      ? ui.renderGroupedList({
          header: t('s.grp.limits'),
          items: [
            row({
              id: 'limitsWindow',
              label: t('s.lim.window'),
              value: winVal,
              own: !!limCfg?.window,
              note: limSt?.blockedBy === 'window' && limSt.resumeAt ? { tone: 'warn', text: t('s.lim.blockedResume', { time: clock(limSt.resumeAt, env.ctx.locale) }) } : undefined,
              onOpen: () => openItem(limitsWindowItem()),
            }),
            row({
              id: 'limitsDeadline',
              label: t('s.lim.deadline'),
              value: formatDeadline(limCfg?.deadline),
              own: !!(limCfg?.deadline && limCfg.deadline > 0),
              note: limSt?.blockedBy === 'deadline' ? { tone: 'warn', text: t('limit.blockedBy.deadline') } : undefined,
              onOpen: () => openItem(limitsDeadlineItem()),
            }),
            row({
              id: 'limitsMaxTasks',
              label: t('s.lim.maxTasks'),
              value: limCfg?.maxTasks ? t('s.lim.maxTasksVal', { n: limCfg.maxTasks }) : t('s.lim.unlimited'),
              own: !!(limCfg?.maxTasks && limCfg.maxTasks > 0),
              note: limCfg?.maxTasks
                ? {
                    tone: limSt?.blockedBy === 'max_tasks' ? 'warn' : 'info',
                    text: t('s.lim.maxTasksProgress', { done: limSt?.tasksDone ?? s?.counts.done ?? 0, limit: limCfg.maxTasks }),
                  }
                : undefined,
              onOpen: () =>
                openItem(
                  limitsIntItem({
                    id: 'limitsMaxTasks',
                    field: 'maxTasks',
                    label: t('s.lim.maxTasks'),
                    hint: t('s.lim.maxTasksHint'),
                    badMsg: t('s.lim.nonNegBad'),
                    format: (n) => t('s.lim.maxTasksVal', { n }),
                  }),
                ),
            }),
            row({
              id: 'limitsDailyTokens',
              label: t('s.lim.dailyTokens'),
              value: limCfg?.dailyTokenLimit ? t('s.lim.dailyTokensVal', { n: limCfg.dailyTokenLimit.toLocaleString(env.ctx.locale) }) : t('s.lim.unlimited'),
              own: !!(limCfg?.dailyTokenLimit && limCfg.dailyTokenLimit > 0),
              note: todayUsageNote,
              onOpen: () =>
                openItem(
                  limitsIntItem({
                    id: 'limitsDailyTokens',
                    field: 'dailyTokenLimit',
                    label: t('s.lim.dailyTokens'),
                    hint: t('s.lim.dailyTokensHint'),
                    badMsg: t('s.lim.nonNegBad'),
                    format: (n) => t('s.lim.dailyTokensVal', { n: n.toLocaleString(env.ctx.locale) }),
                  }),
                ),
            }),
            row({
              id: 'limitsQuotaReserve',
              label: t('s.lim.quotaReserve'),
              value: limCfg?.quotaReservePct ? t('s.lim.quotaReserveVal', { pct: limCfg.quotaReservePct }) : t('s.lim.unlimited'),
              own: !!(limCfg?.quotaReservePct && limCfg.quotaReservePct > 0),
              note: quotaNote,
              onOpen: () =>
                openItem(
                  limitsIntItem({
                    id: 'limitsQuotaReserve',
                    field: 'quotaReservePct',
                    label: t('s.lim.quotaReserve'),
                    hint: t('s.lim.quotaReserveHint'),
                    max: 99,
                    badMsg: t('s.lim.quotaReserveBad'),
                    format: (n) => t('s.lim.quotaReserveVal', { pct: n }),
                  }),
                ),
            }),
            row({
              id: 'limitsTimezone',
              label: t('s.lim.timezone'),
              value: limCfg?.timezone || t('s.lim.timezoneDefault', { tz: limSt?.timezone || 'Local' }),
              own: !!limCfg?.timezone,
              onOpen: () => openItem(limitsTimezoneItem()),
            }),
          ],
        })
      : ui.nothing;

    const aboutGroup = c
      ? ui.renderGroupedList({
          header: t('s.grp.about'),
          items: [
            row({
              id: 'title',
              label: t('s.title'),
              value: c.title ?? s?.title ?? '—',
              own: !!(c.title ?? s?.title),
              onOpen: () => openItem(textItem('title', { placeholder: t('s.titlePh') })),
            }),
            row({
              id: 'direction',
              label: t('s.direction'),
              value: firstLine(c.direction, t('s.none')),
              own: !!c.direction?.trim(),
              onOpen: () => openItem(textItem('direction', { multiline: true, placeholder: t('s.directionPh') })),
            }),
            row({
              id: 'method',
              label: t('s.method'),
              value: firstLine(c.method, t('s.none')),
              own: !!c.method?.trim(),
              onOpen: () => openItem(textItem('method', { multiline: true, placeholder: t('s.methodPh') })),
            }),
            row({
              id: 'mode',
              label: t('s.mode'),
              value: t(`s.mode.${c.stop ?? s?.stop ?? 'list'}`),
              own: (c.stop ?? s?.stop ?? 'list') !== 'list',
            }),
            ...(c.goalCriteria?.trim()
              ? [
                  row({
                    id: 'goalCriteria',
                    label: t('s.goalCriteria'),
                    value: firstLine(c.goalCriteria, t('s.none')),
                    own: true,
                  }),
                ]
              : []),
            ...(c.constraints?.trim()
              ? [
                  row({
                    id: 'constraints',
                    label: t('s.constraints'),
                    value: firstLine(c.constraints, t('s.none')),
                    own: true,
                  }),
                ]
              : []),
          ],
        })
      : ui.nothing;

    const placeItems: UiGroupedListItem[] = [];
    if (!isDir && c) {
      placeItems.push(
        row({
          id: 'targetBranch',
          label: t('s.branch'),
          value: c.targetBranch ?? s?.targetBranch ?? '—',
          own: true,
          code: true,
          onOpen: () => openItem(textItem('targetBranch', { placeholder: 'main', foot: t('s.branchHint') })),
        }),
        row({
          id: 'checkCommands',
          label: t('s.checkCommands'),
          value: checksText,
          own: checks.length > 0,
          code: checks.length > 0,
          onOpen: () => openItem(checkCommandsItem()),
        }),
      );
    }
    placeItems.push(
      row({ id: 'host', label: t('s.host'), value: c?.host ?? s?.host ?? '—' }),
      row({ id: 'root', label: isDir ? t('s.dir') : t('s.root'), value: c?.root ?? s?.root ?? '—', code: true }),
      row({ id: 'workspace', label: t('s.workspace'), value: t(`s.ws.${workspace}`) }),
    );
    if (s?.tag) {
      placeItems.push(
        row({
          id: 'tag',
          label: t('s.tag'),
          value: `${s.tag}${s.baselineOid ? ` @ ${short(s.baselineOid)}` : ''}`,
          code: true,
        }),
      );
    }
    const placeGroup = ui.renderGroupedList({
      header: t('s.grp.place'),
      footer: t('s.placeFixed'),
      items: placeItems,
    });

    ui.render(
      ui.html`
        ${loadError ? ui.renderNotice({ tone: 'warn', message: loadError }) : ui.nothing}
        ${isTerminated() ? ui.renderNotice({ tone: 'info', message: t('s.terminatedReadonly') }) : ui.nothing}
        ${!settings && api.missing.has('ui.iteration.settings.get') ? ui.renderNotice({ tone: 'info', message: t('s.readonly') }) : ui.nothing}
        ${rolesGroup}
        ${rulesGroup}
        ${limBanner}
        ${limitsGroup}
        ${aboutGroup}
        ${placeGroup}
        ${grantGroup(settings?.grant)}
      `,
      main,
    );
  }

  async function load(force = false): Promise<void> {
    const seq = env.board()?.seq ?? 0;
    try {
      const [got, meta] = await Promise.all([
        fetchSettings<Settings>(api, env.iteration, seq, force),
        fetchCreateMetaOptional<{ agents?: readonly AgentOption[] }>(api, force),
      ]);
      settings = got;
      loadedSeq = seq;
      if (meta?.agents) {
        agents = [...meta.agents];
        agentsLoaded = true;
      }
      loadError = '';
    } catch (err) {
      loadError = failure(err, t).message;
    }
    draw();
    activeSheet?.follow();
  }

  draw();
  void load();
  return {
    update(b) {
      summary = b.iteration;
      if (isTerminated() && activeSheet) {
        activeSheet.dispose();
        activeSheet = null;
      }
      draw();
      if (b.seq !== loadedSeq) void load();
    },
    shown() {
      const curSeq = env.board()?.seq ?? loadedSeq;
      if (!activeSheet && (!settings || memo.settings.get(env.iteration)?.seq !== curSeq)) void load();
    },
  };
}
