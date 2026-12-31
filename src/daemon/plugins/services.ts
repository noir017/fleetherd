import { z } from 'zod';
import { defaultLocalizedText } from '../../core/localized-text.js';
import {
  defineCapabilityMethod,
  type PluginCapabilityRegistry,
  type PluginCapabilitySpec,
} from './capabilities.js';
import type { PluginEventBus } from './events.js';
import {
  satisfiesGatewayVersionRange,
  type GatewayPluginManifest,
  type GatewayPluginServiceProvide,
  type GatewayPluginServiceUse,
} from './manifest.js';

export const SERVICES_DISCOVER_CAPABILITY = 'services.discover' as const;

export const SERVICES_METHODS = {
  list: 'services.list',
} as const;

export const SERVICES_EVENT_SOURCE = 'gateway.services' as const;

export type ServiceDiscoveryStatus = 'available' | 'unavailable' | 'version_mismatch' | 'missing';

export type PluginServiceRuntimeState =
  | 'starting'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'failed'
  | 'disabled';

export interface PluginServiceRuntimeStatus {
  readonly state: PluginServiceRuntimeState;
  readonly reason?: string;
}

export interface ServiceActionInfo {
  readonly id: string;
  readonly title: string;
  readonly effect: boolean;
}

export interface ServiceEventInfo {
  readonly id: string;
  readonly title: string;
}

export interface DiscoveredService {
  readonly id: string;
  readonly optional: boolean;
  readonly requiredVersion: string;
  readonly status: ServiceDiscoveryStatus;
  readonly providerId?: string;
  readonly version?: string;
  readonly title?: string;
  readonly reason?: string;
  readonly actions: readonly ServiceActionInfo[];
  readonly events: readonly ServiceEventInfo[];
}

export interface ServicesListResult {
  readonly services: readonly DiscoveredService[];
}

export type ServiceDiagnosticKind =
  | 'duplicate_service'
  | 'missing_provider'
  | 'version_mismatch';

export interface ServiceDiagnostic {
  readonly kind: ServiceDiagnosticKind;
  readonly pluginId: string;
  readonly serviceId: string;
  readonly optional?: boolean;
  readonly providerId?: string;
  readonly requiredVersion?: string;
  readonly providerVersion?: string;
  readonly message: string;
}

export interface PluginProvidedServiceView {
  readonly id: string;
  readonly version: string;
  readonly title: string;
  readonly registered: boolean;
  readonly status: 'available' | 'unavailable' | 'conflict';
  readonly reason?: string;
  readonly actions: readonly ServiceActionInfo[];
  readonly events: readonly ServiceEventInfo[];
}

export interface PluginServicesView {
  readonly provides: readonly PluginProvidedServiceView[];
  readonly uses: readonly DiscoveredService[];
  readonly diagnostics: readonly ServiceDiagnostic[];
}

export interface LoadedServicePlugin {
  readonly id: string;
  readonly manifest: GatewayPluginManifest;
}

export interface RegisteredServiceProvider {
  readonly pluginId: string;
  readonly declaration: GatewayPluginServiceProvide;
}

export interface StaticServiceAnalysis {
  readonly providers: ReadonlyMap<string, RegisteredServiceProvider>;
  readonly conflictsByPlugin: ReadonlyMap<string, ReadonlyMap<string, string>>;
  readonly diagnosticsByPlugin: ReadonlyMap<string, readonly ServiceDiagnostic[]>;
  readonly allDiagnostics: readonly ServiceDiagnostic[];
}

export type ServiceChangeType =
  | 'service.added'
  | 'service.removed'
  | 'service.version_changed'
  | 'service.status_changed';

export interface ServiceChangeEventData {
  readonly serviceId: string;
  readonly change: 'added' | 'removed' | 'version_changed' | 'status_changed';
  readonly providerId?: string;
  readonly version?: string;
  readonly title?: string;
  readonly previousProviderId?: string;
  readonly previousVersion?: string;
  readonly previousStatus?: 'available' | 'unavailable';
  readonly available: boolean;
  readonly status: 'available' | 'unavailable' | 'missing';
  readonly reason?: string;
}

