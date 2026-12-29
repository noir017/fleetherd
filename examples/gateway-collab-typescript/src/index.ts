// Collaborative TypeScript gateway plugin example (collab-typescript).
// Build: npm ci && npm run build (after building sdk/typescript).
// Run: copy this directory anywhere outside agent/files roots, register it under
// config.yaml `plugins:` with `enabled: true` alongside collab-go, then reload.
// See docs/gateway-plugins.md for full instructions.
import {
  ERROR_CODES,
  EVENTS_DELIVER_METHOD,
  EVENTS_SNAPSHOT_METHOD,
  EVENTS_SUBSCRIBE_METHOD,
  EVENTS_SUBSCRIBE_CAPABILITY,
  Plugin,
  ProtocolError,
  SERVICES_CALL_CAPABILITY,
  SERVICES_CALL_METHOD,
  SERVICES_DISCOVER_CAPABILITY,
  SERVICES_EVENT_SOURCE,
  SERVICES_PROVIDE_CAPABILITY,
  UNIFORM_ACCESS_DENIED_MESSAGE,
  exitCodeForResult,
  parseEventsDeliverRequest,
  permissionDeniedError,
  serviceEventSource,
} from 'fleetherd-gateway-plugin-sdk';

const PLUGIN_ID = 'collab-typescript';
const PLUGIN_VERSION = '0.1.0';
const OWN_SERVICE = 'collab.typescript';
const PEER_SERVICE = 'collab.go';
const BOARD_OBJECT = 'board';
const EVENT_ADDED = 'entry.added';
const KV_STATE_KEY = 'board.state';

interface BoardEntry {
  readonly seq: number;
  readonly note: string;
  readonly caller: string;
  readonly operationId?: string;
}

interface BoardState {
  count: number;
  entries: BoardEntry[];
}

interface ReceivedEvent {
  readonly id: string;
  readonly type: string;
  readonly object: string;
  readonly data: unknown;
}

let peerAccess: 'read' | 'write' = 'write';
let catalogSubId = '';
let peerSubId = '';
const peerStatusHistory: string[] = [];
const peerEvents: ReceivedEvent[] = [];
const seenEventIds = new Set<string>();
const peerSnapshots: unknown[] = [];
let kvChain: Promise<void> = Promise.resolve();

function withKvLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = kvChain.then(fn, fn);
  kvChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

function applyConfig(values: Record<string, unknown> | undefined): void {
  if (!values || !Object.hasOwn(values, 'peer.access')) return;
  const val = values['peer.access'];
  if (val !== 'read' && val !== 'write') {
    throw new ProtocolError(ERROR_CODES.INVALID_PARAMS, 'peer.access must be read or write');
  }
  peerAccess = val;
}

async function loadBoard(plugin: Plugin): Promise<BoardState> {
  const resp = (await plugin.request('storage.get', { key: KV_STATE_KEY })) as {
    found?: boolean;
    value?: BoardState;
  };
  if (!resp.found || !resp.value) {
    return { count: 0, entries: [] };
  }
  return {
    count: typeof resp.value.count === 'number' ? resp.value.count : 0,
    entries: Array.isArray(resp.value.entries) ? [...resp.value.entries] : [],
  };
}

async function saveBoard(plugin: Plugin, state: BoardState): Promise<void> {
  await plugin.request('storage.set', { key: KV_STATE_KEY, value: state });
}

