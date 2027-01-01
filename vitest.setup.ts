import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, vi } from 'vitest';
import { resetLocaleForTest } from './src/platform/webui/client/i18n/index.js';
import { setUnauthorizedListener } from './src/platform/webui/client/services/api.js';
import { resetThemeForTest } from './src/platform/webui/client/theme.js';

/**
 * Every test file runs with a HOME of its own. Code under test reaches for the home directory
 * without being handed one — an agent without `cwd` gets `~/.fleetherd/agents/<id>` made for it
 * (agent-common.ts resolveAgentCwd) — and the suite is run on machines whose home is live: a
 * gateway's config, a host's `~/.fleetherd`. Found 2026-11-11, when three daemon tests made
 * `~/.fleetherd/agents/{oc,cc}` on a host still on `~/.talkcode`, which would have stopped that
 * host's directory from being moved to the new name on the gateway's next connection.
 *
 * The home is made under `os.tmpdir()`, which `vitest.global-setup.ts` points at one root for the
 * whole run and removes at the end. Never delete it here: under `isolate: false` a reused worker
 * can still reach an earlier file's paths, and a per-file `rmSync` broke CI on 2026-11-27.
 *
 * The pool is `forks`, so this reaches os.homedir() (a worker thread's process.env would not).
 * Tests that need a particular home still set HOME themselves, as before.
 */
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'h-'));

/**
 * What a file leaves running stops with it. Under `isolate: false` a timer outlives its file, and one
 * that re-arms itself is caught by the next file's fake clock: a turn left open in
 * delegation-registry.test.ts beat every 5 ms, so winding that clock on by half an hour fired it
 * 360,000 times, and ask-timeout, permission-ask or telegram-start-retry timed out for being next.
 *
 * Unref'd timers are left alone: a library's module-level clock (undici's) is one, shared by every
 * later file, and closing it would switch that library's timeouts off for the rest of the worker.
 *
 * Held weakly: node keeps the ones that still run, and one that is over has to be free to go, with all its
 * callback reaches. For jsdom's that is the window: no page a test had closed was let go before its file
 * ended, 8 MB each, which on a machine with 1.2 GB aborted the worker in the longer `page.dom` files.
 */
const shared = globalThis as typeof globalThis & { __fileTimers?: Set<WeakRef<NodeJS.Timeout>> };
if (!shared.__fileTimers) {
  const held = new Set<WeakRef<NodeJS.Timeout>>();
  shared.__fileTimers = held;
  const holding = <F extends typeof setTimeout | typeof setInterval>(real: F): F => {
    const start = (...args: Parameters<F>): NodeJS.Timeout => {
      const timer = Reflect.apply(real, undefined, args) as NodeJS.Timeout;
      held.add(new WeakRef(timer));
      return timer;
    };
    // Its own properties too: `util.promisify(setTimeout)` finds its implementation on one.
    return Object.assign(start, real) as unknown as F;
  };
  globalThis.setTimeout = holding(setTimeout);
  globalThis.setInterval = holding(setInterval);
}
afterAll(() => {
  for (const held of shared.__fileTimers ?? []) {
    const timer = held.deref();
    if (timer?.hasRef()) timer.close();
  }
  shared.__fileTimers?.clear();
});

/**
 * Under `isolate: false`, module-level client state and fake timers outlive a test (and a file)
 * if a test skips cleanup or fails mid-way. Reset them after every test so no file depends on
 * whatever ran before it in the same worker.
 */
afterEach(() => {
  vi.useRealTimers();
  resetLocaleForTest();
  resetThemeForTest();
  setUnauthorizedListener(undefined);
});

/**
 * Custom elements are registered per window, and under `isolate: false` the web UI's modules are
 * cached from whichever file loaded them first — so each jsdom file's own window is told about the
 * page's elements here, the way the page's one window is told when its bundle loads.
 */
if (typeof window !== 'undefined' && typeof window.customElements !== 'undefined') {
  const { defineDropdownElements } = await import('./src/platform/webui/client/components/dropdown/index.js');
  defineDropdownElements(window);
  const { defineSearchElement } = await import('./src/platform/webui/client/components/searchbox/index.js');
  defineSearchElement(window);
}