export type ServiceCallTargetResolution =
  | {
      readonly ok: true;
      readonly providerId: string;
      readonly version: string;
      readonly action: ServiceActionInfo;
    }
  | { readonly ok: false; readonly kind: 'caller_not_enabled' }
  | { readonly ok: false; readonly kind: 'service_not_declared' }
  | { readonly ok: false; readonly kind: 'action_not_declared' }
  | { readonly ok: false; readonly kind: 'provider_missing' }
  | {
      readonly ok: false;
      readonly kind: 'version_mismatch';
      readonly providerId: string;
      readonly requiredVersion: string;
      readonly providerVersion: string;
    }
  | {
      readonly ok: false;
      readonly kind: 'action_unavailable';
      readonly providerId: string;
    }
  | {
      readonly ok: false;
      readonly kind: 'provider_disabled';
      readonly providerId: string;
      readonly runtime: PluginServiceRuntimeStatus;
      readonly action: ServiceActionInfo;
    }
  | {
      readonly ok: false;
      readonly kind: 'provider_unavailable';
      readonly providerId: string;
      readonly runtime: PluginServiceRuntimeStatus;
      readonly action: ServiceActionInfo;
    };

export type ServiceEventPublishResolution =
  | { readonly ok: true; readonly event: ServiceEventInfo }
  | { readonly ok: false; readonly kind: 'provider_not_enabled' }
  | { readonly ok: false; readonly kind: 'service_not_provided' }
  | { readonly ok: false; readonly kind: 'event_not_declared' };

export type ServiceEventSubscribeResolution =
  | {
      readonly ok: true;
      readonly providerId: string;
      readonly version: string;
    }
  | { readonly ok: false; readonly kind: 'caller_not_enabled' }
  | { readonly ok: false; readonly kind: 'service_not_declared' }
  | { readonly ok: false; readonly kind: 'event_not_declared' }
  | { readonly ok: false; readonly kind: 'provider_missing' }
  | {
      readonly ok: false;
      readonly kind: 'version_mismatch';
      readonly providerId: string;
      readonly requiredVersion: string;
      readonly providerVersion: string;
    }
  | {
      readonly ok: false;
      readonly kind: 'event_unavailable';
      readonly providerId: string;
    }
  | {
      readonly ok: false;
      readonly kind: 'provider_disabled';
      readonly providerId: string;
      readonly runtime: PluginServiceRuntimeStatus;
    }
  | {
      readonly ok: false;
      readonly kind: 'provider_unavailable';
      readonly providerId: string;
      readonly runtime: PluginServiceRuntimeStatus;
    };

interface PublishedServiceSnapshot {
  readonly serviceId: string;
  readonly providerId: string;
  readonly version: string;
  readonly title: string;
  readonly available: boolean;
  readonly status: 'available' | 'unavailable';
  readonly reason?: string;
}

export function formatMissingProviderReason(serviceId: string): string {
  return `no enabled plugin provides service "${serviceId}"`;
}

export function formatVersionMismatchReason(
  serviceId: string,
  requiredVersion: string,
  providerId: string,
  providerVersion: string
): string {
  return `service "${serviceId}" requires "${requiredVersion}", provider "${providerId}" provides "${providerVersion}"`;
}

export function formatDuplicateServiceReason(serviceId: string, existingProviderId: string): string {
  return `duplicate service "${serviceId}" (already provided by "${existingProviderId}")`;
}

export function formatProviderUnavailableReason(
  providerId: string,
  runtime: PluginServiceRuntimeStatus
): string {
  if (runtime.reason) {
    return `provider "${providerId}" is ${runtime.state}: ${runtime.reason}`;
  }
  return `provider "${providerId}" is ${runtime.state}`;
}

function appendDiagnostic(
  byPlugin: Map<string, ServiceDiagnostic[]>,
  all: ServiceDiagnostic[],
  diag: ServiceDiagnostic
): void {
  all.push(diag);
  const list = byPlugin.get(diag.pluginId);
  if (list) {
    list.push(diag);
  } else {
    byPlugin.set(diag.pluginId, [diag]);
  }
}

