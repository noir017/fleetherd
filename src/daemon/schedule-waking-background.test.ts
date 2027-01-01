import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../config/schema.js';
import { InboundMerger } from '../core/inbound-merger.js';
import { buildTask, type NewTaskInput } from '../core/schedule.js';
import type { RemoteHost } from '../remote/host.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import { remoteHosts } from './remote-hosts.js';
import { combineBackgroundTasks, ScheduleService } from './schedule-service.js';
import { ScheduleStore } from './schedule-store.js';

const NOW = Date.UTC(2027, 0, 1, 0, 0, 0);
const CONV = 'web#main#t1';
const OTHER_CONV = 'web#main#t2';
const ADDR = { channel: 'main', thread: 't1' };
const OTHER_ADDR = { channel: 'main', thread: 't2' };
const tmp = useTempDirs('fleetherd-waking-bg-');

const baseConfig = parseConfig({
  platforms: { web: { type: 'webui', token: 'w' } },
  hosts: { box: { ssh: 'u@box.example' } },
  agents: [
    { id: 'cc', harness: 'claude' },
    { id: 'remote', harness: 'claude', host: 'box' },
  ],
  routing: { default: 'cc' },
});

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

class Rig {
  now = NOW;
  agentLeft: number | undefined = undefined;
  readonly boundAgents = new Map<string, string>([
    [CONV, 'cc'],
    [OTHER_CONV, 'cc'],
  ]);
  beforeSendMessage?: () => Promise<void>;
  onTurnBody?: (prompt: string) => Promise<void>;
  readonly turns: string[] = [];
  service!: ScheduleService;
  store!: ScheduleStore;
  merger!: InboundMerger;

  constructor(readonly dir: string) {
    this.boot();
  }

  boot(): void {
    const clock = { now: () => this.now, schedule: () => () => undefined };
    this.merger = new InboundMerger(
      { mergeWindowMs: 0, maxMergeWindowMs: 0, reactionsEnabled: false, reactions: { received: '👀', done: '✅', error: '❌' } },
      {
        runTurn: async (batch) => {
          const text = batch.map((m) => m.content).join('\n');
          this.turns.push(text);
          await this.onTurnBody?.(text);
        },
        addReaction: async () => undefined,
        now: () => this.now,
        schedule: () => () => undefined,
      }
    );
    const platform = {
      platform: 'web',
      platformType: 'webui',
      capabilities: { thread: true, standaloneThread: true, maxMessageLength: 4000 },
      measureRendered: (s: string) => s.length,
      topics: { hasThread: () => true, childrenOf: () => [], parentOf: () => undefined },
      sendMessage: async (address: { channel: string; thread?: string }) => {
        await this.beforeSendMessage?.();
        return { address, messageId: 'm' };
      },
      sendFile: async () => ({ messageId: 'f' }),
      renameThread: async () => undefined,
    };
    const platforms = new Map([['web', platform as never]]);
    let opened = 0;
    const registry = {
      conversationAt: (_p: string, address: { channel: string; thread?: string }) => ({
        key: address.thread ? `web#${address.channel}#${address.thread}` : `web#${address.channel}`,
        agentId: 'cc',
      }),
      boundAgentOf: (key: string) => this.boundAgents.get(key),
      openScheduledConversation: async () => ({
        key: `web#main#new-${++opened}`,
        address: { channel: 'main', thread: `new-${opened}` },
        agentId: 'cc',
      }),
      releaseScheduled: () => undefined,
      applyScheduledModel: async () => undefined,
      scheduledModel: async (_a: string, m: string) => ({ ok: true as const, value: m }),
      workdirOf: () => this.dir,
      runScheduledPrompt: (opts: { key: string; platform: string; address: { channel: string; thread?: string }; prompt: string; onStart?: () => void }) =>
        this.merger.enqueueSolo(
          {
            conversation: { platform: opts.platform, channel: opts.address.channel, ...(opts.address.thread ? { thread: opts.address.thread } : {}), kind: 'direct', user: 'schedule' },
            messageId: '',
            content: opts.prompt,
            timestamp: this.now,
          },
          opts.onStart ? { onStart: opts.onStart } : undefined
        ),
    };
    this.store = new ScheduleStore(path.join(this.dir, 'schedules.json'));
    this.service = new ScheduleService(baseConfig, platforms, registry as never, clock, this.store, path.join(this.dir, 'runs'));
  }

