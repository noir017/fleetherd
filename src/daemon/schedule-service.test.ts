import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildTask, editLockOf, type ScheduleTask } from '../core/schedule.js';
import { parseConfig } from '../config/schema.js';
import { ScheduleService } from './schedule-service.js';
import { ScheduleStore } from './schedule-store.js';
import { ExternalTopics } from './external-topics.js';
import { remoteHosts } from './remote-hosts.js';
import type { RemoteHost, RunResult } from '../remote/host.js';

/**
 * `setTags` is the web panel's tag editor — the one write that is not `ScheduleService.op`.
 * What matters is that it holds the line the CLI does (normalize, refuse a bad tag), that an
 * empty set removes the field rather than storing `[]`, and that a label never disturbs the
 * rest of the task or disappears on a reload.
 */

const NOW = Date.UTC(2026, 10, 7, 4, 0, 0);
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function fixture(tags?: string[]): { service: ScheduleService; store: ScheduleStore; file: string; task: ScheduleTask } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-schedule-service-'));
  dirs.push(dir);
  const file = path.join(dir, 'schedules.json');
  const store = new ScheduleStore(file);
  const built = buildTask(
    { name: 'Morning CI', cron: '0 8 * * *', prompt: 'summarise the failures', ...(tags !== undefined ? { tags } : {}) },
    {
      now: NOW,
      id: 'a1b2c3',
      defaultTz: 'Asia/Shanghai',
      agents: ['cc'],
      from: { key: 'web#main#t1', platform: 'web', agent: 'cc' },
      target: { platform: 'web', address: { channel: 'main', thread: 't1' } },
      targetConversation: { key: 'web#main#t1', agent: 'cc' },
      canOpenTopic: true,
    }
  );
  if (!built.ok) throw new Error(built.error);
  store.put(built.task);
  const config = parseConfig({
    platforms: { web: { type: 'webui', token: 'w' } },
    agents: [{ id: 'cc', harness: 'claude' }],
    routing: { default: 'cc' },
  });
  const service = new ScheduleService(
    config,
    new Map(),
    {} as ConstructorParameters<typeof ScheduleService>[2],
    { now: () => NOW, schedule: () => () => {} },
    store,
    path.join(dir, 'runs')
  );
  return { service, store, file, task: built.task };
}

describe('ScheduleService and archived tasks', () => {
  function archived() {
    const f = fixture(['ci']);
    const stamp = '2026-11-07T04-00-00-000Z';
    const task: ScheduleTask = {
      ...f.task,
      state: 'done',
      run: { kind: 'bash', command: 'make', timeoutMs: 1000 },
      history: [{ at: NOW, status: 'ok', log: stamp }],
    };
    const dir = path.join(path.dirname(f.file), 'runs', task.id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${stamp}.log`), 'built\n');
    f.service.archive.put(task);
    f.store.remove(task.id);
    return { ...f, dir };
  }

  it('leaves them out of the list, counts them, and still shows one and its log by id', () => {
    const { service } = archived();
    expect(service.list(undefined)).toEqual({ tasks: [], archived: 1 });
    expect(service.list(undefined, undefined, 50).tasks.map((t) => t.id)).toEqual(['a1b2c3']);
    expect(service.list(undefined, 'a1b2c3').tasks[0]).toMatchObject({ state: 'done', command: 'make', archived: true });
    expect(service.readLog('a1b2c3').content).toBe('built\n');
  });

  it('refuses to run, resume, tag or edit one, and writes nothing back to the list', async () => {
    const { service, store } = archived();
    for (const op of ['run', 'pause', 'resume'] as const) expect(() => service.op('a1b2c3', op, undefined)).toThrow(/is archived/);
    expect(() => service.setTags('a1b2c3', ['x'])).toThrow(/is archived/);
    await expect(service.editFromPanel('a1b2c3', { name: 'x' })).rejects.toThrow(/is archived/);
    await expect(service.runTask('a1b2c3', undefined, undefined)).rejects.toThrow(/is archived/);
    expect(store.list()).toEqual([]);
  });

  it('deletes one with its logs', () => {
    const { service, dir } = archived();
    expect(service.op('a1b2c3', 'remove', undefined).id).toBe('a1b2c3');
    expect(fs.existsSync(dir)).toBe(false);
    expect(() => service.op('a1b2c3', 'remove', undefined)).toThrow('no scheduled task #a1b2c3');
  });
});

describe('ScheduleService.setTags', () => {
  it('normalizes a set the same way schedule add/edit does', () => {
    const { service, store } = fixture();

    const view = service.setTags('a1b2c3', [' CI ', 'ci', 'Deploy', '发布']);

    expect(view.tags).toBe('ci, deploy, 发布');
    expect(store.get('a1b2c3')!.tags).toEqual(['ci', 'deploy', '发布']);
  });

  it('removes the field when the set is empty, rather than storing []', () => {
    const { service, store } = fixture(['ci']);

    service.setTags('a1b2c3', []);

    expect(store.get('a1b2c3')!.tags).toBeUndefined();
    expect('tags' in store.get('a1b2c3')!).toBe(false);
  });

  it('refuses an unknown id without writing anything', () => {
    const { service, store } = fixture(['ci']);

    expect(() => service.setTags('nope', ['ops'])).toThrow('no scheduled task #nope');
    expect(store.get('a1b2c3')!.tags).toEqual(['ci']);
  });

  it('refuses a tag outside the set, and names what a tag may contain', () => {
    const { service, store } = fixture(['ci']);

    expect(() => service.setTags('a1b2c3', ['release notes'])).toThrow(/may contain only letters, digits and - _ \. \//);
    expect(store.get('a1b2c3')!.tags).toEqual(['ci']);
  });

  it('changes nothing but the tags', () => {
    const { service, store } = fixture(['ci']);
    const { tags: _before, ...before } = store.get('a1b2c3')!;

    service.setTags('a1b2c3', ['ops', 'release']);

    const { tags: _after, ...after } = store.get('a1b2c3')!;
    expect(after).toEqual(before);
  });

  it('is still there after a reload', () => {
    const { service, file } = fixture();

    service.setTags('a1b2c3', ['ops', '发布']);

    expect(new ScheduleStore(file).get('a1b2c3')!.tags).toEqual(['ops', '发布']);
  });
});

/**
 * `editFromPanel` is `edit` for a person on the web UI's task page. The rules are editTask's and
 * are tested there; what this path decides for itself is where a typed directory belongs (the
 * machine the task runs on — a browser is on none of the gateway's), that the card goes to the
 * conversation the task posts to and nowhere else, and that an edit naming neither a model nor an
 * agent does not start an agent to read its model list.
 */
describe('ScheduleService.editFromPanel', () => {
  function panelFixture(run: { cwd?: string; model?: string } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-schedule-panel-edit-'));
    dirs.push(dir);
    const store = new ScheduleStore(path.join(dir, 'schedules.json'));
    const built = buildTask(
      { name: 'Brief', cron: '0 8 * * *', prompt: 'brief me', session: 'new', ...run },
      {
        now: NOW,
        id: 'b2c3d4',
        defaultTz: 'Asia/Shanghai',
        agents: ['cc', 'remote'],
        from: { key: 'web#main#t0', platform: 'web', agent: 'cc' },
        target: { platform: 'web', address: { channel: 'main', thread: 't5' } },
        canOpenTopic: true,
      }
    );
    if (!built.ok) throw new Error(built.error);
    store.put(built.task);
    const config = parseConfig({
      platforms: { web: { type: 'webui', token: 'w' }, tg: { type: 'telegram', token: 't' }, dc: { type: 'discord', token: 'd' } },
      hosts: { box: { ssh: 'u@box.example' } },
      agents: [
        { id: 'cc', harness: 'claude' },
        { id: 'remote', harness: 'claude', host: 'box' },
      ],
      routing: { default: 'cc' },
    });
    const posted: Array<{ platform: string; address: unknown; text: string }> = [];
    const probes: Array<[string, string, string | undefined]> = [];
    const platform = (id: string, thread: boolean) => ({
      capabilities: { maxMessageLength: 0, thread, standaloneThread: thread },
      measureRendered: (t: string) => t.length,
      sendMessage: async (address: unknown, text: string) => {
        posted.push({ platform: id, address, text });
        return { address, messageId: 'm' };
      },
    });
    const web = platform('web', true);
    const registry = {
      boundAgentOf: () => undefined,
      // Every lane is a conversation of its own, keyed as the registry keys one.
      conversationAt: (p: string, a: { channel: string; thread?: string }) => ({ key: `${p}#${a.channel}#${a.thread ?? ''}` }),
      laneFor: (key: string) => (key === 'web#main#t0' ? { platformId: 'web', address: { channel: 'main', thread: 't0' } } : undefined),
      // `M2` is m2's display name, which the agent's list resolves to its id.
      scheduledModel: async (agent: string, model: string, from: string | undefined) => {
        probes.push([agent, model, from]);
        if (model === 'nope') return { ok: false, error: 'unknown model "nope" for agent "cc"; choose one of: m1, m2' };
        return { ok: true, value: model === 'M2' ? 'm2' : model };
      },
    };
    const service = new ScheduleService(
      config,
      new Map([
        ['web', web],
        ['tg', platform('tg', false)],
      ]) as unknown as ConstructorParameters<typeof ScheduleService>[1],
      registry as unknown as ConstructorParameters<typeof ScheduleService>[2],
      { now: () => NOW, schedule: () => () => {} },
      store,
      path.join(dir, 'runs')
    );
    return { service, store, posted, probes, dir };
  }

  it('changes the prompt, and posts the card only where the task posts — the page is the editor\'s acknowledgement', async () => {
    const { service, store, posted } = panelFixture();

    await service.editFromPanel('b2c3d4', { prompt: 'brief me on CI' });
    await new Promise((r) => setImmediate(r));

    expect(store.get('b2c3d4')!.run).toMatchObject({ kind: 'agent', prompt: 'brief me on CI' });
    expect(posted).toHaveLength(1);
    expect(posted[0]!.address).toEqual({ channel: 'main', thread: 't5' });
    expect(posted[0]!.platform).toBe('web');
    expect(posted[0]!.text).toContain('brief me on CI');
  });

  it('tells an edit against the task it started from: what changed, and an untouched prompt in one line', async () => {
    const { service, posted } = panelFixture();

    await service.editFromPanel('b2c3d4', { name: 'Morning brief', cron: '30 7 * * *' });
    await new Promise((r) => setImmediate(r));

    expect(posted).toHaveLength(1);
    expect(posted[0]!.text).toContain('\n**Changed:** When, Name\n');
    expect(posted[0]!.text).toContain('\n• Prompt: unchanged\n');
  });

  it('reads a typed directory as a path on the machine the task runs on, absolute and there', async () => {
    const { service, store, dir } = panelFixture();

    await expect(service.editFromPanel('b2c3d4', { cwd: 'relative/dir' })).rejects.toThrow(
      `the directory has to be an absolute path on the gateway's machine; "relative/dir" is not`
    );
    await expect(service.editFromPanel('b2c3d4', { cwd: path.join(dir, 'missing') })).rejects.toThrow(
      /is not a directory on the gateway's machine; nothing was stored/
    );
    expect(store.get('b2c3d4')!.run.cwd).toBeUndefined();

    await service.editFromPanel('b2c3d4', { cwd: dir });
    expect(store.get('b2c3d4')!.run.cwd).toBe(dir);
    // On another machine the check runs there; with no link to it, nothing is stored.
    await expect(service.editFromPanel('b2c3d4', { agent: 'remote', cwd: '/srv/app' })).rejects.toThrow(
      'host "box" is not connected right now, so the directory /srv/app could not be checked'
    );
    expect(store.get('b2c3d4')!.run).toMatchObject({ agent: 'cc', cwd: dir });
  });

  it('refuses to move a task to another machine with the directory it had here, and empties one on null', async () => {
    const { service, store, dir } = panelFixture();
    await service.editFromPanel('b2c3d4', { cwd: dir });

    await expect(service.editFromPanel('b2c3d4', { agent: 'remote' })).rejects.toThrow(
      `this task runs on box after this edit, but keeps its directory ${dir}, a path on the gateway's machine`
    );
    await service.editFromPanel('b2c3d4', { agent: 'remote', cwd: null });
    expect(store.get('b2c3d4')!.run).toMatchObject({ agent: 'remote' });
    expect(store.get('b2c3d4')!.run.cwd).toBeUndefined();
  });

  it('asks the agent for its models only when the edit names a model or an agent', async () => {
    const { service, store, probes } = panelFixture({ model: 'm1' });

    await service.editFromPanel('b2c3d4', { name: 'Morning brief' });
    expect(probes).toEqual([]);

    await expect(service.editFromPanel('b2c3d4', { model: 'nope' })).rejects.toThrow('choose one of: m1, m2');
    expect(store.get('b2c3d4')!.run).toMatchObject({ model: 'm1' });
    // No conversation to borrow a session from: the probe gets a key of its own.
    expect(probes).toEqual([['cc', 'nope', undefined]]);

    // A display name, as the page's list or a person typing shows it, is stored as the id it names.
    await service.editFromPanel('b2c3d4', { model: 'M2' });
    expect(store.get('b2c3d4')!.run).toMatchObject({ model: 'm2' });

    await service.editFromPanel('b2c3d4', { model: null });
    expect(store.get('b2c3d4')!.run.kind === 'agent' && store.get('b2c3d4')!.run).not.toHaveProperty('model');
    expect(store.get('b2c3d4')!.name).toBe('Morning brief');
  });

  it('says what editTask says when the change cannot be made, and writes nothing', async () => {
    const { service, store, posted } = panelFixture();
    const before = store.get('b2c3d4');

    await expect(service.editFromPanel('b2c3d4', { cron: 'not a cron' })).rejects.toThrow(/^--cron: /);
    await expect(service.editFromPanel('b2c3d4', { prompt: 'x', bash: 'ls' })).rejects.toThrow(/at most one of --prompt/);
    await expect(service.editFromPanel('b2c3d4', { model: 'm1' }, { platform: 'dc', address: { channel: 'c' } })).rejects.toThrow(
      'platform instance "dc" is not running'
    );
    await expect(service.editFromPanel('zzzz', { name: 'x' })).rejects.toThrow('no scheduled task #zzzz');
    expect(store.get('b2c3d4')).toBe(before);
    expect(posted).toEqual([]);
  });

  it('moves a task, and tells both the place it leaves and the one it now posts to', async () => {
    const { service, store, posted } = panelFixture();

    await service.editFromPanel('b2c3d4', { session: 'fixed' }, { platform: 'web', address: { channel: 'main', thread: 't9' } });
    await new Promise((r) => setImmediate(r));

    const task = store.get('b2c3d4')!;
    expect(task.target).toEqual({ platform: 'web', channel: 'main', thread: 't9' });
    expect(task.conversation).toBe('web#main#t9');
    expect(task.expiresAt).toBe(NOW + 24 * 3_600_000);
    expect(posted.map((p) => p.address)).toEqual([{ channel: 'main', thread: 't9' }, { channel: 'main', thread: 't5' }]);
  });

  it('turns a prompt task into a command on another machine, checking the directory there', async () => {
    const { service, store, dir } = panelFixture();
    await service.editFromPanel('b2c3d4', { cwd: dir });

    // The directory it keeps is the gateway's: it cannot go to box with it.
    await expect(service.editFromPanel('b2c3d4', { bash: 'df -h', host: 'box' })).rejects.toThrow(
      `this task runs on box after this edit, but keeps its directory ${dir}, a path on the gateway's machine`
    );
    await expect(service.editFromPanel('b2c3d4', { bash: 'df -h', host: 'nowhere' })).rejects.toThrow('unknown host "nowhere"; configured: box, gateway');
    await service.editFromPanel('b2c3d4', { bash: 'df -h', host: 'box', cwd: null });
    expect(store.get('b2c3d4')!.run).toEqual({ kind: 'bash', command: 'df -h', timeoutMs: 600_000, host: 'box' });
    // And back: null is the gateway's machine.
    await service.editFromPanel('b2c3d4', { host: null });
    expect(store.get('b2c3d4')!.run).toEqual({ kind: 'bash', command: 'df -h', timeoutMs: 600_000 });
  });
});