function intersectActions(
  use: GatewayPluginServiceUse,
  provide: GatewayPluginServiceProvide
): ServiceActionInfo[] {
  const requested = use.actions;
  const declared = provide.actions;
  if (!requested?.length || !declared?.length) return [];
  const byId = new Map(declared.map((a) => [a.id, a] as const));
  const out: ServiceActionInfo[] = [];
  for (const id of requested) {
    const match = byId.get(id);
    if (match) {
      out.push({ id: match.id, title: defaultLocalizedText(match.title), effect: match.effect });
    }
  }
  return out;
}

function intersectEvents(
  use: GatewayPluginServiceUse,
  provide: GatewayPluginServiceProvide
): ServiceEventInfo[] {
  const requested = use.events;
  const declared = provide.events;
  if (!requested?.length || !declared?.length) return [];
  const byId = new Map(declared.map((e) => [e.id, e] as const));
  const out: ServiceEventInfo[] = [];
  for (const id of requested) {
    const match = byId.get(id);
    if (match) {
      out.push({ id: match.id, title: defaultLocalizedText(match.title) });
    }
  }
  return out;
}

export function analyzePluginServices(
  plugins: readonly LoadedServicePlugin[]
): StaticServiceAnalysis {
  const providers = new Map<string, RegisteredServiceProvider>();
  const conflictsByPlugin = new Map<string, Map<string, string>>();
  const diagnosticsByPlugin = new Map<string, ServiceDiagnostic[]>();
  const allDiagnostics: ServiceDiagnostic[] = [];

  for (const plugin of plugins) {
    for (const provide of plugin.manifest.services?.provides ?? []) {
      const existing = providers.get(provide.id);
      if (existing) {
        let pluginConflicts = conflictsByPlugin.get(plugin.id);
        if (!pluginConflicts) {
          pluginConflicts = new Map<string, string>();
          conflictsByPlugin.set(plugin.id, pluginConflicts);
        }
        pluginConflicts.set(provide.id, existing.pluginId);
        appendDiagnostic(diagnosticsByPlugin, allDiagnostics, {
          kind: 'duplicate_service',
          pluginId: plugin.id,
          serviceId: provide.id,
          providerId: existing.pluginId,
          message: formatDuplicateServiceReason(provide.id, existing.pluginId),
        });
      } else {
        providers.set(provide.id, { pluginId: plugin.id, declaration: provide });
      }
    }
  }

  for (const plugin of plugins) {
    for (const use of plugin.manifest.services?.uses ?? []) {
      const optional = use.optional === true;
      const provider = providers.get(use.id);
      if (!provider) {
        appendDiagnostic(diagnosticsByPlugin, allDiagnostics, {
          kind: 'missing_provider',
          pluginId: plugin.id,
          serviceId: use.id,
          optional,
          requiredVersion: use.version,
          message: formatMissingProviderReason(use.id),
        });
        continue;
      }
      if (!satisfiesGatewayVersionRange(provider.declaration.version, use.version)) {
        appendDiagnostic(diagnosticsByPlugin, allDiagnostics, {
          kind: 'version_mismatch',
          pluginId: plugin.id,
          serviceId: use.id,
          optional,
          providerId: provider.pluginId,
          requiredVersion: use.version,
          providerVersion: provider.declaration.version,
          message: formatVersionMismatchReason(
            use.id,
            use.version,
            provider.pluginId,
            provider.declaration.version
          ),
        });
      }
    }
  }

  return { providers, conflictsByPlugin, diagnosticsByPlugin, allDiagnostics };
}

