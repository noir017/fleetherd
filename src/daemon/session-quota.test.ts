import { describe, expect, it, vi } from 'vitest';
import type { AgentDef } from '../config/schema.js';
import type { QuotaPool } from '../types.js';
import type { AcpOptionState } from './agent-acp-options.js';
import type { QuotaHub } from './quota-hub.js';
import { SessionQuota } from './session-quota.js';

function rig(opts: { disposed?: () => boolean; def?: Partial<AgentDef>; model?: string } = {}) {
  const hub = {
    demand: vi.fn<QuotaHub['demand']>(async () => {}),
    busy: vi.fn<QuotaHub['busy']>(),
    facts: vi.fn<QuotaHub['facts']>(),
    record: vi.fn<QuotaHub['record']>(),
  };
  const options = {
    liveConfigOptions: [
      { id: 'account', name: 'Account', type: 'select', category: '_account', currentValue: 'bob', options: [{ value: 'bob', name: 'bob' }] },
    ],
    liveModel: opts.model,
  } as unknown as AcpOptionState;
  const def = { id: 'web', harness: 'custom', env: {}, ...opts.def } as unknown as AgentDef;
  const quota = new SessionQuota(def, 'c1', options, hub as unknown as QuotaHub, opts.disposed ?? (() => false));
  return { quota, hub, def };
}

describe('SessionQuota: when a reading is asked for', () => {
  it('asks at the first output and after each turn, and not as a turn starts', () => {
    const { quota, hub } = rig();
    quota.turnStarted('/w');
    expect(hub.demand).not.toHaveBeenCalled();
    quota.firstOutput('/w');
    quota.turnEnded('/w');
    // A later turn: its first output is not a reason to ask again — the end of the last turn was.
    quota.turnStarted('/w');
    quota.firstOutput('/w');
    quota.turnEnded('/w');
    expect(hub.demand).toHaveBeenCalledTimes(3);
  });

  it('asks at the first output only while the session has not asked yet', () => {
    const { quota, hub } = rig();
    quota.turnEnded('/w');
    quota.firstOutput('/w');
    expect(hub.demand).toHaveBeenCalledTimes(1);
  });

  it('asks nothing, and says nothing, for a session that has been let go', () => {
    const { quota, hub } = rig({ disposed: () => true });
    quota.turnStarted('/w');
    quota.firstOutput('/w');
    quota.turnEnded('/w');
    quota.record([{ id: 'claude-5h', remaining: 0.7 }]);
    expect(hub.demand).not.toHaveBeenCalled();
    expect(hub.busy).not.toHaveBeenCalled();
    expect(hub.facts).not.toHaveBeenCalled();
    expect(hub.record).not.toHaveBeenCalled();
  });
});

describe('SessionQuota: a running turn', () => {
  it('is busy from its start to its end — or to the session’s end, whichever comes first', () => {
    const { quota, hub, def } = rig();
    quota.turnStarted('/w');
    expect(hub.busy).toHaveBeenLastCalledWith(def, '/w', 'c1', true);
    quota.dispose();
    expect(hub.busy).toHaveBeenLastCalledWith(def, '/w', 'c1', false);
    quota.turnEnded('/w');
    quota.dispose();
    expect(hub.busy).toHaveBeenCalledTimes(2);
  });
});

describe('SessionQuota: what this session is on', () => {
  it('reports its settings and model as a turn starts', () => {
    const { quota, hub, def } = rig({ model: 'gemini-3.8-flash' });
    quota.turnStarted('/w');
    expect(hub.facts).toHaveBeenCalledWith(def, 'c1', {
      options: [expect.objectContaining({ id: 'account', current: 'bob' })],
      model: 'gemini-3.8-flash',
    });
  });

  it('reports the account a relay response named, once per change', () => {
    const { quota, hub, def } = rig({ def: { quotaAccountHeader: { header: 'X-Trace', pattern: '^([^-]+)-' } } as Partial<AgentDef> });
    quota.observeRelayHeaders({ 'x-trace': 'ka-1' });
    quota.observeRelayHeaders({ 'x-trace': 'ka-2' });
    quota.observeRelayHeaders({ 'x-trace': 'kb-3' });
    expect(hub.facts.mock.calls.map((c) => c[2].account)).toEqual(['ka', 'kb']);
    expect(hub.facts).toHaveBeenLastCalledWith(def, 'c1', expect.objectContaining({ account: 'kb' }));
  });

  it('ignores relay headers for an agent that names no account header', () => {
    const { quota, hub } = rig();
    quota.observeRelayHeaders({ 'x-trace': 'ka-1' });
    expect(hub.facts).not.toHaveBeenCalled();
  });

  it('hands what the harness reported by itself to the hub', () => {
    const { quota, hub, def } = rig();
    const pushed: QuotaPool[] = [{ id: 'claude-5h', remaining: 0.7 }];
    quota.record(pushed);
    expect(hub.record).toHaveBeenCalledWith(def, pushed);
    expect(hub.demand).not.toHaveBeenCalled();
  });
});
