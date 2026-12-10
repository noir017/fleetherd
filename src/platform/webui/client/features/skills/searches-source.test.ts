import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '../../i18n/index.js';
import { createSkillSearchesSource } from './searches-source.js';

function apiAnswering(body: unknown) {
  const get = vi.fn(async () => body);
  return { api: { get, post: vi.fn() } as never, get };
}

describe('skill searches as notifications', () => {
  afterEach(() => setLocale('en'));

  it('reads its own route and turns misses and unread hits into two groups', async () => {
    const { api, get } = apiAnswering({
      enabled: true,
      searches: {
        misses: [
          { at: '2026-12-10T01:00:00.000Z', query: 'payments-api', agent: 'ag@laptop', hits: [] },
          { at: 'not a time', query: 'dropped', hits: [] },
          { at: '2026-12-09T01:00:00.000Z', query: '', hits: [] },
        ],
        unread: [{ at: '2026-12-08T01:00:00.000Z', query: 'deploy', hits: ['deploy-check', 'ci-workflows'] }],
      },
    });
    const groups = await createSkillSearchesSource().load(api);
    expect(get).toHaveBeenCalledWith('/api/skills/searches');
    expect(groups).toEqual([
      {
        id: 'skills.misses',
        title: 'Searches that found nothing',
        items: [
          {
            id: 'miss:2026-12-10T01:00:00.000Z:ag@laptop:payments-api',
            at: Date.parse('2026-12-10T01:00:00.000Z'),
            title: 'payments-api',
            meta: 'ag@laptop',
          },
        ],
      },
      {
        id: 'skills.unread',
        title: 'Found, but not opened',
        items: [
          {
            id: 'unread:2026-12-08T01:00:00.000Z::deploy',
            at: Date.parse('2026-12-08T01:00:00.000Z'),
            title: 'deploy',
            meta: 'deploy-check, ci-workflows',
          },
        ],
      },
    ]);
  });

  it('titles the groups in the page language', async () => {
    setLocale('zh-CN');
    const { api } = apiAnswering({ enabled: true, searches: { misses: [], unread: [] } });
    const groups = await createSkillSearchesSource().load(api);
    expect(groups.map((g) => g.title)).toEqual(['无结果的搜索', '已搜到但未打开']);
  });

  it('has nothing to say when the gateway offers no skills', async () => {
    expect(await createSkillSearchesSource().load(apiAnswering({ enabled: false }).api)).toEqual([]);
    expect(await createSkillSearchesSource().load(apiAnswering({ enabled: true }).api)).toEqual([]);
  });
});
