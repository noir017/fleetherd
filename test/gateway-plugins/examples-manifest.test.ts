import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { validateGatewayPluginDir, validateGatewayPluginDirs } from '../../src/daemon/plugins/manifest.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const goExampleDir = path.join(root, 'examples', 'gateway-go');
const tsExampleDir = path.join(root, 'examples', 'gateway-typescript');
const rootPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string };

describe('gateway plugin example manifests', () => {
  beforeAll(() => {
    const goBin = path.join(goExampleDir, 'bin', 'echo-go');
    const tsEntry = path.join(tsExampleDir, 'dist', 'index.js');
    if (!fs.existsSync(goBin) || !fs.existsSync(tsEntry)) {
      execFileSync(process.execPath, [path.join(root, 'scripts', 'test-sdk.mjs'), 'build-examples'], {
        cwd: root,
        stdio: 'inherit',
      });
    }
  }, 120_000);

  it('validates the built echo-go example directory', () => {
    const res = validateGatewayPluginDir(goExampleDir, rootPkg.version);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plugin.id).toBe('echo-go');
    expect(res.plugin.manifest.entry.runtime).toBe('exec');
    expect(res.plugin.manifest.entry.path).toBe('bin/echo-go');
    expect(res.plugin.entryPath).toBe(path.join(res.plugin.dir, 'bin', 'echo-go'));
  });

  it('validates the built echo-typescript example directory', () => {
    const res = validateGatewayPluginDir(tsExampleDir, rootPkg.version);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plugin.id).toBe('echo-typescript');
    expect(res.plugin.manifest.entry.runtime).toBe('node');
    expect(res.plugin.manifest.entry.path).toBe('dist/index.js');
    expect(res.plugin.entryPath).toBe(path.join(res.plugin.dir, 'dist', 'index.js'));
  });

  it('validates both example directories together without id collisions', () => {
    const results = validateGatewayPluginDirs([goExampleDir, tsExampleDir], rootPkg.version);
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.ok)).toBe(true);
  });
});
