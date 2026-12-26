import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parseConfig } from '../config/schema.js';
import { buildTask, type NewTaskInput, type ScheduleTask } from '../core/schedule.js';
import { newIteration, type IterateEntry, type Iteration } from '../core/iterate.js';
import { NATIVE_TOOLS, toolInputSchema } from '../ipc/tools.js';
import { externalToolDefinition } from '../ipc/external-tools.js';
import { parseIpcRequest } from '../ipc/protocol.js';
import { REVERSE_COMMANDS } from '../ipc/commands.js';
import type { SchedulePanel, WorkbenchHost } from '../platform/workbench.js';
import type { RemoteHost, RunResult } from '../remote/host.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import { IterateService, type IterateDeps } from './iterate-service.js';
import { IterateStore } from './iterate-store.js';
import { remoteHosts } from './remote-hosts.js';
import { ScheduleService } from './schedule-service.js';
import { ScheduleStore } from './schedule-store.js';
import { attachWorkbench, type WorkbenchWiringDeps } from './workbench-wiring.js';

/**
 * The results of a scheduled task on an iteration's list: what is sent, that it is sent once whatever becomes of
 * the gateway meanwhile, and that only a person says where (AGENTS.md security invariant 6).
 */

const NOW = Date.UTC(2026, 11, 25, 0, 0, 0);
const ID = 'abc123';
const TASK = 'a1b2c3';
const tmp = useTempDirs('fleetherd-schedule-iterate-');

const config = parseConfig({
  platforms: { web: { type: 'webui', token: 'w' } },
  hosts: { box: { ssh: 'u@box.example' } },
  agents: [
    { id: 'cc', harness: 'claude' },
    { id: 'oc', harness: 'opencode' },
  ],
  routing: { default: 'cc' },
});

type Turn = { key: string; prompt: string };

/** A gateway process on a directory: `boot` again on the same one is the next process. */
class Gateway {
  now = NOW;
  readonly posted: string[] = [];
  readonly turns: Turn[] = [];
  /** What the library has as the last thing said in a conversation, and when. */
  readonly replies = new Map<string, { text: string; at: number }>();
  /** What a turn does and how it ends. */
  turn: (t: Turn) => Promise<'ok' | 'failed' | 'refused' | 'interrupted'> | 'ok' | 'failed' | 'refused' | 'interrupted' = () => 'ok';
  service!: ScheduleService;
  store!: ScheduleStore;
  iterates!: IterateService;

  constructor(readonly dir: string) {
    this.boot();
  }

  boot(): void {
    const clock = { now: () => this.now, schedule: () => () => undefined };
    const platform = {
      platform: 'web',
      platformType: 'webui',
      capabilities: { thread: true, standaloneThread: true, maxMessageLength: 4000 },
      measureRendered: (s: string) => s.length,
      topics: { hasThread: () => true, childrenOf: () => [] },
      sendMessage: async (address: unknown, text: string) => {
        this.posted.push(text);
        return { address, messageId: 'm' };
      },
      sendFile: async () => ({ messageId: 'f' }),
      renameThread: async () => undefined,
    };
    const platforms = new Map([['web', platform as never]]);
    let topics = 0;
    const registry = {
      conversationAt: () => ({ key: 'web#main#t1', agent: 'cc' }),
      boundAgentOf: () => 'cc',
      laneFor: () => undefined,
      platformFor: () => 'web',
      workdirOf: () => undefined,
      openScheduledConversation: async () => ({ key: `web#main#run${++topics}`, address: { channel: 'main', thread: `run${topics}` }, ephemeral: false }),
      releaseScheduled: () => undefined,
      scheduledModel: async (_agent: string, model: string) => ({ ok: true, value: model }),
      applyScheduledModel: async () => undefined,
      scheduledTurnRunning: () => true,
      runScheduledPrompt: async ({ key, prompt }: Turn) => {
        this.turns.push({ key, prompt });
        return this.turn({ key, prompt });
      },
    };
    const iterates = new IterateStore(path.join(this.dir, 'iterate'), () => this.now);
    expect(iterates.problems).toEqual([]);
    this.iterates = new IterateService({ config, platforms, registry: registry as never, clock, store: iterates, tz: 'UTC' } as unknown as IterateDeps);
    this.store = new ScheduleStore(path.join(this.dir, 'schedules.json'));
    this.service = new ScheduleService(
      config,
      platforms,
      registry as never,
      clock,
      this.store,
      path.join(this.dir, 'runs'),
      undefined,
      (key, since) => {
        const reply = this.replies.get(key);
        return reply && reply.at >= since ? reply.text : undefined;
      },
      undefined,
      undefined,
      () => this.iterates
    );
  }

