import { loadConfig, resolveSocketPath } from '../config/load.js';
import { callDaemon, clientTimeoutFor } from '../ipc/client.js';
import {
  parseJsonObjectPayload,
  parsePluginCliArgs,
  validateRequiredFields,
} from '../ipc/plugin-cli.js';
import {
  PLUGIN_CALL_EXIT_CODES,
  PLUGIN_CALL_MAX_PARAMS_BYTES,
  type IpcAction,
  type PluginCliSpecResult,
} from '../ipc/protocol.js';
import { envOf } from '../legacy-name.js';
import { renderResult } from './reverse.js';

function readStdinBounded(maxBytes: number): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  if (process.stdin.isTTY) {
    return Promise.resolve({
      ok: false,
      error: '--json - expects JSON on stdin, but stdin is a TTY; pipe or redirect input (e.g. `<<\'EOF\'`)',
    });
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let oversized = false;
    process.stdin.on('data', (chunk: Buffer | string) => {
      if (oversized) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.length;
      if (total > maxBytes) {
        oversized = true;
        return;
      }
      chunks.push(buf);
    });
    process.stdin.on('end', () => {
      if (oversized) {
        resolve({ ok: false, error: `--json - payload exceeds the ${maxBytes} byte limit` });
        return;
      }
      resolve({ ok: true, text: Buffer.concat(chunks).toString('utf8') });
    });
    process.stdin.on('error', (err) => {
      resolve({ ok: false, error: `failed to read stdin: ${err.message}` });
    });
  });
}

function fail(code: keyof typeof PLUGIN_CALL_EXIT_CODES, error: string): void {
  console.log(JSON.stringify({ error, code }));
  process.exitCode = PLUGIN_CALL_EXIT_CODES[code];
}

async function mergeStdinJson(
  cli: Extract<PluginCliSpecResult, { found: true }>['cli'],
  subcommand: string,
  parsedParams: Record<string, unknown>
): Promise<{ ok: true; params: Record<string, unknown> } | { ok: false; error: string }> {
  const stdin = await readStdinBounded(PLUGIN_CALL_MAX_PARAMS_BYTES);
  if (!stdin.ok) return stdin;
  const jsonObj = parseJsonObjectPayload(
    stdin.text,
    `${cli.name} ${subcommand} --json`,
    PLUGIN_CALL_MAX_PARAMS_BYTES
  );
  if (!jsonObj.ok) return jsonObj;
  const merged = { ...jsonObj.value, ...parsedParams };
  const sub = cli.subcommands.find((s) => s.name === subcommand);
  const missingErr = sub ? validateRequiredFields(cli.name, sub, merged) : undefined;
  return missingErr ? { ok: false, error: missingErr } : { ok: true, params: merged };
}

/**
 * Execute a plugin-declared standalone CLI command: `fleetherd plugin-cli <name> [args...]`.
 *
 * Fetches the live `contributes.cli` spec from the daemon over IPC, handles `--help` and typed
 * argument/option validation locally, and dispatches the resolved action through the exact same
 * `plugin-call` IPC path (same session identity, permission checks, timeout, and exit codes).
 */
export async function runPluginCli(rawArgs: readonly string[]): Promise<void> {
  const command = rawArgs[0];
  if (!command) {
    fail('invalid_params', 'plugin-cli requires a command name');
    return;
  }

  const socket = envOf('SOCKET') || resolveSocketPath(loadConfig());
  const specAction: IpcAction = { kind: 'plugin-cli-spec', command };
  const specResp = await callDaemon(socket, specAction, undefined, clientTimeoutFor(specAction));
  if (!specResp.ok) {
    console.log(JSON.stringify({ error: specResp.error }));
    process.exitCode = 1;
    return;
  }

  const spec = specResp.data as PluginCliSpecResult | undefined;
  if (!spec || !spec.found) {
    fail('plugin_unavailable', spec?.error ?? `plugin CLI command "${command}" is not available`);
    return;
  }

  const parsed = parsePluginCliArgs(spec.cli, rawArgs.slice(1));
  if (parsed.kind === 'help') {
    console.log(parsed.text);
    return;
  }
  if (parsed.kind === 'error') {
    fail('invalid_params', parsed.message);
    return;
  }

  let finalParams = parsed.params;
  if (parsed.readJsonFromStdin) {
    const merged = await mergeStdinJson(spec.cli, parsed.subcommand, parsed.params);
    if (!merged.ok) {
      fail('invalid_params', merged.error);
      return;
    }
    finalParams = merged.params;
  }

  const serializedBytes = Buffer.byteLength(JSON.stringify(finalParams), 'utf8');
  if (serializedBytes > PLUGIN_CALL_MAX_PARAMS_BYTES) {
    fail('invalid_params', `params exceed the ${PLUGIN_CALL_MAX_PARAMS_BYTES} byte limit`);
    return;
  }

  const callAction: IpcAction = {
    kind: 'plugin-call',
    plugin: spec.plugin,
    action: parsed.action,
    ...(Object.keys(finalParams).length > 0 ? { params: finalParams } : {}),
  };
  const callResp = await callDaemon(socket, callAction, undefined, clientTimeoutFor(callAction));
  if (!callResp.ok) {
    console.log(JSON.stringify({ error: callResp.error }));
    process.exitCode = 1;
    return;
  }

  const out = renderResult(callAction, callResp.data);
  console.log(out.stdout);
  if (out.stderr) console.error(out.stderr);
  if (out.exitCode !== undefined) process.exitCode = out.exitCode;
  else if (out.failed) process.exitCode = 1;
}
