import type { BackgroundTaskOutput } from '../types.js';
import type { Workspace } from './workspace.js';

/** How much of a task's output file a page is shown: its end. */
export const OUTPUT_TAIL_BYTES = 32 * 1024;

const READ_TIMEOUT_MS = 10_000;

/**
 * The end of a background task's output file, read on the machine the agent runs on — through the
 * workspace's own `run`, so a remote host's file is read there, with no file window needed.
 *
 * `file` is the path the harness itself named for the task (async_task_* `outputFilePath`), never
 * one a page sent; it is still refused unless it is a plain absolute path, since it is wire data.
 */
export async function readOutputTail(ws: Workspace, file: string, max = OUTPUT_TAIL_BYTES): Promise<BackgroundTaskOutput> {
  if (!isPlainAbsolute(file)) throw new Error('the harness named an output file that is not an absolute path');
  const st = await ws.stat(file);
  if (!st.exists) return { text: '', truncated: false };
  if (st.dir) throw new Error('the harness named a directory as the output file');
  const r = await ws.run(['tail', '-c', String(max), '--', file], { maxBytes: max, timeoutMs: READ_TIMEOUT_MS });
  if (r.spawnError) throw new Error(`could not read the output: ${r.spawnError}`);
  if (r.timedOut) throw new Error('reading the output timed out');
  if (r.code !== 0) throw new Error(`could not read the output: ${r.stderr.trim() || `tail exited ${r.code}`}`);
  const truncated = (st.size ?? 0) > r.output.length || r.truncated;
  return { text: readable(r.output, truncated), truncated, ...(st.size !== undefined ? { bytes: st.size } : {}) };
}

function isPlainAbsolute(p: string): boolean {
  return (p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)) && !/[\u0000-\u001f]/.test(p);
}

/**
 * Bytes as text a `<pre>` can show: UTF-8 (a character the cut split becomes U+FFFD, dropped from
 * the front), terminal colour codes removed, and a line a progress bar rewrote with `\r` shown as
 * its last state.
 */
function readable(bytes: Buffer, cut: boolean): string {
  let s = new TextDecoder('utf-8').decode(bytes);
  if (cut) s = s.replace(/^\uFFFD+/, '');
  s = s.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\u001b\][^\u0007]*\u0007/g, '');
  return s
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => (line.includes('\r') ? (line.split('\r').filter(Boolean).pop() ?? '') : line))
    .join('\n');
}
