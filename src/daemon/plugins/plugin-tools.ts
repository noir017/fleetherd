import {
  formatPluginToolName,
  RESERVED_NATIVE_TOOL_NAMES,
  type PluginMcpToolDescriptor,
} from '../../ipc/plugin-tool-schema.js';
import type { GatewayPluginManifest } from './manifest.js';

export interface PluginToolSource {
  readonly id: string;
  readonly manifest: GatewayPluginManifest;
  readonly runningWithCapability: boolean;
}

/** Tool names bound to a specific plugin-managed conversation (B14). */
export interface TopicToolBinding {
  readonly pluginId: string;
  readonly tools: readonly string[];
}

export interface PluginToolViewEntry {
  readonly name: string;
  readonly exposedName: string;
  readonly action: string;
  readonly description: string;
  readonly status: 'active' | 'inactive' | 'shadowed';
  readonly notice?: string;
}

export interface PluginToolsView {
  readonly tools: readonly PluginToolViewEntry[];
  readonly notices: readonly string[];
}

/**
 * Compute the MCP tools exposed by currently running plugins in `config.yaml` order.
 * Precedence: built-in native tools always win; among plugins, earlier in `config.yaml` wins.
 */
export function resolveActivePluginMcpTools(
  plugins: readonly PluginToolSource[],
  binding?: TopicToolBinding
): PluginMcpToolDescriptor[] {
  const claimed = new Set<string>(RESERVED_NATIVE_TOOL_NAMES);
  const exposed: PluginMcpToolDescriptor[] = [];
  const boundTools = binding?.tools?.length ? new Set(binding.tools) : undefined;

  for (const plugin of plugins) {
    if (!plugin.runningWithCapability) continue;
    const tools = plugin.manifest.contributes?.tools ?? [];
    for (const tool of tools) {
      if (tool.scope === 'bound') {
        if (!binding || binding.pluginId !== plugin.id || !boundTools?.has(tool.name)) continue;
      }
      const exposedName = formatPluginToolName(plugin.id, tool.name);
      if (claimed.has(exposedName)) continue;
      claimed.add(exposedName);
      exposed.push({
        name: exposedName,
        pluginId: plugin.id,
        toolName: tool.name,
        action: tool.action,
        description: tool.description,
        inputSchema: tool.inputSchema,
      });
    }
  }

  return exposed;
}

/**
 * Build the panel detail view of a plugin's declared MCP tools, including any collision notices
 * against built-in native tools or earlier enabled plugins in `config.yaml`.
 */
export function buildPluginToolsView(
  plugins: readonly PluginToolSource[],
  targetPluginId: string
): PluginToolsView | undefined {
  const target = plugins.find((p) => p.id === targetPluginId);
  const declared = target?.manifest.contributes?.tools;
  if (!target || !declared || declared.length === 0) return undefined;

  const ownerByExposedName = new Map<string, string>();
  for (const nativeName of RESERVED_NATIVE_TOOL_NAMES) {
    ownerByExposedName.set(nativeName, 'built-in');
  }

  for (const plugin of plugins) {
    if (plugin.id === targetPluginId) break;
    const tools = plugin.manifest.contributes?.tools ?? [];
    for (const tool of tools) {
      if (tool.scope === 'bound') continue;
      const exposedName = formatPluginToolName(plugin.id, tool.name);
      if (!ownerByExposedName.has(exposedName)) {
        ownerByExposedName.set(exposedName, plugin.id);
      }
    }
  }

  const entries: PluginToolViewEntry[] = [];
  const notices: string[] = [];

  for (const tool of declared) {
    const exposedName = formatPluginToolName(target.id, tool.name);
    const winner = ownerByExposedName.get(exposedName);
    if (winner === 'built-in') {
      const notice = `Tool "${exposedName}" (from "${tool.name}") was omitted because it collides with built-in tool "${exposedName}".`;
      notices.push(notice);
      entries.push({
        name: tool.name,
        exposedName,
        action: tool.action,
        description: tool.description,
        status: 'shadowed',
        notice,
      });
      continue;
    }
    if (winner !== undefined) {
      const notice = `Tool "${exposedName}" (from "${tool.name}") was omitted because it collides with plugin "${winner}" (earlier in config.yaml).`;
      notices.push(notice);
      entries.push({
        name: tool.name,
        exposedName,
        action: tool.action,
        description: tool.description,
        status: 'shadowed',
        notice,
      });
      continue;
    }
    entries.push({
      name: tool.name,
      exposedName,
      action: tool.action,
      description: tool.description,
      status: target.runningWithCapability ? 'active' : 'inactive',
    });
  }

  return { tools: entries, notices };
}
