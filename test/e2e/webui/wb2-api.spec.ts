import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, expect, loginViaUi } from './fixtures.js';
import { startGateway, type GatewayHandle } from './harness.js';
import { seedTopics } from './seed.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PKG_VERSION = (JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string }).version;

let gateway: GatewayHandle;
let seededIds: Record<string, string> = {};

const ACTIVE_TOPIC = 'API workbench topic';
const NEW_TOPIC = 'Fresh setup topic';
const MOBILE_NEW_TOPIC = 'Fresh mobile topic';

test.beforeAll(async () => {
  gateway = await startGateway();
  fs.mkdirSync(path.join(gateway.workDir, 'sub-a', 'nested'), { recursive: true });
  fs.mkdirSync(path.join(gateway.workDir, 'sub-b'), { recursive: true });
  fs.writeFileSync(path.join(gateway.workDir, 'README.md'), '# Modified README\n\nUpdated for git badge check.\n');
  fs.writeFileSync(path.join(gateway.workDir, 'untracked.txt'), 'new file\n');
  const seeded = await seedTopics(gateway, [
    { title: ACTIVE_TOPIC, message: 'Check status permissions and file git badges', mode: 'rich' },
    { title: NEW_TOPIC },
    { title: MOBILE_NEW_TOPIC },
  ]);
  seededIds = seeded.topics;
});

test.afterAll(async () => {
  await gateway?.stop();
});

