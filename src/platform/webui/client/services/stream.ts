import { addDisposableListener } from '../base/dom.js';
import { Emitter, type Event } from '../base/event.js';
import { type Disposable, DisposableStore } from '../base/lifecycle.js';

export interface TopicRowLike {
  readonly id: string;
  readonly lastAt?: number;
}

export interface TopicRowsDelta<T extends TopicRowLike = TopicRowLike> {
  readonly rows?: readonly T[];
  readonly gone?: readonly string[];
  readonly order?: readonly string[];
}

export function applyTopicRows<T extends TopicRowLike>(
  topics: readonly T[],
  ev: TopicRowsDelta<T>,
): T[] {
  const gone = new Set<string>(ev.gone ?? []);
  const at = new Map<string, number>();
  let next: T[] = [];

  for (let i = 0; i < topics.length; i++) {
    const row = topics[i];
    if (!row || gone.has(row.id)) continue;
    at.set(row.id, next.length);
    next.push(row);
  }
  const rows = ev.rows ?? [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row) continue;
    const existing = at.get(row.id);
    if (existing !== undefined) {
      next[existing] = row;
    } else {
      at.set(row.id, next.length);
      next.push(row);
    }
  }
  if (ev.order) {
    const byId = new Map<string, T>();
    for (const row of next) byId.set(row.id, row);
    const ordered: T[] = [];
    for (const id of ev.order) {
      const found = byId.get(id);
      if (found) ordered.push(found);
    }
    return ordered;
  }
  next = next
    .map((t, n) => ({ t, n }))
    .sort((a, b) => (b.t.lastAt || 0) - (a.t.lastAt || 0) || a.n - b.n)
    .map((x) => x.t);
  return next;
}

export function buildEventsUrl(params: {
  readonly topic?: string;
  readonly topics?: readonly string[];
  readonly last?: string;
  readonly lasts?: readonly string[];
  readonly tv?: number;
  readonly back?: string;
}): string {
  const qs: string[] = [];
  const topics =
    params.topics && params.topics.length > 0
      ? params.topics.filter(Boolean)
      : params.topic
        ? [params.topic]
        : [];
  for (const t of topics) qs.push(`t=${encodeURIComponent(t)}`);
  const lasts =
    params.lasts && params.lasts.length > 0
      ? params.lasts.filter(Boolean)
      : params.last
        ? [params.last]
        : [];
  for (const l of lasts) qs.push(`last=${encodeURIComponent(l)}`);
  if (lasts.length > 0 && params.tv) qs.push(`tv=${params.tv}`);
  if (params.back) qs.push(`back=${encodeURIComponent(params.back)}`);
  return `api/events${qs.length ? `?${qs.join('&')}` : ''}`;
}

export interface EventSourceLike {
  readonly readyState: number;
  onmessage: ((ev: MessageEvent) => void) | null;
  onopen: ((ev: globalThis.Event) => void) | null;
  onerror: ((ev: globalThis.Event) => void) | null;
  addEventListener?(type: string, listener: EventListener): void;
  close(): void;
}

export interface StreamEventPayload {
  readonly t: string;
  readonly [key: string]: unknown;
}

export interface StreamClientDeps {
  readonly getTopic: () => string;
  readonly getTopics?: () => readonly string[];
  readonly isLoggedOut: () => boolean;
  readonly getBuild: () => string;
  readonly onBeforeConnect?: () => void;
  readonly onOpen?: (info: { readonly quiet: boolean }) => void;
  readonly onReconnecting?: () => void;
  readonly onRestarting?: () => void;
  readonly onAuthExpired?: () => void;
  readonly onBuildOutdated?: () => void;
  readonly onVisibilityResume?: () => void;
  readonly createEventSource?: (url: string) => EventSourceLike;
  readonly fetchFn?: typeof fetch;
  readonly now?: () => number;
  readonly parkMs?: number;
  readonly watchdogCheckMs?: number;
  readonly staleMs?: number;
  readonly openTimeoutMs?: number;
  readonly signedInTimeoutMs?: number;
}

