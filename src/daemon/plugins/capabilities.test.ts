import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  DEFAULT_PLUGIN_CAPABILITY_REGISTRY,
  createPluginCapabilityRegistry,
  defineCapabilityMethod,
} from './capabilities.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';

describe('PluginCapabilityRegistry', () => {
  it('keeps the formal default registry empty', () => {
    expect(DEFAULT_PLUGIN_CAPABILITY_REGISTRY.listCapabilities()).toEqual([]);
  });

  it('registers capabilities and rejects duplicate capabilities or methods', () => {
    const registry = createPluginCapabilityRegistry();
    registry.register({
      name: 'storage.kv',
      methods: {
        'storage.get': defineCapabilityMethod({
          paramsSchema: z.object({ key: z.string().min(1) }).strict(),
          handler: ({ key }) => ({ value: key }),
        }),
      },
    });

    expect(registry.hasCapability('storage.kv')).toBe(true);
    expect(registry.listCapabilities()).toEqual(['storage.kv']);

    // Duplicate capability name throws.
    expect(() =>
      registry.register({
        name: 'storage.kv',
        methods: {
          'storage.set': defineCapabilityMethod({
            paramsSchema: z.object({ key: z.string() }),
            handler: () => ({ ok: true }),
          }),
        },
      })
    ).toThrow(/duplicate capability/i);

    // Duplicate method name across a different capability throws and does not partially register.
    expect(() =>
      registry.register({
        name: 'events.topics',
        methods: {
          'events.subscribe': defineCapabilityMethod({
            paramsSchema: z.object({}),
            handler: () => ({ ok: true }),
          }),
          'storage.get': defineCapabilityMethod({
            paramsSchema: z.object({}),
            handler: () => ({ ok: true }),
          }),
        },
      })
    ).toThrow(/duplicate capability method/i);

    expect(registry.hasCapability('events.topics')).toBe(false);
  });

  it('rejects invalid capability names, invalid method names, and reserved protocol.* methods', () => {
    const registry = createPluginCapabilityRegistry();

    expect(() =>
      registry.register({
        name: 'Bad_Cap',
        methods: {},
      })
    ).toThrow(/invalid capability name/i);

    expect(() =>
      registry.register({
        name: 'storage.kv',
        methods: {
          single: defineCapabilityMethod({
            paramsSchema: z.object({}),
            handler: () => null,
          }),
        },
      })
    ).toThrow(/invalid method name/i);

    expect(() =>
      registry.register({
        name: 'storage.kv',
        methods: {
          'protocol.custom': defineCapabilityMethod({
            paramsSchema: z.object({}),
            handler: () => null,
          }),
        },
      })
    ).toThrow(/reserved protocol namespace/i);
  });

  it('filters available capabilities and methods to the intersection with manifest declarations', () => {
    const registry = createPluginCapabilityRegistry();
    registry.register({
      name: 'storage.kv',
      methods: {
        'storage.get': defineCapabilityMethod({
          paramsSchema: z.object({ key: z.string() }).strict(),
          handler: ({ key }) => ({ key }),
        }),
      },
    });
    registry.register({
      name: 'events.topics',
      methods: {
        'events.subscribe': defineCapabilityMethod({
          paramsSchema: z.object({ topic: z.string() }).strict(),
          handler: ({ topic }) => ({ topic }),
        }),
      },
    });

    const resolved = registry.resolveForManifest({
      capabilities: {
        required: ['storage.kv'],
        optional: ['ui.webview'], // not registered
      },
    });

    expect(resolved.availableCapabilities).toEqual(['storage.kv']);
    expect(Object.keys(resolved.methods)).toEqual(['storage.get']);
    expect(resolved.methods['events.subscribe']).toBeUndefined();
  });

  it('validates method params and returns -32602 naming the field without leaking raw values', () => {
    const registry = createPluginCapabilityRegistry();
    const handler = vi.fn(({ count }: { count: number }) => ({ doubled: count * 2 }));
    registry.register({
      name: 'math.basic',
      methods: {
        'math.double': defineCapabilityMethod({
          paramsSchema: z
            .object({
              count: z.number().int().positive(),
              token: z.string().min(4).optional(),
            })
            .strict(),
          handler,
        }),
      },
    });

    const resolved = registry.resolveForManifest({
      capabilities: { required: ['math.basic'] },
    });
    const methodSpec = resolved.methods['math.double']!;
    const ctx = {
      pluginId: 'demo-plugin',
      grantedCapabilities: new Set(['math.basic']),
      signal: new AbortController().signal,
    };

    expect(methodSpec.handler({ count: 3 }, ctx)).toEqual({ doubled: 6 });
    expect(handler).toHaveBeenCalledTimes(1);

    const secretRawValue = 'super-secret-raw-value-12345';
    let caught: unknown;
    try {
      methodSpec.handler({ count: secretRawValue }, ctx);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PluginRpcError);
    const rpcErr = caught as PluginRpcError;
    expect(rpcErr.code).toBe(PROTOCOL_ERROR_CODES.INVALID_PARAMS);
    expect(rpcErr.message).toContain('count');
    expect(rpcErr.message).not.toContain(secretRawValue);

    let extraKeyErr: unknown;
    try {
      methodSpec.handler({ count: 1, unexpectedKey: secretRawValue }, ctx);
    } catch (err) {
      extraKeyErr = err;
    }
    expect(extraKeyErr).toBeInstanceOf(PluginRpcError);
    expect((extraKeyErr as PluginRpcError).code).toBe(PROTOCOL_ERROR_CODES.INVALID_PARAMS);
    expect((extraKeyErr as PluginRpcError).message).toContain('unexpectedKey');
    expect((extraKeyErr as PluginRpcError).message).not.toContain(secretRawValue);
  });

  it('enforces operationId and routes side-effecting methods through the configured operation runner', async () => {
    const runSpy = vi.fn();
    const registry = createPluginCapabilityRegistry({
      operations: {
        async run(input, execute) {
          runSpy(input);
          return execute();
        },
      },
    });
    const handler = vi.fn(({ target }: { target: string }) => ({ done: target }));
    registry.register({
      name: 'demo.actions',
      methods: {
        'demo.apply': defineCapabilityMethod({
          sideEffect: true,
          paramsSchema: z.object({ target: z.string() }).strict(),
          handler,
        }),
      },
    });

    const resolved = registry.resolveForManifest({
      capabilities: { required: ['demo.actions'] },
    });
    const methodSpec = resolved.methods['demo.apply']!;
    const ctx = {
      pluginId: 'demo-plugin',
      grantedCapabilities: new Set(['demo.actions']),
      signal: new AbortController().signal,
    };

    expect(() => methodSpec.handler({ target: 'a' }, ctx)).toThrowError(PluginRpcError);
    expect(handler).not.toHaveBeenCalled();
    expect(runSpy).not.toHaveBeenCalled();

    const res = await methodSpec.handler({ operationId: 'op-1', target: 'a' }, ctx);
    expect(res).toEqual({ done: 'a' });
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(runSpy.mock.calls[0]?.[0]).toEqual({
      pluginId: 'demo-plugin',
      operationId: 'op-1',
      method: 'demo.apply',
      params: { target: 'a' },
    });
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