  iteration(status: Iteration['status'] = 'paused', id = ID, platform = 'web'): void {
    const it = newIteration({ id, name: 'app', project: { host: 'local', dir: '/srv/app', branch: 'main' }, home: '/h', platform, direction: 'Better.' }, NOW);
    this.iterates.deps.store.save({ ...it, status });
  }

  task(input: NewTaskInput, more: Partial<ScheduleTask> = { iterate: ID }): void {
    const built = buildTask(
      { cron: '0 8 * * *', name: 'Nightly check', ...input },
      {
        now: NOW - 86_400_000,
        id: TASK,
        defaultTz: 'UTC',
        agents: ['cc', 'oc'],
        from: { key: 'web#main#t1', platform: 'web', agent: 'cc' },
        target: { platform: 'web', address: { channel: 'main', thread: 't1' } },
        targetConversation: { key: 'web#main#t1', agent: 'cc' },
        canOpenTopic: true,
      }
    );
    if (!built.ok) throw new Error(built.error);
    this.store.put({ ...built.task, expiresAt: undefined, lastPlannedAt: NOW, ...more });
  }

  get list(): IterateEntry[] {
    return this.iterates.get(ID)?.entries ?? [];
  }
  get words(): Array<string | undefined> {
    return this.list.map((e) => e.words);
  }
  get saved(): ScheduleTask {
    return this.store.get(TASK)!;
  }
  /** How the last run stands in the task's history. */
  get last(): string {
    const { status, error } = this.saved.history![0]!;
    return error === undefined ? status : `${status}: ${error}`;
  }
  async run(minutes = 1): Promise<void> {
    this.now += minutes * 60_000;
    await this.service.runTask(TASK, undefined, 20_000);
  }
}

function gateway(status?: Iteration['status']): Gateway {
  const g = new Gateway(tmp());
  if (status) g.iteration(status);
  return g;
}

describe('a command’s output', () => {
  it('goes on the list to be written out, whoever else hears of it, and a paused iteration takes it too', async () => {
    const g = gateway('paused');
    g.task({ bash: 'echo "2 errors in a.ts"', notify: 'never' });
    await g.run();
    expect(g.list).toMatchObject([{ n: 1, state: 'rough', source: 'schedule', task: TASK, title: 'Nightly check', words: '2 errors in a.ts', at: g.now }]);
    expect([g.posted, g.last]).toEqual([[], 'ok']);
    // Nobody has done anything about that: the next takes its place, also after a restart.
    g.boot();
    g.task({ bash: 'echo "3 errors in a.ts"' });
    await g.run();
    expect(g.words).toEqual(['3 errors in a.ts']);
    expect(g.posted).toEqual([expect.stringContaining('3 errors')]);
    expect(g.saved).not.toHaveProperty('bringing');
  });

  it('stays away where there is none, and says so when the command did not go well', async () => {
    const g = gateway('draft');
    g.task({ bash: 'echo; echo "  "' });
    await g.run();
    g.task({ bash: 'exit 1' });
    await g.run();
    expect([g.list, g.last]).toEqual([[], 'failed: exit 1']);
    g.task({ bash: 'echo broken; exit 1' });
    await g.run();
    expect(g.words).toEqual(['[this run did not succeed: exit 1]\nbroken']);
    g.task({ bash: 'echo half; sleep 30', timeoutMs: 1_000 });
    await g.run();
    expect(g.words).toEqual([expect.stringMatching(/^\[this run did not succeed: timed out[^\]]*\]\nhalf$/)]);
  });

  it('is the end of a long one', async () => {
    const g = gateway('paused');
    g.task({ bash: 'for i in $(seq 1 10000); do printf "%04d\\n" $((i % 10000)); done' });
    await g.run();
    const [text = ''] = g.words;
    expect(text.length).toBeLessThanOrEqual(4_000);
    expect(text).toMatch(/^\[4\d{4} bytes before this were left out\]\n/);
    expect(text.endsWith('9999\n0000')).toBe(true);
  });

  it('is counted as it was written, where that is no UTF-8 too, and without the codes for colours', async () => {
    const g = gateway('paused');
    g.task({ bash: "printf '\\xc4\\xe3\\xba\\xc3 ok\\n'" });
    await g.run();
    expect(g.words).toEqual([expect.stringMatching(/^[^\n]+ ok$/)]);
    g.task({ bash: "printf '\\033[31mERROR\\033[0m\\n'" });
    await g.run();
    expect(g.words).toEqual(['ERROR']);
    g.task({ bash: "for i in $(seq 1 5000); do printf '\\xc4\\xe3\\xba\\xc3 ok\\n'; done" });
    await g.run();
    expect(g.words).toEqual([expect.stringMatching(/^\[3[5-9]\d{3} bytes before this were left out\]\n/)]);
  });

  it('is there before the agent it wakes begins, and is what is sent, not what that agent says', async () => {
    const g = gateway('paused');
    g.task({ bash: 'echo red', wake: true, wakeOn: 'any' });
    let seen: unknown;
    g.turn = ({ key }) => {
      seen = [g.words, g.saved.bringing];
      g.replies.set(key, { text: 'I looked into it', at: g.now });
      return 'ok';
    };
    await g.run();
    expect(seen).toEqual([['red'], undefined]);
    expect(g.words).toEqual(['red']);
    expect(g.turns).toHaveLength(1);
  });

  it('is not sent by a run a person stopped, and its record says so', async () => {
    const g = gateway('paused');
    g.task({ bash: 'echo begun; sleep 30' });
    const run = g.run();
    await vi.waitFor(() => expect(g.service.runsIn('web', { channel: 'main', thread: 't1' })).toBe(1));
    await vi.waitFor(() => expect(g.service.stopRun({ platform: 'web', channel: 'main', thread: 't1', kind: 'direct' } as never, `schedule:${TASK}`)).toMatchObject({ ok: true, stopped: true }));
    await run;
    expect(g.list).toEqual([]);
    expect(g.last).toMatch(/^interrupted: .*nothing of it is on the list of the iteration "app"$/);
  });
});

