// Build the standalone iteration gateway plugin (Go, CGO_ENABLED=0) for linux/amd64 and linux/arm64.
// Also writes the native Linux binary to bin/iteration so path-based config can run it directly
// before bundled-by-name loading (R04) is wired in.
//
//   node plugins/iteration/build.mjs           build amd64 + arm64 + native bin/iteration
//   node plugins/iteration/build.mjs --native  build only native arch
//   node plugins/iteration/build.mjs --check   run go vet + go test (CGO_ENABLED=0)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(dir, 'bin');

const go = (args, env = {}) =>
  execFileSync('go', args, {
    cwd: dir,
    stdio: 'inherit',
    env: { ...process.env, CGO_ENABLED: '0', ...env },
  });

try {
  execFileSync('go', ['version'], { stdio: 'ignore' });
} catch {
  console.error('build-iteration: the Go toolchain is required (https://go.dev/dl/)');
  process.exit(1);
}

if (process.argv.includes('--check')) {
  go(['vet', './...']);
  go(['test', '-count=1', './...']);
  process.exit(0);
}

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
