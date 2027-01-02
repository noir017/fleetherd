import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, loginViaUi, test } from './fixtures.js';
import { startGateway, type GatewayHandle } from './harness.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../..');
const GO_COLLAB_SRC = path.join(REPO_ROOT, 'examples', 'gateway-collab-go');
const TS_COLLAB_SRC = path.join(REPO_ROOT, 'examples', 'gateway-collab-typescript');
const SHOT_DIR = path.join(REPO_ROOT, 'test-results', 'a21-screenshots');

function findDescendantPids(rootPid: number, needle: string): number[] {
  const raw = execFileSync('ps', ['-eo', 'pid=,ppid=,stat=,args='], { encoding: 'utf8' });
  const byPpid = new Map<number, Array<{ pid: number; args: string }>>();
  for (const line of raw.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m || m[3]!.startsWith('Z')) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const list = byPpid.get(ppid);
    if (list) list.push({ pid, args: m[4]! });
    else byPpid.set(ppid, [{ pid, args: m[4]! }]);
  }
  const matched: number[] = [];
  const queue = [rootPid];
  const seen = new Set<number>([rootPid]);
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const child of byPpid.get(cur) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      if (child.args.includes(needle)) matched.push(child.pid);
      queue.push(child.pid);
    }
  }
  return matched;
}

test.describe('A21 collaborative gateway plugins E2E', () => {
  let tmpRoot = '';
  let goDir = '';
  let tsDir = '';
  let gateway: GatewayHandle;

  test.beforeAll(async () => {
    const goBin = path.join(GO_COLLAB_SRC, 'bin', 'collab-go');
    const tsEntry = path.join(TS_COLLAB_SRC, 'dist', 'index.js');
    if (!fs.existsSync(goBin) || !fs.existsSync(tsEntry)) {
      execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'test-sdk.mjs'), 'build-examples'], {
        cwd: REPO_ROOT,
        stdio: 'inherit',
      });
    }
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fleetherd-e2e-collab-'));
    goDir = path.join(tmpRoot, 'collab-go');
    tsDir = path.join(tmpRoot, 'collab-typescript');
    fs.cpSync(GO_COLLAB_SRC, goDir, { recursive: true });
    fs.cpSync(TS_COLLAB_SRC, tsDir, { recursive: true });
    fs.mkdirSync(SHOT_DIR, { recursive: true });

    gateway = await startGateway({
      title: 'fleetherd-collab-e2e',
      gatewayPlugins: [
        { path: goDir, enabled: true },
        { path: tsDir, enabled: true },
      ],
    });
  });

  test.afterAll(async () => {
    await gateway?.stop();
    if (tmpRoot) fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('lists both collab plugins, shows SIGKILL crash & recovery, updates peer.access live, desktop & mobile', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    await page.setViewportSize({ width: 1280, height: 800 });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);

    // Open Gateway Plugins page; both collab plugins appear and run with zero confirmation prompts.
    const actBtn = page.locator('.wb-activity-item[data-activity-id="gateway-plugins"]').first();
    await expect(actBtn).toBeVisible({ timeout: 15_000 });
    await actBtn.click();

    const view = page.locator('.fh-gwp-view');
    await expect(view).toBeVisible();
    const goRow = view.locator('[data-gwp-id="collab-go"]');
    const tsRow = view.locator('[data-gwp-id="collab-typescript"]');
    await expect(goRow).toBeVisible({ timeout: 15_000 });
    await expect(tsRow).toBeVisible({ timeout: 15_000 });

    await goRow.click();
    const editor = page.locator('.fh-gwp-editor');
    await expect(editor).toBeVisible();
    await editor.locator('[data-gwp-section="dev-info"] > summary').click();
    await expect(editor.locator('[data-gwp-service-provide="collab.go"]')).toBeVisible({ timeout: 10_000 });
    await expect(editor.locator('[data-gwp-service-use="collab.typescript"]')).toBeVisible();
    await page.screenshot({ path: path.join(SHOT_DIR, 'desktop-running.png'), fullPage: true });

    // SIGKILL collab-go and observe crash state + reason banner on the management page.
    const gwPid = gateway.pid()!;
    const goBinNeedle = path.join(goDir, 'bin', 'collab-go');
    let goPidBefore = 0;
    await expect
      .poll(() => {
        const pids = findDescendantPids(gwPid, goBinNeedle);
        goPidBefore = pids[0] ?? 0;
        return pids.length;
      }, { timeout: 10_000 })
      .toBe(1);

    process.kill(goPidBefore, 'SIGKILL');

    const reasonBanner = editor.locator('[data-gwp-reason-banner]');
    await expect
      .poll(
        async () => {
          await editor.locator('[data-gwp-detail-refresh]').click();
          return await reasonBanner.isVisible();
        },
        { timeout: 10_000, intervals: [100, 150, 200] }
      )
      .toBe(true);
    await expect(reasonBanner).toContainText(/SIGKILL|exit|crash|restart/i);
    await page.screenshot({ path: path.join(SHOT_DIR, 'desktop-crashed.png'), fullPage: true });

    // Wait for automatic recovery back to running (new PID, reason banner gone).
    await expect
      .poll(
        async () => {
          await editor.locator('[data-gwp-detail-refresh]').click();
          const pids = findDescendantPids(gwPid, goBinNeedle);
          const bannerGone = !(await reasonBanner.isVisible());
          return pids.length === 1 && pids[0] !== goPidBefore && bannerGone;
        },
        { timeout: 15_000, intervals: [250, 300, 500] }
      )
      .toBe(true);

    // Change peer.access from write to read in UI and verify collab-go receives settings.changed.
    const accessDropdown = editor.locator('[data-setting-key="peer.access"] fh-dropdown');
    await expect(accessDropdown).toContainText('write');
    await accessDropdown.click();
    await page.locator('[role="option"]', { hasText: 'read' }).click();
    await expect(accessDropdown).toContainText('read');
    await editor.locator('[data-gwp-save]').click();
    await expect(editor.locator('[data-gwp-section="settings"] .fh-gwp-banner')).toBeVisible({ timeout: 10_000 });

    await editor.locator('[data-gwp-section="logs"] > summary').click();
    await expect
      .poll(
        async () => {
          await editor.locator('[data-gwp-logs-refresh]').click();
          return (await editor.locator('[data-gwp-section="logs"]').textContent()) ?? '';
        },
        { timeout: 10_000, intervals: [200, 300, 500] }
      )
      .toContain('settings.changed: peer.access=read');
    await page.screenshot({ path: path.join(SHOT_DIR, 'desktop-recovered-settings.png'), fullPage: true });

    // Mobile viewport check + screenshot.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(200);
    const hasOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(hasOverflow).toBe(false);
    await page.screenshot({ path: path.join(SHOT_DIR, 'mobile-collab-plugins.png'), fullPage: true });

    expect(pageErrors).toEqual([]);
  });
});