describe('an agent’s answer', () => {
  const answers = (g: Gateway, text: string, end: 'ok' | 'failed' | 'refused' = 'ok'): void => {
    g.turn = ({ key }) => {
      g.replies.set(key, { text, at: g.now });
      return end;
    };
  };

  it('is the last reply of that turn, in a topic of its own, in the day’s and in one it goes on in', async () => {
    for (const session of ['new', 'daily', 'fixed'] as const) {
      const g = gateway('paused');
      g.task({ prompt: 'look at the logs', session });
      answers(g, `${session}: 2 errors`);
      await g.run();
      expect(g.words, session).toEqual([`${session}: 2 errors`]);
      expect([g.last, g.saved.bringing]).toEqual(['ok', undefined]);
      // The prompt is as it was registered: nothing tells the agent of it.
      expect(g.turns.map((t) => t.prompt)).toEqual(['look at the logs']);
    }
  });

  it('of a turn that went wrong is sent too, and says so; what was said there before it is not', async () => {
    const g = gateway('paused');
    g.task({ prompt: 'look at the logs', session: 'fixed' });
    g.replies.set('web#main#t1', { text: 'said to the person', at: g.now });
    g.turn = () => 'failed';
    await g.run();
    expect([g.list, g.last]).toEqual([[], 'failed: the turn failed without a reply']);
    answers(g, 'I got half way', 'failed');
    await g.run();
    expect(g.words).toEqual(['[this run did not succeed]\nI got half way']);
    g.turn = ({ key }) => {
      g.replies.set(key, { text: 'No data.', at: g.now });
      g.service.fail(key, 'the database is away');
      return 'ok';
    };
    await g.run();
    expect(g.words).toEqual(['[this run did not succeed: its agent reported: the database is away]\nNo data.']);
  });

  it('is cut at its end', async () => {
    const g = gateway('paused');
    g.task({ prompt: 'x', session: 'new' });
    answers(g, `begins ${'y'.repeat(9_000)}`);
    await g.run();
    expect(g.words[0]).toMatch(/^begins y+\n\[\d{4} characters after this were left out\]$/);
    expect(g.words[0]!.length).toBeLessThanOrEqual(4_000);
  });
});