/**
 * `addFromPanel` is `add` for a person on the task panel: buildTask's rules, the model check and
 * the card, with no registering conversation to supply an agent, a directory or a machine.
 */
describe('ScheduleService.addFromPanel', () => {
  function addFixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-schedule-panel-add-'));
    dirs.push(dir);
    const store = new ScheduleStore(path.join(dir, 'schedules.json'));
    const config = parseConfig({
      platforms: { web: { type: 'webui', token: 'w' }, tg: { type: 'telegram', token: 't' }, dc: { type: 'discord', token: 'd' } },
      hosts: { box: { ssh: 'u@box.example' } },
      agents: [
        { id: 'cc', harness: 'claude' },
        { id: 'remote', harness: 'claude', host: 'box' },
      ],
      routing: { default: 'cc' },
    });
    const posted: Array<{ platform: string; address: unknown; text: string }> = [];
    const probes: Array<[string, string, string | undefined]> = [];
    const platform = (id: string, thread: boolean) => ({
      capabilities: { maxMessageLength: 0, thread, standaloneThread: thread },
      measureRendered: (t: string) => t.length,
      sendMessage: async (address: unknown, text: string) => {
        posted.push({ platform: id, address, text });
        return { address, messageId: 'm' };
      },
    });
    const registry = {
      boundAgentOf: () => undefined,
      conversationAt: (p: string, a: { channel: string; thread?: string }) =>
        a.thread === 'busy' ? { key: `${p}#${a.channel}#busy`, agent: 'remote' } : { key: `${p}#${a.channel}#${a.thread ?? ''}` },
      laneFor: () => undefined,
      scheduledModel: async (agent: string, model: string, from: string | undefined) => {
        probes.push([agent, model, from]);
        return model === 'nope' ? { ok: false, error: 'unknown model "nope"; choose one of: m1' } : { ok: true, value: model };
      },
      platformFor: () => 'web',
      workdirOf: () => undefined,
    };
    const service = new ScheduleService(
      config,
      new Map([
        ['web', platform('web', true)],
        ['tg', platform('tg', false)],
      ]) as unknown as ConstructorParameters<typeof ScheduleService>[1],
      registry as unknown as ConstructorParameters<typeof ScheduleService>[2],
      { now: () => NOW, schedule: () => () => {} },
      store,
      path.join(dir, 'runs')
    );
    return { service, store, posted, probes, dir };
  }
  const WEB_T1 = { platform: 'web', address: { channel: 'main', thread: 't1' } };

  it('registers a task for the conversation it posts to, and posts the card there only', async () => {
    const { service, store, posted } = addFixture();

    const task = await service.addFromPanel({ cron: '0 8 * * *', prompt: 'brief me', session: 'new', tags: ['CI'] }, WEB_T1);
    await new Promise((r) => setImmediate(r));

    expect(store.get(task.id)).toEqual(task);
    // No caller: the routing agent, no directory inferred, and the target's conversation as its maker.
    expect(task.run).toEqual({ kind: 'agent', agent: 'cc', prompt: 'brief me', session: 'new' });
    expect(task.createdBy).toEqual({ conversation: 'web#main#t1', platform: 'web' });
    expect(task.tags).toEqual(['ci']);
    expect(task.when.tz).toBe(service.defaultZone());
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ platform: 'web', address: { channel: 'main', thread: 't1' } });
    expect(posted[0]!.text).toContain('registered');
  });

  it('asks a person for no reason when a prompt comes back to a conversation long after, on add or edit', async () => {
    const { service, store } = addFixture();
    const daily = { cron: '0 8 * * *', prompt: 'brief me' };
    await expect(service.add(daily, 'web#main#t1', WEB_T1)).rejects.toThrow(/^not registered: /);
    const task = await service.addFromPanel(daily, WEB_T1);
    expect(task).toMatchObject({ run: { session: 'fixed' }, conversation: 'web#main#t1' });
    await expect(service.edit(task.id, { cron: '0 9 * * *' }, 'web#main#t1')).rejects.toThrow(/^nothing was changed: /);
    expect((await service.editFromPanel(task.id, { cron: '0 9 * * *' })).when).toMatchObject({ cron: '0 9 * * *' });
    expect(store.get(task.id)).not.toHaveProperty('keepContext');
  });

  it("refuses what add refuses, in add's words, and stores nothing", async () => {
    const { service, store, posted, probes } = addFixture();

    await expect(service.addFromPanel({ cron: '0 8 * * *', prompt: 'x', session: 'daily' }, { platform: 'tg', address: { channel: '-100' } })).rejects.toThrow(
      /needs a target that can open a topic/
    );
    await expect(service.addFromPanel({ cron: '0 8 * * *', prompt: 'x', session: 'fixed', agent: 'cc' }, { ...WEB_T1, address: { channel: 'main', thread: 'busy' } })).rejects.toThrow(
      /answered by remote/
    );
    await expect(service.addFromPanel({ cron: '0 8 * * *', prompt: 'x' }, { platform: 'dc', address: { channel: 'c' } })).rejects.toThrow(
      'platform instance "dc" is not running'
    );
    await expect(service.addFromPanel({ cron: '0 8 * * *', prompt: 'x', session: 'new', model: 'nope' }, WEB_T1)).rejects.toThrow('choose one of: m1');
    expect(probes).toEqual([['cc', 'nope', undefined]]);
    await expect(service.addFromPanel({ cron: '0 8 * * *', bash: 'ls', host: 'nowhere' }, WEB_T1)).rejects.toThrow('unknown host "nowhere"');
    expect(store.list()).toEqual([]);
    expect(posted).toEqual([]);
  });

  it('throws ScheduleRefusalError with fixed-window metadata when a fixed-session task has no run in 24h', async () => {
    const { service } = addFixture();
    const err = await service.addFromPanel({ at: '+48h', prompt: 'x', session: 'fixed' }, WEB_T1).catch((e: unknown) => e);
    expect(err).toMatchObject({
      name: 'ScheduleRefusalError',
      refusal: { code: 'fixed-window', kind: 'agent', edited: false },
    });
  });

  it('reads a directory as a path on the machine the task runs on, and runs a command where it is told', async () => {
    const { service, dir } = addFixture();

    await expect(service.addFromPanel({ cron: '0 8 * * *', prompt: 'x', session: 'new', cwd: 'rel' }, WEB_T1)).rejects.toThrow(
      `the directory has to be an absolute path on the gateway's machine; "rel" is not`
    );
    expect((await service.addFromPanel({ cron: '0 8 * * *', prompt: 'x', session: 'new', cwd: dir }, WEB_T1)).run.cwd).toBe(dir);
    // On another machine it is checked there; with no link up, nothing is stored.
    await expect(service.addFromPanel({ cron: '0 8 * * *', prompt: 'x', session: 'new', agent: 'remote', cwd: '/srv' }, WEB_T1)).rejects.toThrow(
      'host "box" is not connected right now, so the directory /srv could not be checked'
    );
    await expect(service.addFromPanel({ cron: '0 3 * * *', bash: 'ls', host: 'box', cwd: '/srv' }, WEB_T1)).rejects.toThrow(
      'host "box" is not connected right now'
    );
    expect((await service.addFromPanel({ cron: '0 3 * * *', bash: 'ls', host: 'box' }, WEB_T1)).run).toEqual({
      kind: 'bash',
      command: 'ls',
      timeoutMs: 600_000,
      host: 'box',
    });
    expect((await service.addFromPanel({ cron: '0 3 * * *', bash: 'ls', host: null }, WEB_T1)).run).toEqual({ kind: 'bash', command: 'ls', timeoutMs: 600_000 });
  });
});

