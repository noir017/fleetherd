import { describe, expect, it } from 'vitest';
import { icon } from '../../../icons.js';
import { clockTitleHtml, runTitleParts, topicTitleHtml } from './title.js';

describe('features/topics title', () => {
  it('draws a leading ⏰ as the clock icon and escapes the rest', () => {
    expect(clockTitleHtml('⏰ Nightly <backup>')).toBe(`${icon('clock')} Nightly &lt;backup&gt;`);
    expect(clockTitleHtml('⏰️ Nightly')).toBe(`${icon('clock')} Nightly`);
    expect(clockTitleHtml('Not a run ⏰')).toBe('Not a run ⏰');
    expect(topicTitleHtml('[cc] ⏰ Nightly · 2026-12-09 08:00')).toBe(`[cc] ${icon('clock')} Nightly · 2026-12-09 08:00`);
    expect(topicTitleHtml('[cc] ops chat')).toBe('[cc] ops chat');
  });

  it('splits a run’s title into its task name and its time', () => {
    expect(runTitleParts('⏰ CI 失败汇总 · 2026-12-09 08:00')).toEqual({ name: 'CI 失败汇总', clock: '08:00', scheduled: true });
    expect(runTitleParts('⏰ Probe · 2026-12-09 11:28:28')).toEqual({ name: 'Probe', clock: '11:28', scheduled: true });
    expect(runTitleParts('⏰ Market watch · 2026-12-09')).toEqual({ name: 'Market watch', scheduled: true });
    expect(runTitleParts('⏰ A · B · 2026-12-09 08:00')).toEqual({ name: 'A · B', clock: '08:00', scheduled: true });
    expect(runTitleParts('⏰ renamed by hand')).toEqual({ name: 'renamed by hand', scheduled: true });
    expect(runTitleParts('⏰ A · B · 提醒')).toEqual({ name: 'A · B · 提醒', note: '提醒', scheduled: true });
    expect(runTitleParts('ordinary · 2026-12-09')).toEqual({ name: 'ordinary · 2026-12-09', scheduled: false });
  });
});
