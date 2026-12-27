import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../config/schema.js';
import type { ConversationAddress } from '../core/conversation.js';
import type { Locale } from '../core/i18n/index.js';
import { buildTask, type NewTaskInput, type ScheduleTask } from '../core/schedule.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import type { RemoteHost } from '../remote/host.js';
import { remoteHosts } from './remote-hosts.js';
import { ScheduleService } from './schedule-service.js';
import { ScheduleStore } from './schedule-store.js';

/**
 * A command on the gateway's own machine, and the gateway killed before its run is over (kill -9, a crash, the machine
 * restarting). Through 3.119.2 it was as if the run had never been: no record, not a word, and the agent waiting for it
 * waited for ever.
 */

const NOW = Date.UTC(2026, 11, 25, 0, 0, 0);
const MINUTE = 60_000;
const ID = 'a1b2c3';
const CUT = 'the gateway went down while it ran, so the result is unknown; this run is not made again';
const tmp = useTempDirs('fleetherd-schedule-cut-');
const cleanups: Array<() => Promise<void>> = [];
beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(async () => {
  for (const undo of cleanups.splice(0)) await undo();
  vi.restoreAllMocks();
});

const until = (cond: () => boolean): Promise<void> => vi.waitFor(() => expect(cond()).toBe(true), { timeout: 10_000, interval: 5 });

/** A gateway process on a directory. `killed` is the next one, on what this one had on disk at that moment. */
class Gateway {
  now = NOW;
  readonly posted: Array<{ thread: string | undefined; text: string; quiet: boolean }> = [];
  readonly turns: Array<{ key: string; prompt: string }> = [];
  turn: () => Promise<'ok'> = async () => 'ok';
  coordination = false;
  readonly store: ScheduleStore;
  readonly service: ScheduleService;

  constructor(
    readonly dir: string,
    /** What every command here appends a line to: how often it ran, whichever process ran it. */
    readonly ran: string,
    readonly locale: Locale = 'en'
  ) {
    let topics = 0;
    const platform = {
      platform: 'web',
      platformType: 'webui',
      capabilities: { thread: true, standaloneThread: true, quietTopics: true, maxMessageLength: 4000 },
      measureRendered: (s: string) => s.length,
      topics: { hasThread: () => true, childrenOf: () => [] },
      sendMessage: async (address: ConversationAddress, text: string, opts?: { quiet?: boolean }) => {
        this.posted.push({ thread: address.thread, text, quiet: opts?.quiet === true });
        return { address, messageId: 'm' };
      },
      sendFile: async () => ({ messageId: 'f' }),
    };
    const registry = {
      conversationAt: () => ({ key: 'web#main#t1', agent: 'cc' }),
      boundAgentOf: () => 'cc',
      laneFor: () => undefined,
      platformFor: () => 'web',
      workdirOf: () => undefined,
      openScheduledConversation: async () => ({ key: `web#main#run${++topics}`, address: { channel: 'main', thread: `run${topics}` }, ephemeral: false }),
      releaseScheduled: () => undefined,
      scheduledTurnRunning: () => true,
      runScheduledPrompt: ({ key, prompt }: { key: string; prompt: string }) => {
        this.turns.push({ key, prompt });
        return this.turn();
      },
    };
    const config = parseConfig({
      platforms: { web: { type: 'webui', token: 'w' } },
      hosts: { box: { ssh: 'u@box.example' } },
      agents: [{ id: 'cc', harness: 'claude' }],
      routing: { default: 'cc' },
      locale,
    });
    this.store = new ScheduleStore(path.join(dir, 'schedules.json'));
    this.service = new ScheduleService(
      config,
      new Map([['web', platform as never]]),
      registry as never,
      { now: () => this.now, schedule: () => () => undefined },
      this.store,
      path.join(dir, 'runs'),
      () => this.coordination
    );
    cleanups.push(async () => {
      this.service.scheduler.stop();
      // But for a run whose agent never answers.
      await until(() => this.service.scheduler.inFlight === 0 || this.turns.length > 0);
    });
  }

