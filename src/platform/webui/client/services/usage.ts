import type { UsageBatch, UsageCatalog, UsageEvent } from '../../usage.js';
import { addDisposableListener } from '../base/dom.js';
import { type Disposable, DisposableStore } from '../base/lifecycle.js';
import type { CommandRegistry } from './commands.js';
import { USAGE_EVENT, type UsageNote } from './usage-event.js';

/** As many as the daemon takes in one batch (`MAX_USAGE_EVENTS`); past it the oldest goes. */
const KEPT_EVENTS = 200;
const BATCH_MS = 5 * 60_000;
/** A batch still on its way by then is given up, so that it cannot hold a connection on a bad network. */
const SEND_LIMIT_MS = 10_000;
/** No batch this soon after one that did not arrive. */
const REST_MS = 10 * 60_000;
/** How soon to look again when the page was busy with something a person waits for. */
const BUSY_MS = 10_000;
/** A switch that has not arrived by then is not about to, and holds nothing up. */
const ARRIVAL_MS = 60_000;
/** By now the features loaded late have named their commands. */
const SETTLED_MS = 30_000;
const SLOW_REQUEST_MS = 1000;
/** The daemon's own limit (usage.ts `Millis`): a page left open can wait longer, a clock can go back. */
const MOST_MS = 7 * 86_400_000;
const held = (ms: number): number => Math.round(Math.min(Math.max(ms, 0), MOST_MS));

/** A name as the daemon accepts one; a batch with any other is refused whole. */
export function usageName(raw: string): string | undefined {
  const name = raw.replace(/[^A-Za-z0-9._:/-]+/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 80);
  return name || undefined;
}

const PRESSED = [
  'button', 'a[href]', 'input', 'select', 'textarea', 'summary', 'fh-dropdown', 'fh-combobox',
  '[role="button"]', '[role="tab"]', '[role="menuitem"]', '[role="option"]', '[role="treeitem"]',
  '[data-topic]', '[data-hist]',
].join(',');

/** Classes that say how a button looks or stands, not which one it is. */
const PLAIN_CLASS = /^(?:fh-btn|fh-icon-btn|wb-icon-btn|btn|icon-btn|btn-icon|fh-input|is-|has-|active$|on$|open$|sel$|selected$|running$|unread$)/;
/** Attributes that say nothing about which button it is. */
const PLAIN_DATA = /^data-(?:i18n|dnd-ignore|tip|tone|state|value|index|tab-index|msg$|view-id$)/;
/**
 * The attributes whose value is one of this page's own words. Every other value may be an id, a path
 * or an agent's text, so only the attribute's name is kept.
 */
const WORD_DATA = ['data-activity-id', 'data-tab-id', 'data-side-view', 'data-action-id', 'data-action', 'data-tp-act', 'data-swipe-act', 'data-group-item', 'data-menu-id'];
const WORD = /^[a-zA-Z][a-zA-Z.-]{0,39}$/;

const AREAS: ReadonlyArray<readonly [selector: string, area: string]> = [
  ['.fh-qp-backdrop', 'palette'],
  ['[role="menu"]', 'menu'],
  ['[role="dialog"]', 'dialog'],
  ['.wb-activity-bar', 'activity-bar'],
  ['.wb-stack-tabbar', 'tab-bar'],
  ['.wb-status-bar', 'status-bar'],
  ['.wb-sidebar', 'sidebar'],
  ['.wb-secondary', 'secondary'],
  ['.wb-panel', 'panel'],
  ['.wb-editor-area', 'editor'],
];

export interface Pressed {
  readonly name: string;
  readonly area: string;
}

