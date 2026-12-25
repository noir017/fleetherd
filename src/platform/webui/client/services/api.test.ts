import { describe, expect, it, vi } from 'vitest';

import { ApiError, apiRefusal, createApiClient, pageFetch, post, sendLimit, setUnauthorizedListener, text } from './api.js';

describe('services/api', () => {
  it('text escapes HTML content and double quotes', () => {
    expect(text(null)).toBe('');
    expect(text(undefined)).toBe('');
    expect(text('<div title="a&b">hi</div>')).toBe('&lt;div title=&quot;a&amp;b&quot;&gt;hi&lt;/div&gt;');
  });

  it('sendLimit scales 15s + 1s per 16 KiB and caps at 3600s', () => {
    expect(sendLimit({})).toBe(15000);
    expect(sendLimit({ text: 'a'.repeat(16384) })).toBe(16000);
    const tenMiB = 'x'.repeat(10 * 1024 * 1024);
    // 36 MiB raw framed upload (~48 MiB base64) stays below the 3600 s ceiling.
    expect(
      sendLimit({
        text: '',
        files: Array.from({ length: 5 }, (_, i) => ({ name: `${i}.bin`, data: tenMiB })),
      }),
    ).toBeLessThan(3600000);
    expect(
      sendLimit({
        text: '',
        files: Array.from({ length: 6 }, (_, i) => ({ name: `${i}.bin`, data: tenMiB })),
      }),
    ).toBe(3600000);
  });

  it('post sends JSON or binary with locale header and retries 5xx', async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    let attempt = 0;
    const fetchFn = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      attempt++;
      if (attempt === 1) return new Response('err', { status: 502 });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const api = createApiClient({
      fetchFn,
      getLocaleFn: () => 'zh-CN',
      retryDelayMs: 1,
    });

    const res = await api.post('api/send', { text: 'hi' }, 1);
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(2);
    const headers = calls[0]?.init?.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers['X-Fleetherd-Locale']).toBe('zh-CN');

    const bytes = new Uint8Array([1, 2, 3]);
    await api.post('api/send', bytes, 0);
    const binHeaders = calls[2]?.init?.headers as Record<string, string>;
    expect(binHeaders['Content-Type']).toBe('application/octet-stream');
    expect(calls[2]?.init?.body).toBe(bytes);
  });

  it('keeps a refused request’s own reason, and only a refusal’s, beside the same message', async () => {
    const answers: Record<string, Response> = {
      '/api/schedules/edit': new Response(JSON.stringify({ ok: false, error: 'unknown model "x" for agent "cc"' }), { status: 400 }),
      '/api/schedules': new Response('<html>bad gateway</html>', { status: 502 }),
      '/api/topic': new Response(JSON.stringify({ error: 'boom' }), { status: 500 }),
    };
    const api = createApiClient({ fetchFn: vi.fn(async (p: RequestInfo | URL) => answers[String(p)]!) as typeof fetch });
    const edit = await api.postJson('/api/schedules/edit', {}).catch((e: unknown) => e);
    expect(edit).toBeInstanceOf(ApiError);
    expect((edit as ApiError).message).toBe('POST /api/schedules/edit failed (400)');
    expect(apiRefusal(edit)).toBe('unknown model "x" for agent "cc"');
    const list = await api.getJson('/api/schedules').catch((e: unknown) => e);
    expect([(list as ApiError).status, (list as ApiError).body, apiRefusal(list)]).toEqual([502, undefined, undefined]);
    // A server error's text is not an answer to the request: it still reads as one that did not get through.
    expect(apiRefusal(await api.getJson('/api/topic').catch((e: unknown) => e))).toBeUndefined();
    expect(apiRefusal(new Error('offline'))).toBeUndefined();
    // Another bundle's copy of the class is a different class: the shape is what is read.
    expect(apiRefusal(Object.assign(new Error('POST /x failed (409)'), { status: 409, body: { error: 'taken' } }))).toBe('taken');
  });

  it('post invokes onUnauthorized on 401 and does not retry 4xx', async () => {
    const onUnauthorized = vi.fn();
    const fetchFn = vi.fn(async () => new Response('no', { status: 401 }));
    const api = createApiClient({ fetchFn, getLocaleFn: () => 'en', retryDelayMs: 1, onUnauthorized });

    const res = await api.post('api/send', { text: 'x' }, 2);
    expect(res.status).toBe(401);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it('tells the page of every 401, by whichever way it was asked, and of nothing else', async () => {
    const heard = vi.fn();
    let status = 401;
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status })));
    setUnauthorizedListener(heard);
    try {
      const api = createApiClient({ getLocaleFn: () => 'en', retryDelayMs: 1 });
      const ways: Array<() => Promise<Response>> = [
        () => api.get('/api/skills'),
        () => api.post('/api/skills/op', {}),
        () => post('api/send', { text: 'x' }),
        () => pageFetch('api/launch', { credentials: 'same-origin' }),
      ];
      for (const [i, ask] of ways.entries()) {
        expect((await ask()).status).toBe(401);
        expect(heard).toHaveBeenCalledTimes(i + 1);
      }
      await expect(api.getJson('/api/skills')).rejects.toBeInstanceOf(ApiError);
      heard.mockClear();
      for (status of [200, 400, 403, 404, 500]) for (const ask of ways) await ask();
      vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))));
      for (const ask of ways) await expect(ask()).rejects.toThrow('Failed to fetch');
      expect(heard).not.toHaveBeenCalled();
    } finally {
      setUnauthorizedListener(undefined);
      vi.unstubAllGlobals();
    }
  });

  it('post aborts on timeout and retries short limits', async () => {
    let calls = 0;
    const fetchFn = vi.fn(
      (_url: RequestInfo | URL, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          calls++;
          if (calls === 1) {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
            return;
          }
          resolve(new Response('ok', { status: 200 }));
        }),
    );

    const api = createApiClient({ fetchFn, getLocaleFn: () => 'en', retryDelayMs: 1 });
    const res = await api.post('api/send', { text: 'hi' }, 1, 10);
    expect(res.status).toBe(200);
    expect(calls).toBe(2);
  });
});
