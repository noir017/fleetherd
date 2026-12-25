import { afterEach, describe, expect, it, vi } from 'vitest';
import { setLocale } from '../../../i18n/index.js';
import type { OpenEditorOptions } from '../../../plugins/api.js';
import { ApiError } from '../../../services/api.js';
import {
  openTurnDiffSideBySide,
  turnAwayText,
  type OpenTurnDiffOptions,
  type TurnDiffEditorInput,
  type TurnDiffOutcome,
} from './turn-diff.js';

describe('transcript/turn-diff', () => {
  afterEach(() => setLocale('en'));

  it('names the machine a turn could not be read on, in the page’s language', () => {
    const each = (): string[] => [
      turnAwayText({ host: 'devbox', why: 'offline' }),
      turnAwayText({ host: 'devbox', why: 'removed' }),
      turnAwayText({ host: 'devbox', why: 'unreadable' }),
      turnAwayText({ host: 'local', why: 'unreadable' }),
    ];
    expect(each()).toEqual([
      'This turn ran on devbox, which does not answer right now.',
      'This turn ran on devbox, which is no longer in the gateway’s configuration.',
      'The snapshots of this turn could not be read on devbox.',
      'The snapshots of this turn could not be read on the gateway’s machine.',
    ]);
    setLocale('zh-CN');
    expect(each()).toEqual([
      '这一轮是在 devbox 上跑的，这台机器现在没有回应。',
      '这一轮是在 devbox 上跑的，这台机器已经不在网关的配置里了。',
      '读不到 devbox 上这一轮的快照。',
      '读不到网关所在机器上这一轮的快照。',
    ]);
  });

  it('opens a single-file turn change in a right-hand split diff editor', async () => {
    const fetchStatus = vi.fn(async () => ({
      ok: true,
      files: [{ path: 'src/app.ts', status: 'modified' }],
    }));
    const opened: Array<{ input: TurnDiffEditorInput; opts?: OpenEditorOptions }> = [];

    const { opened: count } = await openTurnDiffSideBySide({
      topicId: 't-1',
      turn: 3,
      panelId: 'topic-panel-1',
      fetchStatus,
      openDiffEditor: (input, opts) => {
        opened.push({ input, opts });
      },
    });

    expect(count).toBe(1);
    expect(fetchStatus).toHaveBeenCalledWith('/api/turn-changes/status?t=t-1&turn=3');
    expect(opened).toEqual([
      {
        input: {
          topicId: 't-1',
          path: 'src/app.ts',
          ref: 'turn 3',
          source: {
            title: 'Turn 3 changes',
            fileUrl: '/api/turn-changes/file?t=t-1&turn=3',
          },
        },
        opts: {
          position: { referencePanel: 'topic-panel-1', direction: 'right' },
          preview: false,
        },
      },
    ]);
  });

  it('opens multi-file turn changes with first file split right and subsequent files as tabs in that group', async () => {
    const fetchStatus = vi.fn(async () => ({
      ok: true,
      files: [
        { path: 'src/a.ts' },
        { path: 'src/b.ts' },
        { path: 'src/c.ts' },
      ],
    }));
    const opened: Array<{ input: TurnDiffEditorInput; opts?: OpenEditorOptions }> = [];

    const { opened: count } = await openTurnDiffSideBySide({
      topicId: 't-multi',
      turn: 2,
      fetchStatus,
      openDiffEditor: (input, opts) => {
        opened.push({ input, opts });
      },
      maxFiles: 2,
    });

    expect(count).toBe(2);
    expect(opened[0]?.input.path).toBe('src/a.ts');
    expect(opened[0]?.opts).toEqual({
      position: { group: 'main', direction: 'right' },
      preview: false,
    });
    expect(opened[1]?.input.path).toBe('src/b.ts');
    expect(opened[1]?.opts).toEqual({ preview: false });
  });

  it('falls back to fallbackCommand when openDiffEditor throws and returns 0 on empty/error status', async () => {
    const fallbackCommand = vi.fn();
    const { opened: count } = await openTurnDiffSideBySide({
      topicId: 't-fb',
      turn: 1,
      fetchStatus: async () => ({ ok: true, files: [{ path: 'README.md' }] }),
      openDiffEditor: () => {
        throw new Error('diff editor not registered');
      },
      fallbackCommand,
    });
    expect(count).toBe(1);
    expect(fallbackCommand).toHaveBeenCalledTimes(1);

    const { opened: empty } = await openTurnDiffSideBySide({
      topicId: 't-empty',
      turn: 1,
      fetchStatus: async () => ({ ok: false, files: [] }),
      openDiffEditor: vi.fn(),
    });
    expect(empty).toBe(0);
  });

  describe('says what a press came to', () => {
    const press = (
      fetchStatus: OpenTurnDiffOptions['fetchStatus'],
      over: Partial<OpenTurnDiffOptions> = {},
    ): Promise<TurnDiffOutcome> =>
      openTurnDiffSideBySide({ topicId: 't-1', turn: 1, fetchStatus, openDiffEditor: vi.fn(), ...over });
    const files = (n: number): { path: string }[] => Array.from({ length: n }, (_, i) => ({ path: `f${i + 1}.ts` }));

    it('opens the first 8 of a longer list and counts them all', async () => {
      const openDiffEditor = vi.fn();
      expect(await press(async () => ({ ok: true, files: files(11) }), { openDiffEditor })).toEqual({ opened: 8, total: 11 });
      expect(openDiffEditor).toHaveBeenCalledTimes(8);
      expect(await press(async () => ({ ok: true, files: files(8) }))).toEqual({ opened: 8, total: 8 });
    });

    it('passes on that the list itself was cut short', async () => {
      expect(await press(async () => ({ ok: true, files: files(3), truncated: true }))).toEqual({
        opened: 3,
        total: 3,
        truncated: true,
      });
    });

    it('gives the reason of a list the gateway could not make, or of a request it refused', async () => {
      const text = 'the repository is no longer reachable on that machine';
      expect(await press(async () => ({ ok: false, text }))).toEqual({ opened: 0, total: 0, reason: text });
      const refused = new ApiError('GET failed (400)', 400, { error: 'a topic id and a turn number are required' });
      expect(await press(() => Promise.reject(refused))).toEqual({
        opened: 0,
        total: 0,
        reason: 'a topic id and a turn number are required',
      });
    });

    it('passes on which machine the list could not be read on', async () => {
      const away = { host: 'devbox', why: 'offline' } as const;
      expect(await press(async () => ({ ok: false, text: 'x', away }))).toEqual({ opened: 0, total: 0, reason: 'x', away });
    });

    it('gives no reason where there was none to be had', async () => {
      const none = { opened: 0, total: 0 };
      expect(await press(() => Promise.reject(new ApiError('GET failed (500)', 500, { error: 'internal error' })))).toEqual(none);
      expect(await press(() => Promise.reject(new TypeError('Failed to fetch')))).toEqual(none);
      expect(await press(async () => ({ ok: false, text: '  ' }))).toEqual(none);
    });

    it('does not count a file neither way of opening took, and goes on with the next', async () => {
      const openDiffEditor = vi.fn((input: TurnDiffEditorInput) => {
        if (input.path === 'f1.ts') throw new Error('no editor');
      });
      const fallbackCommand = vi.fn(() => Promise.reject(new Error('no such command')));
      expect(await press(async () => ({ ok: true, files: files(3) }), { openDiffEditor, fallbackCommand })).toEqual({
        opened: 2,
        total: 3,
      });
    });
  });
});
