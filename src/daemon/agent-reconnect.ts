/**
 * An agent whose connection is the agent going away mid-turn or refusing a dial: how long it is tried
 * again, and whether its turn can be picked up. Never by sending the input again on the gateway's
 * own initiative — the rules, and why, are in README.md "An agent that goes away mid-turn".
 */
import type { Locale } from '../core/i18n/index.js';
import { tRuntime } from '../core/i18n/runtime.js';
import { TurnFailure, turnFactsOf, type PickUp } from './agent.js';

/** How long a lost connection is tried again before the turn fails: a container restart, with room. */
export const RECONNECT_WINDOW_MS = 120_000;

/**
 * How long a mid-turn reconnect waits for `initialize` before tearing down and dialling again: long
 * enough for a slow-but-healthy service over SSH, short enough to recover promptly from a forwarded
 * socket that accepted before the service listened.
 */
export const RECONNECT_INIT_TIMEOUT_MS = 5_000;

/** Waits between tries: quick for a blip, then every 15s until the window closes. */
const DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 15_000];

/** How long an outage lasts before the chat is told about it (the remote link's LINK_NOTICE_AFTER_MS). */
const NOTICE_AFTER_MS = 10_000;

/** What an agent declared about picking a turn back up (`agentCapabilities._meta.fleetherd`). */
export interface ResumeSupport {
  reconnect: boolean;
  promptId: boolean;
}

export const NO_RESUME: ResumeSupport = { reconnect: false, promptId: false };

export function readResumeSupport(capabilities: unknown): ResumeSupport {
  const meta = capabilities && typeof capabilities === 'object' ? (capabilities as { _meta?: unknown })._meta : undefined;
  const fleetherd = meta && typeof meta === 'object' ? (meta as Record<string, unknown>)['fleetherd'] : undefined;
  if (!fleetherd || typeof fleetherd !== 'object') return NO_RESUME;
  const f = fleetherd as Record<string, unknown>;
  return { reconnect: f['reconnectTurn'] === true, promptId: f['promptId'] === true };
}

/**
 * Whether a turn whose connection went away can be picked up. Without `promptId` the agent cannot say
 * whether it took the prompt, and until reply text came a queued turn looks like a running one: a
 * reconnect to it would pick up the previous reply.
 */
export function canPickUp(support: ResumeSupport, sawText: boolean): boolean {
  return support.promptId || (support.reconnect && sawText);
}

/** `promptId` is about to go to the agent. Only what an agent takes at most once has an id. */
export function promptGoes(was: PickUp | undefined, session: string, promptId: string | undefined): PickUp {
  if (promptId === undefined) return { session };
  if (was?.promptId === promptId) return was;
  return { session, promptId, ...(was?.promptId !== undefined ? { before: was.promptId } : {}) };
}

/**
 * What to pick up once a prompt, or a reconnect, was answered with `err`: the message the agent names;
 * else, for one it says it never got, the one before it.
 */
export function promptFailed(was: PickUp, err: unknown, reconnecting: boolean): PickUp {
  const facts = turnFactsOf(err);
  if (facts?.mayBeRunning && facts.promptId !== undefined) {
    return facts.promptId === was.promptId ? was : { session: was.session, promptId: facts.promptId };
  }
  if (!facts?.notSent) return was;
  // An older gateway's message, sent without an id: it is picked up without one.
  if (facts.mayBeRunning) return { session: was.session };
  if (was.before !== undefined) return { session: was.session, promptId: was.before };
  // Kept for a reconnect: without an id the agent would say its last reply all over again.
  return reconnecting ? was : { session: was.session };
}

/** Whether a failed turn's notice offers Reconnect, on an agent that supports it. */
export function offersReconnect(err: unknown, turn: { undelivered: boolean; reconnecting: boolean }): boolean {
  const facts = turnFactsOf(err);
  if (facts?.mayBeRunning) return true;
  if (facts?.notSent) return false;
  // The dial failed: what a reconnect was to pick up is where it was.
  if (turn.undelivered) return turn.reconnecting;
  return !saysTurnIsGone(err);
}

/** By its words, for a web-agent-driver from before `mayBeRunning`: the page does not have the turn. */
function saysTurnIsGone(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /disappeared from the page|did not show this message within|shows a different latest message/i.test(msg);
}

