import type { Stream } from '@agentclientprotocol/sdk';
import type { AsyncTaskEvent } from '../core/background-tasks.js';
import { asAsyncTaskEvent } from './acp-async-tasks.js';

type Message = Stream['readable'] extends ReadableStream<infer M> ? M : never;

/** The AIR capability that makes claude-agent-acp report each subagent's life on its own. */
export const NATIVE_SUBAGENT_SESSIONS = 'nativeSubagentSessions';

/** Where the relay leaves what it knows on the updates it passes on; read by `readSubagentStamp`. */
const STAMP_KEY = 'fleetherd/subagent';

/** How a subagent ended, as the adapter says it (`nativeSubagentState`, claude-agent-acp 0.81). */
export type SubagentEndState = 'completed' | 'failed' | 'cancelled' | 'disconnected';

export interface SubagentStamp {
  /** The subagent's name, on every update the relay moved out of its session. */
  name?: string;
  /** On the update that says an ended subagent was set going again: its card's key. */
  resumed?: { parent: string };
  /**
   * On the end record: the call that started the subagent (its card's key) and how it ended. `since`
   * is when it started, given only for one a previous gateway process drew the card of.
   */
  ended?: { parent: string; state: SubagentEndState; since?: number };
  /**
   * What the update says for the session's board of background work (core/background-tasks.ts), by the
   * agent's id: the adapter leaves subagents out of its own `async_task_*` (async-tasks.js isSubagentTask).
   */
  task?: AsyncTaskEvent;
}

/** Runs remembered at once; the oldest are long finished. */
const MAX_RUNS = 256;

/** The adapter's id for a subagent's later runs in one process: `<agent id>:generation:<n>`. */
const GENERATION = /:generation:\d+$/;

/** One id for every run of a subagent. */
function agentOf(id: string): string {
  return id.replace(GENERATION, '');
}

/** What a subagent is called when nothing named it. */
const UNNAMED = 'subagent';

/** One run of a subagent, by its session id. Plain data: a gateway restart hands it over. */
export interface SubagentRun {
  /** The session that spawned it: the conversation's own, or another subagent's. */
  spawner: string;
  name?: string;
  /** Its card's key: the Agent/Task call that started it, learned from its first update. */
  call?: string;
  startedAt: number;
  /** Set going again by SendMessage, and the adapter has not said that run ended. */
  resumed?: boolean;
  ended?: boolean;
  /** It was running when a previous gateway process handed over (carriedOver). */
  carried?: boolean;
}

/** The runs a previous gateway process handed over, as this one's relay takes them. */
export function carriedOver(runs: ReadonlyArray<[string, SubagentRun]>): Array<[string, SubagentRun]> {
  return runs.map(([id, run]) => [id, run.ended ? run : { ...run, carried: true }]);
}

/**
 * claude-agent-acp's native subagent sessions (AIR `nativeSubagentSessions`), folded back into what
 * the gateway already reads: a subagent's updates return to the conversation's session stamped with
 * its name, and its end becomes a stamped `session_info_update` (daemon README, Native subagent
 * sessions). `runs` is the caller's to keep: it outlives the child process, so a subagent resumed
 * under the next one keeps its name and its card.
 *
 * ⚠️ HYRUM'S LAW: a draft extension the SDK's schema does not know (ACP PR #1992). Shapes recorded
 * 2026-11-28 by project-scripts/fleetherd-subagent-end/probe.mjs and replayed in the test.
 */
export class NativeSubagentRelay {
  /** What each SendMessage call in flight says it is for: its result carries no input. */
  private readonly summaries = new Map<string, string>();
  /** Subagents whose new run was passed on as it was announced: a SendMessage result naming them too (0.81.2) is not another. */
  private readonly announced = new Set<string>();

  constructor(
    private readonly runs = new Map<string, SubagentRun>(),
    private readonly now: () => number = Date.now
  ) {}

