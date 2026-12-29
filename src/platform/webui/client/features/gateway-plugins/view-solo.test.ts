// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { openPluginViewNewTab, parsePluginViewSoloQuery, pluginViewSoloUrl } from './view-solo.js';

describe('gateway-plugins view-solo (R02)', () => {
  it('builds and round-trips solo plugin view URLs including params and topic', () => {
    const url = pluginViewSoloUrl('https://host.example/app/?t=old&foo=bar#hash', {
      plugin: 'demo',
      view: 'board',
      topic: 't-42',
      title: 'My Board',
      params: { tab: 'metrics', limit: 10 },
    });
    const parsedUrl = new URL(url);
    expect(parsedUrl.searchParams.get('solo')).toBe('1');
    expect(parsedUrl.searchParams.get('t')).toBeNull();
    expect(parsedUrl.searchParams.get('foo')).toBeNull();
    expect(parsedUrl.hash).toBe('');

    const parsed = parsePluginViewSoloQuery(parsedUrl.search);
    expect(parsed).toEqual({
      plugin: 'demo',
      view: 'board',
      topic: 't-42',
      title: 'My Board',
      params: { tab: 'metrics', limit: 10 },
    });
  });

  it('returns null when solo!=1 or required params are missing', () => {
    expect(parsePluginViewSoloQuery('?pv_plugin=demo&pv_view=board')).toBeNull();
    expect(parsePluginViewSoloQuery('?solo=1&pv_plugin=demo')).toBeNull();
    expect(parsePluginViewSoloQuery('?solo=1&pv_view=board')).toBeNull();
    expect(parsePluginViewSoloQuery('?solo=1&t=abc')).toBeNull();
  });

  it('ignores malformed or non-object pv_params without failing', () => {
    expect(parsePluginViewSoloQuery('?solo=1&pv_plugin=demo&pv_view=board&pv_params=%7Bbad')).toEqual({
      plugin: 'demo',
      view: 'board',
    });
    expect(parsePluginViewSoloQuery('?solo=1&pv_plugin=demo&pv_view=board&pv_params=%5B1,2%5D')).toEqual({
      plugin: 'demo',
      view: 'board',
    });
  });

  it('opens a new tab with noopener and returns false when blocked', () => {
    const open = vi.fn().mockReturnValueOnce({} as Window).mockReturnValueOnce(null);
    const fakeWin = { location: { href: 'https://host.example/' }, open } as unknown as Window;

    expect(openPluginViewNewTab(fakeWin, { plugin: 'demo', view: 'board' })).toBe(true);
    expect(open).toHaveBeenCalledWith(
      expect.stringContaining('solo=1&pv_plugin=demo&pv_view=board'),
      '_blank',
      'noopener',
    );
    expect(openPluginViewNewTab(fakeWin, { plugin: 'demo', view: 'board' })).toBe(false);
  });
});