function buildDiscoveredService(
  use: GatewayPluginServiceUse,
  provider: RegisteredServiceProvider | undefined,
  runtimeById: ReadonlyMap<string, PluginServiceRuntimeStatus>
): DiscoveredService {
  const optional = use.optional === true;
  if (!provider) {
    return {
      id: use.id,
      optional,
      requiredVersion: use.version,
      status: 'missing',
      reason: formatMissingProviderReason(use.id),
      actions: [],
      events: [],
    };
  }

  const decl = provider.declaration;
  if (!satisfiesGatewayVersionRange(decl.version, use.version)) {
    return {
      id: use.id,
      optional,
      requiredVersion: use.version,
      status: 'version_mismatch',
      providerId: provider.pluginId,
      version: decl.version,
      title: defaultLocalizedText(decl.title),
      reason: formatVersionMismatchReason(use.id, use.version, provider.pluginId, decl.version),
      actions: [],
      events: [],
    };
  }

  const runtime = runtimeById.get(provider.pluginId) ?? { state: 'starting' };
  const actions = intersectActions(use, decl);
  const events = intersectEvents(use, decl);
  if (runtime.state === 'running') {
    return {
      id: use.id,
      optional,
      requiredVersion: use.version,
      status: 'available',
      providerId: provider.pluginId,
      version: decl.version,
      title: defaultLocalizedText(decl.title),
      actions,
      events,
    };
  }

  return {
    id: use.id,
    optional,
    requiredVersion: use.version,
    status: 'unavailable',
    providerId: provider.pluginId,
    version: decl.version,
    title: defaultLocalizedText(decl.title),
    reason: formatProviderUnavailableReason(provider.pluginId, runtime),
    actions,
    events,
  };
}

export class PluginServiceCatalog {
  private plugins: LoadedServicePlugin[] = [];
  private pluginById = new Map<string, LoadedServicePlugin>();
  private runtimeById = new Map<string, PluginServiceRuntimeStatus>();
  private analysis: StaticServiceAnalysis = analyzePluginServices([]);
  private published = new Map<string, PublishedServiceSnapshot>();
  private eventBus: PluginEventBus | undefined;

  attachEventBus(bus: PluginEventBus): void {
    this.eventBus = bus;
    if (!bus.hasSource(SERVICES_EVENT_SOURCE)) {
      bus.registerSource({
        name: SERVICES_EVENT_SOURCE,
        canReceive: (pluginId, event) => this.canReceiveEvent(pluginId, event.object),
        snapshot: (object, context) => {
          if (!context?.pluginId) {
            return { services: [] };
          }
          return object === '*'
            ? this.listForPlugin(context.pluginId)
            : this.listForPlugin(context.pluginId, object);
        },
      });
    }
  }

  syncEnabledPlugins(
    plugins: readonly LoadedServicePlugin[],
    getState: (pluginId: string) => PluginServiceRuntimeStatus
  ): void {
    this.plugins = [...plugins];
    this.pluginById = new Map(this.plugins.map((p) => [p.id, p] as const));
    const nextRuntime = new Map<string, PluginServiceRuntimeStatus>();
    for (const plugin of this.plugins) {
      nextRuntime.set(plugin.id, getState(plugin.id));
    }
    this.runtimeById = nextRuntime;
    this.analysis = analyzePluginServices(this.plugins);
    this.publishDiffs();
  }

  updatePluginState(pluginId: string, status: PluginServiceRuntimeStatus): void {
    if (!this.pluginById.has(pluginId)) return;
    const prev = this.runtimeById.get(pluginId);
    if (prev && prev.state === status.state && prev.reason === status.reason) {
      return;
    }
    this.runtimeById.set(pluginId, status);
    this.publishDiffs();
  }

  updatePluginManifest(
    plugin: LoadedServicePlugin,
    status?: PluginServiceRuntimeStatus
  ): void {
    const idx = this.plugins.findIndex((p) => p.id === plugin.id);
    if (idx < 0) return;
    this.plugins[idx] = plugin;
    this.pluginById.set(plugin.id, plugin);
    if (status) {
      this.runtimeById.set(plugin.id, status);
    }
    this.analysis = analyzePluginServices(this.plugins);
    this.publishDiffs();
  }

  canReceiveEvent(pluginId: string, serviceId: string): boolean {
    const plugin = this.pluginById.get(pluginId);
    if (!plugin) return false;
    return (plugin.manifest.services?.uses ?? []).some((u) => u.id === serviceId);
  }

  isPluginEnabled(pluginId: string): boolean {
    const plugin = this.pluginById.get(pluginId);
    if (!plugin) return false;
    return this.runtimeById.get(pluginId)?.state !== 'disabled';
  }

