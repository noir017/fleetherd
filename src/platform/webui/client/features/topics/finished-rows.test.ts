import { afterEach, describe, expect, it } from 'vitest';

import { setLocale } from '../../i18n/index.js';
import {
  FINISHED_PAGE_SIZE,
  managedFinishedBadge,
  renderCompactFinishedRowHtml,
} from './finished-rows.js';

describe('finished-rows', () => {
  afterEach(() => {
    setLocale('en');
  });

  it('maps managed finished badge codes to localized labels and tones', () => {
    expect(FINISHED_PAGE_SIZE).toBe(20);
    expect(managedFinishedBadge('work')).toEqual({ label: 'Work', tone: 'worker' });
    expect(managedFinishedBadge('worker')).toEqual({ label: 'Work', tone: 'worker' });
    expect(managedFinishedBadge('review')).toEqual({ label: 'Check', tone: 'reviewer' });
    expect(managedFinishedBadge('reviewer')).toEqual({ label: 'Check', tone: 'reviewer' });
    expect(managedFinishedBadge('pick')).toEqual({ label: 'Pick', tone: 'pick' });
    expect(managedFinishedBadge('manager')).toEqual({ label: 'Main Agent', tone: 'manager' });
    expect(managedFinishedBadge('landing')).toEqual({ label: 'Land', tone: 'pick' });
    expect(managedFinishedBadge('Custom')).toEqual({ label: 'Custom', tone: '' });
    expect(managedFinishedBadge('   ')).toEqual({ label: '', tone: '' });

    setLocale('zh-CN');
    expect(managedFinishedBadge('work')).toEqual({ label: '干活', tone: 'worker' });
    expect(managedFinishedBadge('review')).toEqual({ label: '验收', tone: 'reviewer' });
    expect(managedFinishedBadge('pick')).toEqual({ label: '挑活', tone: 'pick' });
    expect(managedFinishedBadge('manager')).toEqual({ label: '主 Agent', tone: 'manager' });
    expect(managedFinishedBadge('landing')).toEqual({ label: '合入', tone: 'pick' });
  });

  it('renders a compact finished row with generic wb-finished-* classes', () => {
    const html = renderCompactFinishedRowHtml({
      badgeLabel: 'Work',
      badgeTone: 'worker',
      title: 'Fix <bug>',
      finishedAt: 100_000,
      depth: 2,
      now: 160_000,
      hint: 'Work · Fix <bug>',
      attrs: 'data-managed-finished-topic="t1"',
      active: true,
    });
    expect(html).toContain('class="wb-finished-row on"');
    expect(html).toContain('class="wb-finished-role is-worker"');
    expect(html).toContain('class="wb-finished-title"');
    expect(html).toContain('class="wb-finished-age"');
    expect(html).toContain('Fix &lt;bug&gt;');
    expect(html).not.toContain('wb-iter-');
  });
});
