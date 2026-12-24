import { describe, expect, it } from 'vitest';
import { RpcLedger } from './acp-rpc-ledger.js';

type M = Record<string, unknown>;
const req = (id: number, method = 'session/prompt'): M => ({ jsonrpc: '2.0', id, method, params: { sessionId: 's' } });
const res = (id: number, result: unknown = { stopReason: 'end_turn' }): M => ({ jsonrpc: '2.0', id, result });
const out = (l: RpcLedger, m: M): M | undefined => l.outbound(m as any) as M | undefined;
const inb = (l: RpcLedger, m: M): M | undefined => l.inbound(m as any) as M | undefined;

describe('RpcLedger', () => {
  it('passes ids through on a first connection and tracks the unanswered prompt', () => {
    const l = new RpcLedger();
    expect(out(l, req(0, 'session/new'))).toMatchObject({ id: 0 });
    expect(inb(l, res(0))).toMatchObject({ id: 0 });
    expect(out(l, req(1))).toMatchObject({ id: 1 });
    expect(l.promptPending).toBe(true);
    expect(l.snapshot()).toEqual({ next: 2, prompts: [1] });
  });

  it('leaves notifications, and the agent\'s own requests and their answers, alone', () => {
    const l = new RpcLedger({ next: 10, prompts: [] });
    const note = { jsonrpc: '2.0', method: 'session/update', params: {} };
    expect(inb(l, note)).toBe(note);
    const ask = { jsonrpc: '2.0', id: 3, method: 'session/request_permission', params: {} };
    expect(inb(l, ask)).toBe(ask);
    const answer = { jsonrpc: '2.0', id: 3, result: {} };
    expect(out(l, answer)).toBe(answer);
  });

  it('numbers the next connection on from the previous one and drops the previous answers', () => {
    const l = new RpcLedger({ next: 7, prompts: [] });
    expect(out(l, req(0, 'session/set_mode'))).toMatchObject({ id: 7 });
    expect(inb(l, res(5))).toBeUndefined();
    expect(inb(l, res(7))).toMatchObject({ id: 0 });
    expect(l.snapshot()).toEqual({ next: 8, prompts: [] });
  });

  it('adopts the inherited prompt: the stand-in is not sent and gets its answer', () => {
    const l = new RpcLedger({ next: 7, prompts: [6] });
    expect(l.inheritsTurn).toBe(true);
    expect(l.promptPending).toBe(true);
    expect(l.armAdopt()).toBe(true);
    expect(out(l, req(0))).toBeUndefined();
    expect(l.snapshot()).toEqual({ next: 7, prompts: [6] });
    expect(inb(l, res(6))).toMatchObject({ id: 0, result: { stopReason: 'end_turn' } });
    expect(l.promptPending).toBe(false);
  });

  it('does not adopt before it is armed', () => {
    const l = new RpcLedger({ next: 7, prompts: [6] });
    expect(out(l, req(0, 'session/set_model'))).toMatchObject({ id: 7 });
    expect(out(l, req(1))).toMatchObject({ id: 8 });
  });

  it('hands the results of the ones before it to whoever asks, whether they came before it was adopted or after', () => {
    const l = new RpcLedger({ next: 9, prompts: [2, 4, 8] });
    expect(inb(l, res(2, { stopReason: 'end_turn', n: 2 }))).toBeUndefined();
    const heard: unknown[] = [];
    expect(l.armAdopt(() => (result) => void heard.push(result))).toBe(true);
    expect(heard).toEqual([{ stopReason: 'end_turn', n: 2 }]);
    out(l, req(0));
    expect(inb(l, { jsonrpc: '2.0', id: 4, error: { code: 1, message: 'broke' } })).toBeUndefined();
    expect(heard).toEqual([{ stopReason: 'end_turn', n: 2 }, undefined]);
    // The last one's goes to the turn that adopted it.
    expect(inb(l, res(8))).toMatchObject({ id: 0 });
    expect(heard).toHaveLength(2);
  });

  it('adopts the last of several, and drops the answers to the ones before it', () => {
    const l = new RpcLedger({ next: 9, prompts: [4, 8] });
    l.armAdopt();
    out(l, req(0));
    expect(inb(l, res(4))).toBeUndefined();
    expect(inb(l, res(8))).toMatchObject({ id: 0 });
  });

  it('delivers an answer that came before the turn was taken over', async () => {
    const l = new RpcLedger({ next: 7, prompts: [6] });
    const seen: M[] = [];
    const src = new TransformStream<M, M>();
    const sink = new TransformStream<M, M>();
        const s = l.wrap({ readable: src.readable as any, writable: sink.writable as any });
    const reader = s.readable.getReader();
    const w = src.writable.getWriter();
    void w.write(res(6, { stopReason: 'cancelled' }));
    await new Promise((r) => setTimeout(r, 10));
    l.armAdopt();
    const pw = s.writable.getWriter();
    void pw.write(req(0) as never);
    const got = await reader.read();
    seen.push(got.value as M);
    expect(seen[0]).toMatchObject({ id: 0, result: { stopReason: 'cancelled' } });
    expect(l.promptPending).toBe(false);
  });

  it('abandon drops what was inherited: the person\'s prompt goes out', () => {
    const l = new RpcLedger({ next: 7, prompts: [6] });
    l.abandon();
    expect(l.promptPending).toBe(false);
    expect(l.armAdopt()).toBe(false);
    expect(out(l, req(0))).toMatchObject({ id: 7 });
    expect(inb(l, res(6))).toBeUndefined();
  });

  it('a second restart mid-takeover hands the same prompt on', () => {
    const a = new RpcLedger({ next: 7, prompts: [6] });
    a.armAdopt();
    out(a, req(0));
    out(a, req(1, 'session/set_mode'));
    const b = new RpcLedger(a.snapshot());
    expect(a.snapshot()).toEqual({ next: 9, prompts: [6] });
    b.armAdopt();
    expect(out(b, req(0))).toBeUndefined();
    expect(inb(b, res(8))).toBeUndefined();
    expect(inb(b, res(6))).toMatchObject({ id: 0 });
  });
  it('keeps the agent\'s unanswered asks for the next connection, which reads them before anything else', async () => {
    const a = new RpcLedger();
    const ask = { jsonrpc: '2.0', id: 'p1', method: 'session/request_permission', params: { sessionId: 's' } };
    const done = { jsonrpc: '2.0', id: 'p0', method: 'session/request_permission', params: { sessionId: 's' } };
    inb(a, done);
    inb(a, ask);
    out(a, { jsonrpc: '2.0', id: 'p0', result: {} });
    expect(a.askPending).toBe(true);
    const state = JSON.parse(JSON.stringify(a.snapshot())) as ReturnType<RpcLedger['snapshot']>;
    expect(state.asks).toEqual([ask]);

    const b = new RpcLedger(state);
    const src = new TransformStream();
    const s = b.wrap({ readable: src.readable as any, writable: new WritableStream() as any });
    const reader = s.readable.getReader();
    void src.writable.getWriter().write({ jsonrpc: '2.0', method: 'session/update', params: {} });
    expect((await reader.read()).value).toEqual(ask);
    expect((await reader.read()).value).toMatchObject({ method: 'session/update' });
    // Answered under the next process: nothing is left to hand on.
    out(b, { jsonrpc: '2.0', id: 'p1', result: {} });
    expect(b.snapshot()).not.toHaveProperty('asks');
  });

  it('sealed, it sends the agent nothing more — not even an answer', () => {
    const l = new RpcLedger();
    inb(l, { jsonrpc: '2.0', id: 3, method: 'session/request_permission', params: {} });
    l.seal();
    expect(out(l, { jsonrpc: '2.0', id: 3, result: {} })).toBeUndefined();
    expect(out(l, req(0))).toBeUndefined();
    expect(l.snapshot().asks).toHaveLength(1);
  });

  it('hands on only the turn\'s prompts, not a side question\'s on a fork', () => {
    const l = new RpcLedger();
    out(l, { jsonrpc: '2.0', id: 0, method: 'session/prompt', params: { sessionId: 'main' } });
    out(l, { jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { sessionId: 'fork' } });
    expect(l.snapshot('main').prompts).toEqual([0]);
    expect(l.snapshot().prompts).toEqual([0, 1]);
  });
});