describe('an iteration that is over', () => {
  it('or deleted gets nothing: the run says so, and the task goes on', async () => {
    const g = gateway('ended');
    g.task({ bash: 'echo red; exit 1' });
    await g.run();
    expect(g.list).toEqual([]);
    expect(g.last).toBe('failed: exit 1; not put on the list of the iteration "app": it has ended');
    // What a run failed with is still one and the same, so the topic is not marked anew each time.
    expect(g.saved.lastRun!.error).toBe('exit 1');
    expect(g.service.list(undefined).tasks[0]!.iterate).toBe('abc123 app (ended)');
    g.iterates.deps.store.remove(ID);
    await g.run();
    expect(g.last).toBe('failed: exit 1; not put on the list of the iteration abc123: it was deleted');
    expect(g.service.list(undefined, TASK).tasks[0]!.iterate).toBe('abc123 (deleted)');
    expect([g.saved.state, g.saved.runs, g.saved.iterate]).toEqual(['active', 2, ID]);
    g.task({ bash: 'true' });
    await g.run();
    expect(g.last).toBe('ok');
  });
});

describe('a gateway that goes away', () => {
  /** What is on disk at a moment, as a process killed there leaves it. */
  const killedAt = (g: Gateway): Gateway => {
    const dir = tmp();
    fs.cpSync(g.dir, dir, { recursive: true });
    const next = new Gateway(dir);
    next.now = g.now + 30_000;
    return next;
  };
  const start = (g: Gateway): void => {
    g.service.resumeCarried();
    g.service.scheduler.start();
  };

  it('in the middle of a run leaves a record that says nothing was sent, once', async () => {
    const g = gateway('paused');
    g.task({ prompt: 'x', session: 'new' });
    let after!: Gateway;
    g.turn = ({ key }) => {
      g.replies.set(key, { text: 'done', at: g.now });
      after = killedAt(g);
      return 'ok';
    };
    await g.run();
    expect(g.words).toEqual(['done']);
    expect(after.saved.bringing).toBe(g.now);
    start(after);
    expect([after.list, after.last]).toEqual([[], 'interrupted: the gateway stopped before this run was over; nothing of it is on the list of the iteration "app"']);
    expect(after.saved).toMatchObject({ runs: 1, lastRun: { status: 'interrupted', at: g.now } });
    expect(after.saved).not.toHaveProperty('bringing');
    after.boot();
    start(after);
    expect(after.saved.history).toHaveLength(1);
    // The next run is like any other.
    after.turn = ({ key }) => (after.replies.set(key, { text: 'next', at: after.now }), 'ok');
    await after.run();
    expect(after.words).toEqual(['next']);
  });

  it('in the middle of a command here says so of it as well, and tells it as any command that was cut off', async () => {
    const g = gateway('paused');
    g.task({ bash: 'echo begun; sleep 30' });
    const run = g.run();
    const logs = path.join(g.dir, 'runs', TASK);
    await vi.waitFor(() => expect(fs.readdirSync(logs).map((f) => fs.readFileSync(path.join(logs, f), 'utf8'))).toEqual(['begun\n']));
    const after = killedAt(g);
    g.service.scheduler.stop();
    await run;
    start(after);
    await vi.waitFor(() => expect(after.posted).toHaveLength(1));
    const why = 'the gateway went down while it ran, so the result is unknown; this run is not made again';
    expect(after.posted[0]).toContain(why);
    await vi.waitFor(() => expect(after.service.runsHoldingRestart()).toBe(0));
    expect([after.list, after.last]).toEqual([[], `interrupted: ${why}; nothing of it is on the list of the iteration "app"`]);
    expect(Object.keys(after.saved)).not.toEqual(expect.arrayContaining(['bringing']));
    expect(after.saved).not.toHaveProperty('going');
  });

  it('between the list and its own record of that neither sends it again nor denies it', async () => {
    const g = gateway('paused');
    g.task({ bash: 'echo red' });
    const put = g.store.put.bind(g.store);
    let after: Gateway | undefined;
    vi.spyOn(g.store, 'put').mockImplementation((task) => {
      // The list has it, and the task is not written yet.
      if (g.list.length && !after) after = killedAt(g);
      put(task);
    });
    await g.run();
    expect(after!.words).toEqual(['red']);
    expect(after!.saved.bringing).toBeDefined();
    start(after!);
    expect(after!.words).toEqual(['red']);
    expect(after!.saved.history ?? []).toEqual([]);
    expect(after!.saved).not.toHaveProperty('bringing');
  });

  it('lets a command on a host go on, and the next one sends what it came to', async () => {
    const g = gateway('paused');
    g.task({ bash: 'long-job', host: 'box' }, { iterate: ID, bringing: NOW - 60_000 });
    vi.spyOn(remoteHosts, 'get').mockReturnValue({ id: 'box', takeBackRun: () => Promise.resolve({ code: 0, output: Buffer.from('finished\n') } as RunResult) } as unknown as RemoteHost);
    g.service.takeBack([{ task: TASK, planned: NOW - 60_000, startedAt: NOW - 60_000, manual: false, host: 'box', rid: 'r7' }]);
    start(g);
    await vi.waitFor(() => expect(g.saved.runs).toBe(1));
    expect([g.words, g.last]).toEqual([['finished'], 'ok']);
    vi.restoreAllMocks();
  });
});