  /** One inbound message as it should reach the SDK, or undefined to drop it. */
  inbound(msg: Message): Message | undefined {
    if (!('method' in msg) || !isRecord(msg.params)) return msg;
    const params = msg.params;
    const sid = typeof params.sessionId === 'string' ? params.sessionId : undefined;
    if (sid === undefined) return msg;
    const update = isRecord(params.update) ? params.update : undefined;
    if (msg.method !== 'session/update' || !update) {
      // A subagent's permission request or question names its own session: it is the conversation's.
      return this.runs.has(sid) ? { ...msg, params: { ...params, sessionId: this.owner(sid) } } : msg;
    }
    if (update.sessionUpdate === 'subagent_spawned') {
      const stamp = this.spawned(sid, update);
      return stamp && this.record(msg.method, sid, stamp);
    }
    if (update.sessionUpdate === 'subagent_state_update') return this.ended(msg, sid, update);
    const stamp = this.stampFor(sid, update);
    if (!stamp) return msg;
    const meta = { ...(isRecord(update._meta) ? update._meta : {}), [STAMP_KEY]: stamp };
    return { ...msg, params: { ...params, sessionId: this.owner(sid), update: { ...update, _meta: meta } } };
  }

  /** What to stamp on an ordinary update: whose it is, or the resume it reports; undefined for neither. */
  private stampFor(sid: string, update: Record<string, unknown>): SubagentStamp | undefined {
    const child = this.runs.get(sid);
    const call = child && !child.call ? parentToolUseId(update._meta) : undefined;
    if (child && call) child.call = call;
    const agent = this.resumedAgent(update);
    // Announced already: the result says it a second time, to the card and to the board.
    if (agent && !this.announced.delete(agent.id)) return this.resume(sid, agent);
    if (!child) return undefined;
    return {
      ...(child.name ? { name: child.name } : {}),
      ...(call ? { task: { kind: 'progress', id: agentOf(sid), toolCallId: call } as const } : {}),
    };
  }

  /** Remember an announced run. Says its start for the board, and for the card that an ended subagent is going again. */
  private spawned(spawner: string, update: Record<string, unknown>): SubagentStamp | undefined {
    const id = update.subagentSessionId;
    if (typeof id !== 'string' || id === '') return undefined;
    const agent = agentOf(id);
    const own = this.runs.get(agent);
    const name = text(update.name) ?? own?.name;
    const named = name ? { name } : {};
    // One whose card's key is not known is left to its first tool, which carries it.
    const again = agent !== id && own?.call !== undefined && !own.resumed;
    if (again) {
      this.remember(agent, { ...own, startedAt: this.now(), resumed: true, ended: false });
      this.announced.add(agent);
    }
    const base = this.runs.get(agent)?.resumed ? this.runs.get(agent) : undefined;
    this.remember(id, { ...(base ?? { spawner, startedAt: this.now() }), ...named });
    return {
      ...(again ? { ...named, resumed: { parent: own.call! } } : {}),
      task: startedTask(agent, name, own?.call),
    };
  }

  /**
   * An ended subagent the main agent set going again, as claude-agent-acp 0.81 says it: in the
   * SendMessage result. 0.119.2 leaves the id out of that and only announces the run (spawned), 0.81.2
   * does both, and 0.81.0 announces it when it is over (daemon README, Native subagent sessions).
   */
  private resumedAgent(update: Record<string, unknown>): { id: string; summary?: string } | undefined {
    const cc = claudeMeta(update._meta);
    const callId = text(update.toolCallId);
    if (cc?.toolName !== 'SendMessage' || !callId) return undefined;
    const said = isRecord(update.rawInput) ? text(update.rawInput.summary) : undefined;
    if (said) this.summaries.set(callId, said);
    const id = isRecord(cc.toolResponse) ? text(cc.toolResponse.resumedAgentId) : undefined;
    const summary = this.summaries.get(callId);
    if (id || update.status === 'completed' || update.status === 'failed') this.summaries.delete(callId);
    return id ? { id, ...(summary ? { summary } : {}) } : undefined;
  }

  private resume(sid: string, agent: { id: string; summary?: string }): SubagentStamp {
    const before = this.runs.get(agent.id);
    const named = before?.name ?? agent.summary;
    const name = named ? { name: named } : {};
    const call = before?.call ?? agent.id;
    this.remember(agent.id, { spawner: before?.spawner ?? sid, ...name, call, startedAt: this.now(), resumed: true });
    return { ...name, resumed: { parent: call }, task: startedTask(agent.id, named, call) };
  }

  private remember(id: string, run: SubagentRun): void {
    if (!this.runs.has(id) && this.runs.size >= MAX_RUNS) {
      const oldest = this.runs.keys().next().value;
      if (oldest !== undefined) this.runs.delete(oldest);
    }
    this.runs.set(id, run);
  }

