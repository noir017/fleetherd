import type { Stream } from '@agentclientprotocol/sdk';

type Message = Stream['readable'] extends ReadableStream<infer M> ? M : never;

/**
 * The request ids on one agent's ACP connection, as they go over the wire, so a turn can cross a
 * gateway restart (daemon/handover.ts).
 *
 * A turn ends when the agent answers its `session/prompt` request — by that request's id. The next
 * gateway process makes a connection of its own, whose ids start again at 0, so that answer would
 * reach it as a response to a request it never sent (the SDK drops those) or, worse, to one of its
 * own with the same number. So every connection numbers its requests on the wire from where the
 * previous process stopped (`next`), the previous process's answers are kept off this connection's
 * ids, and the prompt still unanswered is adopted: the first `session/prompt` this connection sends
 * after `armAdopt()` is not sent, and the answer to the old one is delivered as the answer to it.
 * The agent's own requests still unanswered — a permission, a question — travel the other way: the
 * next connection reads them again (`asks`), and the stopping side, sealed, answers none of them.
 */
export interface RpcLedgerState {
  /** The first wire id the next connection may use. */
  next: number;
  /** Wire ids of the turn's `session/prompt` requests still unanswered, oldest first. */
  prompts: number[];
  /**
   * The agent's own requests still unanswered — a permission or a question waiting on the person —
   * as they came. The next connection reads them again first, so the next process puts them to the
   * person and its answer goes back under the agent's id.
   */
  asks?: unknown[];
}

export class RpcLedger {
  private readonly offset: number;
  private next: number;
  /** Wire id → method and session, of the requests this side sent that are still unanswered. */
  private readonly pending = new Map<number, { method: string; session?: string }>();
  /** The agent's requests not answered yet, by its id (RpcLedgerState.asks). */
  private readonly asked = new Map<number | string, Message>();
  /** Read again first on this connection: the previous process's unanswered asks. */
  private readonly replay: Message[];
  /** Handed over: nothing more goes to the agent from this side (seal). */
  private sealed = false;
  /** The previous process's prompts this connection may adopt (oldest first). */
  private inherited: number[];
  private armed = false;
  /** Wire id of the adopted prompt → the id the SDK gave the prompt standing in for it. */
  private readonly adopted = new Map<number, number | string>();
  /** The prompts of an adopted turn before its last one, and what takes the answer to each. */
  private readonly earlier = new Map<number, (result: unknown) => void>();
  /** An answer to an inherited prompt that came before anything adopted it. */
  private readonly early = new Map<number, Message>();
  private inject: ((msg: Message) => void) | undefined;

  constructor(from?: RpcLedgerState) {
    this.offset = from?.next ?? 0;
    this.next = this.offset;
    this.inherited = [...(from?.prompts ?? [])];
    for (const id of this.inherited) this.pending.set(id, { method: PROMPT });
    this.replay = (from?.asks ?? []).filter((m) => isRequest(m as Message)) as Message[];
    for (const m of this.replay) this.asked.set((m as { id: number | string }).id, m);
  }

  /** Whether a prompt of the previous process's is waiting to be adopted. */
  get inheritsTurn(): boolean {
    return this.inherited.length > 0;
  }

  /** A prompt is unanswered on this connection: the turn it belongs to is on the agent's side. */
  get promptPending(): boolean {
    for (const p of this.pending.values()) if (p.method === PROMPT) return true;
    return false;
  }

  /** The agent is waiting for an answer from this side. */
  get askPending(): boolean {
    return this.asked.size > 0;
  }

  /**
   * The connection is the next process's from here on: whatever this side would still write —
   * an answer to an ask the person had not got to, a cancel — is dropped, so the next process's
   * answer is the only one the agent gets.
   */
  seal(): void {
    this.sealed = true;
  }

  /**
   * The next `session/prompt` adopts the inherited one instead of going out. False when none is left.
   * `earlier` is called for each prompt of that turn before its last, and what it returns with the
   * result of that one: it ends nothing, but says what was used.
   */
  armAdopt(earlier?: () => (result: unknown) => void): boolean {
    this.armed = this.inherited.length > 0;
    for (const id of earlier ? this.inherited.slice(0, -1) : []) {
      const take = earlier!();
      const answer = this.early.get(id);
      if (answer) take(resultOf(answer));
      else this.earlier.set(id, take);
    }
    return this.armed;
  }