  task(input: NewTaskInput, more: Partial<ScheduleTask> = {}): void {
    const built = buildTask(
      { name: 'nightly', ...input },
      {
        now: NOW - MINUTE,
        id: ID,
        defaultTz: 'UTC',
        agents: ['cc'],
        from: { key: 'web#main#t1', platform: 'web', agent: 'cc' },
        target: { platform: 'web', address: { channel: 'main', thread: 't1' } },
        targetConversation: { key: 'web#main#t1', agent: 'cc' },
        canOpenTopic: true,
      }
    );
    if (!built.ok) throw new Error(built.error);
    this.store.put({ ...built.task, ...more });
  }

  /** As the daemon starts it. */
  start(): void {
    this.service.resumeCarried();
    this.service.scheduler.start();
  }

  /** The command: says `begin`, and does not come to its end while a test looks at it. */
  get long(): string {
    return `echo begin; echo x >> '${this.ran}'; sleep 60; echo end`;
  }
  get timesRun(): number {
    return fs.existsSync(this.ran) ? fs.readFileSync(this.ran, 'utf8').length / 2 : 0;
  }
  get logged(): string {
    const dir = path.join(this.dir, 'runs', ID);
    return fs.existsSync(dir) ? fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('') : '';
  }

  /** Killed now, and another started `later`. */
  killed(later = 2 * MINUTE, locale: Locale = this.locale): Gateway {
    const dir = tmp();
    fs.cpSync(this.dir, dir, { recursive: true });
    const next = new Gateway(dir, this.ran, locale);
    next.now = this.now + later;
    return next;
  }

  get saved(): ScheduleTask {
    return this.store.get(ID)!;
  }
  get runs(): string[] {
    return (this.saved.history ?? []).map((r) => r.status);
  }
}

const gateway = (locale?: Locale): Gateway => new Gateway(tmp(), path.join(tmp(), 'ran'), locale);
/** One whose task's command is under way, by its time or by hand. */
async function atWork(input: (g: Gateway) => NewTaskInput, more: Partial<ScheduleTask> = {}, byHand = false, locale?: Locale): Promise<Gateway> {
  const g = gateway(locale);
  g.task(input(g), more);
  if (byHand) await g.service.runTask(ID, undefined, undefined);
  else g.start();
  await until(() => g.logged.includes('begin'));
  return g;
}
const settled = (): Promise<void> => new Promise((r) => setTimeout(r, 30));

