// Build bundled Go gateway plugins (plugins/*/) for linux/amd64 and linux/arm64 into
// dist/gateway-plugins/<id>/linux-<arch>/ — part of `npm run build`, so release tarballs
// ship official plugins ready to enable by `id:` in config.yaml.
//
//   node scripts/build-plugins.mjs              both architectures (linux/amd64, linux/arm64)
//   node scripts/build-plugins.mjs --native     only this machine's platform/architecture
//   node scripts/build-plugins.mjs --check      web checks (if any) + go vet + go test, no build
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build as esbuild } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pluginsRoot = path.join(root, 'plugins');
const sdkWebviewDir = path.join(root, 'sdk', 'webview');
const outRoot = path.join(root, 'dist', 'gateway-plugins');
const MANIFEST_NAME = 'fleetherd-gateway-plugin.json';
const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function cleanEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.startsWith('FLEETHERD_') || key.startsWith('TALKCODE_')) continue;
    env[key] = value;
  }
  return { ...env, OFFLOAD: '0', ...extra };
}

function discoverPlugins() {
  if (!fs.existsSync(pluginsRoot)) return [];
  return fs
    .readdirSync(pluginsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((name) => {
      const dir = path.join(pluginsRoot, name);
      const manifestPath = path.join(dir, MANIFEST_NAME);
      const goModPath = path.join(dir, 'go.mod');
      if (!fs.existsSync(manifestPath) || !fs.existsSync(goModPath)) return null;
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const id = manifest?.id;
      const entryPath = manifest?.entry?.path;
      if (typeof id !== 'string' || !id) {
        throw new Error(`build-plugins: ${path.relative(root, manifestPath)} is missing a valid "id"`);
      }
      if (id !== name) {
        throw new Error(`build-plugins: directory "${name}" does not match manifest id "${id}"`);
      }
      if (
        typeof entryPath !== 'string' ||
        !entryPath ||
        entryPath.startsWith('/') ||
        entryPath.includes('\\') ||
        entryPath.split('/').includes('..')
      ) {
        throw new Error(`build-plugins: ${path.relative(root, manifestPath)} has invalid entry.path`);
      }
      const cmdDir = path.join(dir, 'cmd', id);
      const goPkg = fs.existsSync(cmdDir) && fs.statSync(cmdDir).isDirectory() ? `./cmd/${id}` : '.';
      return { id, dir, manifestPath, entryPath, goPkg };
    })
    .filter(Boolean);
}

function runGo(cwd, args, env = {}) {
  execFileSync('go', args, {
    cwd,
    stdio: 'inherit',
    env: cleanEnv({ CGO_ENABLED: '0', ...env }),
  });
}

function runNpm(cwd, args) {
  execFileSync(npmBin, args, {
    cwd,
    stdio: 'inherit',
    env: cleanEnv(),
  });
}

function ensureWebviewSdk() {
  if (!fs.existsSync(path.join(sdkWebviewDir, 'package.json'))) return;
  // Always rebuilt: a dist/ left from an older checkout builds the plugins against an old SDK.
  if (!fs.existsSync(path.join(sdkWebviewDir, 'node_modules'))) {
    const hasLock = fs.existsSync(path.join(sdkWebviewDir, 'package-lock.json'));
    runNpm(sdkWebviewDir, [hasLock ? 'ci' : 'install', '--no-audit', '--no-fund']);
  }
  runNpm(sdkWebviewDir, ['run', 'build']);
}

async function buildPluginWeb(plugin, { check = false } = {}) {
  const webDir = path.join(plugin.dir, 'web');
  if (!fs.existsSync(webDir) || !fs.statSync(webDir).isDirectory()) return;

  const webPkgPath = path.join(webDir, 'package.json');
  if (fs.existsSync(webPkgPath)) {
    const webPkg = JSON.parse(fs.readFileSync(webPkgPath, 'utf8'));
    const scripts = webPkg?.scripts ?? {};
    ensureWebviewSdk();
    if (!fs.existsSync(path.join(webDir, 'node_modules'))) {
      const hasLock = fs.existsSync(path.join(webDir, 'package-lock.json'));
      runNpm(webDir, [hasLock ? 'ci' : 'install', '--no-audit', '--no-fund']);
    }
    if (check && typeof scripts.typecheck === 'string') {
      runNpm(webDir, ['run', 'typecheck']);
    }
    if (check && typeof scripts.test === 'string') {
      runNpm(webDir, ['test']);
    }
    if (typeof scripts.build === 'string') {
      runNpm(webDir, ['run', 'build']);
    }
    return;
  }

  const candidates = ['index.ts', 'index.tsx', 'index.js', path.join('src', 'index.ts')];
  const entry = candidates.map((rel) => path.join(webDir, rel)).find((p) => fs.existsSync(p));
  if (!entry) return;
  const outdir = path.join(webDir, 'dist');
  fs.rmSync(outdir, { recursive: true, force: true });
  fs.mkdirSync(outdir, { recursive: true });
  await esbuild({
    entryPoints: [entry],
    outdir,
    bundle: true,
    format: 'esm',
    minify: true,
    target: ['es2022', 'chrome100', 'firefox100', 'safari15'],
    logLevel: 'warning',
  });
  console.log(`build-plugins: bundled web assets for ${plugin.id} -> ${path.relative(root, outdir)}`);
}

try {
  execFileSync('go', ['version'], { stdio: 'ignore', env: cleanEnv() });
} catch {
  console.error('build-plugins: the Go toolchain is required (https://go.dev/dl/) to build bundled plugins');
  process.exit(1);
}

const plugins = discoverPlugins();
if (plugins.length === 0) {
  console.log('build-plugins: no Go plugins found under plugins/');
  process.exit(0);
}

if (process.argv.includes('--check')) {
  for (const plugin of plugins) {
    await buildPluginWeb(plugin, { check: true });
    console.log(`[test:plugins-go] ${path.relative(root, plugin.dir)}: go vet ./...`);
    runGo(plugin.dir, ['vet', './...']);
    console.log(`[test:plugins-go] ${path.relative(root, plugin.dir)}: go test -count=1 ./...`);
    runGo(plugin.dir, ['test', '-count=1', './...']);
  }
  process.exit(0);
}

const nativeArch = process.arch === 'arm64' ? 'arm64' : 'amd64';
const nativeOs = process.platform === 'darwin' ? 'darwin' : 'linux';
const targets = process.argv.includes('--native')
  ? [{ goos: nativeOs, goarch: nativeArch }]
  : [
      { goos: 'linux', goarch: 'amd64' },
      { goos: 'linux', goarch: 'arm64' },
    ];

for (const plugin of plugins) {
  await buildPluginWeb(plugin);
  for (const { goos, goarch } of targets) {
    const targetDir = path.join(outRoot, plugin.id, `${goos}-${goarch}`);
    const binaryPath = path.join(targetDir, plugin.entryPath);
    const tmpBinary = `${binaryPath}.tmp.${process.pid}`;
    fs.mkdirSync(path.dirname(binaryPath), { recursive: true });
    runGo(
      plugin.dir,
      ['build', '-trimpath', '-buildvcs=false', '-ldflags', '-s -w', '-o', tmpBinary, plugin.goPkg],
      { GOOS: goos, GOARCH: goarch }
    );
    fs.chmodSync(tmpBinary, 0o755);
    fs.renameSync(tmpBinary, binaryPath);
    fs.copyFileSync(plugin.manifestPath, path.join(targetDir, MANIFEST_NAME));
    const sizeMiB = (fs.statSync(binaryPath).size / 1048576).toFixed(1);
    console.log(`build-plugins: ${path.relative(root, binaryPath)} (${sizeMiB} MiB)`);
  }
}
