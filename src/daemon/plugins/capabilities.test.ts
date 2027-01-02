import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  DEFAULT_PLUGIN_CAPABILITY_REGISTRY,
  createPluginCapabilityRegistry,
  defineCapabilityMethod,
} from './capabilities.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import { enExtras } from '../../platform/webui/client/i18n/en-extras.js';
import { zhCNExtras } from '../../platform/webui/client/i18n/zh-CN-extras.js';
import { AGENTS_HEALTH_CAPABILITY } from './agent-health.js';
import { UI_CARDS_CAPABILITY } from './cards.js';
import { UI_ENTRIES_CAPABILITY } from './entries.js';
import { UI_NOTIFICATIONS_CAPABILITY } from './notifications.js';
import { EVENTS_SUBSCRIBE_CAPABILITY } from './events.js';
import { HOST_FORWARD_CAPABILITY } from './host-forward.js';
import { INSTRUCTIONS_MANAGE_CAPABILITY } from './instructions.js';
import { OPERATIONS_QUERY_CAPABILITY } from './operations.js';
import { GRANTS_SCOPE_CAPABILITY } from './scope-grants.js';
import { SERVICES_CALL_CAPABILITY } from './service-calls.js';
import { SERVICES_PROVIDE_CAPABILITY } from './service-events.js';
import { SERVICES_DISCOVER_CAPABILITY } from './services.js';
import { SESSIONS_ACTIONS_CAPABILITY } from './session-actions.js';
import { STORAGE_KV_CAPABILITY } from './storage.js';
import { TOPICS_MANAGE_CAPABILITY, TOPICS_STOP_CAPABILITY } from './topics.js';
import { TRIGGERS_MANAGE_CAPABILITY } from './triggers.js';
import { UI_VIEWS_CAPABILITY } from './views.js';
import { WORKSPACE_EXEC_CAPABILITY, WORKSPACE_FILES_CAPABILITY } from './workspace.js';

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

  it('provides both en and zh-CN plain-language descriptions for every known daemon capability', () => {
    const knownCapabilities = [
      STORAGE_KV_CAPABILITY,
      EVENTS_SUBSCRIBE_CAPABILITY,
      OPERATIONS_QUERY_CAPABILITY,
      SERVICES_DISCOVER_CAPABILITY,
      SERVICES_CALL_CAPABILITY,
      SERVICES_PROVIDE_CAPABILITY,
      UI_VIEWS_CAPABILITY,
      UI_ENTRIES_CAPABILITY,
      UI_NOTIFICATIONS_CAPABILITY,
      WORKSPACE_FILES_CAPABILITY,
      WORKSPACE_EXEC_CAPABILITY,
      SESSIONS_ACTIONS_CAPABILITY,
      GRANTS_SCOPE_CAPABILITY,
      TOPICS_MANAGE_CAPABILITY,
      TOPICS_STOP_CAPABILITY,
      UI_CARDS_CAPABILITY,
      TRIGGERS_MANAGE_CAPABILITY,
      AGENTS_HEALTH_CAPABILITY,
      INSTRUCTIONS_MANAGE_CAPABILITY,
      HOST_FORWARD_CAPABILITY,
    ] as const;

    const enDict = enExtras as Record<string, string>;
    const zhDict = zhCNExtras as Record<string, string>;
    for (const cap of knownCapabilities) {
      const key = `gwPlugins.cap.${cap}`;
      expect(enDict[key], `missing en description for ${cap}`).toBeTruthy();
      expect(zhDict[key], `missing zh-CN description for ${cap}`).toBeTruthy();
      expect(enDict[key]).not.toBe(cap);
      expect(zhDict[key]).not.toBe(cap);
    }
  });
});