export interface StreamClient extends Disposable {
  readonly onEvent: Event<StreamEventPayload>;
  connect(resume?: boolean, quiet?: boolean): void;
  /**
   * Follow the topics `getTopics` names now, while the stream is up: the page hears nothing of the
   * new stream (no `onBeforeConnect`, no `onOpen`) unless it fails. A stream that is down connects
   * as `connect(resume, true)` does.
   */
  retarget(resume?: boolean): void;
  close(): void;
  reconnectLater(): void;
  resumeStream(force?: boolean): void;
  checkBuild(): void;
  /** Whether the daemon still takes this browser for signed in. `unanswered` is what a check without an answer counts as. */
  signedIn(unanswered?: boolean): Promise<boolean>;
  getLastEventId(topicId?: string): string;
  setLastEventId(id: string, topicId?: string): void;
  clearLastEventId(topicId?: string): void;
  /** Where this stream stood in a topic just before the event being handled: the one it delivered last, or the point it was opened from. */
  eventBefore(topicId: string): string;
  getTopicsVersion(): number;
  setTopicsVersion(tv: number): void;
  isParked(): boolean;
  isOpen(): boolean;
  attachWindowEvents(doc?: Document, win?: Window): Disposable;
}

const DEFAULT_PARK_MS = 15000;
const DEFAULT_WATCHDOG_CHECK_MS = 15000;
const DEFAULT_STALE_MS = 65000;
const DEFAULT_OPEN_TIMEOUT_MS = 4000;
const MAX_OPEN_TIMEOUT_MS = 30000;
const DEFAULT_SIGNED_IN_TIMEOUT_MS = 3000;

/** A reconnect made because the page came back into view, until a stream opens. */
interface PageReturn {
  readonly awayMs: number;
  readonly visibleAt: number;
  attempt: number;
}

class StreamClientImpl implements StreamClient {
  private readonly _deps: StreamClientDeps;
  private readonly _parkMs: number;
  private readonly _watchdogCheckMs: number;
  private readonly _staleMs: number;
  private readonly _openTimeoutMs: number;
  private readonly _signedInTimeoutMs: number;
  private readonly _now: () => number;
  private readonly _fetchFn: typeof fetch;
  private readonly _createES: (url: string) => EventSourceLike;
  private readonly _onEvent = new Emitter<StreamEventPayload>();
  private readonly _disposables = new DisposableStore();

  private _stream: EventSourceLike | null = null;
  private _topicsV = 0;
  private _retryMs = 0;
  private _retryTimer: ReturnType<typeof setTimeout> | undefined;
  private _parkTimer: ReturnType<typeof setTimeout> | undefined;
  private _watchdogTimer: ReturnType<typeof setInterval> | undefined;
  private _openTimer: ReturnType<typeof setTimeout> | undefined;
  private _openWaitMs = 0;
  private _return: PageReturn | null = null;
  private _parked = false;
  private _hiddenAt = 0;
  private _lastEv = '';
  private readonly _lastByTopic = new Map<string, string>();
  /** Per topic, the last event the stream now open delivered and the one before it; `_lastByTopic` also moves for reasons of the page's. */
  private readonly _heard = new Map<string, { at: string; before: string }>();
  private _lastActivityAt = 0;
  private _docRef: Document | undefined = typeof document !== 'undefined' ? document : undefined;

  readonly onEvent: Event<StreamEventPayload> = this._onEvent.event;

  constructor(deps: StreamClientDeps) {
    this._deps = deps;
    this._parkMs = deps.parkMs ?? DEFAULT_PARK_MS;
    this._watchdogCheckMs = deps.watchdogCheckMs ?? DEFAULT_WATCHDOG_CHECK_MS;
    this._staleMs = deps.staleMs ?? DEFAULT_STALE_MS;
    this._openTimeoutMs = deps.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
    this._signedInTimeoutMs = deps.signedInTimeoutMs ?? DEFAULT_SIGNED_IN_TIMEOUT_MS;
    this._now = deps.now ?? (() => Date.now());
    this._fetchFn = deps.fetchFn ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
    this._createES =
      deps.createEventSource ?? ((url: string) => new EventSource(url) as unknown as EventSourceLike);
  }