  isServiceOwner(providerId: string, serviceId: string): boolean {
    if (!this.isPluginEnabled(providerId)) return false;
    const provider = this.analysis.providers.get(serviceId);
    return provider !== undefined && provider.pluginId === providerId;
  }

  servicesProvidedBy(pluginId: string): readonly string[] {
    const out: string[] = [];
    for (const [serviceId, provider] of this.analysis.providers) {
      if (provider.pluginId === pluginId) {
        out.push(serviceId);
      }
    }
    return out;
  }

  resolveEventPublishTarget(
    providerId: string,
    serviceId: string,
    eventId: string
  ): ServiceEventPublishResolution {
    if (!this.isPluginEnabled(providerId)) {
      return { ok: false, kind: 'provider_not_enabled' };
    }
    const provider = this.analysis.providers.get(serviceId);
    if (!provider || provider.pluginId !== providerId) {
      return { ok: false, kind: 'service_not_provided' };
    }
    const match = (provider.declaration.events ?? []).find((e) => e.id === eventId);
    if (!match) {
      return { ok: false, kind: 'event_not_declared' };
    }
    return { ok: true, event: { id: match.id, title: defaultLocalizedText(match.title) } };
  }

  canReceiveServiceEvent(callerId: string, serviceId: string, eventId: string): boolean {
    if (!this.isPluginEnabled(callerId)) return false;
    const caller = this.pluginById.get(callerId);
    const use = (caller?.manifest.services?.uses ?? []).find((u) => u.id === serviceId);
    if (!use || !(use.events ?? []).includes(eventId)) return false;
    const provider = this.analysis.providers.get(serviceId);
    if (!provider) return false;
    if (!satisfiesGatewayVersionRange(provider.declaration.version, use.version)) return false;
    return (provider.declaration.events ?? []).some((e) => e.id === eventId);
  }

  resolveEventSubscribeTarget(
    callerId: string,
    serviceId: string,
    eventId?: string
  ): ServiceEventSubscribeResolution {
    const caller = this.pluginById.get(callerId);
    const callerRuntime = this.runtimeById.get(callerId);
    if (!caller || callerRuntime?.state === 'disabled') {
      return { ok: false, kind: 'caller_not_enabled' };
    }
    const use = (caller.manifest.services?.uses ?? []).find((u) => u.id === serviceId);
    if (!use) {
      return { ok: false, kind: 'service_not_declared' };
    }
    const usedEvents = use.events ?? [];
    if (eventId !== undefined ? !usedEvents.includes(eventId) : usedEvents.length === 0) {
      return { ok: false, kind: 'event_not_declared' };
    }
    const provider = this.analysis.providers.get(serviceId);
    if (!provider) {
      return { ok: false, kind: 'provider_missing' };
    }
    const decl = provider.declaration;
    if (!satisfiesGatewayVersionRange(decl.version, use.version)) {
      return {
        ok: false,
        kind: 'version_mismatch',
        providerId: provider.pluginId,
        requiredVersion: use.version,
        providerVersion: decl.version,
      };
    }
    const declaredEvents = decl.events ?? [];
    const hasEvent =
      eventId !== undefined
        ? declaredEvents.some((e) => e.id === eventId)
        : usedEvents.some((id) => declaredEvents.some((e) => e.id === id));
    if (!hasEvent) {
      return { ok: false, kind: 'event_unavailable', providerId: provider.pluginId };
    }
    const runtime = this.runtimeById.get(provider.pluginId) ?? { state: 'starting' };
    if (runtime.state === 'disabled') {
      return { ok: false, kind: 'provider_disabled', providerId: provider.pluginId, runtime };
    }
    if (runtime.state !== 'running') {
      return { ok: false, kind: 'provider_unavailable', providerId: provider.pluginId, runtime };
    }
    return { ok: true, providerId: provider.pluginId, version: decl.version };
  }

