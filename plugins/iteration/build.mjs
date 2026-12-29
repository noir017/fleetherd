// Build the standalone iteration gateway plugin (Go, CGO_ENABLED=0) for linux/amd64 and linux/arm64.
// Also writes the native Linux binary to bin/iteration so path-based config can run it directly
// before bundled-by-name loading (R04) is wired in.
//
//   node plugins/iteration/build.mjs           build amd64 + arm64 + native bin/iteration
//   node plugins/iteration/build.mjs --native  build only native arch
//   node plugins/iteration/build.mjs --check   build/typecheck/test web + run go vet + go test (CGO_ENABLED=0)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(dir, '..', '..');
const sdkWebviewDir = path.join(repoRoot, 'sdk', 'webview');
const webDir = path.join(dir, 'web');
const outDir = path.join(dir, 'bin');
const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';

const go = (args, env = {}) =>
  execFileSync('go', args, {
    cwd: dir,
    stdio: 'inherit',
    env: { ...process.env, CGO_ENABLED: '0', ...env },
  });

const nodeIn = (cwd, args) =>
  execFileSync(process.execPath, args, {
    cwd,
    stdio: 'inherit',
  });

const npmIn = (cwd, args) =>
  execFileSync(npmBin, args, {
    cwd,
    stdio: 'inherit',
  });

function tscBin(cwd) {
  return path.join(cwd, 'node_modules', 'typescript', 'bin', 'tsc');
}

function ensureWebAssets({ runTests = false } = {}) {
  if (!fs.existsSync(path.join(sdkWebviewDir, 'dist', 'index.js'))) {
    if (!fs.existsSync(path.join(sdkWebviewDir, 'node_modules'))) {
      npmIn(sdkWebviewDir, ['ci', '--no-audit', '--no-fund']);
    }
    nodeIn(sdkWebviewDir, [tscBin(sdkWebviewDir), '-p', 'tsconfig.build.json']);
  }
  if (!fs.existsSync(path.join(webDir, 'node_modules'))) {
    const hasLock = fs.existsSync(path.join(webDir, 'package-lock.json'));
    npmIn(webDir, [hasLock ? 'ci' : 'install', '--no-audit', '--no-fund']);
  }
  nodeIn(webDir, [tscBin(webDir), '-p', 'tsconfig.json', '--noEmit']);
  if (runTests) {
    npmIn(webDir, ['test']);
  }
  nodeIn(webDir, [path.join(webDir, 'build.mjs')]);
}

try {
  execFileSync('go', ['version'], { stdio: 'ignore' });
} catch {
  console.error('build-iteration: the Go toolchain is required (https://go.dev/dl/)');
  process.exit(1);
}

if (process.argv.includes('--check')) {
  ensureWebAssets({ runTests: true });
  go(['vet', './...']);
  go(['test', '-count=1', './...']);
  process.exit(0);
}

ensureWebAssets();

const native = process.arch === 'arm64' ? 'arm64' : 'amd64';
const nativeOnly = process.argv.includes('--native');
const nativeOs = process.platform === 'darwin' ? 'darwin' : 'linux';
const targets = nativeOnly
  ? [{ goos: nativeOs, goarch: native }]
  : [
      { goos: 'linux', goarch: 'amd64' },
      { goos: 'linux', goarch: 'arm64' },
    ];
fs.mkdirSync(outDir, { recursive: true });

for (const { goos, goarch } of targets) {
  const target = path.join(outDir, `iteration-${goos}-${goarch}`);
  const tmpTarget = `${target}.tmp.${process.pid}`;
  go(['build', '-trimpath', '-buildvcs=false', '-ldflags', '-s -w', '-o', tmpTarget, './cmd/iteration'], {
    GOOS: goos,
    GOARCH: goarch,
  });
  fs.chmodSync(tmpTarget, 0o755);
  fs.renameSync(tmpTarget, target);
  const mib = (fs.statSync(target).size / 1048576).toFixed(2);
  console.log(`build-iteration: bin/iteration-${goos}-${goarch} (${mib} MiB)`);
}

if (process.platform === 'linux' || process.platform === 'darwin') {
  const nativeSrc = path.join(outDir, `iteration-${nativeOs}-${native}`);
  const nativeDst = path.join(outDir, 'iteration');
  if (fs.existsSync(nativeSrc)) {
    const tmpDst = `${nativeDst}.tmp.${process.pid}`;
    fs.copyFileSync(nativeSrc, tmpDst);
    fs.chmodSync(tmpDst, 0o755);
    fs.renameSync(tmpDst, nativeDst);
  }
}