  private _isHidden(): boolean {
    return this._docRef?.visibilityState === 'hidden';
  }

  private _clearRetryTimer(): void {
    if (this._retryTimer !== undefined) {
      clearTimeout(this._retryTimer);
      this._retryTimer = undefined;
    }
  }

  private _clearParkTimer(): void {
    if (this._parkTimer !== undefined) {
      clearTimeout(this._parkTimer);
      this._parkTimer = undefined;
    }
  }

  private _clearOpenTimer(): void {
    if (this._openTimer !== undefined) {
      clearTimeout(this._openTimer);
      this._openTimer = undefined;
    }
  }

  // A request that lands on a connection the phone's network dropped while the page was away gets
  // neither open nor error until the browser notices, which can take tens of seconds; a new request
  // is not held to that. The wait doubles so a network too slow to open in time still gets there.
  private _armOpenTimer(es: EventSourceLike, quiet: boolean): void {
    this._clearOpenTimer();
    if (es.readyState === 1) return;
    const wait = this._openWaitMs || this._openTimeoutMs;
    this._openTimer = setTimeout(() => {
      this._openTimer = undefined;
      if (es !== this._stream || es.readyState !== 0) return;
      this._openWaitMs = Math.min(wait * 2, MAX_OPEN_TIMEOUT_MS);
      if (this._isHidden()) {
        es.close();
        this._parked = true;
        this._armWatchdog();
        return;
      }
      this.connect(true, quiet);
    }, wait);
  }

  private _armWatchdog(): void {
    const want = !this._isHidden() && !this._parked && Boolean(this._stream) && this._stream?.readyState !== 2;
    if (want && this._watchdogTimer === undefined) {
      this._watchdogTimer = setInterval(() => {
        if (this._isHidden() || this._parked || !this._stream || this._stream.readyState === 2) return;
        if (this._lastActivityAt && this._now() - this._lastActivityAt > this._staleMs) {
          this.connect(true, true);
        }
      }, this._watchdogCheckMs);
    } else if (!want && this._watchdogTimer !== undefined) {
      clearInterval(this._watchdogTimer);
      this._watchdogTimer = undefined;
    }
  }

  private _park(): void {
    this._parkTimer = undefined;
    if (!this._isHidden() || !this._stream || this._stream.readyState === 2) return;
    this._parked = true;
    this._clearOpenTimer();
    this._stream.close();
    this._armWatchdog();
  }

  reconnectLater(): void {
    if (this._retryTimer !== undefined) return;
    this._retryMs = this._retryMs ? Math.min(this._retryMs * 2, 30000) : 1000;
    this._retryTimer = setTimeout(() => {
      this._retryTimer = undefined;
      if (this._isHidden()) {
        this._parked = true;
        return;
      }
      this.connect(true, true);
    }, this._retryMs);
  }

  signedIn(unanswered = true): Promise<boolean> {
    // Asked before every retry after a refused stream, so a check stuck on a dead connection must
    // not hold the retry with it: past the timeout it counts as signed in, like a network error.
    const signal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(this._signedInTimeoutMs)
        : undefined;
    return this._fetchFn('api/push', { credentials: 'same-origin', cache: 'no-store', ...(signal ? { signal } : {}) }).then(
      (r) => r.status !== 401,
      () => unanswered,
    );
  }

  checkBuild(): void {
    const build = this._deps.getBuild();
    const pathname = typeof location !== 'undefined' ? location.pathname : '/';
    this._fetchFn(pathname, { method: 'HEAD', cache: 'no-store', credentials: 'same-origin' }).then(
      (r) => {
        const tag = r && r.headers && typeof r.headers.get === 'function' ? r.headers.get('ETag') || '' : '';
        if (tag && build && !tag.includes(build)) this._deps.onBuildOutdated?.();
      },
      () => {},
    );
  }

  close(): void {
    this._clearOpenTimer();
    if (this._stream) {
      this._stream.close();
      this._stream = null;
    }
    this._armWatchdog();
  }

