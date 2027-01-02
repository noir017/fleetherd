/** The Super Agent's duty topics, which carry a title of the plugin's own: one per batch, `duty` alone up to 4.22. */
export function isSuperAgentDutyTopic(pluginId: string, key: string): boolean {
  return pluginId === 'super-agent' && (key === 'duty' || key.startsWith('duty:'));
}