  /** The inherited prompts will not be adopted (a turn of the person's came first): their answers are dropped. */
  abandon(): void {
    for (const id of this.inherited) this.pending.delete(id);
    this.inherited = [];
    this.early.clear();
    this.armed = false;
  }

  /** `session`: only that session's prompts — a side question's fork is not the turn. */
  snapshot(session?: string): RpcLedgerState {
    const prompts = [...this.pending]
      .filter(([, p]) => p.method === PROMPT && (session === undefined || p.session === undefined || p.session === session))
      .map(([id]) => id);
    const asks = [...this.asked.values()];
    return { next: this.next, prompts: prompts.sort((a, b) => a - b), ...(asks.length > 0 ? { asks } : {}) };
  }

  outbound(msg: Message): Message | undefined {
    if (this.sealed) return undefined;
    if (isResponse(msg)) this.asked.delete(msg.id);
    if (!isRequest(msg)) return msg;
    if (this.armed && msg.method === PROMPT) {
      // The last one is the turn's: claude takes a message joined mid-turn as a prompt of its own,
      // and the turn ends when the last prompt is answered (agent-acp-harness.ts driver).
      const wire = this.inherited[this.inherited.length - 1]!;
      for (const id of this.inherited.slice(0, -1)) this.pending.delete(id);
      this.inherited = [];
      this.armed = false;
      const answer = this.early.get(wire);
      this.early.clear();
      if (answer) {
        this.pending.delete(wire);
        queueMicrotask(() => this.inject?.({ ...answer, id: msg.id } as Message));
      } else {
        this.adopted.set(wire, msg.id);
      }
      return undefined;
    }
    if (typeof msg.id !== 'number') return msg;
    const wire = msg.id + this.offset;
    const session = (msg as { params?: { sessionId?: unknown } }).params?.sessionId;
    this.pending.set(wire, { method: msg.method, ...(typeof session === 'string' ? { session } : {}) });
    this.next = Math.max(this.next, wire + 1);
    return { ...msg, id: wire } as Message;
  }

  inbound(msg: Message): Message | undefined {
    if (isRequest(msg)) this.asked.set(msg.id, msg);
    if (!isResponse(msg) || typeof msg.id !== 'number') return msg;
    const wire = msg.id;
    const adoptedAs = this.adopted.get(wire);
    if (adoptedAs !== undefined) {
      this.adopted.delete(wire);
      this.pending.delete(wire);
      return { ...msg, id: adoptedAs } as Message;
    }
    if (wire < this.offset) {
      this.earlier.get(wire)?.(resultOf(msg));
      this.earlier.delete(wire);
      if (this.inherited.includes(wire)) this.early.set(wire, msg);
      else this.pending.delete(wire);
      return undefined;
    }
    this.pending.delete(wire);
    return { ...msg, id: wire - this.offset } as Message;
  }

  /** The stream an ACP connection reads and writes, through this ledger. */
  wrap(stream: Stream): Stream {
    const readable = stream.readable.pipeThrough(
      new TransformStream<Message, Message>({
        start: (out) => {
          this.inject = (m) => {
            try {
              out.enqueue(m);
            } catch {
              // The connection is gone; nobody is waiting for the answer any more.
            }
          };
          for (const m of this.replay.splice(0)) out.enqueue(m);
        },
        transform: (msg, out) => {
          const passed = this.inbound(msg);
          if (passed !== undefined) out.enqueue(passed);
        },
      })
    );
    const writer = new TransformStream<Message, Message>({
      transform: (msg, out) => {
        const passed = this.outbound(msg);
        if (passed !== undefined) out.enqueue(passed);
      },
    });
    void writer.readable.pipeTo(stream.writable).catch(() => {});
    return { readable, writable: writer.writable };
  }
}

const PROMPT = 'session/prompt';

function isRequest(msg: Message): msg is Message & { id: number | string; method: string } {
  const m = msg as { id?: unknown; method?: unknown };
  return m.id !== undefined && m.id !== null && typeof m.method === 'string';
}

/** Undefined for an error. */
const resultOf = (msg: Message): unknown => (msg as { result?: unknown }).result;

function isResponse(msg: Message): msg is Message & { id: number | string } {
  const m = msg as { id?: unknown; method?: unknown };
  return m.id !== undefined && m.id !== null && m.method === undefined;
}
