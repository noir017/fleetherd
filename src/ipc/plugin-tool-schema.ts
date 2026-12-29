/**
 * Strict JSON Schema subset, naming, validation, and output truncation for plugin-contributed MCP
 * tools (R21). Kept in `ipc/` so both `daemon/plugins/` and `commands/mcp.ts` share one definition
 * without violating module layering.
 */

export const PLUGIN_TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;

export const PLUGIN_TOOL_DESCRIPTION_MAX_CHARS = 500;

/** Maximum UTF-8 byte size returned to the model from a single plugin MCP tool call (64 KiB). */
export const PLUGIN_TOOL_OUTPUT_MAX_BYTES = 64 * 1024;

/** Maximum wait (ms) for `fleetherd mcp` `tools/list` to fetch plugin tools from the daemon. */
export const PLUGIN_TOOL_LIST_TIMEOUT_MS = 3_000;

/** Built-in MCP tool names that always take precedence over plugin-contributed tools. */
export const RESERVED_NATIVE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'send_file',
  'schedule',
  'skills',
]);

export type PluginToolPropertyType = 'string' | 'number' | 'integer' | 'boolean';

export interface PluginToolPropertySchema {
  readonly type: PluginToolPropertyType;
  readonly description?: string;
  readonly enum?: readonly (string | number | boolean)[];
}

export interface PluginToolInputSchema {
  readonly type: 'object';
  readonly properties?: Readonly<Record<string, PluginToolPropertySchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: boolean;
}

/** One plugin-contributed MCP tool as returned by the daemon to `fleetherd mcp`. */
export interface PluginMcpToolDescriptor {
  /** Exposed MCP tool name (`<plugin>_<tool>`, with `-` replaced by `_` in `<plugin>`). */
  readonly name: string;
  readonly pluginId: string;
  readonly toolName: string;
  readonly action: string;
  readonly description: string;
  readonly inputSchema: PluginToolInputSchema;
}

export function formatPluginToolName(pluginId: string, toolName: string): string {
  return `${pluginId.replaceAll('-', '_')}_${toolName}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function matchesPropertyType(type: PluginToolPropertyType, value: unknown): boolean {
  switch (type) {
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
  }
}

export function validatePluginToolArgs(
  schema: PluginToolInputSchema,
  rawArgs: unknown
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  const args = rawArgs === undefined ? {} : rawArgs;
  if (!isPlainObject(args)) {
    return { ok: false, error: 'arguments must be a JSON object' };
  }

  const props = schema.properties ?? {};
  const required = schema.required ?? [];
  for (const key of required) {
    if (!(key in args) || args[key] === undefined) {
      return { ok: false, error: `missing required argument "${key}"` };
    }
  }

  for (const [key, value] of Object.entries(args)) {
    if (value === undefined) continue;
    const prop = props[key];
    if (!prop) {
      if (schema.additionalProperties === false) {
        return { ok: false, error: `unexpected argument "${key}"` };
      }
      continue;
    }
    if (!matchesPropertyType(prop.type, value)) {
      return { ok: false, error: `argument "${key}" must be of type ${prop.type}` };
    }
    if (prop.enum && !prop.enum.includes(value as string | number | boolean)) {
      const allowed = prop.enum.map((v) => JSON.stringify(v)).join(', ');
      return { ok: false, error: `argument "${key}" must be one of: ${allowed}` };
    }
  }

  return { ok: true, args };
}

/**
 * Cap UTF-8 text to `maxBytes`, appending an explicit truncation notice when clipped and ensuring
 * the returned string stays within `maxBytes` without splitting a multi-byte UTF-8 character.
 */
export function truncateUtf8ToolOutput(
  text: string,
  maxBytes: number = PLUGIN_TOOL_OUTPUT_MAX_BYTES
): string {
  const totalBytes = Buffer.byteLength(text, 'utf8');
  if (totalBytes <= maxBytes) return text;

  const notice = `\n\n[output truncated: exceeded ${maxBytes} bytes (got ${totalBytes} bytes)]`;
  const noticeBytes = Buffer.byteLength(notice, 'utf8');
  if (noticeBytes >= maxBytes) {
    return Buffer.from(notice, 'utf8').subarray(0, maxBytes).toString('utf8');
  }

  const budget = maxBytes - noticeBytes;
  const buf = Buffer.from(text, 'utf8');
  let cut = Math.min(budget, buf.length);
  // Back up over any UTF-8 continuation bytes (10xxxxxx) so we never split a multi-byte code point.
  while (cut > 0 && (buf[cut]! & 0xc0) === 0x80) {
    cut--;
  }
  const prefix = buf.subarray(0, cut).toString('utf8');
  // Guard against a lone leading byte whose sequence was truncated at the end.
  const cleanPrefix =
    prefix.endsWith('\uFFFD') && !text.startsWith(prefix) ? prefix.slice(0, -1) : prefix;
  return `${cleanPrefix}${notice}`;
}