async function ensurePeerSubscribed(plugin: Plugin): Promise<string> {
  if (peerSubId) return peerSubId;
  const res = (await plugin.request(EVENTS_SUBSCRIBE_METHOD, {
    source: serviceEventSource(PEER_SERVICE),
    object: BOARD_OBJECT,
    event: EVENT_ADDED,
  })) as { subscriptionId: string };
  peerSubId = res.subscriptionId;
  return peerSubId;
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function registerServiceHandlers(plugin: Plugin): void {
  plugin.handleServiceAction(OWN_SERVICE, 'list', async (_params, ctx) => {
    const state = await withKvLock(() => loadBoard(plugin));
    return {
      provider: PLUGIN_ID,
      caller: ctx.caller,
      chain: ctx.chain,
      peerAccess,
      count: state.count,
      entries: state.entries,
    };
  });

  plugin.handleServiceAction(OWN_SERVICE, 'append', async (params, ctx) => {
    if (peerAccess !== 'write') {
      throw permissionDeniedError('peer access is read-only', {
        access: 'read',
        caller: ctx.caller,
      });
    }
    if (params.crashBeforeWrite === true) {
      console.error('[collab-typescript] simulating crash before write');
      process.exit(9);
    }
    const note = typeof params.note === 'string' ? params.note : '';
    const { count, entry } = await withKvLock(async () => {
      const state = await loadBoard(plugin);
      const nextCount = state.count + 1;
      const item: BoardEntry = {
        seq: nextCount,
        note,
        caller: ctx.caller,
        ...(ctx.operationId !== undefined ? { operationId: ctx.operationId } : {}),
      };
      state.count = nextCount;
      state.entries.push(item);
      await saveBoard(plugin, state);
      return { count: nextCount, entry: item };
    });
    if (params.crashAfterWrite === true) {
      console.error('[collab-typescript] simulating crash after write');
      process.exit(9);
    }
    try {
      await plugin.publishServiceEvent({
        service: OWN_SERVICE,
        event: EVENT_ADDED,
        object: BOARD_OBJECT,
        id: `ts-entry-${count}`,
        data: entry,
      });
    } catch (err) {
      console.error('[collab-typescript] publish event failed:', err);
    }
    const delayMs = typeof params.delayMs === 'number' && params.delayMs > 0 ? params.delayMs : 0;
    if (delayMs > 0) {
      await delay(delayMs, ctx.signal);
    }
    return {
      provider: PLUGIN_ID,
      caller: ctx.caller,
      chain: ctx.chain,
      operationId: ctx.operationId,
      count,
      entry,
    };
  });

  plugin.handleServiceAuthorize(OWN_SERVICE, (req) => req.object === BOARD_OBJECT);
  plugin.handleServiceSnapshot(OWN_SERVICE, async (req) => {
    if (req.object !== BOARD_OBJECT) {
      throw permissionDeniedError(UNIFORM_ACCESS_DENIED_MESSAGE);
    }
    const state = await withKvLock(() => loadBoard(plugin));
    return {
      provider: PLUGIN_ID,
      object: BOARD_OBJECT,
      count: state.count,
      entries: state.entries,
    };
  });
}

function handleCatalogDelivery(
  plugin: Plugin,
  events: readonly { readonly object: string; readonly data: unknown }[]
): void {
  for (const ev of events) {
    if (ev.object !== PEER_SERVICE) continue;
    const status =
      ev.data && typeof ev.data === 'object' && 'status' in ev.data
        ? String((ev.data as { status: unknown }).status)
        : '';
    if (!status) continue;
    peerStatusHistory.push(status);
    console.error(`[collab-typescript] peer ${PEER_SERVICE} status: ${status}`);
    if (status === 'available') {
      void ensurePeerSubscribed(plugin).catch(() => {});
    }
  }
}

function handlePeerDelivery(
  plugin: Plugin,
  req: ReturnType<typeof parseEventsDeliverRequest>
): void {
  if (req.ended !== undefined) {
    if (peerSubId === req.subscriptionId) peerSubId = '';
    console.error(`[collab-typescript] peer subscription ended: ${req.ended.reason}`);
    return;
  }
  if (req.gap !== undefined) {
    void plugin
      .request(EVENTS_SNAPSHOT_METHOD, {
        source: serviceEventSource(PEER_SERVICE),
        object: BOARD_OBJECT,
      })
      .then((snap) => peerSnapshots.push(snap))
      .catch(() => {});
  }
  for (const ev of req.events) {
    if (seenEventIds.has(ev.id)) continue;
    seenEventIds.add(ev.id);
    peerEvents.push({ id: ev.id, type: ev.type, object: ev.object, data: ev.data });
  }
}

function registerHelperRpcs(plugin: Plugin): void {
  plugin.handle('settings.changed', (params) => {
    const values =
      params.values && typeof params.values === 'object'
        ? (params.values as Record<string, unknown>)
        : undefined;
    applyConfig(values);
    console.error(
      `[collab-typescript] settings.changed: peer.access=${peerAccess} revision=${String(params.revision ?? '')}`
    );
    return {};
  });

  plugin.handle(EVENTS_DELIVER_METHOD, (rawParams) => {
    const req = parseEventsDeliverRequest(rawParams);
    if (req.subscriptionId === catalogSubId) {
      handleCatalogDelivery(plugin, req.events);
    } else if (req.subscriptionId === peerSubId) {
      handlePeerDelivery(plugin, req);
    }
    return {};
  });

  plugin.handle('collab.discover', () => plugin.listServices());
  plugin.handle('collab.read-peer', () =>
    plugin.callService({ service: PEER_SERVICE, action: 'list' })
  );
  plugin.handle('collab.write-peer', (params) => {
    const callParams: Record<string, unknown> = { note: String(params.note ?? '') };
    if (typeof params.delayMs === 'number' && params.delayMs > 0) callParams.delayMs = params.delayMs;
    if (params.crashBeforeWrite === true) callParams.crashBeforeWrite = true;
    if (params.crashAfterWrite === true) callParams.crashAfterWrite = true;
    return plugin.callService({
      service: PEER_SERVICE,
      action: 'append',
      params: callParams,
      ...(typeof params.operationId === 'string' && params.operationId
        ? { operationId: params.operationId }
        : {}),
      ...(typeof params.parent === 'string' && params.parent ? { parent: params.parent } : {}),
    });
  });

  plugin.handle('collab.write-if-needed', async (params) => {
    const operationId = String(params.operationId ?? '');
    const op = (await plugin.request('operations.get', { operationId })) as {
      status: string;
      result?: unknown;
    };
    if (op.status === 'succeeded' || op.status === 'unknown' || op.status === 'running') {
      return { skipped: true, operationStatus: op.status, result: op.result };
    }
    const callParams: Record<string, unknown> = { note: String(params.note ?? '') };
    if (typeof params.delayMs === 'number' && params.delayMs > 0) callParams.delayMs = params.delayMs;
    const result = await plugin.callService({
      service: PEER_SERVICE,
      action: 'append',
      params: callParams,
      operationId,
    });
    return { skipped: false, operationStatus: 'succeeded', result };
  });

  plugin.handle('collab.ensure-subscribed', async () => ({
    subscriptionId: await ensurePeerSubscribed(plugin),
  }));
  plugin.handle('collab.query-operation', (params) =>
    plugin.request('operations.get', { operationId: String(params.operationId ?? '') })
  );
  plugin.handle('collab.call-raw', (params) => plugin.request(SERVICES_CALL_METHOD, params));
  plugin.handle('collab.state', async () => {
    const state = await withKvLock(() => loadBoard(plugin));
    return {
      pluginId: PLUGIN_ID,
      pid: process.pid,
      peerAccess,
      localCount: state.count,
      localEntries: state.entries,
      peerStatusHistory: [...peerStatusHistory],
      peerEvents: [...peerEvents],
      peerSnapshots: [...peerSnapshots],
      peerSubId,
    };
  });
}

const plugin = new Plugin({
  input: process.stdin,
  output: process.stdout,
  id: PLUGIN_ID,
  version: PLUGIN_VERSION,
  capabilities: {
    required: [
      SERVICES_DISCOVER_CAPABILITY,
      SERVICES_CALL_CAPABILITY,
      SERVICES_PROVIDE_CAPABILITY,
      EVENTS_SUBSCRIBE_CAPABILITY,
      'storage.kv',
      'operations.query',
    ],
  },
  onInitialized: async (info) => {
    applyConfig(info.config);
    try {
      const cat = (await plugin.request(EVENTS_SUBSCRIBE_METHOD, {
        source: SERVICES_EVENT_SOURCE,
      })) as { subscriptionId: string };
      catalogSubId = cat.subscriptionId;
    } catch {
      // ignore
    }
    try {
      const list = await plugin.listServices({ id: PEER_SERVICE });
      if (list.services.some((s) => s.id === PEER_SERVICE && s.status === 'available')) {
        await ensurePeerSubscribed(plugin);
      }
    } catch {
      // ignore
    }
    console.error(`[collab-typescript] initialized peer.access=${peerAccess} pid=${process.pid}`);
  },
  onShutdown: () => {
    console.error('[collab-typescript] shutting down');
  },
});

registerServiceHandlers(plugin);
registerHelperRpcs(plugin);

const result = await plugin.run();
process.exit(exitCodeForResult(result));