  pluginBackgroundTasks(key = CONV): number | undefined {
    return combineBackgroundTasks(this.agentLeft, this.service.wakingRunsIn(key));
  }

  addTask(id: string, input: Partial<NewTaskInput> & { conversation?: string; address?: { channel: string; thread?: string } }): void {
    const conv = input.conversation ?? CONV;
    const addr = input.address ?? ADDR;
    const built = buildTask(
      {
        name: id,
        at: new Date(this.now + 60_000).toISOString(),
        bash: input.bash ?? 'echo ok',
        ...input,
      },
      {
        id,
        now: this.now,
        defaultTz: 'UTC',
        target: { platform: 'web', address: addr },
        targetConversation: { key: conv },
        canOpenTopic: true,
        from: { key: conv, platform: 'web', agent: 'cc' },
        agents: ['cc', 'remote'],
      }
    );
    if (!built.ok) throw new Error(built.error);
    this.store.put(built.task);
  }

  async run(id: string): Promise<void> {
    await this.service.runTask(id, undefined, 20_000);
  }
}

describe('waking scheduled bash commands in plugin backgroundTasks', () => {
  it('tracks all four moments from command start through wake turn start, including the post-exit gap', async () => {
    const r = new Rig(tmp());
    const cmdGate = path.join(r.dir, 'go');
    const releaseDeliver = deferred();
    const deliverEntered = deferred();
    const releaseTurn = deferred();
    const turnEntered = deferred();

    r.beforeSendMessage = async () => {
      deliverEntered.resolve();
      await releaseDeliver.promise;
    };
    r.onTurnBody = async () => {
      turnEntered.resolve();
      await releaseTurn.promise;
    };

    // Wait on a marker file so we control Moment 1 -> Moment 2 cleanly.
    r.addTask('bg01', { bash: `while [ ! -f "${cmdGate}" ]; do sleep 0.02; done; echo done`, wake: true });
    expect(r.pluginBackgroundTasks()).toBeUndefined();

    const running = r.run('bg01');

    // Moment 1: command is running.
    await vi.waitFor(() => expect(r.service.runsIn('web', ADDR)).toBe(1));
    expect(r.pluginBackgroundTasks()).toBe(1);

    // Let the command exit and pause inside result delivery (before wake turn starts).
    const fs = await import('node:fs');
    fs.writeFileSync(cmdGate, '1');
    await deliverEntered.promise;

    // Moment 2: command already exited (runsIn is 0), wake turn has not started yet.
    expect(r.service.runsIn('web', ADDR)).toBe(0);
    expect(r.pluginBackgroundTasks()).toBe(1);

    // Let delivery finish so the wake turn starts.
    releaseDeliver.resolve();
    await turnEntered.promise;

    // Moment 3: wake turn is now running; waking command is no longer counted.
    expect(r.pluginBackgroundTasks()).toBeUndefined();

    // Moment 4: wake turn finished; everything is idle.
    releaseTurn.resolve();
    await running;
    expect(r.pluginBackgroundTasks()).toBeUndefined();
    expect(r.turns).toHaveLength(1);
  });

  it('adds agent-reported background tasks and waking commands, and ignores non-waking or other topics', async () => {
    const r = new Rig(tmp());
    const gate = path.join(r.dir, 'go');
    const turnEntered = deferred();
    const releaseTurn = deferred();
    r.onTurnBody = async () => {
      turnEntered.resolve();
      await releaseTurn.promise;
    };

    // Non-waking command in this topic and waking command in another topic must not count for CONV.
    r.addTask('silent', { bash: `while [ ! -f "${gate}" ]; do sleep 0.02; done`, wake: false });
    r.addTask('other', { bash: `while [ ! -f "${gate}" ]; do sleep 0.02; done`, wake: true, conversation: OTHER_CONV, address: OTHER_ADDR });
    r.addTask('newtop', { bash: `while [ ! -f "${gate}" ]; do sleep 0.02; done`, wake: true, session: 'new' });

    const pSilent = r.run('silent');
    const pOther = r.run('other');
    const pNew = r.run('newtop');
    await vi.waitFor(() => expect(r.service.runsIn('web', ADDR)).toBe(1));
    await vi.waitFor(() => expect(r.service.runsIn('web', OTHER_ADDR)).toBe(1));

    expect(r.pluginBackgroundTasks(CONV)).toBeUndefined();
    expect(r.pluginBackgroundTasks(OTHER_CONV)).toBe(1);

    // Now combine agent's own background tasks (2) with a waking command in CONV (1) -> 3.
    r.agentLeft = 2;
    expect(r.pluginBackgroundTasks(CONV)).toBe(2);
    r.addTask('mine', { bash: `while [ ! -f "${gate}" ]; do sleep 0.02; done`, wake: true });
    const pMine = r.run('mine');
    await vi.waitFor(() => expect(r.service.wakingRunsIn(CONV)).toBe(1));
    expect(r.pluginBackgroundTasks(CONV)).toBe(3);

    const fs = await import('node:fs');
    fs.writeFileSync(gate, '1');
    await turnEntered.promise;
    // Once wake turn starts, only agent's own 2 remain (or 0 if agent reports 0).
    releaseTurn.resolve();
    await Promise.all([pSilent, pOther, pNew, pMine]);
    expect(r.pluginBackgroundTasks(CONV)).toBe(2);
    r.agentLeft = 0;
    expect(r.pluginBackgroundTasks(CONV)).toBe(0);
  });

  it('resets to zero after timeout, manual stop, wake-cap, host offline, and gateway restart', async () => {
    const dir = tmp();
    const r = new Rig(dir);

    // 1. Timeout (both wake-on zero so no wake, and wake-on any so it wakes).
    r.addTask('tonowake', { bash: 'sleep 10', timeoutMs: 1_000, wake: true, wakeOn: 'zero' });
    await r.run('tonowake');
    expect(r.service.wakingRunsIn(CONV)).toBe(0);
    expect(r.pluginBackgroundTasks()).toBeUndefined();

    r.addTask('towake', { bash: 'sleep 10', timeoutMs: 1_000, wake: true, wakeOn: 'any' });
    await r.run('towake');
    expect(r.service.wakingRunsIn(CONV)).toBe(0);
    expect(r.pluginBackgroundTasks()).toBeUndefined();

    // 2. Stopped by a person via stopRun.
    r.addTask('stopped', { bash: 'sleep 30', wake: true });
    const stopping = r.run('stopped');
    await vi.waitFor(() => expect(r.service.wakingRunsIn(CONV)).toBe(1));
    expect(r.service.stopRun({ platform: 'web', ...ADDR, kind: 'direct' } as never, 'schedule:stopped')).toMatchObject({ ok: true, stopped: true });
    await stopping;
    expect(r.service.wakingRunsIn(CONV)).toBe(0);
    expect(r.pluginBackgroundTasks()).toBeUndefined();

    // 3. Wake-cap reached (wakeMax: 1).
    r.addTask('capped', { bash: 'echo hi', at: undefined, cron: '*/5 * * * *', wake: true, wakeMax: 1 });
    await r.run('capped');
    expect(r.service.wakingRunsIn(CONV)).toBe(0);
    expect(r.store.get('capped')?.state).toBe('done');
    expect(r.service.wakingRunsIn(CONV)).toBe(0);

    // 4. Host offline: wakeOrHold defers the wake without blocking the count forever.
    r.boundAgents.set(CONV, 'remote');
    const offlineHost = { id: 'box', answers: async () => false } as unknown as RemoteHost;
    vi.spyOn(remoteHosts, 'hostFor').mockReturnValue(offlineHost);
    try {
      r.addTask('hostaway', { bash: 'echo done', wake: true });
      await r.run('hostaway');
      expect(r.service.wakingRunsIn(CONV)).toBe(0);
      expect(r.pluginBackgroundTasks()).toBeUndefined();
    } finally {
      vi.restoreAllMocks();
    }

    // 5. Gateway restart: fresh ScheduleService starts at zero.
    const r2 = new Rig(dir);
    expect(r2.service.wakingRunsIn(CONV)).toBe(0);
    expect(r2.pluginBackgroundTasks()).toBeUndefined();
  });

  it('counts an imminent one-shot background command (+1s) immediately before its timer fires, but not a distant schedule', () => {
    const dir = tmp();
    const r = new Rig(dir);

    r.addTask('later', { bash: 'echo later', at: '+60s', wake: true });
    expect(r.service.wakingRunsIn(CONV)).toBe(0);

    r.addTask('bgnow', { bash: 'echo now', at: '+1s', wake: true });
    expect(r.service.wakingRunsIn(CONV)).toBe(1);
    expect(r.pluginBackgroundTasks()).toBe(1);

    r.store.remove('bgnow');
    expect(r.service.wakingRunsIn(CONV)).toBe(0);
    expect(r.pluginBackgroundTasks()).toBeUndefined();
  });
});
