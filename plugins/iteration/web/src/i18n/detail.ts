import { registerMessages } from '../core/i18n.js';

registerMessages('detail', {
  en: {
    notFoundTitle: 'Iteration not found',
    notFoundDescription: 'This iteration no longer exists or could not be loaded.',
    metricActive: 'In progress',
    metricWaitingHuman: 'Waiting for you',
    metricTodayUsage: "Today's usage",
    metricConcurrency: 'Max concurrency',
    tabsAriaLabel: 'Iteration sections',
    noTabsTitle: 'Detail views are not enabled yet',
    noTabsDescription:
      'Board, dependency graph, and plan diff tabs will appear here automatically once their modules are added.',
  },
  'zh-CN': {
    notFoundTitle: '找不到这个迭代',
    notFoundDescription: '该迭代可能已删除，或暂时无法加载。',
    metricActive: '在做',
    metricWaitingHuman: '等人',
    metricTodayUsage: '今天用量',
    metricConcurrency: '最大并发',
    tabsAriaLabel: '迭代页面标签',
    noTabsTitle: '暂无已安装的详情标签页',
    noTabsDescription: '看板、依赖图、计划差异等标签页接入后会自动出现在这里。',
  },
});