/**
 * The agent could not be reached: a dial that failed, or a connection that closed before the agent
 * answered. Told apart from an answer the agent gave (a bad token, a missing setting), which is not
 * worth dialling again for. The message is the startup failure's, unchanged.
 */
export class AgentUnreachable extends TurnFailure {
  constructor(message: string) {
    super(message, 'startup');
    this.name = 'AgentUnreachable';
  }
}

/**
 * Whether an error is the agent's own JSON-RPC answer (the SDK's RequestError carries a numeric
 * `code`). A closed connection rejects with a plain Error: the process going away without a word.
 */
export function isAgentAnswer(err: unknown): boolean {
  return typeof err === 'object' && err !== null && typeof (err as { code?: unknown }).code === 'number';
}

export type OutageKind = 'start' | 'turn';

/** The window, the waits, and the reconnect initialize deadline, injectable so a test need not wait. */
export interface RedialTiming {
  windowMs?: number;
  delaysMs?: readonly number[];
  initTimeoutMs?: number;
}

/**
 * One turn's tries at getting a lost connection back: the waits between them, the window they fit
 * in, and the one notice the chat gets about it — only past NOTICE_AFTER_MS, so a blip says nothing,
 * and with a second line once it is back. A window opens with the first wait after the connection
 * was last up, so a turn that loses it twice gets two.
 */
export class Redialer {
  private since: number | undefined;
  private tries = 0;
  private told = false;
  private noticeTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly windowMs: number;
  private readonly delaysMs: readonly number[];
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly locale: Locale;

  constructor(
    private readonly opts: {
      agent: string;
      notice?: (text: string) => void;
      windowMs?: number;
      delaysMs?: readonly number[];
      now?: () => number;
      sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
      locale?: Locale;
    }
  ) {
    this.windowMs = opts.windowMs ?? RECONNECT_WINDOW_MS;
    this.delaysMs = opts.delaysMs?.length ? opts.delaysMs : DELAYS_MS;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? abortableSleep;
    this.locale = opts.locale ?? 'en';
  }

  /** Wait before the next try. False once the window is over or `signal` aborted (a `/stop`). */
  async next(signal: AbortSignal, kind: OutageKind): Promise<boolean> {
    if (signal.aborted) return false;
    const now = this.now();
    if (this.since === undefined) {
      this.since = now;
      this.armNotice(kind);
    }
    const left = this.since + this.windowMs - now;
    if (left <= 0) {
      this.stopNotice();
      return false;
    }
    const delay = Math.min(this.delaysMs[Math.min(this.tries, this.delaysMs.length - 1)]!, left);
    this.tries++;
    try {
      await this.sleep(delay, signal);
    } catch {
      return false;
    }
    return !signal.aborted;
  }

  /** How long the current outage has lasted, for the log and the failure. */
  elapsedMs(): number {
    return this.since === undefined ? 0 : this.now() - this.since;
  }

  /** The connection is up again: say so if the chat was told it was gone, and start afresh. */
  back(): void {
    if (this.told) this.opts.notice?.(tRuntime(this.locale, 'noticeReconnected', { target: this.opts.agent }));
    this.clear();
  }

  /** Forget the outage; the turn is over, or the connection back. */
  clear(): void {
    this.stopNotice();
    this.since = undefined;
    this.tries = 0;
    this.told = false;
  }

  private stopNotice(): void {
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = undefined;
  }

  private armNotice(kind: OutageKind): void {
    if (!this.opts.notice) return;
    const minutes = Math.round(this.windowMs / 60_000);
    const span =
      minutes >= 1
        ? minutes === 1
          ? tRuntime(this.locale, 'spanMinutesSingle')
          : tRuntime(this.locale, 'spanMinutesMultiple', { count: minutes })
        : tRuntime(this.locale, 'spanSeconds', { count: Math.round(this.windowMs / 1000) });
    const text =
      kind === 'turn'
        ? tRuntime(this.locale, 'noticeLostConnectionTurn', { agent: this.opts.agent, span })
        : tRuntime(this.locale, 'noticeCannotReachStart', { agent: this.opts.agent, span });
    this.noticeTimer = setTimeout(() => {
      this.told = true;
      this.opts.notice?.(text);
    }, NOTICE_AFTER_MS);
    this.noticeTimer.unref?.();
  }
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }
    function onAbort(): void {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