test.describe('wb2-api: desktop workbench integrations', () => {

  test('desktop: status bar version, inline new topic agent + folder picker, file git badges, and permission switcher', async ({ page }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);

    // 5. Status bar displays v<package.json version>
    const versionEl = page.locator('[data-status-id="status.version"]');
    await expect(versionEl).toBeVisible();
    await expect(versionEl).toContainText(`v${PKG_VERSION}`);

    // 1. New topic shows agent cards AND inline folder browser on the same page; both can be picked in any order
    const newId = seededIds[NEW_TOPIC];
    expect(newId).toBeTruthy();
    await page.goto(`${gateway.baseUrl}/?t=${newId}`);
    const launchEl = page.locator('.wb-topic-editor .launch');
    await expect(launchEl.locator('.agent-card.def')).toBeVisible();
    await expect(page.locator('.wb-topic-editor .launch .launch-dirs')).toHaveCount(0);
    const picker = launchEl.locator('.launch-wd .wd-picker');
    await expect(picker).toBeVisible();
    await expect(picker.locator('.wd-cur')).toHaveCount(0);
    await expect(picker.locator('.wd-bar .wd-pick-bar')).toBeVisible();
    const agentRow = launchEl.locator('.launch-choice');
    const agentChangeBtn = launchEl.locator('[data-launch-unfold="agents"]');
    const wdChangeBtn = picker.locator('[data-launch-unfold="workdir"]');
    await expect(agentRow).toBeHidden();
    await expect(wdChangeBtn).toBeHidden();

    // Browse into sub-a, see nested, then go Up without leaving the page
    await picker.locator('.wd-open').filter({ hasText: 'sub-a' }).first().click();
    await expect(picker.locator('.wd-row').filter({ hasText: 'nested' })).toBeVisible();
    await expect(agentRow).toBeHidden();
    await expect(wdChangeBtn).toBeHidden();
    await picker.locator('.wd-up').click();
    await expect(picker.locator('.wd-row').filter({ hasText: 'sub-a' })).toBeVisible();

    // Pick agent beta in place (resets browser to beta's root and shows model switch immediately)
    const agentSetupReq = page.waitForRequest((req) => req.url().includes('/api/topics/setup') && req.method() === 'POST');
    await launchEl.locator('.agent-card[data-agent="beta"]').click();
    const agentReq = await agentSetupReq;
    expect(agentReq.postDataJSON()).toMatchObject({ topic: newId, agent: 'beta' });
    await expect(launchEl.locator('.agent-card[data-agent="beta"]')).toHaveClass(/\bdef\b/);
    await expect(launchEl.locator('.launch-agents')).toBeHidden();
    await expect(agentRow).toBeVisible();
    await expect(agentChangeBtn).toBeVisible();
    await expect(picker.locator('.wd-body')).toBeVisible();
    await expect(wdChangeBtn).toBeHidden();
    await expect(launchEl.locator('.launch-choice-agent')).toContainText('beta');
    await expect(page.locator('.wb-topic-editor #composer-model .st-model:not(.st-opt)')).toBeVisible();
    await expect(page.locator('.wb-topic-editor #status .st-perm')).toBeVisible();

    // Pick folder sub-a on the same page
    const subAPath = path.join(gateway.workDir, 'sub-a');
    const dirSetupReq = page.waitForRequest((req) => req.url().includes('/api/topics/setup') && req.method() === 'POST');
    await picker.locator('.wd-row').filter({ hasText: 'sub-a' }).locator('.wd-choose').click();
    const dirReq = await dirSetupReq;
    expect(dirReq.postDataJSON()).toMatchObject({ topic: newId, agent: 'beta', cwd: subAPath });
    await expect(picker.locator('.wd-selected .wd-path')).toContainText(subAPath);
    await expect(picker.locator('.wd-body')).toBeHidden();
    await expect(picker.locator('.wd-hint')).toBeHidden();
    await expect(wdChangeBtn).toBeVisible();
    // Clicking Agent Change unfolds only agent cards; workdir stays folded
    await agentChangeBtn.click();
    await expect(launchEl.locator('.launch-agents')).toBeVisible();
    await expect(agentRow).toBeHidden();
    await expect(picker.locator('.wd-body')).toBeHidden();
    // Clicking Workdir Change unfolds workdir body and restores hint
    await wdChangeBtn.click();
    await expect(picker.locator('.wd-body')).toBeVisible();
    await expect(picker.locator('.wd-hint')).toBeVisible();
    await expect(wdChangeBtn).toBeHidden();
    await expect(page.locator('.wb-topic-editor .m')).toHaveCount(0);


    // Send first message and verify the topic runs in beta at sub-a
    await page.locator('.wb-topic-editor #input').fill('Launch check message');
    await page.locator('.wb-topic-editor #composer button[type="submit"]').click();
    await expect(page.locator('.wb-topic-editor .m').filter({ hasText: 'Launch check message' })).toBeVisible();
    await expect(page.locator('.wb-topic-editor .launch')).toHaveCount(0);
    await expect(page.locator('.wb-topic-editor #log')).toContainText('echo(beta): Launch check message', { timeout: 15_000 });
    const promptLog = fs.readFileSync(gateway.promptLogFile, 'utf8');
    expect(promptLog).toContain('Launch check message');

    // 3. File tree shows git status badges (M for modified README.md, ? for untracked.txt)
    const activeId = seededIds[ACTIVE_TOPIC];
    expect(activeId).toBeTruthy();
    await page.goto(`${gateway.baseUrl}/?t=${activeId}`);
    await expect(page.locator('.wb-topic-editor .m').first()).toBeVisible();

    await page.locator('.wb-activity-item[data-activity-id="files"]').click();
    await expect(page.locator('.fh-files-tool')).toBeVisible();
    const readmeRow = page.locator('.fh-files-tree-wrap .fh-tree-row').filter({ hasText: 'README.md' }).first();
    await expect(readmeRow.locator('[data-git-status="M"]')).toBeVisible();
    const untrackedRow = page.locator('.fh-files-tree-wrap .fh-tree-row').filter({ hasText: 'untracked.txt' }).first();
    await expect(untrackedRow.locator('[data-git-status="?"]')).toBeVisible();

    // 4. Status row shows permission chip and switches via /setting permissions.<agent> <level>
    const permBtn = page.locator('.wb-topic-editor #status .st-perm');
    await expect(permBtn).toBeVisible();
    await permBtn.click();
    const pop = page.locator('.wb-topic-editor #model-pop');
    await expect(pop).toBeVisible();
    const askOpt = pop.locator('.mp-opt[data-v="ask"]');
    await expect(askOpt).toBeVisible();
    const sendReq = page.waitForRequest((r) => r.url().includes('/api/send') && r.method() === 'POST');
    await askOpt.click();
    const sent = await sendReq;
    expect(String((sent.postDataJSON() as { text?: string }).text ?? '')).toMatch(/^\/setting permissions\.\S+ ask$/);
    await expect(permBtn).toContainText('ask');
  });
});