  private ended(msg: Message, sid: string, update: Record<string, unknown>): Message | undefined {
    const id = update.subagentSessionId;
    const state = endState(update.state);
    if (typeof id !== 'string' || !state || !('method' in msg)) return undefined;
    const child = this.runs.get(id);
    if (child) this.settle(id, child);
    return this.record(msg.method, sid, {
      ...(child?.name ? { name: child.name } : {}),
      // A subagent that never ran a tool has no card to end.
      ...(child?.call ? { ended: { parent: child.call, state, ...(child.carried ? { since: child.startedAt } : {}) } } : {}),
      task: { kind: 'state', id: agentOf(id), state: state === 'completed' || state === 'failed' ? state : 'stopped' },
    });
  }

  /** An update of the gateway's own making, in the place of one the SDK cannot read. */
  private record(method: string, sid: string, stamp: SubagentStamp): Message {
    const update = { sessionUpdate: 'session_info_update', _meta: { [STAMP_KEY]: stamp } };
    return { jsonrpc: '2.0', method, params: { sessionId: this.owner(sid), update } };
  }

  /** A run is over: so is the agent's own record of it, which a later resume starts from. */
  private settle(id: string, run: SubagentRun): void {
    const agent = agentOf(id);
    const own = agent === id ? run : this.runs.get(agent);
    for (const r of new Set([run, own])) {
      if (!r) continue;
      r.ended = true;
      delete r.resumed;
    }
    if (own && run.name) own.name = run.name;
  }

  /** The session a subagent's work belongs to: up the spawners to one that is not a subagent's. */
  private owner(sid: string): string {
    let at = sid;
    for (let hops = 0; hops < 16; hops++) {
      const up = this.runs.get(at);
      if (!up) return at;
      at = up.spawner;
    }
    return at;
  }
}

function startedTask(id: string, name: string | undefined, call: string | undefined): AsyncTaskEvent {
  const called = name ?? UNNAMED;
  return {
    kind: 'spawned',
    id,
    name: called,
    taskType: 'agent',
    description: called,
    canStop: false,
    ...(call ? { toolCallId: call } : {}),
  };
}

/** The process the runs lived in is gone, and they with it; what each was called stays, for a resume. */
export function endAllRuns(runs: ReadonlyMap<string, SubagentRun>): void {
  for (const run of runs.values()) {
    run.ended = true;
    delete run.resumed;
    delete run.carried;
  }
}

/** The stream an ACP connection reads, with native subagent sessions folded back in (see the relay). */
export function relayNativeSubagents(stream: Stream, runs?: Map<string, SubagentRun>): Stream {
  const relay = new NativeSubagentRelay(runs);
  const readable = stream.readable.pipeThrough(
    new TransformStream<Message, Message>({
      transform(msg, out) {
        const passed = relay.inbound(msg);
        if (passed !== undefined) out.enqueue(passed);
      },
    })
  );
  return { writable: stream.writable, readable };
}

/** What the relay stamped on an update, if anything. Wire-shaped data, so every field is checked. */
export function readSubagentStamp(meta: unknown): SubagentStamp | undefined {
  const s = isRecord(meta) ? meta[STAMP_KEY] : undefined;
  if (!isRecord(s)) return undefined;
  const name = text(s.name);
  const again = isRecord(s.resumed) ? text(s.resumed.parent) : undefined;
  const e = isRecord(s.ended) ? s.ended : undefined;
  const state = e ? endState(e.state) : undefined;
  const parent = e ? text(e.parent) : undefined;
  const since = typeof e?.since === 'number' ? { since: e.since } : {};
  const task = asAsyncTaskEvent(s.task);
  return {
    ...(name ? { name } : {}),
    ...(again ? { resumed: { parent: again } } : {}),
    ...(parent && state ? { ended: { parent, state, ...since } } : {}),
    ...(task ? { task } : {}),
  };
}

function endState(v: unknown): SubagentEndState | undefined {
  return v === 'completed' || v === 'failed' || v === 'cancelled' || v === 'disconnected' ? v : undefined;
}

function claudeMeta(meta: unknown): Record<string, unknown> | undefined {
  return isRecord(meta) && isRecord(meta.claudeCode) ? meta.claudeCode : undefined;
}

function parentToolUseId(meta: unknown): string | undefined {
  return text(claudeMeta(meta)?.parentToolUseId);
}

function text(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