describe('a command here whose gateway is killed', () => {
  it('is on record, is said in its topic, and wakes the agent that waits for it, once', async () => {
    const g = await atWork((x) => ({ at: '+60s', bash: x.long, wake: true }));
    const next = g.killed();
    next.start();
    await until(() => next.turns.length > 0);
    await settled();

    expect(next.saved).toMatchObject({ state: 'done', runs: 1, wakes: 1, lastRun: { at: NOW, status: 'interrupted', error: CUT } });
    // What it had said by then is kept; how long it ran nobody knows.
    expect(next.saved.history).toEqual([{ at: NOW, status: 'interrupted', error: CUT, tail: 'begin', log: '2026-12-25T00-00-00-000Z', conversation: 'web#main#t1' }]);
    expect(next.saved).not.toHaveProperty('going');
    expect(next.service.readLog(ID)).toMatchObject({ status: 'interrupted', content: 'begin\n' });
    expect(next.posted).toEqual([{ thread: 't1', text: `⏰ \`#${ID}\` **nightly** · ⏹ ${CUT}\n\`\`\`\nbegin\n\`\`\``, quiet: false }]);
    expect(next.turns).toEqual([{ key: 'web#main#t1', prompt: `↳ Scheduled task "nightly" · interrupted: ${CUT}\n\nbegin` }]);

    const third = next.killed();
    third.start();
    await settled();
    expect([third.runs, third.posted, third.turns, third.timesRun]).toEqual([['interrupted'], [], [], 1]);
  });

  it('is on record before anybody is told, so that another kill then does not tell it twice', async () => {
    const g = await atWork((x) => ({ at: '+60s', bash: x.long, wake: true }));
    const next = g.killed();
    next.turn = () => new Promise(() => {});
    next.start();
    expect([next.runs, next.saved.state]).toEqual([['interrupted'], 'done']);
    // The wake is owed until its turn is over: a restart that waits for what is in progress waits for it.
    expect(next.service.runsHoldingRestart()).toBe(1);
    await until(() => next.turns.length > 0);
    const third = next.killed();
    third.start();
    await settled();
    expect([third.runs, third.posted, third.turns]).toEqual([['interrupted'], [], []]);
  });

  it('of a recurring task is told in a topic of its own, and the next run is made at its time, one due already too', async () => {
    const g = await atWork((x) => ({ cron: '*/5 * * * *', bash: x.long, session: 'new' }), { lastPlannedAt: NOW - MINUTE });
    const next = g.killed(6 * MINUTE);
    next.start();
    // The run of 00:05 was missed by a minute: made now, and not skipped because of the one of 00:00.
    await until(() => next.timesRun === 2);
    await until(() => next.posted.length > 0);
    await settled();
    expect(next.posted).toEqual([{ thread: 'run1', text: expect.stringContaining(CUT), quiet: false }]);
    expect(next.saved).toMatchObject({ state: 'active', runs: 1, lastPlannedAt: NOW + 5 * MINUTE, history: [{ status: 'interrupted', at: NOW, conversation: 'web#main#run1' }] });
    // What came of telling the one before does not touch the mark of the run that goes on now.
    expect(next.saved.going).toEqual({ at: NOW + 6 * MINUTE, planned: NOW + 5 * MINUTE });
    expect(next.turns).toEqual([]);
  });

  it('started by hand leaves a one-time task the run it still has to come', async () => {
    const g = await atWork((x) => ({ at: '+2h', bash: x.long }), {}, true);
    const next = g.killed();
    next.start();
    await until(() => next.posted.length > 0);
    expect(next.saved).toMatchObject({ state: 'active', runs: 1, lastRun: { status: 'interrupted' } });
    expect(next.saved).not.toHaveProperty('lastPlannedAt');
    expect([next.service.nextRun(next.saved), next.timesRun]).toEqual([NOW - MINUTE + 120 * MINUTE, 1]);
  });

  it('is told as --notify and --wake-on have it', async () => {
    const cases: Array<[Partial<NewTaskInput>, { told: number; woken: number }]> = [
      [{ notify: 'never' }, { told: 0, woken: 0 }],
      [{ notify: 'zero' }, { told: 0, woken: 0 }],
      [{ notify: 'nonzero' }, { told: 1, woken: 0 }],
      [{ wakeOn: 'nonzero' }, { told: 1, woken: 1 }],
      [{ wakeOn: 'zero' }, { told: 0, woken: 0 }],
    ];
    await Promise.all(
      cases.map(async ([how, want]) => {
        const g = await atWork((x) => ({ cron: '*/5 * * * *', bash: x.long, ...how }), { lastPlannedAt: NOW }, true);
        const next = g.killed(MINUTE);
        next.start();
        await settled();
        await until(() => next.service.runsHoldingRestart() === 0);
        const told = next.posted.filter((p) => !p.quiet).length;
        expect([how, { told, woken: next.turns.length }, next.runs]).toEqual([how, want, ['interrupted']]);
      })
    );
  });

  it('says nothing in a topic that is an external caller\'s by now, and wakes nobody there (security invariant 11)', async () => {
    const g = await atWork((x) => ({ at: '+60s', bash: x.long, wake: true }));
    const next = g.killed();
    next.coordination = true;
    next.start();
    await settled();
    expect([next.runs, next.saved.state, next.posted, next.turns]).toEqual([['interrupted'], 'done', [], []]);
  });

  it('ends a task whose last wake it was, and says so', async () => {
    const g = await atWork((x) => ({ cron: '*/5 * * * *', bash: x.long, wake: true, wakeMax: 1 }), {}, true);
    const next = g.killed(MINUTE);
    next.start();
    await until(() => next.posted.length === 2);
    expect(next.saved).toMatchObject({ state: 'done', wakes: 1 });
    expect(next.posted[1]!.text).toMatch(/reached its wake limit \(1\/1\)/);
  });
});

describe('a gateway killed once the command is over', () => {
  it('has the run on record as it ended, and does not wake again the agent that was at work on it', async () => {
    const g = gateway();
    g.task({ at: '+60s', bash: `echo x >> '${g.ran}'; echo done; exit 3`, wake: true });
    g.turn = () => new Promise(() => {});
    g.start();
    await until(() => g.turns.length > 0);
    const next = g.killed();
    next.start();
    await settled();
    expect(next.saved).toMatchObject({ state: 'done', runs: 1, wakes: 1, lastRun: { at: NOW, status: 'failed', exitCode: 3, error: 'exit 3' } });
    expect(next.saved.history).toMatchObject([{ status: 'failed', exitCode: 3, tail: 'done', log: '2026-12-25T00-00-00-000Z', durationMs: 0 }]);
    expect(next.saved).not.toHaveProperty('going');
    expect([next.posted, next.turns, next.timesRun]).toEqual([[], [], 1]);
  });
});