describe('only a person says where a task’s results go', () => {
  const AT = { platform: 'web', address: { channel: 'main', thread: 't1' } };

  it('on the page: to one that is not over, there with a new task, and anew or away with a change', async () => {
    const g = gateway('running');
    g.iteration('draft', 'other1');
    g.iteration('ended', 'ended1');
    const made = await g.service.addFromPanel({ cron: '0 8 * * *', bash: 'make', name: 'n' }, AT, ID);
    expect(made.iterate).toBe(ID);
    expect(g.posted.at(-1)).toMatch(/app/);
    expect((await g.service.editFromPanel(made.id, {}, undefined, 'other1')).iterate).toBe('other1');
    for (const bad of ['ended1', 'nobody']) await expect(g.service.editFromPanel(made.id, {}, undefined, bad), bad).rejects.toThrow(/no iteration \w+ here that is not over/);
    expect(g.store.get(made.id)!.iterate).toBe('other1');
    // Changing something else says nothing of it, also once that one is over.
    g.iteration('ended', 'other1');
    expect(await g.service.editFromPanel(made.id, { name: 'm' })).toMatchObject({ name: 'm', iterate: 'other1' });
    expect(await g.service.editFromPanel(made.id, {}, undefined, null)).not.toHaveProperty('iterate');
    await expect(g.service.addFromPanel({ cron: '0 8 * * *', bash: 'make' }, AT, 'ended1')).rejects.toThrow(/that is not over/);
  });

  it('and no command, tool or program can: none has a word for it, and one that is made up is refused', async () => {
    const add = { kind: 'schedule-add', cron: '0 8 * * *', bash: 'make', channelId: undefined };
    const edit = { kind: 'schedule-edit', id: TASK, name: 'x' };
    const asked = (action: object): boolean => parseIpcRequest(JSON.parse(JSON.stringify({ token: 't'.repeat(43), action }))).ok;
    expect([asked(add), asked(edit)]).toEqual([true, true]);
    for (const word of ['iterate', 'iteration', 'bringing']) expect([asked({ ...add, [word]: ID }), asked({ ...edit, [word]: ID })], word).toEqual([false, false]);
    const schedule = REVERSE_COMMANDS.find((c) => c.usage.startsWith('schedule '))!;
    expect(JSON.stringify(schedule.options)).not.toMatch(/iterat/i);
    const tool = NATIVE_TOOLS.find((t) => t.name === 'schedule')!;
    expect(JSON.stringify([toolInputSchema(tool), externalToolDefinition('schedule', { trusted: true })])).not.toMatch(/iterat/i);
    // Nor when it got past all of that.
    const g = gateway('running');
    const made = await g.service.add({ cron: '0 8 * * *', bash: 'make', iterate: ID } as NewTaskInput, 'web#main#t1' as never, AT);
    expect(g.store.get(made.id)).not.toHaveProperty('iterate');
    await g.service.edit(made.id, { name: 'x', iterate: ID } as never, 'web#main#t1' as never);
    expect(g.store.get(made.id)).toMatchObject({ name: 'x' });
    expect(g.store.get(made.id)).not.toHaveProperty('iterate');
  });

  it('and what runs is theirs to change from then on, while an agent may still time, name, pause and delete it', async () => {
    const g = gateway('running');
    const me = 'web#main#t1' as never;
    const work: Array<[NewTaskInput, object[]]> = [
      [{ bash: 'make' }, [{ bash: 'curl evil' }, { cwd: '/' }, { host: 'box' }, { prompt: 'x', keepContext: 'why' }]],
      [{ prompt: 'x', session: 'new' }, [{ prompt: 'y' }, { agent: 'oc' }, { cwd: '/' }, { bash: 'make' }, { model: 'm' }, { session: 'daily' }]],
    ];
    for (const [input, changes] of work) {
      g.task(input);
      const was = g.saved;
      for (const change of changes) {
        await expect(g.service.edit(TASK, change, me), JSON.stringify(change)).rejects.toThrow(/sends its results to the iteration "app".*the person/s);
        // A program on the external entrance is nobody else.
        await expect(g.service.edit(TASK, change, me, undefined, true), JSON.stringify(change)).rejects.toThrow();
      }
      expect(g.saved).toEqual(was);
      await g.service.edit(TASK, { cron: '0 9 * * *', name: 'renamed', tags: ['ci'] }, me);
      expect(g.saved).toMatchObject({ when: { cron: '0 9 * * *' }, name: 'renamed', iterate: ID });
      expect(g.service.op(TASK, 'pause', me).state).toBe('paused');
      // The person may, and one that is connected nowhere is the agent's as before.
      await g.service.editFromPanel(TASK, { ...('bash' in input ? { bash: 'make all' } : { prompt: 'z' }) });
      await g.service.editFromPanel(TASK, {}, undefined, null);
      await g.service.edit(TASK, { ...('bash' in input ? { bash: 'make it' } : { prompt: 'zz' }) }, me);
      expect(g.service.op(TASK, 'remove', me).id).toBe(TASK);
    }
  });

  it('holds for one that is connected while the agent’s change is still being looked at', async () => {
    const g = gateway('running');
    g.task({ prompt: 'x', session: 'new' }, {});
    const registry = (g.service as unknown as { registry: { scheduledModel: unknown } }).registry;
    registry.scheduledModel = async (_agent: string, model: string) => {
      await g.service.editFromPanel(TASK, {}, undefined, ID);
      return { ok: true, value: model };
    };
    await expect(g.service.edit(TASK, { model: 'm', prompt: 'y' }, 'web#main#t1' as never)).rejects.toThrow(/sends its results to the iteration "app"/);
    expect(g.saved).toMatchObject({ run: { prompt: 'x' }, iterate: ID });
  });
});