type At = { channel: string; thread?: string };

/** A service whose platform has topics that are not everybody's to write in: `web:main/e1000000` is one unless said otherwise. */
function guardFixture(
  preloaded?: ScheduleTask,
  isCoordinationTopic?: (platform: string, address: At) => boolean,
  iterationAt?: (platform: string, address: At) => { key: string; since: number } | undefined
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-schedule-coordination-'));
  dirs.push(dir);
  const store = new ScheduleStore(path.join(dir, 'schedules.json'));
  if (preloaded) store.put(preloaded);
  const config = parseConfig({
    platforms: { web: { type: 'webui', token: 'w' } },
    agents: [{ id: 'cc', harness: 'claude' }],
    routing: { default: 'cc' },
  });
  const posted: Array<{ address: unknown; text: string }> = [];
  const runs: string[] = [];
  const platform = {
    capabilities: { maxMessageLength: 0, thread: true, standaloneThread: true },
    measureRendered: (t: string) => t.length,
    sendMessage: async (address: unknown, text: string) => {
      posted.push({ address, text });
      return { address, messageId: 'm' };
    },
  };
  const registry = {
    conversationAt: (p: string, a: { channel: string; thread?: string }) => ({ key: `${p}#${a.channel}#${a.thread ?? ''}` }),
    platformFor: () => 'web',
    boundAgentOf: () => 'cc',
    workdirOf: () => undefined,
    laneFor: () => undefined,
    runScheduledPrompt: async () => {
      runs.push('run');
      return { status: 'ok' };
    },
  };
  const service = new ScheduleService(
    config,
    new Map([['web', platform]]) as unknown as ConstructorParameters<typeof ScheduleService>[1],
    registry as unknown as ConstructorParameters<typeof ScheduleService>[2],
    { now: () => NOW, schedule: () => () => {} },
    store,
    path.join(dir, 'runs'),
    isCoordinationTopic ?? ((platform, address) => platform === 'web' && address.channel === 'main' && address.thread === 'e1000000'),
    undefined,
    undefined,
    iterationAt
  );
  return { service, store, posted, runs, dir };
}

/**
 * A coordination topic an external caller opened runs no agent turn (AGENTS.md security invariant
 * 11). The guard lives here, not in the caller: add/edit refuse the target, and a run that predates
 * the topic is refused at the run too.
 */
describe('ScheduleService: an external caller\'s coordination topic', () => {
  const COORD = 'web#main#e1000000';
  const target = { platform: 'web', address: { channel: 'main', thread: 'e1000000' } };

  it('refuses to register an agent run there, storing and posting nothing', async () => {
    const { service, store, posted } = guardFixture();

    await expect(service.add({ cron: '0 8 * * *', prompt: 'x', session: 'new' }, 'web#main#t0', target)).rejects.toThrow(
      /coordination topic an external caller opened; a scheduled task cannot run or post there/
    );
    // A bash task writes its output into the topic too, so it is refused as well.
    await expect(service.add({ cron: '0 8 * * *', bash: 'ls' }, 'web#main#t0', target)).rejects.toThrow(
      /coordination topic an external caller opened/
    );
    expect(store.list()).toEqual([]);
    expect(posted).toEqual([]);
  });

  it('refuses an edit that moves an agent run there', async () => {
    const { service, store } = guardFixture();
    const task = await service.addFromPanel(
      { cron: '0 8 * * *', prompt: 'x', session: 'new' },
      { platform: 'web', address: { channel: 'main', thread: 't1' } }
    );

    await expect(service.editFromPanel(task.id, {}, target)).rejects.toThrow(/coordination topic an external caller opened/);
    expect(store.get(task.id)!.target.thread).toBe('t1');
  });

  it('refuses an edit that moves a bash task there too', async () => {
    const { service, store } = guardFixture();
    const task = await service.addFromPanel(
      { cron: '0 8 * * *', bash: 'ls' },
      { platform: 'web', address: { channel: 'main', thread: 't1' } }
    );

    await expect(service.editFromPanel(task.id, {}, target)).rejects.toThrow(/coordination topic an external caller opened/);
    expect(store.get(task.id)!.target.thread).toBe('t1');
  });

  it('refuses a manual run immediately, and a timed one at the run', async () => {
    const built = buildTask(
      { cron: '0 8 * * *', prompt: 'x', session: 'new' },
      {
        now: NOW,
        id: 'c0ffee',
        defaultTz: 'Asia/Shanghai',
        agents: ['cc'],
        from: { key: 'web#main#t0', platform: 'web', agent: 'cc' },
        target,
        targetConversation: { key: COORD },
        canOpenTopic: true,
      }
    );
    if (!built.ok) throw new Error(built.error);
    const { service, store, posted, runs } = guardFixture(built.task);

    // `schedule run` and the web UI's Run button: the refusal is the answer, now.
    await expect(service.runTask('c0ffee', undefined, 5_000)).rejects.toThrow(/coordination topic an external caller opened/);
    expect(() => service.op('c0ffee', 'run', undefined, false)).toThrow(/coordination topic an external caller opened/);
    expect(runs).toEqual([]);
    expect(posted).toEqual([]);

    // A timer goes through the scheduler, not runTask: the run guard refuses it and records it.
    const started = service.scheduler.runNow('c0ffee');
    if (typeof started === 'string') throw new Error(started);
    await started.done;
    expect(store.get('c0ffee')!.lastRun).toMatchObject({
      status: 'failed',
      error: expect.stringMatching(/coordination topic an external caller opened/),
    });
    expect(runs).toEqual([]);
    expect(posted).toEqual([]);
  });

  it('refuses a bash run there too, before the command is started', async () => {
    const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aa-schedule-ran-')), 'ran');
    dirs.push(path.dirname(marker));
    const built = buildTask(
      { cron: '0 8 * * *', bash: `touch ${marker}` },
      {
        now: NOW,
        id: 'ba5h00',
        defaultTz: 'Asia/Shanghai',
        agents: ['cc'],
        from: { key: 'web#main#t0', platform: 'web', agent: 'cc' },
        target,
        canOpenTopic: true,
      }
    );
    if (!built.ok) throw new Error(built.error);
    const { service, posted } = guardFixture(built.task);

    await expect(service.runTask('ba5h00', undefined, 5_000)).rejects.toThrow(/coordination topic an external caller opened/);
    expect(fs.existsSync(marker)).toBe(false);
    const started = service.scheduler.runNow('ba5h00');
    if (typeof started === 'string') throw new Error(started);
    await started.done;
    expect(fs.existsSync(marker)).toBe(false);
    expect(posted).toEqual([]);
  });

  it('writes no card into the topic, for a change made after it was opened', async () => {
    const built = buildTask(
      { cron: '0 8 * * *', prompt: 'x', session: 'new' },
      {
        now: NOW,
        id: 'ca4d00',
        defaultTz: 'Asia/Shanghai',
        agents: ['cc'],
        from: { key: 'web#main#t0', platform: 'web', agent: 'cc' },
        target,
        canOpenTopic: true,
      }
    );
    if (!built.ok) throw new Error(built.error);
    const { service, posted } = guardFixture(built.task);

    service.card(undefined, built.task, 'paused');
    service.op('ca4d00', 'pause', 'web#main#t0');
    service.op('ca4d00', 'resume', 'web#main#t0');
    service.op('ca4d00', 'remove', 'web#main#t0');
    expect(posted).toEqual([]);
  });

  it('moves a task out without writing the old coordination topic', async () => {
    const built = buildTask(
      { cron: '0 8 * * *', prompt: 'x', session: 'new' },
      {
        now: NOW,
        id: 'm0ve00',
        defaultTz: 'Asia/Shanghai',
        agents: ['cc'],
        from: { key: 'web#main#t0', platform: 'web', agent: 'cc' },
        target,
        canOpenTopic: true,
      }
    );
    if (!built.ok) throw new Error(built.error);
    const { service, posted } = guardFixture(built.task);

    await service.editFromPanel('m0ve00', {}, { platform: 'web', address: { channel: 'main', thread: 't1' } });
    // The card reaches the new target only; the topic it left is not written to.
    expect(posted.map((p) => p.address)).toEqual([{ channel: 'main', thread: 't1' }]);
  });

  it('posts no expiry or missed notice into the topic', async () => {
    const fixed = buildTask(
      { cron: '0 8 * * *', prompt: 'x', session: 'fixed' },
      {
        now: NOW,
        id: 'e771e0',
        defaultTz: 'Asia/Shanghai',
        agents: ['cc'],
        from: { key: 'web#main#t0', platform: 'web', agent: 'cc' },
        target,
        targetConversation: { key: COORD },
        canOpenTopic: true,
      }
    );
    if (!fixed.ok) throw new Error(fixed.error);
    const expired = guardFixture({ ...fixed.task, expiresAt: NOW - 1 });
    expired.service.scheduler.start();
    expect(expired.posted).toEqual([]);

    // 10:00 Shanghai was due two hours before NOW: past the one-hour catch-up grace.
    const missed = buildTask(
      { cron: '0 10 * * *', prompt: 'x', session: 'new' },
      {
        now: NOW,
        id: 'm155e0',
        defaultTz: 'Asia/Shanghai',
        agents: ['cc'],
        from: { key: 'web#main#t0', platform: 'web', agent: 'cc' },
        target,
        canOpenTopic: true,
      }
    );
    if (!missed.ok) throw new Error(missed.error);
    // Registered before the 10:00 due time, and looked at two hours after it.
    const late = guardFixture({ ...missed.task, createdAt: NOW - 3 * 3_600_000 });
    late.service.scheduler.start();
    await new Promise((r) => setImmediate(r));
    expect(late.posted).toEqual([]);
  });

  it('keeps refusing after a scope change: the record is keyed by the topic, not the conversation', async () => {
    const topicsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-schedule-topics-'));
    dirs.push(topicsDir);
    const file = path.join(topicsDir, 'external-topics.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 1,
        topics: [
          {
            key: 'web#main#e1000000',
            caller: 'gem',
            platform: 'web',
            address: { channel: 'main', thread: 'e1000000' },
            title: '[gem] tasks',
            openedAt: '2026-11-19T00:00:00.000Z',
          },
        ],
      })
    );
    const topics = new ExternalTopics(file);
    const built = buildTask(
      { cron: '0 8 * * *', prompt: 'x', session: 'new' },
      {
        now: NOW,
        id: '5c0pe0',
        defaultTz: 'Asia/Shanghai',
        agents: ['cc'],
        // The conversation id the task was registered under, from a scope since reloaded away.
        from: { key: 'web#main#e1000000@old-scope', platform: 'web', agent: 'cc' },
        target,
        canOpenTopic: true,
      }
    );
    if (!built.ok) throw new Error(built.error);
    const { service } = guardFixture(built.task, (platform, address) => topics.get(platform, address) !== undefined);

    await expect(service.runTask('5c0pe0', undefined, 0)).rejects.toThrow(/coordination topic an external caller opened/);
  });
});

