import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { CreateElicitationRequest, Stream } from '@agentclientprotocol/sdk';
import { elicitationInbound, isSecretField, readOptionDescription, relayElicitations } from './acp-elicitation.js';
import { parseFormElicitation } from './agent-acp-translate.js';

type Message = Stream['readable'] extends ReadableStream<infer M> ? M : never;
interface Option {
  const: string;
  title: string;
  description?: string;
  _meta?: Record<string, unknown> | null;
}

/** What the SDK's elicitation/create handler parses every request with. */
const { zCreateElicitationRequest } = (await import(
  pathToFileURL(path.join(path.dirname(createRequire(import.meta.url).resolve('@agentclientprotocol/sdk')), 'schema', 'zod.gen.js')).href
)) as { zCreateElicitationRequest: { parse(v: unknown): CreateElicitationRequest } };

const form = (properties: Record<string, unknown>): Message =>
  ({
    jsonrpc: '2.0',
    id: 7,
    method: 'elicitation/create',
    params: { mode: 'form', sessionId: 's1', message: 'Which?', requestedSchema: { type: 'object', properties } },
  }) as unknown as Message;
const paramsOf = (msg: Message): unknown => (msg as { params: unknown }).params;
const single = (...oneOf: Option[]): Message => form({ q: { type: 'string', oneOf } });
const multi = (...anyOf: Option[]): Message => form({ q: { type: 'array', items: { anyOf } } });
const optionsOf = (params: unknown): Option[] => {
  const { q } = (params as { requestedSchema: { properties: { q: { oneOf?: Option[]; items?: { anyOf: Option[] } } } } }).requestedSchema.properties;
  return q.oneOf ?? q.items!.anyOf;
};

const PREVIEW = { '_claude/askUserQuestionOption': { preview: 'Set-Cookie: sid=…' } };

