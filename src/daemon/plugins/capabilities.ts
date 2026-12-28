import type { z } from 'zod';
import type { GatewayPluginManifest } from './manifest.js';
import { CAPABILITY_RE, METHOD_NAME_RE, PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import type {
  PluginSessionMethodTable,
  PluginSessionRequestContext,
} from './session.js';

export type PluginCapabilityMethodHandler<TParams = unknown> = (
  params: TParams,
  context: PluginSessionRequestContext
) => unknown | Promise<unknown>;

export interface PluginCapabilityMethodSpec {
  readonly paramsSchema: z.ZodType;
  readonly handler: PluginCapabilityMethodHandler<unknown>;
}

export interface PluginCapabilitySpec {
  readonly name: string;
  readonly methods: Readonly<Record<string, PluginCapabilityMethodSpec>>;
}

export interface ResolvedPluginCapabilities {
  readonly availableCapabilities: readonly string[];
  readonly methods: PluginSessionMethodTable;
}

export function defineCapabilityMethod<TSchema extends z.ZodType>(spec: {
  readonly paramsSchema: TSchema;
  readonly handler: PluginCapabilityMethodHandler<z.infer<TSchema>>;
}): PluginCapabilityMethodSpec {
  return {
    paramsSchema: spec.paramsSchema,
    handler: (params, context) => spec.handler(params as z.infer<TSchema>, context),
  };
}

function formatInvalidParamsError(method: string, error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) {
    return `invalid params for ${method}`;
  }
  if (issue.path.length > 0) {
    const field = issue.path.map(String).join('.');
    return `invalid params for ${method}: invalid field "${field}"`;
  }
  if (issue.code === 'unrecognized_keys' && 'keys' in issue && Array.isArray(issue.keys)) {
    const firstKey = issue.keys[0];
    if (typeof firstKey === 'string' && firstKey.length > 0) {
      return `invalid params for ${method}: unrecognized field "${firstKey}"`;
    }
  }
  return `invalid params for ${method}`;
}

export class PluginCapabilityRegistry {
  private readonly capabilities = new Map<string, readonly string[]>();
  private readonly methods = new Map<
    string,
    { readonly capability: string; readonly spec: PluginCapabilityMethodSpec }
  >();

  register(spec: PluginCapabilitySpec): void {
    if (!CAPABILITY_RE.test(spec.name)) {
      throw new Error(`invalid capability name: ${spec.name}`);
    }
    if (this.capabilities.has(spec.name)) {
      throw new Error(`duplicate capability registration: ${spec.name}`);
    }

    const entries = Object.entries(spec.methods);
    for (const [method] of entries) {
      if (!METHOD_NAME_RE.test(method)) {
        throw new Error(`invalid method name: ${method}`);
      }
      if (method.startsWith('protocol.')) {
        throw new Error(`method cannot use reserved protocol namespace: ${method}`);
      }
      if (this.methods.has(method)) {
        throw new Error(`duplicate capability method registration: ${method}`);
      }
    }

    const methodNames: string[] = [];
    for (const [method, methodSpec] of entries) {
      methodNames.push(method);
      this.methods.set(method, { capability: spec.name, spec: methodSpec });
    }
    this.capabilities.set(spec.name, Object.freeze(methodNames));
  }

  hasCapability(name: string): boolean {
    return this.capabilities.has(name);
  }

  listCapabilities(): readonly string[] {
    return Object.freeze([...this.capabilities.keys()].sort());
  }

  resolveForManifest(
    manifest: Pick<GatewayPluginManifest, 'capabilities'>
  ): ResolvedPluginCapabilities {
    const declared = new Set<string>([
      ...(manifest.capabilities?.required ?? []),
      ...(manifest.capabilities?.optional ?? []),
    ]);

    const availableCapabilities = [...declared]
      .filter((cap) => this.capabilities.has(cap))
      .sort();

    const methods: Record<string, PluginSessionMethodTable[string]> = {};
    for (const cap of availableCapabilities) {
      const capMethods = this.capabilities.get(cap);
      if (!capMethods) continue;
      for (const method of capMethods) {
        const entry = this.methods.get(method);
        if (!entry) continue;
        methods[method] = {
          capability: cap,
          handler: (params, context) => {
            const parsed = entry.spec.paramsSchema.safeParse(params);
            if (!parsed.success) {
              throw new PluginRpcError(
                PROTOCOL_ERROR_CODES.INVALID_PARAMS,
                formatInvalidParamsError(method, parsed.error)
              );
            }
            return entry.spec.handler(parsed.data, context);
          },
        };
      }
    }

    return {
      availableCapabilities: Object.freeze(availableCapabilities),
      methods,
    };
  }
}

export function createPluginCapabilityRegistry(): PluginCapabilityRegistry {
  return new PluginCapabilityRegistry();
}

/** Formal gateway capability registry; stays empty until storage, events, and settings register. */
export const DEFAULT_PLUGIN_CAPABILITY_REGISTRY: PluginCapabilityRegistry =
  createPluginCapabilityRegistry();
