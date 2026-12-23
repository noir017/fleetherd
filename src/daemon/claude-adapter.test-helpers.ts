import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveClaudeAdapterEntry } from './harness/claude.js';

/**
 * The installed claude-agent-acp's own files, for the contract tests. By path, because the package
 * exports none of them since 0.103.0; `name` is relative to its `dist/`.
 */
function adapterFile(name: string): string {
  return path.join(path.dirname(resolveClaudeAdapterEntry()), name);
}

export function adapterSource(name: string): string {
  return readFileSync(adapterFile(name), 'utf8');
}

/** `T` is what the test uses of the module: its own types cannot be imported either. */
export async function adapterModule<T>(name: string): Promise<T> {
  return (await import(pathToFileURL(adapterFile(name)).href)) as T;
}
