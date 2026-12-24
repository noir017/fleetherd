import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach } from 'vitest';

/**
 * Deletes a directory that a process a test left behind, a `git` perhaps, may still be writing into. Not with `maxRetries`:
 * on ENOTEMPTY Node 22 only repeats the last rmdir and never looks for what was added (22.24, 2026-12-25; 24 does).
 */
export function removeDir(dir: string): void {
  for (const end = Date.now() + 5_000; ; ) {
    try {
      return fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOTEMPTY' || Date.now() > end) throw e;
    }
  }
}

/**
 * Registers an `afterEach` hook that removes every temporary directory created through the
 * returned factory. Prefer this over bare `fs.mkdtempSync(...)` in tests so `/tmp` does not
 * accumulate leaked directories across runs.
 */
export function useTempDirs(defaultPrefix = 'fleetherd-test-'): (prefix?: string) => string {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      removeDir(dir);
    }
  });
  return (prefix = defaultPrefix): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };
}

/**
 * Suite-scoped variant of `useTempDirs`: cleans up in `afterAll`, for tests that create a shared
 * fixture directory once inside `describe(...)` or `beforeAll(...)`.
 */
export function useSuiteTempDirs(defaultPrefix = 'fleetherd-test-'): (prefix?: string) => string {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs.splice(0)) {
      removeDir(dir);
    }
  });
  return (prefix = defaultPrefix): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  };
}
