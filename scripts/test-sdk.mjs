// Run Go / TypeScript gateway-plugin SDK and example checks, or build the example plugins.
//
//   node scripts/test-sdk.mjs go               go vet, go test, CGO_ENABLED=0 build for sdk/go & examples/gateway-go
//   node scripts/test-sdk.mjs ts               npm ci, build, typecheck, test for sdk/typescript & examples/gateway-typescript
//   node scripts/test-sdk.mjs build-examples   build examples/gateway-go and examples/gateway-typescript for plugin tests
//   node scripts/test-sdk.mjs plugins [args]   build examples and run gateway plugin integration tests
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const vitestBin = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'vitest.cmd' : 'vitest');
let onFailureHint = null;

function cleanEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.startsWith('FLEETHERD_') || key.startsWith('TALKCODE_')) continue;
    env[key] = value;
  }
  return { ...env, ...extra };
}

function requireGo() {
  try {
    execFileSync('go', ['version'], { stdio: 'ignore', env: cleanEnv() });
  } catch {
    console.error('test-sdk: Go is required (https://go.dev/dl/) to build and test the Go SDK and examples');
    onFailureHint?.();
    process.exit(1);
  }
}

function runStep(label, relDir, cmd, args, extraEnv = {}) {
  const cwd = path.join(root, relDir);
  console.log(`[${label}] ${relDir}: ${cmd} ${args.join(' ')}`);
  try {
    execFileSync(cmd, args, { cwd, stdio: 'inherit', env: cleanEnv(extraEnv) });
  } catch (err) {
    console.error(`[${label}] FAILED in ${relDir}: ${cmd} ${args.join(' ')}`);
    onFailureHint?.();
    const status = typeof err?.status === 'number' && err.status !== 0 ? err.status : 1;
    process.exit(status);
  }
}

function runGo() {
  requireGo();
  const cgoOff = { CGO_ENABLED: '0' };
  runStep('test:sdk-go', 'sdk/go', 'go', ['vet', './...'], cgoOff);
  runStep('test:sdk-go', 'sdk/go', 'go', ['test', '-count=1', './...'], cgoOff);
  runStep('test:sdk-go', 'sdk/go', 'go', ['build', './...'], cgoOff);

  runStep('test:sdk-go', 'examples/gateway-go', 'go', ['vet', './...'], cgoOff);
  runStep('test:sdk-go', 'examples/gateway-go', 'go', ['test', '-count=1', './...'], cgoOff);
  runStep('test:sdk-go', 'examples/gateway-go', 'go', ['build', '-o', 'bin/echo-go', '.'], cgoOff);

  runStep('test:sdk-go', 'examples/gateway-collab-go', 'go', ['vet', './...'], cgoOff);
  runStep('test:sdk-go', 'examples/gateway-collab-go', 'go', ['build', '-o', 'bin/collab-go', '.'], cgoOff);

  runStep('test:sdk-go', 'examples/gateway-webview', 'go', ['vet', './...'], cgoOff);
  runStep('test:sdk-go', 'examples/gateway-webview', 'go', ['test', '-count=1', './...'], cgoOff);
  runStep('test:sdk-go', 'examples/gateway-webview', 'go', ['build', '-o', 'bin/webview-demo-go', '.'], cgoOff);
}