  private _handleMessage(es: EventSourceLike, e: MessageEvent): void {
    if (es === this._stream) {
      this._lastActivityAt = this._now();
      if (e.lastEventId) {
        this._hear(e.lastEventId);
        this.setLastEventId(e.lastEventId);
      }
    }
    let parsed: StreamEventPayload | undefined;
    try {
      parsed = JSON.parse(String(e.data)) as StreamEventPayload;
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    if (parsed.t === 'bye') {
      if (this._stream) this._stream.close();
      this._deps.onRestarting?.();
      this.reconnectLater();
      this._onEvent.fire(parsed);
      return;
    }
    this._onEvent.fire(parsed);
  }

  private _hear(id: string): void {
    const topic = id.slice(0, Math.max(0, id.indexOf('.')));
    const at = this._heard.get(topic)?.at ?? '';
    // An event with no id of its own arrives under the last one again.
    if (id !== at) this._heard.set(topic, { at: id, before: at });
  }

  connect(resume = false, quiet = false): void {
    this._open(resume, quiet, false);
  }

  retarget(resume = false): void {
    this._open(resume, true, this.isOpen() && this._retryTimer === undefined);
  }

  private _open(resume: boolean, quiet: boolean, silent: boolean): void {
    if (this._stream) this._stream.close();
    this._clearRetryTimer();
    this._parked = false;
    this._lastActivityAt = this._now();
    if (!silent) this._deps.onBeforeConnect?.();
    const es = this._createES(this._eventsUrl(resume));
    this._stream = es;
    this._heard.clear();
    for (const [topic, at] of this._lastByTopic) this._heard.set(topic, { at, before: '' });
    // Unsaid only while nothing goes wrong: once the page has been told of a failure, it is told the stream is back.
    let unsaid = silent;

    es.onmessage = (e: MessageEvent) => this._handleMessage(es, e);
    es.addEventListener?.('ping', () => {
      if (es === this._stream) this._lastActivityAt = this._now();
    });
    es.onopen = () => {
      if (es !== this._stream) return;
      this._lastActivityAt = this._now();
      this._retryMs = 0;
      this._openWaitMs = 0;
      this._return = null;
      this._clearOpenTimer();
      if (!unsaid) this._deps.onOpen?.({ quiet });
      unsaid = false;
      this._armWatchdog();
    };
    es.onerror = () => {
      if (es !== this._stream) return;
      unsaid = false;
      if (es.readyState === 2) {
        this._clearOpenTimer();
        this._armWatchdog();
        this.signedIn().then((ok) => {
          if (es !== this._stream) return;
          if (ok) {
            this._deps.onReconnecting?.();
            this.reconnectLater();
          } else {
            this._deps.onAuthExpired?.();
          }
        });
      } else {
        // Not left to the browser's own retry: it reopens the URL this stream started with, whose
        // resume points are as old as the stream — on a long-lived multi-topic stream, past every
        // topic's backlog, so each drop would cost a full sync of every topic it follows.
        this._clearOpenTimer();
        es.close();
        this._armWatchdog();
        this._deps.onReconnecting?.();
        this.reconnectLater();
      }
    };
    this._armOpenTimer(es, quiet);
    this._armWatchdog();
  }

  private _eventsUrl(resume: boolean): string {
    const topics = this._resolveTopics();
    // A fresh start is the page's topic's alone: the other topics the stream follows keep their
    // resume points, or each would be handed to the page whole again.
    if (!resume) {
      const target = this._deps.getTopic() || topics[0] || '';
      if (target) this.clearLastEventId(target);
      else this._lastEv = '';
    }
    const back = this._backParam();
    if (topics.length <= 1) {
      const only = topics[0] ?? '';
      const from = only ? this._lastByTopic.get(only) || (resume ? this._lastEv : '') : resume ? this._lastEv : '';
      this._lastEv = from;
      return buildEventsUrl({ topic: only, last: from, tv: this._topicsV, back });
    }
    const lasts = topics.map((t) => this._lastByTopic.get(t) || '').filter(Boolean);
    return buildEventsUrl({ topics, lasts, tv: this._topicsV, back });
  }

  // `<away ms>.<attempt>.<ms since the page came back>.<page clock>`, logged by the daemon: how a
  // return to the page actually went is otherwise invisible from either end.
  private _backParam(): string | undefined {
    const r = this._return;
    if (!r) return undefined;
    r.attempt += 1;
    const now = this._now();
    return `${Math.max(0, Math.round(r.awayMs))}.${r.attempt}.${Math.max(0, Math.round(now - r.visibleAt))}.${Math.round(now)}`;
  }

  resumeStream(force = false): void {
    if (this._isHidden() || this._deps.isLoggedOut()) return;
    const awayMs = this._hiddenAt ? this._now() - this._hiddenAt : 0;
    this._hiddenAt = 0;
    this._clearParkTimer();
    const stale = Boolean(this._lastActivityAt && this._now() - this._lastActivityAt > this._staleMs);
    const broken = !this._stream || this._stream.readyState !== 1 || this._retryTimer !== undefined;
    if (force || this._parked || awayMs >= this._parkMs || stale || broken) {
      this._parked = false;
      this._retryMs = 0;
      this._openWaitMs = 0;
      if (awayMs > 0) this._return = { awayMs, visibleAt: this._now(), attempt: 0 };
      this.connect(true, true);
    } else {
      this._armWatchdog();
    }
  }

  attachWindowEvents(doc: Document = document, win: Window = window): Disposable {
    this._docRef = doc;
    const sub = new DisposableStore();
    sub.add(
      addDisposableListener(doc, 'visibilitychange', () => {
        if (doc.visibilityState === 'hidden') {
          if (!this._hiddenAt) this._hiddenAt = this._now();
          if (this._parkTimer === undefined && !this._parked) {
            this._parkTimer = setTimeout(() => this._park(), this._parkMs);
          }
          this._armWatchdog();
          return;
        }
        this.resumeStream(false);
        this._deps.onVisibilityResume?.();
      }),
    );
    sub.add(
      addDisposableListener(win, 'pageshow', (e) => {
        if ((e as PageTransitionEvent).persisted) {
          this.resumeStream(true);
          this._deps.onVisibilityResume?.();
        }
      }),
    );
    sub.add(
      addDisposableListener(win, 'online', () => {
        this.resumeStream(true);
      }),
    );
    return this._disposables.add(sub);
  }

  private _resolveTopics(): string[] {
    if (this._deps.getTopics) {
      const list = [...new Set(this._deps.getTopics().filter(Boolean))];
      if (list.length > 0) return list;
    }
    const primary = this._deps.getTopic();
    return primary ? [primary] : [];
  }

  getLastEventId(topicId?: string): string {
    if (topicId) return this._lastByTopic.get(topicId) || '';
    return this._lastEv;
  }

  setLastEventId(id: string, topicId?: string): void {
    this._lastEv = id;
    if (!id) return;
    const dot = id.indexOf('.');
    const key = topicId || (dot > 0 ? id.slice(0, dot) : '');
    if (key) this._lastByTopic.set(key, id);
  }

  clearLastEventId(topicId?: string): void {
    if (topicId) {
      this._lastByTopic.delete(topicId);
      if (this._lastEv.startsWith(`${topicId}.`)) this._lastEv = '';
      return;
    }
    this._lastEv = '';
    this._lastByTopic.clear();
  }

  eventBefore(topicId: string): string {
    return this._heard.get(topicId)?.before ?? '';
  }

  getTopicsVersion(): number {
    return this._topicsV;
  }

  setTopicsVersion(tv: number): void {
    this._topicsV = tv;
  }

  isParked(): boolean {
    return this._parked;
  }

  isOpen(): boolean {
    return Boolean(this._stream) && this._stream?.readyState === 1;
  }

  dispose(): void {
    this._clearRetryTimer();
    this._clearParkTimer();
    this._clearOpenTimer();
    if (this._watchdogTimer !== undefined) {
      clearInterval(this._watchdogTimer);
      this._watchdogTimer = undefined;
    }
    if (this._stream) {
      this._stream.close();
      this._stream = null;
    }
    this._disposables.dispose();
    this._onEvent.dispose();
  }
}

export function createStreamClient(deps: StreamClientDeps): StreamClient {
  return new StreamClientImpl(deps);
}