describe('elicitation/create past the SDK’s validation', () => {
  it('would lose the descriptions as sent: when this fails the SDK knows the field, and the relay can go', () => {
    for (const msg of [single({ const: 'a', title: 'A', description: 'Why A' }), multi({ const: 'a', title: 'A', description: 'Why A' })]) {
      expect(optionsOf(zCreateElicitationRequest.parse(paramsOf(msg)))).toEqual([{ const: 'a', title: 'A' }]);
    }
  });

  it.each([
    ['single-select', single],
    ['multi-select', multi],
  ])('carries them through on a %s, beside what the option’s _meta already held', (_kind, build) => {
    const sent = build(
      { const: 'a', title: 'A', description: 'Why A', _meta: PREVIEW },
      { const: 'b', title: 'B', description: 'Why B', _meta: null },
      { const: 'c', title: 'C', _meta: PREVIEW },
      { const: 'd', title: 'D' }
    );
    const params = zCreateElicitationRequest.parse(paramsOf(elicitationInbound(sent)));
    const options = optionsOf(params);
    expect(options.map((o) => readOptionDescription(o._meta))).toEqual(['Why A', 'Why B', undefined, undefined]);
    expect(options[0]!._meta).toMatchObject(PREVIEW);
    expect(options.slice(2)).toEqual([{ const: 'c', title: 'C', _meta: PREVIEW }, { const: 'd', title: 'D' }]);
    expect(parseFormElicitation(params)!.questions[0]!.options).toEqual([
      { label: 'A', value: 'a', description: 'Why A' },
      { label: 'B', value: 'b', description: 'Why B' },
      { label: 'C', value: 'c' },
      { label: 'D', value: 'd' },
    ]);
  });

  it('shows no description for one that is blank, and takes the option’s own field first', () => {
    const blank = zCreateElicitationRequest.parse(paramsOf(elicitationInbound(single({ const: 'a', title: 'A', description: '  ' }))));
    expect(parseFormElicitation(blank)!.questions[0]!.options).toEqual([{ label: 'A', value: 'a' }]);

    // As an SDK that lets the field through would hand it over.
    const relayed = paramsOf(elicitationInbound(single({ const: 'a', title: 'A', description: 'relayed' }))) as CreateElicitationRequest;
    optionsOf(relayed)[0]!.description = 'its own';
    expect(parseFormElicitation(relayed)!.questions[0]!.options).toEqual([{ label: 'A', value: 'a', description: 'its own' }]);
  });

  it('would have a form refused over a format as sent: when this fails the SDK knows it, and dropping it can go', () => {
    expect(() => zCreateElicitationRequest.parse(paramsOf(form({ secret: { type: 'string', format: 'password' } })))).toThrow();
  });

  it('leaves out a format the SDK does not know, and keeps those it does', () => {
    const fields = Object.fromEntries(
      ['password', 'hostname', 'email', 'uri', 'date', 'date-time', null].map((format) => [String(format), { type: 'string', title: 'T', maxLength: 9, format }])
    );
    const params = zCreateElicitationRequest.parse(paramsOf(elicitationInbound(form(fields)))) as unknown as {
      requestedSchema: { properties: Record<string, { title: string; maxLength: number; format?: string | null }> };
    };
    const { properties } = params.requestedSchema;
    expect(Object.entries(properties).map(([key, p]) => [key, p.format])).toEqual([
      ['password', undefined],
      ['hostname', undefined],
      ['email', 'email'],
      ['uri', 'uri'],
      ['date', 'date'],
      ['date-time', 'date-time'],
      ['null', null],
    ]);
    expect(properties.password).toMatchObject({ type: 'string', title: 'T', maxLength: 9 });
  });

  it('says of a field that it is a password only where the agent did, beside what its _meta held', () => {
    const fields = {
      secret: { type: 'string', format: 'password', _meta: { x: 1 } },
      password: { type: 'string', title: 'Password' },
      host: { type: 'string', format: 'hostname' },
      mail: { type: 'string', format: 'email' },
    };
    const params = zCreateElicitationRequest.parse(paramsOf(elicitationInbound(form(fields))));
    const { properties } = (params as unknown as { requestedSchema: { properties: Record<string, { _meta?: Record<string, unknown> }> } }).requestedSchema;
    expect(properties.secret!._meta).toMatchObject({ x: 1 });
    expect(Object.keys(properties).filter((key) => isSecretField(properties[key]!._meta))).toEqual(['secret']);
    expect(parseFormElicitation(params)!.fields!.map((f) => [f.key, f.kind === 'text' && f.secret])).toEqual([
      ['secret', true],
      ['password', undefined],
      ['host', undefined],
      ['mail', undefined],
    ]);
  });

  it('changes nothing else in the form', () => {
    const fields = {
      free: { type: 'string', title: 'Other', description: 'Type your own', _meta: { x: 1 } },
      count: { type: 'integer', minimum: 1 },
      plain: { type: 'array', items: { type: 'string', enum: ['x', 'y'] } },
      titled: { type: 'string', description: 'Which?', oneOf: [{ const: 'a', title: 'A' }] },
    };
    expect(elicitationInbound(form(fields))).toEqual(form(fields));
  });

  it('passes every other message on as it came, in order', async () => {
    const others = [
      { jsonrpc: '2.0', id: 1, result: { requestedSchema: { properties: { q: { oneOf: [{ const: 'a', description: 'x' }] } } } } },
      { jsonrpc: '2.0', id: 2, method: 'session/request_permission', params: { sessionId: 's1', options: [] } },
      { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'plan', entries: [] } } },
      { jsonrpc: '2.0', id: 3, method: 'elicitation/create', params: { mode: 'url', sessionId: 's1', url: 'https://example.com' } },
      { jsonrpc: '2.0', id: 4, method: 'elicitation/create' },
    ] as unknown as Message[];
    const readable = new ReadableStream<Message>({
      start(c) {
        for (const m of others) c.enqueue(m);
        c.close();
      },
    });
    const seen: Message[] = [];
    const reader = relayElicitations({ readable, writable: new WritableStream<Message>() }).readable.getReader();
    for (let r = await reader.read(); !r.done; r = await reader.read()) seen.push(r.value);
    expect(seen).toHaveLength(others.length);
    seen.forEach((m, i) => expect(m).toBe(others[i]));
  });
});
