// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import type { FilesHttpClient } from './helpers.js';
import { freeName, sizeText, Uploader, type SameNameAnswer, type SameNameQuestion, type UploadSummary } from './upload.js';

const DIR = '/workspace/notes';

function setup(o: {
  there?: Array<[string, boolean]>;
  answers?: Array<SameNameAnswer | null>;
  limit?: number;
  /** What each send answers, in order; 200 after that. */
  statuses?: number[];
}) {
  const questions: SameNameQuestion[] = [];
  const sent: Array<{ name: string; overwrite: boolean }> = [];
  const statuses = [...(o.statuses ?? [])];
  const answers = [...(o.answers ?? [])];
  const http = {
    get: vi.fn(async () => ({
      ok: true,
      status: 200,
      body: { ok: true, entries: (o.there ?? []).map(([name, dir]) => ({ name, dir })) },
    })),
    post: vi.fn(),
  } as unknown as FilesHttpClient;
  let ended: (s: UploadSummary) => void = () => undefined;
  const end = new Promise<UploadSummary>((resolve) => {
    ended = resolve;
  });
  const send = vi.fn(async (url: string) => {
    const q = new URL(url, 'http://gw.test').searchParams;
    sent.push({ name: q.get('path')!.slice(DIR.length + 1), overwrite: q.get('overwrite') === '1' });
    const status = statuses.shift() ?? 200;
    return { status, body: status === 200 ? { ok: true } : { ok: false, error: `refused ${status}` } };
  });
  const uploader = new Uploader({
    http,
    send,
    t: (key, vars) => (vars ? `${key} ${JSON.stringify(vars)}` : key),
    errorText: (res) => String(res.body.error),
    limit: () => o.limit,
    ask: async (q) => {
      questions.push(q);
      return answers.shift() ?? null;
    },
    onChange: vi.fn(),
    onEnd: (s) => ended(s),
  });
  const upload = (...files: Array<[string, number]>): Promise<UploadSummary> => {
    uploader.add('local', DIR, files.map(([name, size]) => new File([new Uint8Array(size)], name)));
    return end;
  };
  return { uploader, upload, questions, sent, send };
}

const one = (choice: SameNameAnswer['choice'], all = false): SameNameAnswer => ({ choice, all });

describe('uploading into a folder', () => {
  it('sends what has a free name without asking, never as an overwrite', async () => {
    const h = setup({ there: [['other.txt', false]] });
    expect(await h.upload(['a.txt', 3], ['b.txt', 0])).toMatchObject({ done: 2, skipped: 0, failed: [], cancelled: false });
    expect(h.questions).toEqual([]);
    expect(h.sent).toEqual([
      { name: 'a.txt', overwrite: false },
      { name: 'b.txt', overwrite: false },
    ]);
  });

  it('asks about a taken name: replaces, keeps both, or skips, as told', async () => {
    const h = setup({
      there: [['a.txt', false], ['a (1).txt', false], ['b.txt', false], ['c.txt', false]],
      answers: [one('keep'), one('overwrite'), one('skip')],
    });
    const s = await h.upload(['a.txt', 1], ['b.txt', 1], ['c.txt', 1]);
    expect(h.questions.map((q) => [q.name, q.keepAs, q.more])).toEqual([
      ['a.txt', 'a (2).txt', 2],
      ['b.txt', 'b (1).txt', 1],
      ['c.txt', 'c (1).txt', 0],
    ]);
    expect(h.sent).toEqual([
      { name: 'a (2).txt', overwrite: false },
      { name: 'b.txt', overwrite: true },
    ]);
    expect(s).toMatchObject({ done: 2, skipped: 1 });
  });

  it('takes one answer for all, but never puts a file where a folder is', async () => {
    const h = setup({
      there: [['a.txt', false], ['b.txt', false], ['docs', true]],
      answers: [one('overwrite', true), one('keep')],
    });
    await h.upload(['a.txt', 1], ['b.txt', 1], ['docs', 1]);
    expect(h.questions.map((q) => [q.name, q.isDir])).toEqual([['a.txt', false], ['docs', true]]);
    expect(h.sent).toEqual([
      { name: 'a.txt', overwrite: true },
      { name: 'b.txt', overwrite: true },
      { name: 'docs (1)', overwrite: false },
    ]);
  });

  it('sends nothing when the question is closed', async () => {
    const h = setup({ there: [['b.txt', false]], answers: [null] });
    expect(await h.upload(['a.txt', 1], ['b.txt', 1])).toMatchObject({ done: 0, cancelled: true });
    expect(h.sent).toEqual([]);
  });

  it('asks again when something took the name since the folder was listed', async () => {
    const h = setup({ statuses: [409], answers: [one('keep')] });
    expect(await h.upload(['a.txt', 1])).toMatchObject({ done: 1 });
    expect(h.sent).toEqual([
      { name: 'a.txt', overwrite: false },
      { name: 'a (1).txt', overwrite: false },
    ]);
  });

  it('keeps two files of one name apart: a phone calls every photo image.jpg', async () => {
    const h = setup({});
    await h.upload(['image.jpg', 1], ['image.jpg', 2], ['image.jpg', 3]);
    expect(h.questions).toEqual([]);
    expect(h.sent.map((f) => f.name)).toEqual(['image.jpg', 'image (1).jpg', 'image (2).jpg']);
  });

  it('says that a file this large cannot replace one, when that is why it was refused', async () => {
    const h = setup({ there: [['a.bin', false]], answers: [one('overwrite')] });
    h.send.mockResolvedValueOnce({ status: 400, body: { ok: false, error: 'in English', replaceLimit: 8 << 20 } as never });
    expect((await h.upload(['a.bin', 5])).failed).toEqual([{ name: 'a.bin', reason: 'files.uploadNoReplace {"max":"8 MB"}' }]);
  });

  it('does not send a file over the limit, says so, and goes on past one that failed', async () => {
    const h = setup({ limit: 10, statuses: [400] });
    const s = await h.upload(['big.bin', 11], ['a.txt', 1], ['b.txt', 10]);
    expect(h.sent.map((f) => f.name)).toEqual(['a.txt', 'b.txt']);
    expect(s.done).toBe(1);
    expect(s.failed).toEqual([
      { name: 'big.bin', reason: 'files.uploadTooBig {"size":"11 B","max":"10 B"}' },
      { name: 'a.txt', reason: 'refused 400' },
    ]);
  });

  it('stops where it is when cancelled', async () => {
    const h = setup({});
    h.send.mockImplementationOnce(
      (...args: unknown[]) =>
        new Promise((_resolve, reject) => {
          (args[3] as AbortSignal).addEventListener('abort', () => reject(new Error('aborted')));
          queueMicrotask(() => h.uploader.cancel());
        }),
    );
    expect(await h.upload(['a.txt', 1], ['b.txt', 1])).toMatchObject({ done: 0, failed: [], cancelled: true });
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.uploader.progress).toBeNull();
  });

  it('names a copy before the extension, and a size in the unit it is read in', () => {
    expect(freeName('.env', (n) => n === '.env')).toBe('.env (1)');
    expect(freeName('a.tar.gz', () => false)).toBe('a.tar (1).gz');
    expect([512, 2048, 8 << 20, 26_500_000].map(sizeText)).toEqual(['512 B', '2 KB', '8 MB', '25 MB']);
  });
});