  resolveCallTarget(
    callerId: string,
    serviceId: string,
    actionId: string
  ): ServiceCallTargetResolution {
    const caller = this.pluginById.get(callerId);
    const callerRuntime = this.runtimeById.get(callerId);
    if (!caller || callerRuntime?.state === 'disabled') {
      return { ok: false, kind: 'caller_not_enabled' };
    }
    const use = (caller.manifest.services?.uses ?? []).find((u) => u.id === serviceId);
    if (!use) {
      return { ok: false, kind: 'service_not_declared' };
    }
    if (!(use.actions ?? []).includes(actionId)) {
      return { ok: false, kind: 'action_not_declared' };
    }
    const provider = this.analysis.providers.get(serviceId);
    if (!provider) {
      return { ok: false, kind: 'provider_missing' };
    }
    const decl = provider.declaration;
    if (!satisfiesGatewayVersionRange(decl.version, use.version)) {
      return {
        ok: false,
        kind: 'version_mismatch',
        providerId: provider.pluginId,
        requiredVersion: use.version,
        providerVersion: decl.version,
      };
    }
    const actionDecl = (decl.actions ?? []).find((a) => a.id === actionId);
    if (!actionDecl) {
      return { ok: false, kind: 'action_unavailable', providerId: provider.pluginId };
    }
    const action: ServiceActionInfo = {
      id: actionDecl.id,
      title: defaultLocalizedText(actionDecl.title),
      effect: actionDecl.effect,
    };
    const runtime = this.runtimeById.get(provider.pluginId) ?? { state: 'starting' };
    if (runtime.state === 'disabled') {
      return { ok: false, kind: 'provider_disabled', providerId: provider.pluginId, runtime, action };
    }
    if (runtime.state !== 'running') {
      return {
        ok: false,
        kind: 'provider_unavailable',
        providerId: provider.pluginId,
        runtime,
        action,
      };
    }
    return { ok: true, providerId: provider.pluginId, version: decl.version, action };
  }

  listForPlugin(pluginId: string, filterId?: string): ServicesListResult {
    const plugin = this.pluginById.get(pluginId);
    const uses = plugin?.manifest.services?.uses ?? [];
    if (uses.length === 0) {
      return { services: [] };
    }
    const matching = filterId !== undefined ? uses.filter((u) => u.id === filterId) : uses;
    const services = matching.map((use) =>
      buildDiscoveredService(use, this.analysis.providers.get(use.id), this.runtimeById)
    );
    return { services };
  }

  diagnosticsForPlugin(pluginId: string): readonly ServiceDiagnostic[] {
    return this.analysis.diagnosticsByPlugin.get(pluginId) ?? [];
  }

  allDiagnostics(): readonly ServiceDiagnostic[] {
    return this.analysis.allDiagnostics;
  }

  viewForPlugin(pluginId: string): PluginServicesView | undefined {
    const plugin = this.pluginById.get(pluginId);
    if (!plugin) return undefined;
    const declaredProvides = plugin.manifest.services?.provides ?? [];
    const declaredUses = plugin.manifest.services?.uses ?? [];
    const diagnostics = this.diagnosticsForPlugin(pluginId);
    if (declaredProvides.length === 0 && declaredUses.length === 0 && diagnostics.length === 0) {
      return undefined;
    }

    const conflicts = this.analysis.conflictsByPlugin.get(pluginId);
    const runtime = this.runtimeById.get(pluginId) ?? { state: 'starting' };
    const provides: PluginProvidedServiceView[] = declaredProvides.map((decl) => {
      const winner = conflicts?.get(decl.id);
      const actions = (decl.actions ?? []).map((a) => ({
        id: a.id,
        title: defaultLocalizedText(a.title),
        effect: a.effect,
      }));
      const events = (decl.events ?? []).map((e) => ({ id: e.id, title: defaultLocalizedText(e.title) }));
      if (winner !== undefined) {
        return {
          id: decl.id,
          version: decl.version,
          title: defaultLocalizedText(decl.title),
          registered: false,
          status: 'conflict',
          reason: formatDuplicateServiceReason(decl.id, winner),
          actions,
          events,
        };
      }
      if (runtime.state === 'running') {
        return {
          id: decl.id,
          version: decl.version,
          title: defaultLocalizedText(decl.title),
          registered: true,
          status: 'available',
          actions,
          events,
        };
      }
      return {
        id: decl.id,
        version: decl.version,
        title: defaultLocalizedText(decl.title),
        registered: true,
        status: 'unavailable',
        reason: formatProviderUnavailableReason(pluginId, runtime),
        actions,
        events,
      };
    });

    const uses = this.listForPlugin(pluginId).services;
    return { provides, uses, diagnostics };
  }

