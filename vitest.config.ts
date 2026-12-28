import { defineConfig } from 'vitest/config';

// Files that mock module imports via `vi.mock()` need a clean module graph per file.
// Everything else runs with `isolate: false` to avoid rebuilding module graphs 400+ times —
// except under `--coverage`, where Vitest 2.1.9 called `Profiler.stopPreciseCoverage()` between
// files on a reused worker, stripping V8 block coverage for cached modules. Its repro gives the
// same numbers either way on Vitest 5.1.2; the switch stays until a full coverage run says so too:
// `npx vitest run --project unit --maxWorkers=1 --coverage --coverage.include=src/ipc/protocol.ts src/ipc/protocol.test.ts src/daemon/schedule-ipc.test.ts`.
const ISOLATED_TESTS = [
  'src/daemon/attachment-io.test.ts',
  'src/daemon/skill-library.test.ts',
  'src/remote/remote.integration.test.ts',
  // Configures the module-level host table (remoteHosts) with a local stand-in for ssh.
  'src/daemon/handover.integration.test.ts',
];

const withCoverage = process.argv.some(
  (arg) =>
    arg === '--coverage' ||
    arg === '--coverage.enabled' ||
    /^--coverage(?:\.enabled)?=(?:true|1)$/i.test(arg)
);

// Opt-in project for `test/gateway-plugins/**/*.test.ts`: kept out of default `npm test` and
// `npm run test:coverage` so existing CI stays fast.
const includePluginsProject = process.argv.some(
  (arg, i) =>
    arg === '--project=plugins' ||
    (arg === '--project' && process.argv[i + 1] === 'plugins') ||
    arg.includes('test/gateway-plugins')
);

// A project's `exclude` overrides CLI `--exclude` (still so in Vitest 5.1.2); forward it so
// `npm run test:coverage` does not run `page.dom.*.test.ts` twice.
// Also detect when `page.dom` files are targeted directly: running all 29 jsdom suites with
// unbounded default workers causes CPU/GC starvation past the 20 s testTimeout and OOM SIGKILL
// on smaller hosts, while capping to 2 workers keeps both memory and per-test latency bounded.
const extraExcludes: string[] = [];
let runsPageDom = false;
for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i]!;
  if (arg === '--exclude' && process.argv[i + 1]) extraExcludes.push(process.argv[++i]!);
  else if (arg.startsWith('--exclude=')) extraExcludes.push(arg.slice('--exclude='.length));
  else if (!arg.startsWith('-') && arg.includes('page.dom')) runsPageDom = true;
}

const shared = {
  // A throwaway HOME per test file: see the file for what reached the real one.
  setupFiles: ['./vitest.setup.ts'],
  // One temporary root for the run, removed after the last worker: see the file.
  globalSetup: ['./vitest.global-setup.ts'],
  /**
   * The 5 s default is too tight on a 2-vCPU container running 158 files: a few tests walk a
   * fake clock a minute at a time (~3000 timer turns) or wait on a spawned child, and finish in
   * 3–5 s idle — under the suite's parallel load they crossed 5 s and failed for being slow, not
   * wrong (observed 2026-11-04 on schedules and the /cd→/model menu). Still bounded, so a real
   * hang fails.
   */
  testTimeout: 20_000,
  // Vitest 5 clears every mock's history before each test by default; the suite was written
  // against the old behaviour, where a mock keeps the calls of the file's earlier tests.
  clearMocks: false,
};

export default defineConfig({
  test: {
    ...(runsPageDom ? { maxWorkers: 2 } : {}),
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      include: ['src/**/*.ts'],
      // Exclude tests, type-only and pure-wiring entrypoints that carry no testable branches.
      exclude: ['src/**/*.test.ts', 'src/**/*.test-helpers.ts', 'src/types.ts', 'src/cli.ts'],
      // Thresholds focus on the platform-agnostic core + security-critical guards. Raise over time.
      thresholds: {
        'src/core/**': { statements: 70, branches: 70, functions: 70, lines: 70 },
        // attachment-io: the IO closures (download/save) are integration-level; the threshold
        // guards the security-critical pure guards, which are branch-heavy and well covered.
        'src/daemon/attachment-io.ts': { statements: 55, branches: 85, functions: 80, lines: 55 },
        'src/ipc/protocol.ts': { statements: 80, branches: 70, functions: 80, lines: 80 },
      },
    },
    // `extends: false`: Vitest 5 merges a project's arrays with the root's, so an inherited
    // `include` would run every file in `isolated` too. Each project states all it needs.
    projects: [
      {
        extends: false,
        test: {
          ...shared,
          name: 'unit',
          // Run only colocated unit tests: src/**, plus the release scripts' pure helpers.
          include: ['src/**/*.test.ts', 'scripts/**/*.test.mjs'],
          exclude: ['**/node_modules/**', '**/dist/**', ...ISOLATED_TESTS, ...extraExcludes],
          // Most tests use dependency injection rather than `vi.mock()`; isolate only the few that
          // need it (ISOLATED_TESTS) to avoid rebuilding module graphs for every file.
          isolate: withCoverage,
        },
      },
      {
        extends: false,
        test: {
          ...shared,
          name: 'isolated',
          include: ISOLATED_TESTS,
          isolate: true,
        },
      },
      ...(includePluginsProject
        ? [
            {
              extends: false,
              test: {
                ...shared,
                name: 'plugins',
                include: ['test/gateway-plugins/**/*.test.ts'],
                exclude: ['**/node_modules/**', '**/dist/**'],
                hookTimeout: 120_000,
                testTimeout: 60_000,
                isolate: true,
              },
            },
          ]
        : []),
    ],
  },
});
