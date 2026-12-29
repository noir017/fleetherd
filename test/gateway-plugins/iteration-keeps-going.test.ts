/**
 * An iteration goes on by itself: what follows a tool call is not bound to that call, and nothing hangs on a wake-up
 * that came at a bad moment. Real daemon, real plugin binary, scripted agents, the clicks of the web page.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  assertBuiltIterationPlugin,
  startIterationHarness,
  type IterationTestHarness,
  type ScriptedAction,
  type ScriptedRule,
} from './iteration-test-helpers.js';
import { waitFor } from './plugin-test-helpers.js';

const harnesses = new Set<IterationTestHarness>();

beforeAll(() => {
  assertBuiltIterationPlugin();
});

afterEach(async () => {
  for (const h of [...harnesses]) {
    harnesses.delete(h);
    await h.stop();
  }
});

interface Rig {
  readonly h: IterationTestHarness;
  readonly git: (...args: string[]) => string;
  readonly gate: (name: string) => string;
  readonly view: <T = Record<string, unknown>>(method: string, params?: unknown) => Promise<T>;
  readonly begin: (checklist: string, extra?: Record<string, unknown>) => Promise<string>;
  readonly rows: (sql: string) => Record<string, unknown>[];
  readonly statuses: (iterationId: string) => string;
  readonly until: (iterationId: string, want: string, timeoutMs?: number) => Promise<void>;
  readonly diagnose: () => string;
}

const done = (task: string): ScriptedAction => ({
  type: 'submit_result',
  summary: `did ${task}`,
  writeFiles: { [`${task}.txt`]: `${task}\n` },
  gitCommitMessage: task,
});
const work = (task: string, action: ScriptedAction = done(task)): ScriptedRule => ({
  agentId: 'worker-a',
  promptIncludes: `Task: ${task}`,
  action,
});
const held = (task: string, file: string): ScriptedRule =>
  work(task, { type: 'slow', waitForFile: file, touchFile: `${file}.${task}`, then: done(task) });

async function rig(): Promise<Rig> {
  const h = await startIterationHarness({ agents: ['worker-a', 'reviewer-b'] });
  harnesses.add(h);
  const git = (...args: string[]): string =>
    execFileSync('git', args, { cwd: h.workDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('checkout', '-q', '-B', 'main');
  git('config', 'user.email', 'owner@example.test');
  git('config', 'user.name', 'Owner');

  const views = h.daemon().gatewayPlugins().views();
  const sessionKey = 'owner-web-session';
  const opened = await views.open({ plugin: 'iteration', view: 'iterations', sessionKey });
  if (!opened.ok) throw new Error(opened.error);
  const view: Rig['view'] = async (method, params) => {
    const res = await views.call({ instance: opened.instance, sessionKey, method, params });
    if (!res.ok) throw new Error(`${method}: ${res.error}`);
    return res.result as never;
  };
  const rows: Rig['rows'] = (sql) => {
    const db = new DatabaseSync(h.iterationDbPath, { readOnly: true });
    try {
      return db.prepare(sql).all() as Record<string, unknown>[];
    } finally {
      db.close();
    }
  };
  const statuses: Rig['statuses'] = (id) =>
    rows(`SELECT id, status FROM tasks WHERE iteration_id = '${id}' ORDER BY id`)
      .map((t) => `${String(t.id)}=${String(t.status)}`)
      .join(' ');
  const diagnose = (): string =>
    JSON.stringify({
      tasks: rows('SELECT id, status, wait_reason FROM tasks ORDER BY id'),
      landing: rows('SELECT task_id, state, failure_reason, failure_output FROM landing_runs'),
      refused: h.readTrace().filter((e) => JSON.stringify(e.callResult ?? '').includes('"isError":true')).map((e) => e.callResult),
      events: rows('SELECT kind, task_id, substr(payload_json, 1, 200) AS p FROM events ORDER BY seq DESC LIMIT 8'),
    });
  return {
    h,
    git,
    diagnose,
    gate: (name) => path.join(h.rootDir, name),
    view,
    rows,
    statuses,
    async begin(checklistText, extra = {}) {
      const started = await view<{ iterationId: string }>('ui.create.start', {
        template: 'checklist',
        title: 'keeps going',
        direction: 'do the list',
        host: 'local',
        directory: h.workDir,
        workspaceMode: 'worktree',
        targetBranch: 'main',
        checklistText,
        roles: { worker: [{ agentId: 'worker-a' }], reviewer: [], manager: [] },
        maxConcurrency: 2,
        verificationMode: 'none',
        acceptanceMode: 'auto',
        planReviewMode: 'first_review',
        commands: { prepare: [], check: [], post: [] },
        ...extra,
      });
      return started.iterationId;
    },
    async until(id, want, timeoutMs = 30_000) {
      await waitFor(() => statuses(id) === want, {
        timeoutMs,
        label: `tasks to be ${want}`,
        diagnose,
      });
    },
  };
}

const reviewed = {
  roles: { worker: [{ agentId: 'worker-a' }], reviewer: [{ agentId: 'reviewer-b' }], manager: [] },
  verificationMode: 'all',
};
const approves: ScriptedRule = {
  agentId: 'reviewer-b',
  action: { type: 'submit_verification', verdict: 'pass', summary: 'looks right', evidence: [{ kind: 'command', command: 'git show', exitCode: 0, summary: 'as asked' }] },
};

describe('An iteration goes on by itself', () => {
  it('lands work whose checkout takes longer than a tool call may', async () => {
    const r = await rig();
    r.git('config', 'filter.big.smudge', 'sleep 6; cat');
    r.git('config', 'filter.big.clean', 'cat');
    fs.writeFileSync(path.join(r.h.workDir, '.gitattributes'), '*.bin filter=big\n');
    fs.writeFileSync(path.join(r.h.workDir, 'a.bin'), 'x');
    r.git('add', '-A');
    r.git('commit', '-qm', 'big');
    r.h.setScenario({ rules: [work('T1'), approves] });

    const id = await r.begin('T1: one', reviewed);
    await r.until(id, 'T1=accepted', 60_000);
    expect(r.git('show', 'main:T1.txt')).toBe('T1');
    expect(r.rows('SELECT state FROM landing_runs')).toEqual([{ state: 'landed' }]);
    // The tool calls were answered at once, not cut off after five seconds.
    const calls = r.h.readTrace().filter((e) => e.event === 'submit_result_done' || e.event === 'submit_verification_done');
    expect(calls.map((e) => e.isError)).toEqual([false, false]);
  }, 90_000);

  it('does after one resume what became due while it was paused', async () => {
    const r = await rig();
    r.h.setScenario({ rules: [held('T1', r.gate('go')), work('T2'), approves] });
    const id = await r.begin('T1: one\nT2: two -> T1', reviewed);
    await waitFor(() => fs.existsSync(`${r.gate('go')}.T1`), { timeoutMs: 20_000, label: 'T1 at work' });
    await r.view('ui.iteration.lifecycle.pause-scheduling', { iterationId: id, reason: 'lunch' });
    fs.writeFileSync(r.gate('go'), '');
    await waitFor(() => r.rows("SELECT 1 FROM attempt_receipts WHERE task_id = 'T1'").length === 1, {
      timeoutMs: 20_000,
      label: 'T1 handed in while paused',
    });
    // Whatever its end calls for has been called for, in vain, by now.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(r.statuses(id)).toBe('T1=verifying T2=queued');
    await r.view('ui.iteration.lifecycle.resume', { iterationId: id });
    await r.until(id, 'T1=accepted T2=accepted');
  }, 90_000);

  it('gives a free place to what has just become possible while a long task goes on', async () => {
    const r = await rig();
    r.h.setScenario({ rules: [held('T1', r.gate('go')), work('T2'), work('T3')] });
    const id = await r.begin('T1: long\nT2: short\nT3: after the short one -> T2');
    await r.until(id, 'T1=running T2=accepted T3=accepted');
    fs.writeFileSync(r.gate('go'), '');
    await r.until(id, 'T1=accepted T2=accepted T3=accepted');
  }, 90_000);

  it('lets only one at a time write in a shared directory, and the next one in after it', async () => {
    const r = await rig();
    r.h.setScenario({ rules: [held('T1', r.gate('go')), held('T2', r.gate('go')), held('T3', r.gate('go'))] });
    const id = await r.begin('T1: one\nT2: two\nT3: three', { workspaceMode: 'shared' });
    const begun = (): number => ['T1', 'T2', 'T3'].filter((t) => fs.existsSync(`${r.gate('go')}.${t}`)).length;
    await waitFor(() => begun() === 1, { timeoutMs: 20_000, label: 'the first at work' });
    // Long enough for a look over the iteration to come by, which must not let a second one in either.
    await new Promise((resolve) => setTimeout(resolve, 17_000));
    expect(begun()).toBe(1);
    fs.writeFileSync(r.gate('go'), '');
    await r.until(id, 'T1=accepted T2=accepted T3=accepted');
  }, 90_000);

  it('lands once what was landing when the plugin was killed', async () => {
    const r = await rig();
    r.h.setScenario({ rules: [work('T1'), work('T2')] });
    const id = await r.begin('T1: one\nT2: two -> T1', {
      commands: { prepare: [], check: ['sleep 3'], post: [] },
    });
    await waitFor(() => r.rows("SELECT 1 FROM landing_runs WHERE state = 'checking'").length === 1, {
      timeoutMs: 20_000,
      label: 'the check of T1 running',
      diagnose: r.diagnose,
    });
    await r.h.restartPlugin();
    await r.until(id, 'T1=accepted T2=accepted', 45_000);
    const merges = r.git('log', '--merges', '--format=%s', 'main').split('\n');
    expect(merges.filter((m) => m.includes('T1'))).toHaveLength(1);
    expect(merges.filter((m) => m.includes('T2'))).toHaveLength(1);
  }, 90_000);
});
