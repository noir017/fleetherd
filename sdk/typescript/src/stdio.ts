import type { Readable, Writable } from 'node:stream';
import {
  createPluginWithHooks,
  getPluginTerminationStartMs,
  type Plugin,
  type PluginClock,
  type PluginInternalHooks,
  type PluginOptions,
  type PluginRunResult,
} from './plugin.js';

/** Total exit budget in milliseconds shared between onShutdown and flushing stdout/stderr before gateway SIGTERM at 2s. */
const EXIT_BUDGET_MS = 1_850;

/** Configuration options for running a gateway plugin over standard I/O. */
export type StdioPluginOptions = Omit<PluginOptions, 'input' | 'output'>;

/** Internal hooks for testing the stdio runner deterministically without mutating global process state. */
export interface StdioRunnerHooks extends PluginInternalHooks {
  readonly input: Readable;
  readonly output: Writable;
  readonly stderr: Writable;
  readonly exit: (code: 0 | 1) => void;
}

const DEFAULT_CLOCK: PluginClock = {
  setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
  now: () => Date.now(),
};

/** Computes the process exit code (0 or 1) from a Plugin.run() result. */
export function exitCodeForResult(result: PluginRunResult): 0 | 1 {
  if (result.reason === 'exit') {
    return 0;
  }
  if (result.reason === 'eof' && result.shutdownAcknowledged) {
    return 0;
  }
  return 1;
}

function nowMs(clock: PluginClock): number {
  return clock.now ? clock.now() : Date.now();
}

function flushWritable(stream: Writable, timeoutMs: number, clock: PluginClock): Promise<void> {
  if (stream.destroyed || stream.writableFinished || stream.errored || timeoutMs <= 0) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve) => {
    let settled = false;
    let timerHandle: unknown;

    const finish = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (timerHandle !== undefined) {
        clock.clearTimeout(timerHandle);
        timerHandle = undefined;
      }
      stream.off('error', finish);
      stream.off('close', finish);
      stream.off('finish', finish);
      resolve();
    };

    timerHandle = clock.setTimeout(finish, timeoutMs);
    stream.once('error', finish);
    stream.once('close', finish);
    stream.once('finish', finish);

    if (stream.writableEnded) {
      return;
    }

    try {
      // A zero-byte write invokes its callback only after all previously buffered chunks have been written out.
      stream.write(Buffer.alloc(0), () => {
        finish();
      });
    } catch {
      finish();
    }
  });
}

function redirectStdoutToStderr(): { protocolOutput: Writable; stderrStream: Writable } {
  const protocolOutput: Writable = process.stdout;
  const stderrStream: Writable = process.stderr;

  // Keep a passive error listener on stderr so a closed stderr pipe (EPIPE) never crashes the plugin.
  stderrStream.on('error', () => {});

  Object.defineProperty(process, 'stdout', {
    configurable: true,
    enumerable: true,
    get: () => stderrStream,
  });

  // Node's global console caches _stdout on first use; update it so prior console calls and destructured log() redirect too.
  const consoleWithInternals = globalThis.console as unknown as { _stdout?: Writable };
  if (typeof consoleWithInternals === 'object' && consoleWithInternals !== null) {
    consoleWithInternals._stdout = stderrStream;
  }

  return { protocolOutput, stderrStream };
}

function safeReportStartupError(options: unknown, stderr: Writable, err: unknown): void {
  const logger =
    typeof options === 'object' && options !== null && 'logger' in options
      ? (options as { logger?: unknown }).logger
      : undefined;

  if (typeof logger === 'function') {
    try {
      (logger as (msg: string, error?: unknown) => void)('failed to start plugin', err);
      return;
    } catch {
      // Fall through to stderr write if custom logger throws.
    }
  }

  try {
    const detail = err instanceof Error ? err.stack ?? err.message : String(err);
    stderr.write(`failed to start plugin: ${detail}\n`);
  } catch {
    // Ignore write failures on a closed stderr stream.
  }
}

/** Internal runner used by runStdioPlugin and deterministic unit tests (not exported from package entry). */
export async function runStdioPluginWithHooks(
  options: StdioPluginOptions,
  hooks: StdioRunnerHooks
): Promise<0 | 1> {
  const clock = hooks.clock ?? DEFAULT_CLOCK;
  let plugin: Plugin;
  try {
    if (typeof options !== 'object' || options === null) {
      throw new TypeError('plugin options must be an object');
    }
    plugin = createPluginWithHooks(
      {
        ...options,
        input: hooks.input,
        output: hooks.output,
      },
      {
        clock,
        nextRequestId: hooks.nextRequestId,
        pingHandlerOverride: hooks.pingHandlerOverride,
      }
    );
  } catch (err) {
    safeReportStartupError(options, hooks.stderr, err);
    await flushWritable(hooks.stderr, EXIT_BUDGET_MS, clock);
    hooks.exit(1);
    return 1;
  }

  const result = await plugin.run();
  const exitCode = exitCodeForResult(result);
  const terminationStart = getPluginTerminationStartMs(plugin) ?? nowMs(clock);
  const elapsed = Math.max(0, nowMs(clock) - terminationStart);
  const remainingFlushMs = Math.max(0, EXIT_BUDGET_MS - elapsed);

  await Promise.all([
    flushWritable(hooks.output, remainingFlushMs, clock),
    flushWritable(hooks.stderr, remainingFlushMs, clock),
  ]);

  hooks.exit(exitCode);
  return exitCode;
}

/** Runs a gateway plugin over process stdin/stdout, redirecting console and process.stdout to stderr, flushing output, and exiting. */
export async function runStdioPlugin(options: StdioPluginOptions): Promise<never> {
  const { protocolOutput, stderrStream } = redirectStdoutToStderr();
  await runStdioPluginWithHooks(options, {
    input: process.stdin,
    output: protocolOutput,
    stderr: stderrStream,
    clock: DEFAULT_CLOCK,
    exit: (code) => {
      process.exit(code);
    },
  });
  // Unreachable in normal execution because process.exit terminates the process.
  return new Promise<never>(() => {});
}