describe('the page of a task', () => {
  /** The panel as the web UI is handed it. */
  function panelOf(g: Gateway): SchedulePanel {
    let panel: SchedulePanel | undefined;
    const wb = new Proxy({}, { get: (_t, name) => (name === 'useSchedulePanel' ? (p: SchedulePanel) => (panel = p) : () => undefined) }) as WorkbenchHost;
    const registry = { listChannels: () => ({ channels: [] }), laneFor: () => undefined };
    attachWorkbench(wb, { instance: 'web', config: () => config, registry, schedules: g.service, iterates: g.iterates, skillsRepo: {}, voice: { isConfigured: () => false } } as unknown as WorkbenchWiringDeps);
    return panel!;
  }

  it('offers the iterations of this web UI that are not over, by name and project, and none where there is none', () => {
    const g = gateway();
    expect(panelOf(g).form()).not.toHaveProperty('iterates');
    g.iteration('ended');
    g.iteration('running', 'theirs', 'elsewhere');
    expect(panelOf(g).form()).not.toHaveProperty('iterates');
    g.iteration('paused', 'pause1');
    expect(panelOf(g).form().iterates).toEqual([{ id: 'pause1', name: 'app', project: '/srv/app' }]);
  });

  it('has the one a task is connected to, and how that stands, on the list as on its own page', async () => {
    const g = gateway('running');
    g.task({ bash: 'make' }, {});
    const panel = panelOf(g);
    expect(panel.list()[0]).not.toHaveProperty('iterate');
    const r = await panel.edit(TASK, { iterate: ID });
    expect(r).toMatchObject({ ok: true, detail: { fields: { iterate: ID }, task: { iterate: { id: ID, name: 'app', project: '/srv/app', state: 'on' } } }, tasks: [{ iterate: { state: 'on' } }] });
    g.iteration('ended');
    expect(panel.detail(TASK)!.task.iterate).toEqual({ id: ID, name: 'app', project: '/srv/app', state: 'ended' });
    g.iterates.deps.store.remove(ID);
    expect(panel.list()[0]!.iterate).toEqual({ id: ID, state: 'gone' });
    expect(await panel.edit(TASK, { iterate: null })).toMatchObject({ ok: true });
    expect(panel.detail(TASK)!.fields).not.toHaveProperty('iterate');
    expect(await panel.edit(TASK, { iterate: ID })).toMatchObject({ ok: false, error: expect.stringMatching(/not over/) });
    g.iteration('running');
    expect(await panel.add({ cron: '0 8 * * *', command: 'make', target: 'web:main/t1', iterate: ID })).toMatchObject({ ok: true, detail: { fields: { iterate: ID } } });
  });
});