function runTs() {
  runStep('test:sdk-ts', 'sdk/typescript', npmBin, ['ci']);
  runStep('test:sdk-ts', 'sdk/typescript', npmBin, ['run', 'build']);
  runStep('test:sdk-ts', 'sdk/typescript', npmBin, ['run', 'typecheck']);
  runStep('test:sdk-ts', 'sdk/typescript', npmBin, ['test']);

  // Build sdk/typescript before `npm ci` in the example so `install-links=true` copies fresh dist/.
  runStep('test:sdk-ts', 'examples/gateway-typescript', npmBin, ['ci']);
  runStep('test:sdk-ts', 'examples/gateway-typescript', npmBin, ['run', 'build']);
  runStep('test:sdk-ts', 'examples/gateway-typescript', npmBin, ['run', 'typecheck']);
  runStep('test:sdk-ts', 'examples/gateway-typescript', npmBin, ['test']);

  runStep('test:sdk-ts', 'examples/gateway-collab-typescript', npmBin, ['ci']);
  runStep('test:sdk-ts', 'examples/gateway-collab-typescript', npmBin, ['run', 'build']);
  runStep('test:sdk-ts', 'examples/gateway-collab-typescript', npmBin, ['run', 'typecheck']);

  runStep('test:sdk-ts', 'sdk/webview', npmBin, ['ci']);
  runStep('test:sdk-ts', 'sdk/webview', npmBin, ['run', 'build']);
  runStep('test:sdk-ts', 'sdk/webview', npmBin, ['run', 'typecheck']);
  runStep('test:sdk-ts', 'sdk/webview', npmBin, ['test']);

  runStep('test:sdk-ts', 'examples/gateway-webview/web', npmBin, ['ci']);
  runStep('test:sdk-ts', 'examples/gateway-webview/web', npmBin, ['run', 'typecheck']);
  runStep('test:sdk-ts', 'examples/gateway-webview/web', npmBin, ['run', 'build']);
}

function buildExamples() {
  requireGo();
  runStep('build-examples', 'examples/gateway-go', 'go', ['build', '-o', 'bin/echo-go', '.'], { CGO_ENABLED: '0' });
  runStep('build-examples', 'examples/gateway-collab-go', 'go', ['build', '-o', 'bin/collab-go', '.'], { CGO_ENABLED: '0' });

  runStep('build-examples', 'sdk/typescript', npmBin, ['ci']);
  runStep('build-examples', 'sdk/typescript', npmBin, ['run', 'build']);
  runStep('build-examples', 'examples/gateway-typescript', npmBin, ['ci']);
  runStep('build-examples', 'examples/gateway-typescript', npmBin, ['run', 'build']);
  runStep('build-examples', 'examples/gateway-collab-typescript', npmBin, ['ci']);
  runStep('build-examples', 'examples/gateway-collab-typescript', npmBin, ['run', 'build']);

  runStep('build-examples', 'sdk/webview', npmBin, ['ci']);
  runStep('build-examples', 'sdk/webview', npmBin, ['run', 'build']);
  runStep('build-examples', 'examples/gateway-webview/web', npmBin, ['ci']);
  runStep('build-examples', 'examples/gateway-webview/web', npmBin, ['run', 'build']);
  runStep('build-examples', 'examples/gateway-webview', 'go', ['build', '-o', 'bin/webview-demo-go', '.'], { CGO_ENABLED: '0' });
}

function printPluginFailureHint() {
  console.error('');
  console.error('[test:plugins] How to reproduce and debug:');
  console.error('  1. Build examples first: node scripts/test-sdk.mjs build-examples');
  console.error('     (builds examples/gateway-go/bin/echo-go, sdk/typescript/dist/, examples/gateway-typescript/dist/)');
  console.error('  2. Run one scenario:     npx vitest run test/gateway-plugins/dual-sdk-integration.test.ts -t "scenario 1"');
  console.error('     (scenarios 1..4, or:  npm run test:plugins -- -t "scenario 2")');
  console.error('  3. Check failure output: gateway stdout/stderr and /api/gateway-plugins/logs are printed on timeout;');
  console.error('     isolate SDK issues with: npm run test:sdk-go && npm run test:sdk-ts');
}

function runPlugins(extraArgs) {
  onFailureHint = printPluginFailureHint;
  try {
    buildExamples();
    const args = ['run', '--project', 'plugins', ...extraArgs];
    console.log(`[test:plugins] .: vitest ${args.join(' ')}`);
    execFileSync(vitestBin, args, { cwd: root, stdio: 'inherit', env: cleanEnv() });
  } catch (err) {
    printPluginFailureHint();
    const status = typeof err?.status === 'number' && err.status !== 0 ? err.status : 1;
    process.exit(status);
  }
}

const mode = process.argv[2];
if (mode === 'go') {
  runGo();
} else if (mode === 'ts') {
  runTs();
} else if (mode === 'build-examples') {
  buildExamples();
} else if (mode === 'plugins') {
  runPlugins(process.argv.slice(3));
} else {
  console.error('Usage: node scripts/test-sdk.mjs <go|ts|build-examples|plugins>');
  process.exit(1);
}