describe('a command a person stops in the topic it shows in', () => {
  const stop = (g: Gateway): unknown => g.service.stopRun({ platform: 'web', channel: 'main', thread: 't1', kind: 'direct' } as never, `schedule:${ID}`);
  const result = (why: string): string => `⏰ \`#${ID}\` **nightly** · ⏹ ${why} · 0ms\n\`\`\`\nbegin\n\`\`\``;

  // Through 3.121.0 the topic said the gateway had stopped, and the record that a person had stopped the run.
  it.each([
    ['en', 'stopped from the web UI', 'the gateway stopped while it ran'],
    ['zh-CN', '已在网页上停止', '网关在运行期间已停止'],
  ] as const)('is said to be that in its own topic as on record, and nobody is told or woken (%s)', async (locale, byHand, byGateway) => {
    const quiet = [{ thread: 'run1', text: result(byHand), quiet: true }];
    const cases: Array<[Partial<NewTaskInput>, { conversation: string; posted: typeof quiet }]> = [
      [{}, { conversation: 'web#main#run1', posted: quiet }],
      [{ notify: 'always' }, { conversation: 'web#main#run1', posted: quiet }],
      // Its conversation waits for it, and a quiet run opens no topic then.
      [{ wake: true }, { conversation: 'web#main#t1', posted: [] }],
    ];
    await Promise.all(
      cases.map(async ([how, { conversation, posted }]) => {
        const g = await atWork((x) => ({ cron: '*/5 * * * *', bash: x.long, ...how }), {}, true, locale);
        expect(stop(g)).toEqual({ ok: true, stopped: true });
        await until(() => g.runs.length > 0);
        await settled();
        expect(g.saved.history).toMatchObject([{ status: 'interrupted', error: byHand, tail: 'begin', conversation }]);
        expect(g.saved.lastRun).toMatchObject({ status: 'interrupted', error: byHand });
        expect([how, g.posted, g.turns]).toEqual([how, posted, []]);
      })
    );

    const g = await atWork((x) => ({ cron: '*/5 * * * *', bash: x.long }), {}, true, locale);
    g.service.scheduler.stop();
    await until(() => g.runs.length > 0);
    expect(g.saved.lastRun).toMatchObject({ status: 'interrupted', error: byGateway });
    expect(g.saved.history?.[0]).toMatchObject({ status: 'interrupted', error: byGateway });
    expect(g.posted).toEqual([
      { thread: 't1', text: result(byGateway), quiet: false },
      { thread: 'run1', text: result(byGateway), quiet: true },
    ]);
  });

  it('records cut and lost-on-restart runs in Chinese on a zh-CN gateway while keeping wake text in English', async () => {
    const cutZh = '这次没跑完：中途网关停了，结果未知，也不会补跑';
    const g = await atWork((x) => ({ at: '+60s', bash: x.long, wake: true }), {}, false, 'zh-CN');
    const next = g.killed();
    next.start();
    await until(() => next.turns.length > 0);
    expect(next.saved.lastRun).toMatchObject({ status: 'interrupted', error: cutZh });
    expect(next.saved.history?.[0]).toMatchObject({ status: 'interrupted', error: cutZh });
    expect(next.posted[0]!.text).toContain(`⏹ ${cutZh}`);
    expect(next.turns[0]!.prompt).toContain(`↳ Scheduled task "nightly" · interrupted: ${CUT}`);

    const lost = gateway('zh-CN');
    lost.task({ at: '+60s', bash: 'echo hi', host: 'box', wake: true }, { lastPlannedAt: NOW });
    lost.service.takeBack([{ task: ID, planned: NOW, startedAt: NOW, manual: false, host: 'box', rid: 'r1' }]);
    lost.start();
    await until(() => lost.turns.length > 0);
    const lostZh = '网关重启时丢失：未能从主机 box 接回';
    expect(lost.saved.lastRun).toMatchObject({ status: 'interrupted', error: lostZh });
    expect(lost.saved.history?.[0]).toMatchObject({ status: 'interrupted', error: lostZh });
    expect(lost.saved.runs).toBe(1);
    expect(lost.posted).toHaveLength(1);
    expect(lost.posted[0]!.text).toContain(`⏹ ${lostZh}`);
    expect(lost.turns[0]!.prompt).toBe('↳ Scheduled task "nightly" · interrupted · 0ms');

    vi.spyOn(remoteHosts, 'get').mockReturnValue({
      id: 'box',
      takeBackRun: () => Promise.reject(new Error('helper restarted')),
    } as unknown as RemoteHost);
    const rawErr = gateway('zh-CN');
    rawErr.task({ at: '+60s', bash: 'echo hi', host: 'box', wake: true }, { lastPlannedAt: NOW });
    rawErr.service.takeBack([{ task: ID, planned: NOW, startedAt: NOW, manual: false, host: 'box', rid: 'r2' }]);
    rawErr.start();
    await until(() => rawErr.turns.length > 0);
    const rawErrZh = '网关重启时丢失：helper restarted';
    expect(rawErr.saved.lastRun).toMatchObject({ status: 'interrupted', error: rawErrZh });
    expect(rawErr.saved.history?.[0]).toMatchObject({ status: 'interrupted', error: rawErrZh });
    expect(rawErr.posted).toHaveLength(1);
    expect(rawErr.posted[0]!.text).toContain(`⏹ ${rawErrZh}`);
    expect(rawErr.turns[0]!.prompt).toBe('↳ Scheduled task "nightly" · interrupted · 0ms');
  });
});

