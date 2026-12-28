// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { IteratePanelDetail, IteratePanelEntry, IteratePanelItem } from '../../../../workbench.js';
import { sampleItem, sampleIteration } from '../../../iterate.test-helpers.js';
import { setLocale } from '../../i18n/index.js';
import { NOW, rig, type Rig, settle, text } from './rig.test-helpers.js';
import { waitText } from './queue.js';

let r: Rig | undefined;

beforeEach(() => setLocale('en'));
afterEach(async () => {
  r?.stop();
  r = undefined;
  document.body.innerHTML = '';
  await settle();
});

const start = async (d: IteratePanelDetail) => {
  r = await rig();
  r.panel.put(d);
  return r.page({ id: d.row.id });
};

describe('R5 waiting landHold reasons and queued overlap details', () => {
  it('renders landHold reasons on waiting items in EN and zh-CN without fabricating reasons for legacy items', async () => {
    const items: IteratePanelItem[] = [
      sampleItem(1, { doneAt: NOW - 60_000, landHold: { why: 'ask' } }),
      sampleItem(2, { doneAt: NOW - 50_000, landHold: { why: 'docs', files: ['src/a.ts'] } }),
      sampleItem(3, { doneAt: NOW - 40_000, landHold: { why: 'paths', files: ['src/other.ts', 'lib/x.ts'] } }),
      sampleItem(4, { doneAt: NOW - 30_000, landHold: { why: 'protected', files: ['AGENTS.md', '.env'] } }),
      sampleItem(5, { doneAt: NOW - 20_000, landHold: { why: 'checks', checks: ['npm test'] }, oldFailures: ['npm test'] }),
      sampleItem(6, { doneAt: NOW - 10_000 }), // legacy item without landHold
    ];
    const p = await start(sampleIteration({ shelf: items }));

    expect(text(p.$('[data-it-item="1"] [data-it-land-hold]'))).toContain('ask for every job');
    expect(text(p.$('[data-it-item="2"] [data-it-land-hold]'))).toContain('src/a.ts');
    expect(text(p.$('[data-it-item="3"] [data-it-land-hold]'))).toContain('src/other.ts, lib/x.ts');
    expect(text(p.$('[data-it-item="4"] [data-it-land-hold]'))).toContain('AGENTS.md, .env');
    expect(text(p.$('[data-it-item="5"] [data-it-land-hold]'))).toContain('npm test');
    // Does not duplicate the generic oldFailures line when landHold already explains baseline checks.
    expect(p.all('[data-it-item="5"] .it-note')).toHaveLength(1);
    // Legacy item without landHold must not fabricate a reason from current settings.
    expect(p.$('[data-it-item="6"] [data-it-land-hold]')).toBeNull();

    setLocale('zh-CN');
    r!.stop();
    document.body.innerHTML = '';
    const zh = await start(sampleIteration({ shelf: items }));
    expect(text(zh.$('[data-it-item="1"] [data-it-land-hold]'))).toContain('全部等你收');
    expect(text(zh.$('[data-it-item="2"] [data-it-land-hold]'))).toContain('src/a.ts');
    expect(text(zh.$('[data-it-item="3"] [data-it-land-hold]'))).toContain('超出指定目录');
    expect(text(zh.$('[data-it-item="4"] [data-it-land-hold]'))).toContain('受保护文件');
    expect(text(zh.$('[data-it-item="5"] [data-it-land-hold]'))).toContain('基线检查已失败');
    expect(zh.$('[data-it-item="6"] [data-it-land-hold]')).toBeNull();
  });

  it('distinguishes waiting actual overlap, doing planned overlap, in-place serialization, and undeclared touches', () => {
    const entries: IteratePanelEntry[] = [
      { n: 1, title: 'Waiting job', state: 'waiting', source: 'main', at: NOW, crossable: false, check: { need: true, open: false }, item: sampleItem(1, { changed: ['src/a.ts'] }) },
      { n: 2, title: 'Doing job', state: 'doing', source: 'main', at: NOW, crossable: false, check: { need: true, open: false }, touches: ['src/'] },
    ];

    setLocale('en');
    expect(waitText({ why: 'entry', n: 1, paths: ['src/a.ts'], basis: 'actual' }, entries, NOW, 'UTC', 'main')).toContain('src/a.ts');
    expect(waitText({ why: 'entry', n: 1, paths: ['src/a.ts'], basis: 'actual' }, entries, NOW, 'UTC', 'main')).toContain('actual');
    expect(waitText({ why: 'entry', n: 2, paths: ['src/a.ts'], basis: 'planned' }, entries, NOW, 'UTC', 'main')).toContain('estimated');
    expect(waitText({ why: 'entry', n: 1 }, entries, NOW, 'UTC', undefined)).not.toMatch(/overlap|same place/i);
    expect(waitText({ why: 'alone' }, entries, NOW, 'UTC', 'main')).not.toMatch(/overlap/i);

    setLocale('zh-CN');
    expect(waitText({ why: 'entry', n: 1, paths: ['src/a.ts'], basis: 'actual' }, entries, NOW, 'UTC', 'main')).toContain('实际改动重叠');
    expect(waitText({ why: 'entry', n: 2, paths: ['src/a.ts'], basis: 'planned' }, entries, NOW, 'UTC', 'main')).toContain('预估改动重叠');
    expect(waitText({ why: 'entry', n: 1 }, entries, NOW, 'UTC', undefined)).toBe('等你先定第 1 件怎么办');
  });
});