/** Which button a click was on, in the page's own words; nothing for a click on text or a margin. */
export function describePress(target: EventTarget | null): Pressed | undefined {
  const at = target as Element | null;
  if (typeof at?.closest !== 'function') return undefined;
  const el = at.closest(PRESSED);
  if (!el) return undefined;
  const cls = [...el.classList].find((c) => !PLAIN_CLASS.test(c));
  const word = WORD_DATA.find((a) => WORD.test(el.getAttribute(a) ?? ''));
  const data = word ?? el.getAttributeNames().find((a) => a.startsWith('data-') && !PLAIN_DATA.test(a));
  const parts = [cls ?? el.localName, data?.slice(5), word && el.getAttribute(word)].filter(Boolean);
  const name = usageName(parts.join(':'));
  if (!name) return undefined;
  return { name, area: AREAS.find(([selector]) => el.closest(selector))?.[1] ?? 'page' };
}

/** A request's path without its query, and without the parts that name one thing rather than a route. */
export function requestName(url: string): string | undefined {
  const path = url.split(/[?#]/)[0]!.replace(/^(?:[a-z]+:\/\/[^/]+)?\/+/, '');
  const parts = path.split('/');
  if (parts[0] !== 'api') return undefined;
  // A plugin's own routes are its own words, and may hold anything.
  const kept = parts[1] === 'plugins' ? parts.slice(0, 2) : parts.slice(0, 4);
  return usageName(kept.map((p) => (/^[a-z][a-z-]{0,30}$/.test(p) ? p : ':id')).join('/'));
}

/** How long each view was on show, counting only while the page was. */
class ViewClocks {
  private readonly open = new Map<string, { since: number; shown: number }>();
  private paused = false;

  constructor(
    private readonly now: () => number,
    private readonly note: (n: UsageNote) => void,
  ) {}

  sync(names: readonly string[]): void {
    const next = new Set(names);
    for (const name of [...this.open.keys()]) if (!next.has(name)) this.close(name);
    for (const name of next) {
      if (this.open.has(name)) continue;
      this.open.set(name, { since: this.now(), shown: 0 });
      this.note({ kind: 'view', op: 'open', name });
    }
  }

  pause(): void {
    if (this.paused) return;
    for (const v of this.open.values()) v.shown += this.now() - v.since;
    this.paused = true;
  }

  resume(): void {
    if (!this.paused) return;
    for (const v of this.open.values()) v.since = this.now();
    this.paused = false;
  }

  private close(name: string): void {
    const v = this.open.get(name)!;
    this.open.delete(name);
    this.note({ kind: 'view', op: 'close', name, ms: Math.round(v.shown + (this.paused ? 0 : this.now() - v.since)) });
  }
}

interface Arrival {
  readonly topic: string;
  readonly from: number;
  readonly load: boolean;
  first?: number;
}

/**
 * From the press to the topic's messages on show (`first`), and to their being current (`ms`). A
 * switch given up for another is kept as not `ok`; one the page was hidden during is dropped, since
 * nobody was waiting for it.
 */
export class ArrivalClock {
  private at: Arrival | undefined;

  constructor(
    private readonly now: () => number,
    private readonly note: (n: UsageNote) => void,
    /** Runs its argument once what was just drawn is on show. */
    private readonly painted: (fn: () => void) => void,
  ) {}

  /** The page itself opening: counted from its first byte, and for whichever topic it lands on. */
  load(): void {
    this.at = { topic: '', from: 0, load: true };
  }

  begin(topic: string): void {
    const left = this.at;
    if (left && !left.load) this.say(left, false);
    this.at = { topic, from: this.now(), load: false };
  }

  seen(topic: string): void {
    const at = this.waitingFor(topic);
    if (!at) return;
    this.painted(() => {
      if (at.first === undefined) at.first = Math.round(this.now() - at.from);
    });
  }

  current(topic: string): void {
    const at = this.waitingFor(topic);
    if (!at) return;
    this.at = undefined;
    this.painted(() => this.say(at, true));
  }

  drop(): void {
    this.at = undefined;
  }

  /** Somebody is waiting for a topic to show. */
  waiting(): boolean {
    return this.at !== undefined && this.now() - this.at.from < ARRIVAL_MS;
  }

  private waitingFor(topic: string): Arrival | undefined {
    return this.at && (this.at.load || this.at.topic === topic) ? this.at : undefined;
  }

  private say(at: Arrival, ok: boolean): void {
    const ms = Math.round(this.now() - at.from);
    const first = at.first ?? (ok ? ms : undefined);
    this.note({
      ...(at.load ? { kind: 'page', op: 'load' } : { kind: 'switch', topic: at.topic }),
      ms,
      ...(first !== undefined ? { first } : {}),
      ok,
    });
  }
}

export interface UsageRecorderDeps {
  readonly doc: Document;
  readonly win: Window;
  /** Whether the batch arrived. */
  readonly send: (batch: UsageBatch) => Promise<boolean>;
  readonly topic: () => string;
  readonly device: () => UsageBatch['device'];
  /** What is on show, by kind. */
  readonly views: () => readonly string[];
  readonly known: () => UsageCatalog;
  /** Off in a test, where every click is the script's own. */
  readonly trustedOnly?: boolean;
}

/** Made only when `platforms.<id>.usage` is on: without it the page listens to nothing and sends nothing. */
export class UsageRecorder implements Disposable {
  readonly arrivals: ArrivalClock;
  private readonly subs = new DisposableStore();
  private readonly page = Math.random().toString(36).slice(2, 10);
  private readonly clocks: ViewClocks;
  private queue: UsageEvent[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private knownSent = false;
  private hiddenAt = 0;
  private readonly madeAt = Date.now();
  /** Messages on their way to the gateway. */
  private posting = 0;
  private sending = false;
  private restUntil = 0;

  constructor(private readonly deps: UsageRecorderDeps) {
    const { doc, win } = deps;
    const now = (): number => win.performance.now();
    const note = (n: UsageNote): void => this.add(n);
    this.clocks = new ViewClocks(now, note);
    this.arrivals = new ArrivalClock(now, note, (fn) => {
      win.requestAnimationFrame(() => setTimeout(fn, 0));
    });
    this.subs.add(addDisposableListener(doc, USAGE_EVENT as 'click', (ev) => this.add((ev as unknown as CustomEvent<UsageNote>).detail)));
    // On <html> and not the document: LiftClick stops a long press's stray click at the document.
    this.subs.add(addDisposableListener(doc.documentElement, 'click', (ev) => this.pressed(ev), true));
    this.subs.add(addDisposableListener(doc, 'visibilitychange', () => this.visibility()));
    this.subs.add(addDisposableListener(win, 'pagehide', () => this.hide()));
    this.subs.add(addDisposableListener(win, 'pageshow', () => this.visibility()));
    this.subs.add(addDisposableListener(win, 'error', (ev: ErrorEvent) => this.failed(ev.error, ev)));
    this.subs.add(addDisposableListener(win, 'unhandledrejection', (ev: PromiseRejectionEvent) => this.failed(ev.reason)));
    if (doc.visibilityState === 'hidden') this.visibility();
    else this.arrivals.load();
  }

  watchCommands(commands: CommandRegistry): void {
    this.subs.add(
      commands.onDidExecute(({ id, ok, ms }) => this.add({ kind: 'command', name: usageName(id), ok, ms: Math.round(ms) })),
    );
  }

  /**
   * One try at one request, as it goes out; what it returns is told how it ended. Only the failed and
   * the slow are kept: the rest is the page's own traffic.
   */
  requested(url: string, tries: number): (status: number, ms: number) => void {
    const name = requestName(url);
    const message = name === 'api/send';
    if (message) this.posting += 1;
    return (status, ms) => {
      if (message) this.posting -= 1;
      const ok = status >= 200 && status < 400;
      // 401 is a page that is not signed in, and it says so itself.
      if (!name || status === 401 || (ok && ms < SLOW_REQUEST_MS)) return;
      this.add({ kind: 'request', name, status, ok, ms: Math.round(ms), n: tries });
    };
  }

  syncViews(): void {
    this.clocks.sync(this.deps.views().flatMap((v) => usageName(v) ?? []));
  }

  add(note: UsageNote): void {
    const topic = note.topic ?? this.deps.topic();
    this.queue.push({
      ...note,
      t: Date.now(),
      topic: /^[0-9a-f]{8}$/.test(topic) ? topic : undefined,
      ...(note.ms !== undefined ? { ms: held(note.ms) } : {}),
      ...(note.first !== undefined ? { first: held(note.first) } : {}),
    });
    if (this.queue.length > KEPT_EVENTS) this.queue.shift();
    this.arm(BATCH_MS);
  }

  /**
   * Sends what there is, unless something else needs the network more: one batch at a time, none while
   * a message or a topic is on its way, none for a while after one that failed. What is held back stays
   * in the queue; what was sent is forgotten whether or not it arrives.
   */
  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.queue.length === 0 || this.sending) return;
    const rest = this.restUntil - Date.now();
    if (rest > 0) return this.arm(rest);
    if (this.posting > 0 || this.arrivals.waiting()) return this.arm(BUSY_MS);
    const events = this.queue;
    this.queue = [];
    const known = !this.knownSent && Date.now() - this.madeAt >= SETTLED_MS ? this.deps.known() : undefined;
    const batch: UsageBatch = { page: this.page, device: this.deps.device(), now: Date.now(), ...(known ? { known } : {}), events };
    this.sending = true;
    void this.deps.send(batch).then((ok) => {
      this.sending = false;
      if (ok && known) this.knownSent = true;
      if (!ok) this.restUntil = Date.now() + REST_MS;
      if (this.queue.length > 0) this.arm(BATCH_MS);
    });
  }

  private arm(ms: number): void {
    this.timer ??= setTimeout(() => this.flush(), ms);
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.subs.dispose();
  }

  private pressed(ev: MouseEvent): void {
    // A label's click is followed by one on its field, and a script's own `.click()` is nobody's.
    if (this.deps.trustedOnly !== false && !ev.isTrusted) return;
    const press = describePress(ev.target);
    if (press) this.add({ kind: 'click', ...press });
  }

  private visibility(): void {
    if (this.deps.doc.visibilityState === 'hidden') return this.hide();
    if (!this.hiddenAt) return;
    const away = Date.now() - this.hiddenAt;
    this.hiddenAt = 0;
    this.clocks.resume();
    this.add({ kind: 'page', op: 'show', ms: away });
  }

  /** A page being left is told so twice, and the first batch is the only one that gets out. */
  private hide(): void {
    if (this.hiddenAt) return;
    this.hiddenAt = Date.now();
    this.clocks.pause();
    this.arrivals.drop();
    this.add({ kind: 'page', op: 'hide' });
    this.flush();
  }

  /** The kind of error and where in the script, never its message: that may quote anything. */
  private failed(err: unknown, at?: ErrorEvent): void {
    if (!(err instanceof Error) || err.name === 'AbortError') return;
    const file = at?.filename?.split(/[?#]/)[0]?.split('/').pop();
    const area = file ? usageName(`${file}:${at?.lineno ?? 0}:${at?.colno ?? 0}`) : undefined;
    this.add({ kind: 'page', op: 'error', name: usageName(err.name) ?? 'Error', ...(area ? { area } : {}), ok: false });
  }
}

/** `keepalive` so that the batch sent as the page is hidden or closed still goes out. Never rejects. */
export function postUsage(batch: UsageBatch): Promise<boolean> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), SEND_LIMIT_MS);
  return fetch('api/usage', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(batch),
    credentials: 'same-origin',
    keepalive: true,
    priority: 'low',
    signal: ctl.signal,
  })
    .then((res) => res.ok, () => false)
    .finally(() => clearTimeout(timer));
}