describe('what leaves no mark of a run that was cut off', () => {
  it('a run that came to its end, was stopped by a person, or by the gateway stopping', async () => {
    const g = gateway();
    g.task({ cron: '0 8 * * *', bash: 'echo fine', session: 'new' });
    await g.service.runTask(ID, undefined, 10_000);
    expect(g.saved).not.toHaveProperty('going');
    expect(g.saved.history).toEqual([{ at: NOW, status: 'ok', durationMs: 0, exitCode: 0, tail: 'fine', log: expect.any(String), conversation: 'web#main#run1' }]);

    for (const [stop, error] of [
      [(x: Gateway) => void x.service.stopRun({ platform: 'web', channel: 'main', thread: 't1', kind: 'direct' } as never, `schedule:${ID}`), 'stopped from the web UI'],
      [(x: Gateway) => x.service.scheduler.stop(), 'the gateway stopped while it ran'],
    ] as const) {
      const s = await atWork((x) => ({ at: '+60s', bash: x.long, wake: true }));
      stop(s);
      await until(() => s.runs.length > 0);
      const next = s.killed();
      next.start();
      await settled();
      expect([next.saved.state, next.saved.history!.map((r) => [r.status, r.error]), next.posted, next.turns]).toEqual(['done', [['interrupted', error]], [], []]);
    }
  });

  it('a prompt, and a command on a host', async () => {
    const g = gateway();
    g.task({ cron: '*/5 * * * *', prompt: 'look', session: 'new' });
    g.turn = () => new Promise(() => {});
    g.start();
    await until(() => g.turns.length > 0);
    const next = g.killed();
    expect(next.saved).not.toHaveProperty('going');
    next.start();
    await settled();
    expect([next.runs, next.posted, next.turns]).toEqual([[], [], []]);

    g.service.scheduler.remove(ID);
    const h = gateway();
    h.task({ cron: '*/5 * * * *', bash: 'long-job', host: 'box' });
    void h.service.scheduler.runNow(ID);
    expect(h.saved).not.toHaveProperty('going');
  });

  it('an edit made while the command runs, which keeps it', async () => {
    const g = await atWork((x) => ({ cron: '*/5 * * * *', bash: x.long }), { lastPlannedAt: NOW - MINUTE });
    await g.service.editFromPanel(ID, { name: 'renamed' });
    expect(g.saved).toMatchObject({ name: 'renamed', going: { at: NOW, planned: NOW } });
    const next = g.killed();
    next.start();
    await until(() => next.posted.length > 0);
    expect([next.runs, next.posted[0]!.text]).toEqual([['interrupted'], expect.stringContaining('**renamed**')]);
  });
});
