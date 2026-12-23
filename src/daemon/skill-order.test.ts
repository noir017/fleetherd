import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import { ORDER_FILE, skillOrder } from './skill-order.js';
import { recordSkillUse, skillDir } from './skills-store.js';

const makeTempDir = useTempDirs();
const DAY = 24 * 3_600_000;
const T0 = Date.parse('2026-12-01T00:00:00Z');

function use(dir: string, name: string, times: number, at: number): void {
  fs.mkdirSync(skillDir(name, dir), { recursive: true });
  for (let i = 0; i < times; i++) recordSkillUse(name, 'cc', 'read', dir, at);
}

describe('skillOrder', () => {
  it('puts what was used in the last four weeks first, then by how often, then by name', () => {
    const dir = makeTempDir('skill-order-');
    use(dir, 'once-popular', 9, T0 - 40 * DAY);
    use(dir, 'vlt', 2, T0 - DAY);
    use(dir, 'server-ops', 5, T0 - 20 * DAY);
    use(dir, 'mail', 2, T0 - 3 * DAY);
    expect(skillOrder(dir, T0)).toEqual(['server-ops', 'mail', 'vlt', 'once-popular']);
  });

  it('holds for a day whatever is used meanwhile, across a restart of the gateway too', async () => {
    const dir = makeTempDir('skill-order-');
    use(dir, 'a', 2, T0);
    use(dir, 'b', 1, T0);
    expect(skillOrder(dir, T0)).toEqual(['a', 'b']);
    use(dir, 'b', 5, T0 + 1);
    expect(skillOrder(dir, T0 + DAY - 1)).toEqual(['a', 'b']);

    // A new process: nothing in memory, the same file.
    vi.resetModules();
    const again = await import('./skill-order.js');
    expect(again.skillOrder(dir, T0 + DAY - 1)).toEqual(['a', 'b']);
    expect(again.skillOrder(dir, T0 + DAY)).toEqual(['b', 'a']);
  });

  it('is empty with no usage records, and takes a damaged file again', () => {
    const none = makeTempDir('skill-order-');
    expect(skillOrder(none, T0)).toEqual([]);
    expect(fs.existsSync(path.join(none, ORDER_FILE))).toBe(false);
    const dir = makeTempDir('skill-order-');
    use(dir, 'a', 1, T0);
    fs.writeFileSync(path.join(dir, ORDER_FILE), '{"at": 1');
    expect(skillOrder(dir, T0)).toEqual(['a']);
  });
});