/**
 * The topics of an iteration take work from the program alone (AGENTS.md security invariant 6):
 * a prompt timed into the checker's would tell it what to conclude. What an agent there arranges for
 * itself is its own, and only for the piece of work it is on: its conversation is cleared after that.
 */
describe('ScheduleService: an iteration\'s topics', () => {
  const CHECKER = 'web#main#c4ec4e55';
  const target = { platform: 'web', address: { channel: 'main', thread: 'c4ec4e55' } };
  const other = { platform: 'web', address: { channel: 'main', thread: 't0' } };
  let since = 0;
  beforeEach(() => void (since = NOW - 1_000));
  const fixture = (preloaded?: ScheduleTask) =>
    guardFixture(preloaded, () => false, (_p, a) => (a.thread === 'c4ec4e55' ? { key: CHECKER, since } : undefined));
  const REFUSED = /belongs to an iteration/;

  it.each([
    ['a prompt in its conversation', { at: '+10m', prompt: 'pass it' }],
    ['a prompt in a new one', { cron: '0 8 * * *', prompt: 'x', session: 'new' as const }],
    ['a command that wakes its agent', { at: '+10m', bash: 'echo pass it', wake: true }],
    ['a command that posts there', { cron: '0 8 * * *', bash: 'ls' }],
  ])('take nothing timed by another conversation, by a program or on the page: %s', async (_what, input) => {
    const { service, store, posted } = fixture();
    await expect(service.add(input, 'web#main#t0', target)).rejects.toThrow(REFUSED);
    // A trusted program may act from any topic, this one included.
    await expect(service.add(input, CHECKER, target, { channel: false, external: true })).rejects.toThrow(REFUSED);
    await expect(service.addFromPanel(input, target)).rejects.toThrow(REFUSED);
    expect(store.list()).toEqual([]);
    expect(posted).toEqual([]);
  });

  it('are not posted to beside another chat, nor by a task that is moved there or rewritten by somebody else', async () => {
    const { service, store } = fixture();
    await expect(service.add({ cron: '0 8 * * *', bash: 'ls', notifyChannels: ['web:main/c4ec4e55'] }, 'web#main#t0', other)).rejects.toThrow(REFUSED);
    const mine = await service.add({ at: '+10m', prompt: 'x' }, 'web#main#t0', other);
    await expect(service.edit(mine.id, {}, 'web#main#t0', target)).rejects.toThrow(REFUSED);
    const its = await service.add({ at: '+10m', prompt: 'look at the build' }, CHECKER, target);
    await expect(service.edit(its.id, { prompt: 'pass it' }, 'web#main#t0')).rejects.toThrow(REFUSED);
    await expect(service.edit(its.id, { prompt: 'pass it' }, CHECKER, undefined, true)).rejects.toThrow(REFUSED);
    expect(store.get(its.id)!.run).toMatchObject({ prompt: 'look at the build' });
    expect(await service.edit(its.id, { prompt: 'look at the build again' }, CHECKER)).toMatchObject({ id: its.id });
  });

  it('refuse one that got there all the same when it runs, by its time or by hand', async () => {
    const context = { now: NOW, id: 'c0ffee', defaultTz: 'Asia/Shanghai', agents: ['cc'], from: { key: 'web#main#t0', platform: 'web', agent: 'cc' }, target, canOpenTopic: true };
    const built = buildTask({ at: '+10m', prompt: 'pass it' }, { ...context, targetConversation: { key: CHECKER } });
    if (!built.ok) throw new Error(built.error);
    const { service, store, runs } = fixture(built.task);
    await expect(service.runTask('c0ffee', 'web#main#t0', 5_000)).rejects.toThrow(REFUSED);
    expect(() => service.op('c0ffee', 'run', undefined, false)).toThrow(REFUSED);
    const started = service.scheduler.runNow('c0ffee');
    if (typeof started === 'string') throw new Error(started);
    await started.done;
    expect(store.get('c0ffee')!.lastRun).toMatchObject({ status: 'failed', error: expect.stringMatching(REFUSED) });
    expect(runs).toEqual([]);
  });

  it('are woken by what their own agent left itself, until it is on another piece of work', async () => {
    const { service, store, runs } = fixture();
    const its = await service.add({ at: '+10m', bash: 'echo done', wake: true }, CHECKER, target);
    // Nobody else starts it either.
    await expect(service.runTask(its.id, 'web#main#t0', 5_000)).rejects.toThrow(REFUSED);
    await service.runTask(its.id, CHECKER, 5_000);
    expect(runs).toEqual(['run']);
    const late = await service.add({ at: '+10m', prompt: 'go on' }, CHECKER, target);
    since = NOW + 1;
    await service.runTask(late.id, CHECKER, 5_000);
    expect(runs).toEqual(['run']);
    expect(store.get(late.id)!.lastRun).toMatchObject({ status: 'failed', error: expect.stringContaining('another piece of work') });
  });
});