test.describe('wb2-api: mobile workbench integrations', () => {
  test('mobile: inline new topic agent + folder picker and status permission chip render cleanly', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);

    await page.locator('#expand-sidebar').click();
    const activeRow = page.locator('.wb-sidebar .topic-item').filter({ hasText: ACTIVE_TOPIC }).first();
    await expect(activeRow).toBeVisible();
    await activeRow.click();
    await expect(page.locator('.wb-sidebar')).not.toBeInViewport();
    await expect(page.locator('.wb-topic-editor #status .st-perm')).toBeVisible();

    await page.locator('#expand-sidebar').click();
    const freshRow = page.locator('.wb-sidebar .topic-item').filter({ hasText: MOBILE_NEW_TOPIC }).first();
    await expect(freshRow).toBeVisible();
    await freshRow.click();
    await expect(page.locator('.wb-sidebar')).not.toBeInViewport();
    const mobileLaunch = page.locator('.wb-topic-editor .launch');
    await expect(mobileLaunch.locator('.agent-card.def')).toBeVisible();
    await expect(page.locator('.wb-topic-editor .launch .launch-dirs')).toHaveCount(0);
    const mobilePicker = mobileLaunch.locator('.launch-wd .wd-picker');
    await expect(mobilePicker).toBeVisible();
    await expect(mobilePicker.locator('.wd-cur')).toHaveCount(0);
    await expect(mobilePicker.locator('.wd-bar .wd-pick-bar')).toBeVisible();
    const mobileAgentChange = mobileLaunch.locator('[data-launch-unfold="agents"]');
    const mobileWdChange = mobilePicker.locator('[data-launch-unfold="workdir"]');
    await expect(mobileLaunch.locator('.launch-choice')).toBeHidden();
    await expect(mobileWdChange).toBeHidden();
    const subAPath = path.join(gateway.workDir, 'sub-a');
    const mobileDirReq = page.waitForRequest((req) => req.url().includes('/api/topics/setup') && req.method() === 'POST');
    await mobilePicker.locator('.wd-row').filter({ hasText: 'sub-a' }).locator('.wd-choose').click();
    expect((await mobileDirReq).postDataJSON()).toMatchObject({ cwd: subAPath });
    await expect(mobilePicker.locator('.wd-selected .wd-path')).toContainText(subAPath);
    await expect(mobilePicker.locator('.wd-body')).toBeHidden();
    await expect(mobileWdChange).toBeVisible();
    await mobileLaunch.locator('.agent-card[data-agent="beta"]').click();
    await expect(mobileLaunch.locator('.launch-agents')).toBeHidden();
    await expect(mobileLaunch.locator('.launch-choice-agent')).toContainText('beta');
    await expect(mobileAgentChange).toBeVisible();
    await mobileAgentChange.click();
    await expect(mobileLaunch.locator('.launch-agents')).toBeVisible();
    await expect(mobilePicker.locator('.wd-body')).toBeHidden();
    await mobileWdChange.click();
    await expect(mobilePicker.locator('.wd-body')).toBeVisible();
    await expect(mobileWdChange).toBeHidden();
    await expect(page.locator('.wb-topic-editor #composer-model .st-model:not(.st-opt)')).toBeVisible();
    await expect(page.locator('.wb-topic-editor #status .st-perm')).toBeVisible();
  });
});
