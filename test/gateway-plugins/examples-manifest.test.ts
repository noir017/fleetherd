import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { validateGatewayPluginDir, validateGatewayPluginDirs } from '../../src/daemon/plugins/manifest.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const goExampleDir = path.join(root, 'examples', 'gateway-go');
const tsExampleDir = path.join(root, 'examples', 'gateway-typescript');
const goCollabDir = path.join(root, 'examples', 'gateway-collab-go');
const tsCollabDir = path.join(root, 'examples', 'gateway-collab-typescript');
const goWebviewDir = path.join(root, 'examples', 'gateway-webview');
const rootPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string };

describe('gateway plugin example manifests', () => {
  beforeAll(() => {
    const goBin = path.join(goExampleDir, 'bin', 'echo-go');
    const tsEntry = path.join(tsExampleDir, 'dist', 'index.js');
    const goCollabBin = path.join(goCollabDir, 'bin', 'collab-go');
    const tsCollabEntry = path.join(tsCollabDir, 'dist', 'index.js');
    const goWebviewBin = path.join(goWebviewDir, 'bin', 'webview-demo-go');
    if (
      !fs.existsSync(goBin) ||
      !fs.existsSync(tsEntry) ||
      !fs.existsSync(goCollabBin) ||
      !fs.existsSync(tsCollabEntry) ||
      !fs.existsSync(goWebviewBin)
    ) {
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

  it('validates the built collab-go example directory', () => {
    const res = validateGatewayPluginDir(goCollabDir, rootPkg.version);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plugin.id).toBe('collab-go');
    expect(res.plugin.manifest.entry.runtime).toBe('exec');
    expect(res.plugin.manifest.entry.path).toBe('bin/collab-go');
    expect(res.plugin.manifest.services?.provides[0]?.id).toBe('collab.go');
    expect(res.plugin.manifest.services?.uses[0]?.id).toBe('collab.typescript');
  });

  it('validates the built collab-typescript example directory', () => {
    const res = validateGatewayPluginDir(tsCollabDir, rootPkg.version);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plugin.id).toBe('collab-typescript');
    expect(res.plugin.manifest.entry.runtime).toBe('node');
    expect(res.plugin.manifest.entry.path).toBe('dist/index.js');
    expect(res.plugin.manifest.services?.provides[0]?.id).toBe('collab.typescript');
    expect(res.plugin.manifest.services?.uses[0]?.id).toBe('collab.go');
  });

  it('validates the built webview-demo-go example directory (R03)', () => {
    const res = validateGatewayPluginDir(goWebviewDir, rootPkg.version);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.plugin.id).toBe('webview-demo-go');
    expect(res.plugin.manifest.entry.runtime).toBe('exec');
    expect(res.plugin.manifest.entry.path).toBe('bin/webview-demo-go');
    expect(res.plugin.manifest.capabilities?.required).toContain('ui.views');
    expect(res.plugin.manifest.contributes?.views?.[0]).toEqual({
      id: 'board',
      title: 'Live Task Board',
      place: 'page',
    });
  });

  it('validates all five example directories together without id collisions', () => {
    const results = validateGatewayPluginDirs(
      [goExampleDir, tsExampleDir, goCollabDir, tsCollabDir, goWebviewDir],
      rootPkg.version
    );
    expect(results).toHaveLength(5);
    expect(results.every((r) => r.ok)).toBe(true);
  });
});
