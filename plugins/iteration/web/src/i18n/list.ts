import { registerMessages } from '../core/i18n.js';

registerMessages('list', {
  en: {
    title: 'Iterations',
    subtitle: 'Autonomous multi-task runs tracked by the iteration plugin',
    searchPlaceholder: 'Filter by name, ID, or direction…',
    filterStatus: 'Status',
    metricActive: 'In progress',
    metricWaitingHuman: 'Waiting for you',
    metricTodayUsage: "Today's usage",
    tasksProgress: '{done} / {total} accepted',
    emptyTitle: 'No iterations yet',
    emptyDescription:
      'Iterations run tasks continuously with automatic scheduling, verification, and handoff. Create or import an iteration to see its live progress here.',
    emptyFilteredTitle: 'No matching iterations',
    emptyFilteredDescription: 'Try clearing the search query or status filter.',
    resetFilters: 'Reset filters',
  },
  'zh-CN': {
    title: '迭代',
    subtitle: '由迭代插件持续调度、验收并追踪的多任务运行',
    searchPlaceholder: '按名称、ID 或方向筛选…',
    filterStatus: '状态',
    metricActive: '在做',
    metricWaitingHuman: '等人',
    metricTodayUsage: '今天用量',
    tasksProgress: '已接收 {done} / {total}',
    emptyTitle: '还没有迭代',
    emptyDescription:
      '迭代可以按依赖持续派发、验收并接力完成多件任务。创建或导入一个迭代后，这里会实时显示它的状态、在办数量和今日用量。',
    emptyFilteredTitle: '没有符合条件的迭代',
    emptyFilteredDescription: '试试清空搜索词或切换状态筛选。',
    resetFilters: '清空筛选',
  },
});