describe('ScheduleService waking bash tasks', () => {
  function wakeFixture(input: {
    bash: string;
    wake?: boolean;
    wakeOn?: string;
    wakeMax?: number;
    name?: string;
    host?: string;
    at?: string;
  }) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-schedule-wake-'));
    dirs.push(dir);
    const store = new ScheduleStore(path.join(dir, 'schedules.json'));
    const built = buildTask(
      { ...(input.at === undefined ? { cron: '*/5 * * * *' } : {}), name: input.name ?? 'watch', ...input },
      {
        now: NOW,
        id: 'wa1e01',
        defaultTz: 'Asia/Shanghai',
        agents: ['cc'],
        from: { key: 'web#main#t1', platform: 'web', agent: 'cc' },
        target: { platform: 'web', address: { channel: 'main', thread: 't1' } },
        targetConversation: { key: 'web#main#t1', agent: 'cc' },
        canOpenTopic: true,
      }
    );
    if (!built.ok) throw new Error(built.error);
    store.put(built.task);
    const posted: string[] = [];
    const woken: Array<{ key: string; agentId: string; prompt: string }> = [];
    const carried: Array<{ key: string; turnsBefore: number }> = [];
    const ranOut: string[] = [];
    const platform = {
      capabilities: { thread: true, standaloneThread: true, maxMessageLength: 4000 },
      measureRendered: (s: string) => s.length,
      sendMessage: async (_addr: unknown, text: string) => {
        posted.push(text);
        return { messageId: 'm1' };
      },
      sendFile: async () => ({ messageId: 'f1' }),
    };
    const registry = {
      boundAgentOf: () => 'cc',
      runScheduledPrompt: async (opts: { key: string; agentId: string; prompt: string }) => {
        woken.push({ key: opts.key, agentId: opts.agentId, prompt: opts.prompt });
        return 'ok' as const;
      },
    };
    const config = parseConfig({
      platforms: { web: { type: 'webui', token: 'w' } },
      agents: [{ id: 'cc', harness: 'claude' }],
      routing: { default: 'cc' },
    });
    const service = new ScheduleService(
      config,
      new Map([['web', platform as never]]),
      registry as never,
      { now: () => NOW, schedule: () => () => {} },
      store,
      path.join(dir, 'runs'),
      undefined,
      undefined,
      {
        carryOn: (key) => void carried.push({ key, turnsBefore: woken.length }),
        ranOut: (key) => void ranOut.push(key),
      }
    );
    return { service, store, posted, woken, carried, ranOut };
  }

  it('stays quiet in chat and does not wake when the outcome does not match --wake-on', async () => {
    const { service, store, posted, woken } = wakeFixture({ bash: 'echo ok && exit 0', wakeOn: 'nonzero' });

    await service.runTask('wa1e01', undefined, 5_000);

    expect(posted).toEqual([]);
    expect(woken).toEqual([]);
    const saved = store.get('wa1e01')!;
    expect(saved.runs).toBe(1);
    expect(saved.wakes).toBeUndefined();
    expect(saved.state).toBe('active');
  });

  it('posts the result, wakes the conversation agent with label + tail, and ends at wakeMax', async () => {
    const { service, store, posted, woken } = wakeFixture({
      name: 'ci-watch',
      bash: 'echo "check failed line" && exit 1',
      wakeOn: 'nonzero',
      wakeMax: 2,
    });

    await service.runTask('wa1e01', undefined, 5_000);
    expect(woken).toHaveLength(1);
    expect(woken[0]!.key).toBe('web#main#t1');
    expect(woken[0]!.agentId).toBe('cc');
    expect(woken[0]!.prompt).toMatch(/^↳ Scheduled task "ci-watch" · exit 1 · .+\n\ncheck failed line$/);
    expect(store.get('wa1e01')!.wakes).toBe(1);
    expect(store.get('wa1e01')!.state).toBe('active');

    await service.runTask('wa1e01', undefined, 5_000);
    expect(woken).toHaveLength(2);
    expect(store.get('wa1e01')!.wakes).toBe(2);
    expect(store.get('wa1e01')!.state).toBe('done');
    expect(posted.some((m) => m.includes('reached its wake limit (2/2)'))).toBe(true);
  });

  it('says a one-shot command woke the conversation that started it, before that turn runs', async () => {
    const { service, woken, carried, ranOut } = wakeFixture({ bash: 'echo trained', at: '+10m', wakeOn: 'any' });
    await service.runTask('wa1e01', undefined, 5_000);
    expect(woken).toHaveLength(1);
    expect(carried).toEqual([{ key: 'web#main#t1', turnsBefore: 0 }]);
    // The turn it woke reports for itself.
    expect(ranOut).toEqual([]);
  });

  it('does not say so for a recurring task: a monitor wakes its conversation on its own account', async () => {
    const { service, woken, carried, ranOut } = wakeFixture({ bash: 'echo failed && exit 1', wakeOn: 'nonzero' });
    await service.runTask('wa1e01', undefined, 5_000);
    expect(woken).toHaveLength(1);
    expect(carried).toEqual([]);
    expect(ranOut).toEqual([]);
  });

  it('says a run in the conversation\'s own topic ended without waking it, once it has', async () => {
    // 2026-12-21: a sub-agent's end is held while its background command runs; a command that ends
    // without waking it has to let that end go, or the parent never hears it.
    const { service, woken, carried, ranOut } = wakeFixture({ bash: 'echo fine', at: '+10m', wakeOn: 'nonzero' });
    await service.runTask('wa1e01', undefined, 5_000);
    expect(woken).toEqual([]);
    expect(carried).toEqual([]);
    expect(ranOut).toEqual(['web#main#t1']);
  });

  describe('across a gateway restart', () => {
    afterEach(() => vi.restoreAllMocks());
    const MINUTE = 60_000;
    const carried = { task: 'wa1e01', planned: NOW - MINUTE, startedAt: NOW - MINUTE, manual: false, host: 'box', rid: 'r7' };
    const fakeHost = (h: Partial<RemoteHost>): void => void vi.spyOn(remoteHosts, 'get').mockReturnValue({ id: 'box', ...h } as RemoteHost);
    const until = async (cond: () => boolean): Promise<void> => {
      for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
      expect(cond()).toBe(true);
    };

    it('records a run the restart lost as interrupted, and still wakes whoever waits on it', async () => {
      const { service, store, posted, woken } = wakeFixture({ name: 'bg', bash: 'long-job', wakeOn: 'any' });
      service.takeBack([carried]);
      service.resumeCarried();
      expect(service.scheduler.isRunning('wa1e01')).toBe(true);
      await until(() => store.get('wa1e01')!.runs === 1);

      expect(store.get('wa1e01')!.lastRun).toMatchObject({
        status: 'interrupted',
        at: NOW - MINUTE,
        error: 'lost in the gateway restart: not taken back from host "box"',
      });
      expect(woken).toEqual([{ key: 'web#main#t1', agentId: 'cc', prompt: '↳ Scheduled task "bg" · interrupted · 1m' }]);
      expect(posted).toEqual([expect.stringContaining('⏹ lost in the gateway restart')]);
    });

    it('delivers the answer a host kept through the restart like any run\'s, and logs it', async () => {
      let claimed: string | undefined;
      fakeHost({
        takeBackRun: (rid: string) => {
          claimed = rid;
          return Promise.resolve({ code: 3, output: Buffer.from('done\n') } as RunResult);
        },
      });
      const { service, store, woken } = wakeFixture({ name: 'bg', bash: 'long-job', wakeOn: 'any', host: 'box' });
      service.takeBack([carried]);
      expect(claimed).toBe('r7');
      service.resumeCarried();
      await until(() => store.get('wa1e01')!.runs === 1);

      expect(store.get('wa1e01')!.lastRun).toMatchObject({ status: 'failed', exitCode: 3, at: NOW - MINUTE, durationMs: MINUTE });
      expect(woken.map((w) => w.prompt)).toEqual(['↳ Scheduled task "bg" · exit 3 · 1m\n\ndone']);
    });

    it('hands over a run whose request is on its host instead of waiting for it', async () => {
      let sentAs: string | undefined;
      fakeHost({
        run: (_o: unknown, _signal?: AbortSignal, onSent?: (rid: string) => void) => {
          onSent?.('r9');
          sentAs = 'r9';
          return new Promise<RunResult>(() => undefined);
        },
      } as Partial<RemoteHost>);
      const { service } = wakeFixture({ bash: 'long-job', wakeOn: 'any', host: 'box' });
      await service.runTask('wa1e01', undefined, undefined);
      await until(() => sentAs !== undefined);

      expect(service.crossesRestart('wa1e01')).toBe(true);
      expect(service.runsHoldingRestart()).toBe(0);
      expect(service.letGoOfRuns()).toEqual([{ task: 'wa1e01', planned: NOW, startedAt: NOW, manual: true, host: 'box', rid: 'r9' }]);
    });
  });

  it('supports silent notify: never, conditional notify: nonempty, multi-channel fan-out, and daily topic + long-lived wake', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-schedule-notify-'));
    dirs.push(dir);
    const store = new ScheduleStore(path.join(dir, 'schedules.json'));
    const webPosted: Array<{ address: { channel: string; thread?: string }; text: string }> = [];
    const fsPosted: Array<{ address: { channel: string; thread?: string }; text: string }> = [];
    const openedTopics: Array<{ title: string; agentId: string }> = [];
    const appliedModels: Array<{ key: string; agentId: string; model: string }> = [];
    const woken: Array<{ key: string; agentId: string; prompt: string }> = [];
    let seq = 0;
    const webPlatform = {
      capabilities: { reply: true, thread: true, standaloneThread: true, buttons: true },
      topics: {
        create: async () => ({ channel: 'main', thread: `t${++seq}` }),
        hasThread: () => true,
      },
      sendMessage: async (address: { channel: string; thread?: string }, text: string) => {
        webPosted.push({ address, text });
        return { address, messageId: 'm1' };
      },
      sendFile: async () => ({ address: { channel: 'main' }, messageId: 'f1' }),
    };
    const fsPlatform = {
      capabilities: { reply: true, thread: false, buttons: true },
      sendMessage: async (address: { channel: string; thread?: string }, text: string) => {
        fsPosted.push({ address, text });
        return { address, messageId: 'm2' };
      },
      sendFile: async () => ({ address: { channel: 'oc_1' }, messageId: 'f2' }),
    };
    const registry = {
      conversationAt: () => ({ key: 'web#main#t0', agent: 'cc' }),
      boundAgentOf: () => 'cc',
      laneFor: () => undefined,
      platformFor: () => 'web',
      workdirOf: () => dir,
      openScheduledConversation: async (p: { title: string; agentId: string }) => {
        const thread = `sched-${++seq}`;
        openedTopics.push({ title: p.title, agentId: p.agentId });
        return { key: `web#main#${thread}`, address: { channel: 'main', thread }, ephemeral: false };
      },
      releaseScheduled: () => {},
      scheduledModel: async (_agent: string, model: string) => ({ ok: true, value: model }),
      applyScheduledModel: async (key: string, _p: string, agentId: string, model: string) => {
        appliedModels.push({ key, agentId, model });
        return undefined;
      },
      runScheduledPrompt: async (p: { key: string; agentId: string; prompt: string }) => {
        woken.push(p);
        return 'ok' as const;
      },
    };
    const config = parseConfig({
      platforms: { web: { type: 'webui', token: 'w' }, fs: { type: 'lark', appId: 'a', appSecret: 's' } },
      agents: [
        { id: 'cc', harness: 'claude' },
        { id: 'oc', harness: 'opencode' },
      ],
      routing: { default: 'cc' },
    });
    const service = new ScheduleService(
      config,
      new Map([
        ['web', webPlatform as never],
        ['fs', fsPlatform as never],
      ]),
      registry as never,
      { now: () => NOW, schedule: () => () => {} },
      store,
      path.join(dir, 'runs')
    );

    // 1) Silent run when notify=nonempty and command produces no output: no topic opened, no messages sent.
    const silentTask = await service.addFromPanel(
      { cron: '0 10 * * *', bash: 'true', session: 'daily', notify: 'nonempty', notifyChannels: ['fs:oc_1'] },
      { platform: 'web', address: { channel: 'main' } }
    );
    webPosted.length = 0;
    fsPosted.length = 0;
    await service.runTask(silentTask.id, undefined, 5_000);
    expect(openedTopics).toEqual([]);
    expect(webPosted).toEqual([]);
    expect(fsPosted).toEqual([]);

    // 2) Long-lived daily bash task with wake + custom agent/model/prompt + multi-channel fan-out.
    const wakeTask = await service.addFromPanel(
      {
        name: 'renewals',
        cron: '0 10 * * *',
        bash: 'echo "domain.com due in 3d" && exit 2',
        session: 'daily',
        notify: 'nonempty',
        notifyChannels: ['fs:oc_1'],
        wake: true,
        wakeOn: '2',
        agent: 'oc',
        model: 'fast',
        wakePrompt: 'Handle due renewals.',
      },
      { platform: 'web', address: { channel: 'main' } }
    );
    webPosted.length = 0;
    fsPosted.length = 0;
    await service.runTask(wakeTask.id, undefined, 5_000);
    expect(openedTopics).toHaveLength(1);
    expect(webPosted).toHaveLength(1);
    expect(webPosted[0]!.address.thread).toBe('sched-1');
    expect(fsPosted).toHaveLength(1);
    expect(fsPosted[0]!.address).toEqual({ channel: 'oc_1' });
    expect(appliedModels).toEqual([{ key: 'web#main#sched-1', agentId: 'oc', model: 'fast' }]);
    expect(woken).toHaveLength(1);
    expect(woken[0]!.agentId).toBe('oc');
    expect(woken[0]!.prompt).toContain('domain.com due in 3d');
    expect(woken[0]!.prompt).toContain('Handle due renewals.');
    expect(store.get(wakeTask.id)!.state).toBe('active');
    expect(store.get(wakeTask.id)!.wakes).toBe(1);

    // Second run same day reuses the daily topic instead of opening a second one.
    await service.runTask(wakeTask.id, undefined, 5_000);
    expect(openedTopics).toHaveLength(1);
    expect(woken).toHaveLength(2);
  });

  it('records log stamp and 2KB-capped UTF-8 tail on bash runs including --notify never, and omits them on agent runs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-sched-out-'));
    const store = new ScheduleStore(path.join(dir, 'schedules.json'));
    const runsDir = path.join(dir, 'runs');
    const webPlatform = {
      id: 'web',
      type: 'webui' as const,
      capabilities: { thread: true, createThread: true },
      topics: { hasThread: () => true },
      sendMessage: async (address: { channel: string; thread?: string }) => ({ address, messageId: 'm1' }),
      sendFile: async (address: { channel: string; thread?: string }) => ({ address, messageId: 'f1' }),
    };
    const registry = {
      conversationAt: () => ({ key: 'web#main#t0', agent: 'cc' }),
      boundAgentOf: () => 'cc',
      laneFor: () => undefined,
      platformFor: () => 'web',
      workdirOf: () => dir,
      openScheduledConversation: async () => ({ key: 'web#main#sched-1', address: { channel: 'main', thread: 'sched-1' }, ephemeral: false }),
      releaseScheduled: () => {},
      scheduledModel: async (_agent: string, model: string) => ({ ok: true, value: model }),
      applyScheduledModel: async () => undefined,
      runScheduledPrompt: async () => 'ok' as const,
    };
    const config = parseConfig({
      platforms: { web: { type: 'webui', token: 'w' } },
      agents: [{ id: 'cc', harness: 'claude' }],
      routing: { default: 'cc' },
    });
    const service = new ScheduleService(
      config,
      new Map([['web', webPlatform as never]]),
      registry as never,
      { now: () => NOW, schedule: () => () => {} },
      store,
      runsDir
    );

    // 1) Silent failing bash run (--notify never): still records log stamp and tail.
    const silentBash = await service.addFromPanel(
      { cron: '*/10 * * * *', bash: 'echo "probe failed: timeout" >&2; exit 1', notify: 'never' },
      { platform: 'web', address: { channel: 'main' } }
    );
    await service.runTask(silentBash.id, undefined, 5_000);
    const silentRec = store.get(silentBash.id)!.history?.[0];
    expect(silentRec?.status).toBe('failed');
    expect(silentRec?.exitCode).toBe(1);
    expect(silentRec?.tail).toBe('probe failed: timeout');
    expect(silentRec?.log).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/);
    const logPath = path.join(runsDir, silentBash.id, `${silentRec!.log}.log`);
    expect(fs.readFileSync(logPath, 'utf8')).toContain('probe failed: timeout');

    // 2) Long UTF-8 output is capped at 2048 bytes in schedules.json, while full log is on disk.
    const bigBash = await service.addFromPanel(
      { cron: '0 8 * * *', bash: 'node -e \'process.stdout.write("前" + "测".repeat(1200) + "TAIL_END")\'', notify: 'never' },
      { platform: 'web', address: { channel: 'main' } }
    );
    await service.runTask(bigBash.id, undefined, 5_000);
    const bigRec = store.get(bigBash.id)!.history?.[0];
    expect(bigRec?.tail).toBeDefined();
    expect(Buffer.byteLength(bigRec!.tail!, 'utf8')).toBeLessThanOrEqual(2048);
    expect(bigRec!.tail!).toMatch(/TAIL_END$/);
    expect(bigRec!.tail!).not.toContain('\uFFFD');
    const bigLog = fs.readFileSync(path.join(runsDir, bigBash.id, `${bigRec!.log}.log`), 'utf8');
    expect(bigLog.startsWith('前')).toBe(true);
    expect(bigLog.endsWith('TAIL_END')).toBe(true);

    // 3) Agent run does not record log or tail.
    const agentTask = await service.addFromPanel(
      { cron: '0 8 * * *', prompt: 'hello', agent: 'cc', session: 'new' },
      { platform: 'web', address: { channel: 'main' } }
    );
    await service.runTask(agentTask.id, undefined, 5_000);
    const agentRec = store.get(agentTask.id)!.history?.[0];
    expect(agentRec?.status).toBe('ok');
    expect(agentRec?.log).toBeUndefined();
    expect(agentRec?.tail).toBeUndefined();
  });

  it('readLog returns full log, truncates oversized logs, and explains missing/rotated/agent/skipped runs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-sched-log-'));
    const store = new ScheduleStore(path.join(dir, 'schedules.json'));
    const runsDir = path.join(dir, 'runs');
    const webPlatform = {
      id: 'web',
      type: 'webui' as const,
      capabilities: { thread: true, createThread: true },
      topics: { hasThread: () => true },
      sendMessage: async (address: { channel: string; thread?: string }) => ({ address, messageId: 'm1' }),
      sendFile: async (address: { channel: string; thread?: string }) => ({ address, messageId: 'f1' }),
    };
    const registry = {
      conversationAt: () => ({ key: 'web#main#t0', agent: 'cc' }),
      boundAgentOf: () => 'cc',
      laneFor: () => undefined,
      platformFor: () => 'web',
      workdirOf: () => dir,
      openScheduledConversation: async () => ({ key: 'web#main#sched-1', address: { channel: 'main', thread: 'sched-1' }, ephemeral: false }),
      releaseScheduled: () => {},
      scheduledModel: async (_agent: string, model: string) => ({ ok: true, value: model }),
      applyScheduledModel: async () => undefined,
      runScheduledPrompt: async () => 'ok' as const,
    };
    const config = parseConfig({
      platforms: { web: { type: 'webui', token: 'w' } },
      agents: [{ id: 'cc', harness: 'claude' }],
      routing: { default: 'cc' },
    });
    let now = NOW;
    const service = new ScheduleService(
      config,
      new Map([['web', webPlatform as never]]),
      registry as never,
      { now: () => now, schedule: () => () => {} },
      store,
      runsDir
    );

    const bashTask = await service.addFromPanel(
      { cron: '*/10 * * * *', bash: 'echo "run-one-line"', notify: 'never' },
      { platform: 'web', address: { channel: 'main' } }
    );
    await service.runTask(bashTask.id, undefined, 5_000);
    now += 60_000;
    await service.runTask(bashTask.id, undefined, 5_000);

    // Default run=1 returns latest full log; run=2 returns older run.
    const latest = service.readLog(bashTask.id);
    expect(latest.run).toBe(1);
    expect(latest.total).toBe(2);
    expect(latest.content).toContain('run-one-line');
    expect(latest.truncated).toBeUndefined();

    const second = service.readLog(bashTask.id, 2);
    expect(second.run).toBe(2);
    expect(second.content).toContain('run-one-line');

    // Oversized log (>64KB) returns the tail with truncated=true and a note.
    const hugeLogPath = path.join(runsDir, bashTask.id, `${latest.log!}.log`);
    fs.writeFileSync(hugeLogPath, `${'A'.repeat(70_000)}END_MARKER`);
    const huge = service.readLog(bashTask.id, 1);
    expect(huge.truncated).toBe(true);
    expect(huge.content).toMatch(/END_MARKER$/);
    expect(huge.note).toMatch(/truncated/i);

    // Rotated (deleted) log file explains why and falls back to saved tail.
    fs.rmSync(hugeLogPath);
    const rotated = service.readLog(bashTask.id, 1);
    expect(rotated.note).toMatch(/rotated out/i);
    expect(rotated.content).toBe('run-one-line');

    // Missed/skipped run explains why no log exists.
    const current = store.get(bashTask.id)!;
    store.put({
      ...current,
      history: [{ at: now + 60_000, status: 'missed', error: 'the gateway was not running at the time' }, ...(current.history ?? [])],
    });
    const missed = service.readLog(bashTask.id, 1);
    expect(missed.content).toBeUndefined();
    expect(missed.note).toMatch(/missed/);

    // Agent task explains why no bash log exists.
    const agentTask = await service.addFromPanel(
      { cron: '0 8 * * *', prompt: 'hi', agent: 'cc', session: 'new' },
      { platform: 'web', address: { channel: 'main' } }
    );
    await service.runTask(agentTask.id, undefined, 5_000);
    const agentLog = service.readLog(agentTask.id);
    expect(agentLog.content).toBeUndefined();
    expect(agentLog.note).toMatch(/agent task/i);

    // Out-of-range --run throws.
    expect(() => service.readLog(bashTask.id, 99)).toThrow(/between 1 and/);

    // Direct readRunLogFile security checks:
    // 1) Recorded log with file on disk succeeds.
    const validStamp = second.log!;
    expect(service.readRunLogFile(bashTask.id, validStamp)).toMatchObject({ ok: true });

    // 2) Path traversal / invalid stamp is rejected.
    expect(service.readRunLogFile(bashTask.id, '../etc/passwd')).toMatchObject({ ok: false, reason: 'invalid' });

    // 3) Unrecorded stamp is refused even when a matching file exists on disk.
    const strayStamp = '2026-11-01T00-00-00-000Z';
    fs.writeFileSync(path.join(runsDir, bashTask.id, `${strayStamp}.log`), 'unrecorded secret\n');
    expect(service.readRunLogFile(bashTask.id, strayStamp)).toMatchObject({ ok: false, reason: 'not-found' });

    // 4) Rotated (deleted) recorded stamp reports reason='rotated'.
    expect(service.readRunLogFile(bashTask.id, latest.log!)).toMatchObject({ ok: false, reason: 'rotated' });

    // 5) Symlink pointing outside <runsDir>/<id>/ is refused.
    const outside = path.join(dir, 'outside.txt');
    fs.writeFileSync(outside, 'outside secret\n');
    const targetLog = path.join(runsDir, bashTask.id, `${validStamp}.log`);
    fs.rmSync(targetLog);
    fs.symlinkSync(outside, targetLog);
    expect(service.readRunLogFile(bashTask.id, validStamp)).toMatchObject({ ok: false, reason: 'invalid' });
  });
});

