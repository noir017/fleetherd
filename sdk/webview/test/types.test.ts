import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { WebviewClient } from '../src/index.js';

type DemoMethods = {
  'tasks.list': { result: { items: string[] } };
  'tasks.add': { params: { title: string }; result: { id: string } };
};

type DemoEvents = {
  'tasks.updated': { count: number };
};

// Compile-time positive check: valid typed calls and event listeners must typecheck.
export async function _validUsage(sdk: WebviewClient<DemoMethods, DemoEvents>): Promise<void> {
  const listed = await sdk.call('tasks.list');
  const _items: string[] = listed.items;
  void _items;
  const added = await sdk.call('tasks.add', { title: 'Ship R03' });
  const _id: string = added.id;
  void _id;
  const off = sdk.on('tasks.updated', (ev) => {
    const _n: number = ev.count;
    void _n;
  });
  off();
}

describe('sdk/webview type safety', () => {
  it('fails TypeScript compilation when method name, params, or event types are wrong', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const sdkRoot = path.resolve(here, '..', '..', '..');
    const tscBin = path.join(sdkRoot, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fh-webview-types-'));
    try {
      const badFile = path.join(tmpDir, 'bad.ts');
      const sdkEntry = path.join(sdkRoot, 'dist', 'index.js').replace(/\\/g, '/');
      fs.writeFileSync(
        badFile,
        `import type { WebviewClient } from ${JSON.stringify(sdkEntry)};
type M = {
  'tasks.list': { result: { items: string[] } };
  'tasks.add': { params: { title: string }; result: { id: string } };
};
type E = { 'tasks.updated': { count: number } };
export async function bad(sdk: WebviewClient<M, E>) {
  await sdk.call('tasks.unknown');
  await sdk.call('tasks.add', { title: 123 });
  sdk.on('tasks.updated', (ev) => {
    const s: string = ev.count;
    return s;
  });
}
`,
        'utf8',
      );
      let failed = false;
      let output = '';
      try {
        execFileSync(
          tscBin,
          ['--noEmit', '--strict', '--module', 'NodeNext', '--moduleResolution', 'NodeNext', '--target', 'ES2022', badFile],
          { cwd: sdkRoot, encoding: 'utf8', stdio: 'pipe' },
        );
      } catch (err) {
        failed = true;
        const e = err as { stdout?: string; stderr?: string };
        output = `${e.stdout ?? ''}\n${e.stderr ?? ''}`;
      }
      assert.equal(failed, true, 'Expected tsc to fail on invalid method/params/event types');
      assert.match(output, /tasks\.unknown/);
      assert.match(output, /Type 'number' is not assignable to type 'string'/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