  private computePublishedSnapshots(): Map<string, PublishedServiceSnapshot> {
    const next = new Map<string, PublishedServiceSnapshot>();
    for (const [serviceId, provider] of this.analysis.providers) {
      const runtime = this.runtimeById.get(provider.pluginId) ?? { state: 'starting' };
      const available = runtime.state === 'running';
      next.set(serviceId, {
        serviceId,
        providerId: provider.pluginId,
        version: provider.declaration.version,
        title: defaultLocalizedText(provider.declaration.title),
        available,
        status: available ? 'available' : 'unavailable',
        ...(available ? {} : { reason: formatProviderUnavailableReason(provider.pluginId, runtime) }),
      });
    }
    return next;
  }

  private publishDiffs(): void {
    const next = this.computePublishedSnapshots();
    const prev = this.published;
    this.published = next;
    if (!this.eventBus) return;

    for (const [serviceId, oldSnap] of prev) {
      if (next.has(serviceId)) continue;
      this.publishEvent(serviceId, 'service.removed', {
        serviceId,
        change: 'removed',
        previousProviderId: oldSnap.providerId,
        previousVersion: oldSnap.version,
        previousStatus: oldSnap.status,
        available: false,
        status: 'missing',
        reason: formatMissingProviderReason(serviceId),
      });
    }

    for (const [serviceId, cur] of next) {
      const oldSnap = prev.get(serviceId);
      if (!oldSnap) {
        this.publishEvent(serviceId, 'service.added', {
          serviceId,
          change: 'added',
          providerId: cur.providerId,
          version: cur.version,
          title: cur.title,
          available: cur.available,
          status: cur.status,
          ...(cur.reason !== undefined ? { reason: cur.reason } : {}),
        });
        continue;
      }
      if (oldSnap.version !== cur.version || oldSnap.providerId !== cur.providerId) {
        this.publishEvent(serviceId, 'service.version_changed', {
          serviceId,
          change: 'version_changed',
          providerId: cur.providerId,
          version: cur.version,
          title: cur.title,
          previousProviderId: oldSnap.providerId,
          previousVersion: oldSnap.version,
          previousStatus: oldSnap.status,
          available: cur.available,
          status: cur.status,
          ...(cur.reason !== undefined ? { reason: cur.reason } : {}),
        });
        continue;
      }
      if (oldSnap.status !== cur.status || oldSnap.reason !== cur.reason) {
        this.publishEvent(serviceId, 'service.status_changed', {
          serviceId,
          change: 'status_changed',
          providerId: cur.providerId,
          version: cur.version,
          title: cur.title,
          previousStatus: oldSnap.status,
          available: cur.available,
          status: cur.status,
          ...(cur.reason !== undefined ? { reason: cur.reason } : {}),
        });
      }
    }
  }

  private publishEvent(
    serviceId: string,
    type: ServiceChangeType,
    data: ServiceChangeEventData
  ): void {
    this.eventBus?.publish({
      source: SERVICES_EVENT_SOURCE,
      object: serviceId,
      type,
      data,
    });
  }
}

const ServicesListParamsSchema = z
  .object({
    id: z.string().min(1).optional(),
  })
  .passthrough();

export function createServicesDiscoverCapability(
  catalog: PluginServiceCatalog
): PluginCapabilitySpec {
  return {
    name: SERVICES_DISCOVER_CAPABILITY,
    methods: {
      [SERVICES_METHODS.list]: defineCapabilityMethod({
        paramsSchema: ServicesListParamsSchema,
        handler: ({ id }, context) => catalog.listForPlugin(context.pluginId, id),
      }),
    },
  };
}

export function registerServicesDiscoverCapability(
  registry: PluginCapabilityRegistry,
  catalog: PluginServiceCatalog
): void {
  registry.register(createServicesDiscoverCapability(catalog));
}