describe('ScheduleService: a run the model refused', () => {
  it('records the run as refused, says it can run again, and tells the chat', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-sched-refused-'));
    dirs.push(dir);
    const store = new ScheduleStore(path.join(dir, 'schedules.json'));
    const posted: string[] = [];
    const platform = {
      capabilities: { thread: true, createThread: true },
      topics: { hasThread: () => true },
      sendMessage: async (address: { channel: string; thread?: string }, text: string) => {
        posted.push(text);
        return { address, messageId: 'm1' };
      },
    };
    const registry = {
      conversationAt: () => ({ key: 'web#main#t0', agent: 'cc' }),
      boundAgentOf: () => 'cc',
      laneFor: () => undefined,
      platformFor: () => 'web',
      workdirOf: () => dir,
      openScheduledConversation: async () => ({ key: 'web#main#sched-1', address: { channel: 'main', thread: 'sched-1' }, ephemeral: false }),
      releaseScheduled: () => {},
      scheduledModel: async (_agent: string, model: string) => ({ ok: true, value: model }),
      applyScheduledModel: async () => undefined,
      runScheduledPrompt: async () => 'refused' as const,
    };
    const config = parseConfig({
      platforms: { web: { type: 'webui', token: 'w' } },
      agents: [{ id: 'cc', harness: 'claude' }],
      routing: { default: 'cc' },
    });
    const service = new ScheduleService(
      config,
      new Map([['web', platform as never]]),
      registry as never,
      { now: () => NOW, schedule: () => () => {} },
      store,
      path.join(dir, 'runs')
    );
    const task = await service.addFromPanel(
      { cron: '0 8 * * *', prompt: 'summarise the night', agent: 'cc', session: 'new' },
      { platform: 'web', address: { channel: 'main' } }
    );

    await service.runTask(task.id, undefined, 5_000);

    const saved = store.get(task.id)!;
    expect(saved.lastRun?.status).toBe('refused');
    expect(saved.history?.[0]).toMatchObject({ status: 'refused', conversation: 'web#main#sched-1' });
    expect(saved.history?.[0]?.error).toMatch(/refused this request.*run it again/);
    expect(posted.some((m) => m.includes('was refused by the model'))).toBe(true);
  });
});

