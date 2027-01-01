import { escapeHtml } from '../base/html.js';
import { getLocale } from '../i18n/index.js';

export interface SendLimitFile {
  readonly data: string;
  readonly name: string;
}

export interface SendLimitBody {
  readonly text?: string;
  readonly files?: readonly SendLimitFile[];
}

export interface ApiClientOptions {
  readonly fetchFn?: typeof fetch;
  readonly getLocaleFn?: () => string;
  readonly retryDelayMs?: number;
  /** A request was answered 401. Without it, whoever `setUnauthorizedListener` named is told. */
  readonly onUnauthorized?: () => void;
}

export interface ApiClient {
  post(path: string, body: unknown, tries?: number, limit?: number): Promise<Response>;
  get(path: string, init?: RequestInit): Promise<Response>;
  getJson<T>(path: string, init?: RequestInit): Promise<T>;
  postJson<T>(path: string, body: unknown, tries?: number, limit?: number): Promise<T>;
}

/** A non-2xx answer, with its body when that was JSON: a route that refuses a request says why there. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** The daemon's own sentence for a request it refused (`{ error }` in a 4xx body), if it gave one. */
export function apiRefusal(err: unknown): string | undefined {
  // By shape, not `instanceof`: the lazily loaded workbench bundle carries its own copy of this module.
  const { status, body } = (err && typeof err === 'object' ? err : {}) as { status?: unknown; body?: unknown };
  if (typeof status !== 'number' || status >= 500) return undefined;
  const error = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
  return typeof error === 'string' && error ? error : undefined;
}

async function failed(method: string, path: string, res: Response): Promise<never> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  throw new ApiError(`${method} ${path} failed (${res.status})`, res.status, body);
}

let unauthorizedListener: (() => void) | undefined;

/**
 * Who hears of every 401 this module sees: main.ts, which owns the login gate. The extras chunk has
 * a copy of this module that nobody listens to, so its features take the page's `post`, `api` or
 * `pageFetch` as deps.
 */
export function setUnauthorizedListener(listener: (() => void) | undefined): void {
  unauthorizedListener = listener;
}

/** Told of a request as it goes out; what it returns, of how it ended and after how long. */
type RequestListener = (url: string, tries: number) => (status: number, ms: number) => void;

let requestListener: RequestListener | undefined;

/** Who hears how every request went (services/usage.ts). As above, the extras chunk's copy tells nobody. */
export function setRequestListener(listener: RequestListener | undefined): void {
  requestListener = listener;
}

/** Status 0: no answer, a limit run out (`gaveUp`) included. 200 for one called off: that is no failure. */
async function told(
  url: string,
  tries: number,
  asked: () => Promise<Response>,
  gaveUp: () => boolean = () => false,
): Promise<Response> {
  const ended = requestListener?.(url, tries);
  if (!ended) return asked();
  const from = performance.now();
  try {
    const res = await asked();
    ended(res.status, performance.now() - from);
    return res;
  } catch (err) {
    if (!gaveUp() && (err as Error | undefined)?.name === 'AbortError') ended(200, 0);
    else ended(0, performance.now() - from);
    throw err;
  }
}

/** `fetch`, for a request made without an ApiClient: its 401 is heard like any other. */
export const pageFetch: typeof fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
  const res = await told(url, 1, () => fetch(input, init));
  if (res.status === 401) unauthorizedListener?.();
  return res;
};

export function text(s: unknown): string {
  return escapeHtml(s);
}

export function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// 15 s + 1 s per 16 KiB (~128 kbps), capped at 3600 s (matches server.ts requestTimeout, covers 36 MiB MAX_BODY_BYTES).
export function sendLimit(body: SendLimitBody): number {
  let n = (body.text || '').length;
  const files = body.files || [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    if (file) n += file.data.length + file.name.length;
  }
  return Math.min(3600000, 15000 + Math.round(n / 16.384));
}

function localeHeader(getLocaleFn: () => string): Record<string, string> {
  try {
    const loc = getLocaleFn();
    return loc ? { 'X-Fleetherd-Locale': loc } : {};
  } catch {
    return {};
  }
}

export function createApiClient(options: ApiClientOptions = {}): ApiClient {
  const fetchFn = options.fetchFn ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const getLocaleFn = options.getLocaleFn ?? getLocale;
  const retryDelayMs = options.retryDelayMs ?? 700;
  const onUnauthorized = options.onUnauthorized ?? (() => unauthorizedListener?.());

  function post(path: string, body: unknown, tries = 0, limit = 0, nth = 1): Promise<Response> {
    // Built first: JSON.stringify can throw synchronously before any timer or request is armed.
    const bytes = ArrayBuffer.isView(body);
    const headers: Record<string, string> = {
      'Content-Type': bytes ? 'application/octet-stream' : 'application/json',
      ...localeHeader(getLocaleFn),
    };
    const init: RequestInit = {
      method: 'POST',
      headers,
      body: bytes ? (body as BodyInit) : JSON.stringify(body),
      credentials: 'same-origin',
    };
    let expired = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (limit && typeof AbortController === 'function') {
      const ctl = new AbortController();
      init.signal = ctl.signal;
      timer = setTimeout(() => {
        expired = true;
        ctl.abort();
      }, limit);
    }
    return told(path, nth, () => fetchFn(path, init), () => expired).then(
      (res) => {
        if (timer !== undefined) clearTimeout(timer);
        if (res.status === 401) onUnauthorized();
        if (!res.ok && res.status >= 500 && tries > 0) {
          return wait(retryDelayMs).then(() => post(path, body, tries - 1, limit, nth + 1));
        }
        return res;
      },
      (err) => {
        if (timer !== undefined) clearTimeout(timer);
        // Attempts given >60s carry uploads; fail once instead of restarting from byte 0.
        if (tries > 0 && !(expired && limit > 60000)) {
          return wait(retryDelayMs).then(() => post(path, body, tries - 1, limit, nth + 1));
        }
        throw err;
      },
    );
  }

  function get(path: string, init: RequestInit = {}): Promise<Response> {
    const headers: Record<string, string> = {
      ...localeHeader(getLocaleFn),
      ...(init.headers as Record<string, string> | undefined),
    };
    return told(path, 1, () => fetchFn(path, { ...init, method: 'GET', headers, credentials: 'same-origin' })).then((res) => {
      if (res.status === 401) onUnauthorized();
      return res;
    });
  }

  async function getJson<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await get(path, init);
    if (!res.ok) return failed('GET', path, res);
    return (await res.json()) as T;
  }

  async function postJson<T>(path: string, body: unknown, tries = 0, limit = 0): Promise<T> {
    const res = await post(path, body, tries, limit);
    if (!res.ok) return failed('POST', path, res);
    return (await res.json()) as T;
  }

  return { post, get, getJson, postJson };
}

const defaultClient = createApiClient();

export function post(path: string, body: unknown, tries = 0, limit = 0): Promise<Response> {
  return defaultClient.post(path, body, tries, limit);
}
