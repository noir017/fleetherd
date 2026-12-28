import {
  createTranslator,
  type DictOf,
  type DomainTranslator,
} from './index.js';

const en = {
  notFound: 'Plugin not found.',
  invalidId: 'Invalid plugin id.',
  invalidLimit: 'Invalid log limit.',
  noSettings: 'This plugin has no configurable settings.',
  revisionMismatch: 'Settings were updated elsewhere (current revision: {revision}). Reload and try again.',
  validationFailed: 'Invalid settings: {detail}',
  pluginRejected: 'Plugin rejected the settings and previous values were restored: {detail}',
  savedApplied: 'Settings saved and applied.',
  savedRestartUnsupported:
    'Settings saved; this plugin does not support live updates and will use the new values on next start.',
  savedRestartNotRunning:
    'Settings saved; plugin is not running and will use the new values on next start.',
  savedRestartDisconnected:
    'Settings saved; plugin disconnected before confirming and will use the new values on next start.',
  savedUnconfirmedTimeout:
    'Settings saved, but the plugin did not confirm in time; restart if needed.',
  savedUnconfirmedError:
    'Settings saved, but could not confirm with the plugin ({detail}); restart if needed.',
} as const;

const zhCN: DictOf<typeof en> = {
  notFound: '找不到该插件。',
  invalidId: '插件标识格式不正确。',
  invalidLimit: '日志条数参数不正确。',
  noSettings: '该插件没有可配置的参数。',
  revisionMismatch: '参数已被其他地方更新（当前版本：{revision}），请刷新后重试。',
  validationFailed: '参数校验未通过：{detail}',
  pluginRejected: '插件拒绝了这些参数，已恢复旧值：{detail}',
  savedApplied: '参数已保存并生效。',
  savedRestartUnsupported: '参数已保存；该插件不支持热更新，将在下次启动时生效。',
  savedRestartNotRunning: '参数已保存；插件当前未运行，将在下次启动时生效。',
  savedRestartDisconnected: '参数已保存；插件在确认前断开连接，将在下次启动时生效。',
  savedUnconfirmedTimeout: '参数已保存，但插件确认超时；如有需要请重启插件。',
  savedUnconfirmedError: '参数已保存，但未能向插件确认（{detail}）；如有需要请重启插件。',
};

export type PluginsMessageKey = keyof typeof en;

export const PLUGINS_DICTS = {
  en,
  'zh-CN': zhCN,
} as const;

export const tPlugins: DomainTranslator<PluginsMessageKey> = createTranslator({
  en,
  'zh-CN': zhCN,
});
