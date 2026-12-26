import type { Stream } from '@agentclientprotocol/sdk';

type Message = Stream['readable'] extends ReadableStream<infer M> ? M : never;

/** Where the relay leaves an option's description in the option's `_meta`; read by `readOptionDescription`. */
const DESCRIPTION_KEY = 'fleetherd/optionDescription';
/** Where it says, in a text field's `_meta`, that the agent called the field a password; read by `isSecretField`. */
const SECRET_KEY = 'fleetherd/secret';

/** SDK 0.29.0's `zStringFormat`: a text field with any other (`password`) has the whole request refused. */
const KNOWN_FORMATS: ReadonlySet<unknown> = new Set(['email', 'uri', 'date', 'date-time', null, undefined]);

/**
 * An `elicitation/create` as SDK 0.29.0 takes it without loss: an option's `description`, which its
 * `zEnumOption` strips, is kept in the option's `_meta`, and a `format` it does not know is left out,
 * `password` with a mark in the field's `_meta`.
 * acp-elicitation.test.ts fails for each once the SDK lets it through: that half can go then.
 */
export function elicitationInbound(msg: Message): Message {
  if (!('method' in msg) || msg.method !== 'elicitation/create' || !isRecord(msg.params)) return msg;
  const schema = msg.params.requestedSchema;
  if (!isRecord(schema) || !isRecord(schema.properties)) return msg;
  const properties = Object.fromEntries(Object.entries(schema.properties).map(([key, field]) => [key, stampField(field)]));
  return { ...msg, params: { ...msg.params, requestedSchema: { ...schema, properties } } };
}

/** The stream an ACP connection reads, with every form as the SDK takes it (elicitationInbound). */
export function relayElicitations(stream: Stream): Stream {
  const readable = stream.readable.pipeThrough(
    new TransformStream<Message, Message>({
      transform(msg, out) {
        out.enqueue(elicitationInbound(msg));
      },
    })
  );
  return { writable: stream.writable, readable };
}

/** The description the relay left on an option, if it had one. */
export function readOptionDescription(meta: unknown): string | undefined {
  const description = isRecord(meta) ? meta[DESCRIPTION_KEY] : undefined;
  return typeof description === 'string' ? description : undefined;
}

/** Whether the relay marked the field a password. */
export function isSecretField(meta: unknown): boolean {
  return isRecord(meta) && meta[SECRET_KEY] === true;
}

/** A single-select holds its options under `oneOf`, a multi-select under `items.anyOf`. */
function stampField(field: unknown): unknown {
  if (!isRecord(field)) return field;
  const { format, ...rest } = field;
  const { oneOf, items } = field;
  return {
    ...(KNOWN_FORMATS.has(format) ? field : rest),
    ...(format === 'password' ? { _meta: { ...(isRecord(field._meta) ? field._meta : {}), [SECRET_KEY]: true } } : {}),
    ...(Array.isArray(oneOf) ? { oneOf: oneOf.map(stampOption) } : {}),
    ...(isRecord(items) && Array.isArray(items.anyOf) ? { items: { ...items, anyOf: items.anyOf.map(stampOption) } } : {}),
  };
}

function stampOption(option: unknown): unknown {
  if (!isRecord(option) || typeof option.description !== 'string') return option;
  return { ...option, _meta: { ...(isRecord(option._meta) ? option._meta : {}), [DESCRIPTION_KEY]: option.description } };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
