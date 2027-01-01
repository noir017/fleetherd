import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_ID_RE } from '../../platform/webui/plugins/manifest.js';
import { GATEWAY_PLUGIN_MANIFEST_FILENAME } from './manifest.js';

export type BundledPluginResolveResult =
  | { readonly ok: true; readonly dir: string; readonly target: string }
  | { readonly ok: false; readonly reason: string };

export interface BundledPluginResolveOptions {
  /** Override `<package root>/dist/gateway-plugins` (tests). */
  readonly bundledDir?: string;
  /** Override `<package root>/plugins` source directory (tests). */
  readonly sourceDir?: string;
  /** Override `process.platform` (tests). */
  readonly platform?: NodeJS.Platform;
  /** Override `process.arch` (tests). */
  readonly arch?: string;
}

/** `<package root>/dist/gateway-plugins`: three levels above this file in both `src/` and `dist/`. */
export function bundledPluginsDir(): string {
  return fileURLToPath(new URL('../../../dist/gateway-plugins', import.meta.url));
}

/** `<package root>/plugins`: present in a source checkout, absent in published tarballs. */
export function sourcePluginsDir(): string {
  return fileURLToPath(new URL('../../../plugins', import.meta.url));
}

/** Maps Node platform/arch to the bundled target directory name (e.g. `linux-amd64`, `linux-arm64`). */
export function bundledPluginTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string {
  const goArch = arch === 'x64' ? 'amd64' : arch;
  return `${platform}-${goArch}`;
}

function listSubdirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function listSourcePluginIds(sourceDir: string): string[] {
  return listSubdirs(sourceDir).filter((name) =>
    fs.existsSync(path.join(sourceDir, name, GATEWAY_PLUGIN_MANIFEST_FILENAME))
  );
}

/** List all known bundled gateway plugin IDs (built in `dist/gateway-plugins/` or present in `plugins/`). */
export function listBundledGatewayPluginIds(opts: BundledPluginResolveOptions = {}): string[] {
  const distRoot = opts.bundledDir ?? bundledPluginsDir();
  const srcRoot = opts.sourceDir ?? sourcePluginsDir();
  const distIds = listSubdirs(distRoot);
  const srcIds = listSourcePluginIds(srcRoot);
  return [...new Set([...distIds, ...srcIds])].filter((id) => PLUGIN_ID_RE.test(id)).sort();
}

/**
 * Resolve a bundled gateway plugin by `id` into `dist/gateway-plugins/<id>/<platform>-<arch>/`.
 * Returns a specific diagnostic message distinguishing:
 * 1. unknown bundled plugin name (listing available bundled plugins),
 * 2. source checkout not built yet (naming the build command),
 * 3. missing build for the current machine's platform/architecture.
 */
export function resolveBundledGatewayPluginDir(
  id: string,
  opts: BundledPluginResolveOptions = {}
): BundledPluginResolveResult {
  const distRoot = opts.bundledDir ?? bundledPluginsDir();
  const srcRoot = opts.sourceDir ?? sourcePluginsDir();
  const target = bundledPluginTarget(opts.platform, opts.arch);

  const distIds = listSubdirs(distRoot);
  const srcIds = listSourcePluginIds(srcRoot);
  const knownIds = [...new Set([...distIds, ...srcIds])].sort();

  if (!PLUGIN_ID_RE.test(id) || !knownIds.includes(id)) {
    const avail =
      knownIds.length > 0
        ? `available bundled plugins: ${knownIds.join(', ')}`
        : 'no bundled plugins are available';
    return { ok: false, reason: `unknown bundled plugin "${id}" (${avail})` };
  }

  const pluginDistDir = path.join(distRoot, id);
  const builtTargets = listSubdirs(pluginDistDir);
  if (builtTargets.length === 0) {
    if (srcIds.includes(id)) {
      return {
        ok: false,
        reason: `bundled plugin "${id}" is not built yet; run "npm run build" (or "node scripts/build-plugins.mjs --native")`,
      };
    }
    return {
      ok: false,
      reason: `bundled plugin "${id}" has no build for ${target}`,
    };
  }

  if (!builtTargets.includes(target)) {
    const buildHint =
      srcIds.includes(id) && (target === 'linux-amd64' || target === 'linux-arm64')
        ? '; run "npm run build" to build all architectures'
        : '';
    return {
      ok: false,
      reason: `bundled plugin "${id}" has no build for ${target} (available: ${builtTargets.join(', ')})${buildHint}`,
    };
  }

  return { ok: true, dir: path.join(pluginDistDir, target), target };
}