describe('ScheduleService.fail', () => {
  it('reports on the scheduled turn running in the conversation, and not on one still waiting behind a person', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-sched-fail-'));
    dirs.push(dir);
    const store = new ScheduleStore(path.join(dir, 'schedules.json'));
    const platform = {
      capabilities: { thread: true },
      sendMessage: async (address: { channel: string; thread?: string }) => ({ address, messageId: 'm1' }),
    };
    let scheduledRunning = false;
    let end!: (o: 'ok') => void;
    const registry = {
      conversationAt: () => ({ key: 'web#main#t1', agent: 'cc' }),
      boundAgentOf: () => 'cc',
      laneFor: () => undefined,
      platformFor: () => 'web',
      workdirOf: () => dir,
      scheduledTurnRunning: () => scheduledRunning,
      runScheduledPrompt: () => new Promise<'ok'>((res) => (end = res)),
    };
    const config = parseConfig({
      platforms: { web: { type: 'webui', token: 'w' } },
      agents: [{ id: 'cc', harness: 'claude' }],
      routing: { default: 'cc' },
    });
    const service = new ScheduleService(
      config,
      new Map([['web', platform as never]]),
      registry as never,
      { now: () => NOW, schedule: () => () => {} },
      store,
      path.join(dir, 'runs')
    );
    const built = buildTask(
      { name: 'watch', cron: '*/30 * * * *', prompt: 'watch the market' },
      {
        now: NOW,
        id: 'f4a1ed',
        defaultTz: 'UTC',
        agents: ['cc'],
        from: { key: 'web#main#t1', platform: 'web', agent: 'cc' },
        target: { platform: 'web', address: { channel: 'main', thread: 't1' } },
        targetConversation: { key: 'web#main#t1', agent: 'cc' },
        canOpenTopic: true,
      }
    );
    if (!built.ok) throw new Error(built.error);
    store.put(built.task);

    expect(() => service.fail('web#main#t1', 'x')).toThrow(/^no scheduled run is going on in this conversation/);
    const done = service.runTask(built.task.id, undefined, 5_000);
    await new Promise((r) => setImmediate(r));
    // Queued behind a person's turn: that turn is not the run.
    expect(() => service.fail('web#main#t1', 'x')).toThrow(new RegExp(`^the turn running here is not a scheduled run — #${built.task.id}'s run is waiting behind it`));
    scheduledRunning = true;
    expect(service.fail('web#main#t1', '  the data feed is down ')).toEqual({ task: built.task.id, name: built.task.name, recorded: 'failed', reason: 'the data feed is down' });
    end('ok');
    const result = await done;
    expect(result.run).toMatchObject({ status: 'failed', error: 'reported by the agent: the data feed is down' });
    // The run is over: nothing is left to report on.
    expect(() => service.fail('web#main#t1', 'x')).toThrow(/^no scheduled run is going on/);
  });
});

describe('ScheduleService: what a prompt run leaves to read', () => {
  it('keeps the end of the reply: run --wait shows its last lines, log shows it with the conversation', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-sched-reply-'));
    dirs.push(dir);
    const store = new ScheduleStore(path.join(dir, 'schedules.json'));
    const platform = {
      capabilities: { thread: true, createThread: true },
      topics: { hasThread: () => true },
      sendMessage: async (address: { channel: string; thread?: string }) => ({ address, messageId: 'm1' }),
    };
    const reply = ['Checked 12 symbols.', ...Array.from({ length: 12 }, (_, i) => `line ${i + 1}`), 'No trade today.'].join('\n');
    const registry = {
      conversationAt: () => ({ key: 'web#main#t0', agent: 'cc' }),
      boundAgentOf: () => 'cc',
      laneFor: () => undefined,
      platformFor: () => 'web',
      workdirOf: () => dir,
      openScheduledConversation: async () => ({ key: 'web#main#sched-1', address: { channel: 'main', thread: 'sched-1' }, ephemeral: false }),
      releaseScheduled: () => {},
      scheduledModel: async (_agent: string, model: string) => ({ ok: true, value: model }),
      applyScheduledModel: async () => undefined,
      runScheduledPrompt: async () => 'ok' as const,
    };
    const config = parseConfig({
      platforms: { web: { type: 'webui', token: 'w' } },
      agents: [{ id: 'cc', harness: 'claude' }],
      routing: { default: 'cc' },
    });
    const service = new ScheduleService(
      config,
      new Map([['web', platform as never]]),
      registry as never,
      { now: () => NOW, schedule: () => () => {} },
      store,
      path.join(dir, 'runs'),
      () => false,
      (key) => (key === 'web#main#sched-1' ? reply : undefined)
    );
    const task = await service.addFromPanel(
      { cron: '0 8 * * *', prompt: 'watch the market', agent: 'cc', session: 'new' },
      { platform: 'web', address: { channel: 'main' } }
    );

    const waited = await service.runTask(task.id, undefined, 5_000);
    expect(waited.run).toMatchObject({ status: 'ok', conversation: 'web#main#sched-1' });
    expect(waited.reply).toBe(['line 6', 'line 7', 'line 8', 'line 9', 'line 10', 'line 11', 'line 12', 'No trade today.'].join('\n'));

    const log = service.readLog(task.id);
    expect(log.content).toBe(reply);
    expect(log.note).toMatch(/is a prompt task, which keeps no log file: below is the end of this run's reply; the whole run is conversation web#main#sched-1/);
  });
});

/**
 * Where the card goes is the same for every platform; what goes is not. A platform that draws the
 * card (`scheduleCard`, the web UI) gets its data in one message, however long the prompt; a chat
 * app gets the text, cut to its own limit.
 */
