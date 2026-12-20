import crypto from 'node:crypto';
import { test, expect, loginViaUi } from './fixtures.js';
import { startGateway, type GatewayHandle } from './harness.js';
import { seedTopics } from './seed.js';

let gateway: GatewayHandle;
let ids: Record<string, string> = {};
let cookie = '';

const TOPIC_A = 'Followed alpha';
const TOPIC_B = 'Followed beta';

function followed(url: string): string[] {
  return new URL(url).searchParams.getAll('t');
}

async function topicSays(topic: string, text: string): Promise<boolean> {
  const res = await fetch(`${gateway.baseUrl}/api/topic?t=${encodeURIComponent(topic)}`, { headers: { cookie } });
  if (!res.ok) return false;
  const data = (await res.json()) as { messages?: Array<{ own?: boolean; html?: string }> };
  return (data.messages ?? []).some((m) => !m.own && (m.html ?? '').includes(text));
}

test.describe('Web UI topics followed with no pane', () => {
  test.beforeAll(async () => {
    gateway = await startGateway();
    const seeded = await seedTopics(gateway, [
      { title: TOPIC_A, message: 'seed alpha message' },
      { title: TOPIC_B, message: 'seed beta message' },
    ]);
    ids = seeded.topics;
    cookie = seeded.cookie;
  });

  test.afterAll(async () => {
    await gateway?.stop();
  });

  test('keeps a topic no pane shows current on the same stream, and enters it without reopening the stream', async ({
    page,
  }) => {
    const idA = ids[TOPIC_A]!;
    const idB = ids[TOPIC_B]!;
    const streams: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('/api/events')) streams.push(r.url());
    });
    await loginViaUi(page, gateway.baseUrl, gateway.secret);
    await page.goto(`${gateway.baseUrl}/?t=${idA}`);
    await expect(page.locator('#log')).toContainText('seed alpha message', { timeout: 10_000 });

    // B was active a moment ago: once the page holds a copy of it, the one stream follows it too.
    await expect.poll(() => streams.some((u) => followed(u).includes(idB)), { timeout: 15_000 }).toBe(true);
    const last = streams.at(-1)!;
    expect(followed(last)[0]).toBe(idA);

    // A reply lands in B while A is on screen.
    const res = await fetch(`${gateway.baseUrl}/api/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ topic: idB, text: 'background ping', nonce: crypto.randomUUID() }),
    });
    expect(res.ok).toBe(true);
    await expect.poll(() => topicSays(idB, 'background ping'), { timeout: 15_000 }).toBe(true);
    await expect(page.locator('#log')).not.toContainText('background ping');
    // Let the reply's last edits reach the page.
    await page.waitForTimeout(2500);

    const before = streams.length;
    await page.locator(`.wb-sidebar [data-topic="${idB}"]`).click();
    await expect(page.locator('#log')).toContainText('background ping', { timeout: 1_000 });
    await expect(page.locator('#log')).toContainText('seed beta message');
    await expect(page.locator('#log')).not.toContainText('seed alpha message');
    await page.waitForTimeout(1_500);
    expect(streams.length).toBe(before);

    // And back: A is the one followed now.
    await page.locator(`.wb-sidebar [data-topic="${idA}"]`).click();
    await expect(page.locator('#log')).toContainText('seed alpha message', { timeout: 1_000 });
    await page.waitForTimeout(1_500);
    expect(streams.length).toBe(before);
  });
});
