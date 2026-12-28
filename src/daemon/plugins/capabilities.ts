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

export interface PluginOperationRunInput {
  readonly pluginId: string;
  readonly operationId: string;
  readonly method: string;
  readonly params: Record<string, unknown>;
}

export interface PluginOperationRunner {
  run<T>(input: PluginOperationRunInput, execute: () => T | Promise<T>): Promise<T>;
}

export interface PluginCapabilityMethodSpec {
  readonly paramsSchema: z.ZodType;
  readonly handler: PluginCapabilityMethodHandler<unknown>;
  readonly sideEffect?: boolean;
}

export interface PluginCapabilitySpec {
  readonly name: string;
  readonly methods: Readonly<Record<string, PluginCapabilityMethodSpec>>;
}

export interface PluginCapabilityRegistryOptions {
  readonly operations?: PluginOperationRunner;
}

export interface ResolveForManifestOptions {
  readonly operations?: PluginOperationRunner;
}

export interface ResolvedPluginCapabilities {
  readonly availableCapabilities: readonly string[];
  readonly methods: PluginSessionMethodTable;
}

const MAX_OPERATION_ID_BYTES = 128;

export function defineCapabilityMethod<TSchema extends z.ZodType>(spec: {
  readonly paramsSchema: TSchema;
  readonly handler: PluginCapabilityMethodHandler<z.infer<TSchema>>;
  readonly sideEffect?: boolean;
}): PluginCapabilityMethodSpec {
  return {
    paramsSchema: spec.paramsSchema,
    handler: (params, context) => spec.handler(params as z.infer<TSchema>, context),
    ...(spec.sideEffect ? { sideEffect: true } : {}),
  };
}

function extractOperationId(params: Record<string, unknown>): {
  readonly operationId: string;
  readonly restParams: Record<string, unknown>;
} {
  const rawId = params.operationId;
  if (typeof rawId !== 'string') {
    throw new PluginRpcError(
      PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      'operationId must be a string of 1 to 128 UTF-8 bytes',
      { reason: 'invalid_operation_id', maxBytes: MAX_OPERATION_ID_BYTES }
    );
  }
  const bytes = Buffer.byteLength(rawId, 'utf8');
  if (bytes < 1 || bytes > MAX_OPERATION_ID_BYTES) {
    throw new PluginRpcError(
      PROTOCOL_ERROR_CODES.INVALID_PARAMS,
      `operationId must be 1 to ${MAX_OPERATION_ID_BYTES} UTF-8 bytes`,
      { reason: 'invalid_operation_id', maxBytes: MAX_OPERATION_ID_BYTES }
    );
  }
  const { operationId: _ignored, ...restParams } = params;
  return { operationId: rawId, restParams };
}

function isOnlyOperationIdUnrecognized(error: z.ZodError): boolean {
  return (
    error.issues.length === 1 &&
    error.issues[0]?.code === 'unrecognized_keys' &&
    'keys' in error.issues[0] &&
    Array.isArray(error.issues[0].keys) &&
    error.issues[0].keys.length === 1 &&
    error.issues[0].keys[0] === 'operationId'
  );
}

function parseMethodParams(
  method: string,
  schema: z.ZodType,
  params: Record<string, unknown>,
  fallbackParams?: Record<string, unknown>
): unknown {
  const parsed = schema.safeParse(params);
  if (parsed.success) return parsed.data;
  if (fallbackParams && isOnlyOperationIdUnrecognized(parsed.error)) {
    const fallback = schema.safeParse(fallbackParams);
    if (fallback.success) return fallback.data;
  }
  throw new PluginRpcError(
    PROTOCOL_ERROR_CODES.INVALID_PARAMS,
    formatInvalidParamsError(method, parsed.error)
  );
}

function buildMethodHandler(
  method: string,
  spec: PluginCapabilityMethodSpec,
  operations: PluginOperationRunner | undefined
): PluginSessionMethodTable[string]['handler'] {
  if (!spec.sideEffect) {
    return (params, context) => {
      const data = parseMethodParams(method, spec.paramsSchema, params);
      return spec.handler(data, context);
    };
  }

  return (params, context) => {
    const { operationId, restParams } = extractOperationId(params);
    const data = parseMethodParams(method, spec.paramsSchema, params, restParams);
    if (!operations) {
      throw new PluginRpcError(
        PROTOCOL_ERROR_CODES.INTERNAL_ERROR,
        `operation ledger is not configured for side-effecting method ${method}`
      );
    }
    return operations.run(
      {
        pluginId: context.pluginId,
        operationId,
        method,
        params: restParams,
      },
      () =>
        spec.handler(data, {
          ...context,
          signal: new AbortController().signal,
        })
    );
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
  private readonly operations: PluginOperationRunner | undefined;

  constructor(options: PluginCapabilityRegistryOptions = {}) {
    this.operations = options.operations;
  }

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
    manifest: Pick<GatewayPluginManifest, 'capabilities'>,
    options: ResolveForManifestOptions = {}
  ): ResolvedPluginCapabilities {
    const declared = new Set<string>([
      ...(manifest.capabilities?.required ?? []),
      ...(manifest.capabilities?.optional ?? []),
    ]);

    const availableCapabilities = [...declared]
      .filter((cap) => this.capabilities.has(cap))
      .sort();

    const operations = options.operations ?? this.operations;
    const methods: Record<string, PluginSessionMethodTable[string]> = {};
    for (const cap of availableCapabilities) {
      const capMethods = this.capabilities.get(cap);
      if (!capMethods) continue;
      for (const method of capMethods) {
        const entry = this.methods.get(method);
        if (!entry) continue;
        methods[method] = {
          capability: cap,
          handler: buildMethodHandler(method, entry.spec, operations),
        };
      }
    }

    return {
      availableCapabilities: Object.freeze(availableCapabilities),
      methods,
    };
  }
}

export function createPluginCapabilityRegistry(
  options?: PluginCapabilityRegistryOptions
): PluginCapabilityRegistry {
  return new PluginCapabilityRegistry(options);
}

/** Formal gateway capability registry; stays empty until storage, events, and settings register. */
export const DEFAULT_PLUGIN_CAPABILITY_REGISTRY: PluginCapabilityRegistry =
  createPluginCapabilityRegistry();