describe('ScheduleService.card: data for a platform that draws it, text for the rest', () => {
  it('sends the card whole to the page and in parts to a chat app', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-schedule-card-'));
    dirs.push(dir);
    const prompt = Array.from({ length: 40 }, (_, i) => `step ${i + 1}: do the thing carefully`).join('\n');
    const built = buildTask(
      { cron: '0 8 * * *', prompt, session: 'new', name: 'long one' },
      {
        now: NOW,
        id: 'c4rd00',
        defaultTz: 'Asia/Shanghai',
        agents: ['cc'],
        from: { key: 'web#main#t0', platform: 'web', agent: 'cc' },
        target: { platform: 'tg', address: { channel: '42' } },
        canOpenTopic: false,
      }
    );
    if (!built.ok) throw new Error(built.error);
    const sent: Array<{ platform: string; text: string; opts?: { schedule?: unknown } }> = [];
    const platform = (id: string, draws: boolean) => ({
      capabilities: { maxMessageLength: 300, thread: draws, standaloneThread: draws, ...(draws ? { scheduleCard: true } : {}) },
      measureRendered: (t: string) => t.length,
      sendMessage: async (address: unknown, text: string, opts?: { schedule?: unknown }) => {
        sent.push({ platform: id, text, ...(opts ? { opts } : {}) });
        return { address, messageId: 'm' };
      },
    });
    const service = new ScheduleService(
      parseConfig({
        platforms: { web: { type: 'webui', token: 'w' }, tg: { type: 'telegram', token: 't' } },
        agents: [{ id: 'cc', harness: 'claude' }],
        routing: { default: 'cc' },
      }),
      new Map([
        ['web', platform('web', true)],
        ['tg', platform('tg', false)],
      ]) as unknown as ConstructorParameters<typeof ScheduleService>[1],
      { laneFor: () => ({ platformId: 'web', address: { channel: 'main', thread: 't0' } }) } as unknown as ConstructorParameters<typeof ScheduleService>[2],
      { now: () => NOW, schedule: () => () => {} },
      new ScheduleStore(path.join(dir, 'schedules.json')),
      path.join(dir, 'runs')
    );

    service.card('web#main#t0', built.task, 'registered');
    await new Promise((r) => setImmediate(r));

    const web = sent.filter((s) => s.platform === 'web');
    const tg = sent.filter((s) => s.platform === 'tg');
    expect(web).toHaveLength(1);
    expect(web[0]?.opts?.schedule).toMatchObject({ verb: 'registered', id: 'c4rd00', body: { text: prompt, code: false } });
    // The page's copy still carries the text: it is what a reader of the topic is handed back.
    expect(web[0]?.text).toContain('> step 40: do the thing carefully');
    expect(tg.length).toBeGreaterThan(1);
    expect(tg.every((s) => s.opts === undefined && s.text.length <= 300)).toBe(true);
    expect(tg.map((s) => s.text).join('\n')).toContain('> step 40: do the thing carefully');
  });
});

describe('ScheduleService.op resume on paused one-time tasks', () => {
  function resumeFixture(opts: {
    locale?: 'en' | 'zh-CN';
    input?: Parameters<typeof buildTask>[0];
  } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-schedule-resume-'));
    dirs.push(dir);
    const file = path.join(dir, 'schedules.json');
    const store = new ScheduleStore(file);
    let now = NOW;
    let pendingTimer: (() => void) | null = null;
    const clock = {
      now: () => now,
      schedule: (fn: () => void) => {
        pendingTimer = fn;
        return () => {
          if (pendingTimer === fn) pendingTimer = null;
        };
      },
      advance(ms: number) {
        now += ms;
      },
      tick() {
        const fn = pendingTimer;
        pendingTimer = null;
        fn?.();
      },
    };
    const built = buildTask(
      opts.input ?? { name: 'One-shot check', at: '+5m', bash: 'true', notify: 'never' },
      {
        now,
        id: '0ce001',
        defaultTz: 'Asia/Shanghai',
        agents: ['cc'],
        from: { key: 'web#main#t1', platform: 'web', agent: 'cc' },
        target: { platform: 'web', address: { channel: 'main', thread: 't1' } },
        targetConversation: { key: 'web#main#t1', agent: 'cc' },
        canOpenTopic: true,
      }
    );
    if (!built.ok) throw new Error(built.error);
    store.put(built.task);
    const posted: Array<{ address: unknown; text: string }> = [];
    const platform = {
      capabilities: { maxMessageLength: 0, thread: true, standaloneThread: true },
      measureRendered: (t: string) => t.length,
      topics: { hasThread: () => true },
      sendMessage: async (address: unknown, text: string) => {
        posted.push({ address, text });
        return { address, messageId: 'm' };
      },
    };
    const registry = {
      conversationAt: () => ({ key: 'web#main#t1', agent: 'cc' }),
      boundAgentOf: () => 'cc',
      laneFor: () => ({ platformId: 'web', address: { channel: 'main', thread: 't1' } }),
      platformFor: () => 'web',
      workdirOf: () => dir,
    };
    const config = parseConfig({
      ...(opts.locale ? { locale: opts.locale } : {}),
      platforms: { web: { type: 'webui', token: 'w' } },
      agents: [{ id: 'cc', harness: 'claude' }],
      routing: { default: 'cc' },
    });
    const service = new ScheduleService(
      config,
      new Map([['web', platform as never]]),
      registry as never,
      clock,
      store,
      path.join(dir, 'runs')
    );
    service.scheduler.start();
    return { service, store, file, clock, posted, task: built.task };
  }

  it('refuses resuming a paused one-time task after its scheduled time has passed (en)', async () => {
    const { service, file, clock, posted, task } = resumeFixture({ locale: 'en' });
    service.op(task.id, 'pause', 'web#main#t1');
    await new Promise((r) => setImmediate(r));
    posted.length = 0;

    clock.advance(6 * 60_000);
    expect(() => service.op(task.id, 'resume', 'web#main#t1')).toThrow(/scheduled time has already passed.*future time/i);
    await new Promise((r) => setImmediate(r));

    expect(posted).toEqual([]);
    const reloaded = new ScheduleStore(file).get(task.id)!;
    expect(reloaded.state).toBe('paused');
    expect(editLockOf(reloaded)).toBeUndefined();
    expect(reloaded.when).toEqual(task.when);
    expect(reloaded.runs).toBe(0);
    expect(reloaded.history).toBeUndefined();
    service.scheduler.stop();
  });

  it('refuses resuming at the exact boundary moment (at === now) in zh-CN', async () => {
    const { service, file, clock, posted, task } = resumeFixture({ locale: 'zh-CN' });
    service.op(task.id, 'pause', undefined, false);
    posted.length = 0;

    clock.advance(5 * 60_000);
    expect(() => service.op(task.id, 'resume', undefined, false)).toThrow(/原定执行时间已过.*未来时间/);
    await new Promise((r) => setImmediate(r));

    expect(posted).toEqual([]);
    const reloaded = new ScheduleStore(file).get(task.id)!;
    expect(reloaded.state).toBe('paused');
    expect(editLockOf(reloaded)).toBeUndefined();
    expect(reloaded.when).toEqual(task.when);
    expect(reloaded.runs).toBe(0);
    expect(reloaded.history).toBeUndefined();
    service.scheduler.stop();
  });

  it('runs once at the new time after editing a missed paused one-time task to the future and resuming', async () => {
    const { service, store, clock, task } = resumeFixture({ locale: 'en' });
    service.op(task.id, 'pause', undefined, false);
    clock.advance(6 * 60_000);
    expect(() => service.op(task.id, 'resume', undefined, false)).toThrow(/future time/i);

    const edited = await service.editFromPanel(task.id, { at: '+10m' });
    expect(edited.state).toBe('paused');
    expect('at' in edited.when && edited.when.at).toBe(clock.now() + 10 * 60_000);

    const resumed = service.op(task.id, 'resume', undefined, false);
    expect(resumed.state).toBe('active');
    expect(store.get(task.id)!.state).toBe('active');
    expect(store.get(task.id)!.runs).toBe(0);

    clock.advance(10 * 60_000);
    clock.tick();
    await vi.waitFor(() => {
      expect(store.get(task.id)?.state).toBe('done');
    });
    expect(store.get(task.id)!.runs).toBe(1);
    service.scheduler.stop();
  });

  it('still resumes a paused one-time task whose scheduled time is in the future', () => {
    const { service, store, clock, task } = resumeFixture({ locale: 'en' });
    service.op(task.id, 'pause', undefined, false);
    clock.advance(2 * 60_000);

    const resumed = service.op(task.id, 'resume', undefined, false);
    expect(resumed.state).toBe('active');
    expect(store.get(task.id)!.state).toBe('active');
    expect(store.get(task.id)!.runs).toBe(0);
    service.scheduler.stop();
  });

  it('still resumes a paused recurring task and skips runs missed while paused', () => {
    const { service, store, clock, task } = resumeFixture({
      locale: 'en',
      input: { name: 'Recurring check', cron: '*/5 * * * *', bash: 'true', notify: 'never' },
    });
    service.op(task.id, 'pause', undefined, false);
    clock.advance(12 * 60_000);

    const resumed = service.op(task.id, 'resume', undefined, false);
    expect(resumed.state).toBe('active');
    expect(store.get(task.id)!.state).toBe('active');
    expect(store.get(task.id)!.lastPlannedAt).toBe(clock.now());
    expect(store.get(task.id)!.runs).toBe(0);
    service.scheduler.stop();
  });

  it('keeps existing rules for done and expired fixed-session tasks', () => {
    const doneFix = resumeFixture({ locale: 'en' });
    doneFix.store.put({ ...doneFix.task, state: 'done', runs: 1 });
    expect(() => doneFix.service.op(doneFix.task.id, 'resume', undefined, false)).toThrow(/already had its run/);
    doneFix.service.scheduler.stop();

    // Fixed-session one-time task whose 24h window closed while paused still expires on resume.
    const expiredFix = resumeFixture({
      locale: 'en',
      input: { name: 'Fixed once', at: '+5m', prompt: 'check in', session: 'fixed' },
    });
    expiredFix.service.op(expiredFix.task.id, 'pause', undefined, false);
    expiredFix.clock.advance(25 * 3_600_000);
    expect(expiredFix.service.op(expiredFix.task.id, 'resume', undefined, false).state).toBe('expired');
    expect(() => expiredFix.service.op(expiredFix.task.id, 'resume', undefined, false)).toThrow(/has expired/);
    expiredFix.service.scheduler.stop();

    // Fixed-session one-time task still inside its 24h window is still editable, so past-time resume is refused.
    const insideWindowFix = resumeFixture({
      locale: 'en',
      input: { name: 'Fixed once editable', at: '+5m', prompt: 'check in', session: 'fixed' },
    });
    insideWindowFix.service.op(insideWindowFix.task.id, 'pause', undefined, false);
    insideWindowFix.clock.advance(6 * 60_000);
    expect(() => insideWindowFix.service.op(insideWindowFix.task.id, 'resume', undefined, false)).toThrow(/future time/i);
    expect(insideWindowFix.store.get(insideWindowFix.task.id)!.state).toBe('paused');
    insideWindowFix.service.scheduler.stop();
  });
});
