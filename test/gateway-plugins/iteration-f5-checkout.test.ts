/**
 * Iteration Checked-Out Target Branch Landing Integration Tests (F5).
 *
 * Uses a real fleetherd Daemon, real compiled `plugins/iteration/bin/iteration`,
 * and real git repositories to verify all 8 checkout-landing scenarios:
 *  1. Clean repo on `main` -> fast-forward advances branch, index & worktree together
 *  2. Unrelated modified file -> preserved byte-for-byte, no staged deletions
 *  3. Unrelated staged file -> preserved byte-for-byte in both index and worktree
 *  4. Overlapping untracked same-name file -> untouched, falls back to `iteration/<slug>`, surfaces in 「等我定」
 *  5. Overlapping modified same file -> untouched, next task continues on fallback branch, human click merges back
 *  6. In-progress `git rebase` -> untouched, falls back to `iteration/<slug>`, merges back once rebase ends
 *  7. Three consecutive task landings -> `git status --porcelain` is completely clean
 *  8. SIGKILL gateway mid-landing -> restarts, reconciles cleanly, no duplicate merge, human file intact byte-for-byte
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  startCrashHarness,
  type CrashTestHarness,
} from './iteration-crash-helpers.js';
import {
  assertBuiltIterationPlugin,
  startIterationHarness,
  type IterationTestHarness,
} from './iteration-test-helpers.js';
import { waitFor } from './plugin-test-helpers.js';

const activeHarnesses = new Set<IterationTestHarness>();
const activeCrashHarnesses = new Set<CrashTestHarness>();

beforeAll(() => {
  assertBuiltIterationPlugin();
});

afterEach(async () => {
  for (const h of [...activeHarnesses]) {
    activeHarnesses.delete(h);
    await h.stop();
  }
  for (const ch of [...activeCrashHarnesses]) {
    activeCrashHarnesses.delete(ch);
    await ch.stop();
  }
});

async function bootHarness(): Promise<IterationTestHarness> {
  const h = await startIterationHarness();
  activeHarnesses.add(h);
  return h;
}

async function bootCrashHarness(): Promise<CrashTestHarness> {
  const ch = await startCrashHarness();
  activeCrashHarnesses.add(ch);
  return ch;
}

function makeGit(cwd: string) {
  return (...args: string[]): string =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Repo Owner',
        GIT_AUTHOR_EMAIL: 'owner@example.com',
        GIT_COMMITTER_NAME: 'Repo Owner',
        GIT_COMMITTER_EMAIL: 'owner@example.com',
      },
    }).trim();
}

function initMainRepo(repoDir: string): ReturnType<typeof makeGit> {
  fs.mkdirSync(repoDir, { recursive: true });
  const git = makeGit(repoDir);
  git('init', '-b', 'main');
  git('config', 'user.email', 'owner@example.com');
  git('config', 'user.name', 'Repo Owner');
  fs.writeFileSync(path.join(repoDir, 'shared.txt'), 'base-shared-line\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'notes.txt'), 'base-notes-line\n', 'utf8');
  git('add', 'shared.txt', 'notes.txt');
  git('commit', '-m', 'init');
  return git;
}

async function openIterationsView(h: IterationTestHarness, sessionKey = 'web:f5-human') {
  const views = h.daemon().gatewayPlugins().views();
  const opened = await views.open({
    plugin: 'iteration',
    view: 'iterations',
    sessionKey,
  });
  if (!opened.ok) {
    throw new Error(`failed to open iterations view (${opened.code}): ${opened.error}`);
  }
  const callView = async <T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>
  ): Promise<T> => {
    const res = await views.call({
      instance: opened.instance,
      sessionKey,
      method,
      params,
    });
    if (!res.ok) {
      throw new Error(`view call ${method} failed (${res.code}): ${res.error}`);
    }
    return res.result as T;
  };
  return { callView };
}

interface LandingRunView {
  readonly landed: boolean;
  readonly run: {
    readonly state: string;
    readonly landedCommit?: string;
    readonly targetRef: string;
  };
  readonly fallbackBranch?: string;
  readonly reason?: string;
  readonly detail?: string;
}

interface DecisionsListView {
  readonly totalCount: number;
  readonly countsByKind: Record<string, number>;
  readonly items: readonly {
    readonly id: string;
    readonly kind: string;
    readonly iterationId: string;
    readonly fallbackBranch?: string;
    readonly blockingDir?: string;
    readonly blockingReason?: string;
    readonly detail?: string;
    readonly reasons?: readonly string[];
  }[];
}

async function setupLandingIteration(
  h: IterationTestHarness,
  opts: {
    readonly iterationId: string;
    readonly title: string;
    readonly repoDir: string;
    readonly fallbackBranch: string;
    readonly tasks: readonly { readonly id: string; readonly title: string }[];
  }
): Promise<{ readonly grantId: string }> {
  h.seedIterationAndTasks({
    iterationId: opts.iterationId,
    title: opts.title,
    direction: 'F5 real-git checkout landing test',
    tasks: opts.tasks.map((t) => ({
      id: t.id,
      title: t.title,
      description: t.title,
      acceptanceCriteria: 'Landed cleanly',
    })),
  });

  const grant = await h.approveScopeGrantByClick({
    scopeId: opts.iterationId,
    roots: [opts.repoDir],
    agents: ['worker-a'],
    purposes: ['work'],
    git: {
      targetBranches: ['main', opts.fallbackBranch],
      branchPrefixes: ['iter/'],
      allowCheckoutFastForward: true,
    },
  });

  await h.callIteration('iteration.landing.config.set', {
    iterationId: opts.iterationId,
    host: 'local',
    repoRoot: opts.repoDir,
    targetRef: 'main',
    grantId: grant.grantId,
  });

  return { grantId: grant.grantId };
}

async function commitAndLandTask(
  h: IterationTestHarness,
  opts: {
    readonly iterationId: string;
    readonly taskId: string;
    readonly repoDir: string;
    readonly files: Readonly<Record<string, string>>;
    readonly commitMessage: string;
    readonly attemptNo?: number;
  }
): Promise<{ readonly run: LandingRunView; readonly worktreeAbs: string }> {
  const attemptNo = opts.attemptNo ?? 1;
  const wt = await h.callIteration<{ worktreeAbs: string; baseCommit: string }>(
    'iteration.worktree.create',
    {
      iterationId: opts.iterationId,
      taskId: opts.taskId,
      attemptNo,
      host: 'local',
      repoRoot: opts.repoDir,
      baseRef: 'main',
    }
  );
  const wtGit = makeGit(wt.worktreeAbs);
  for (const [rel, content] of Object.entries(opts.files)) {
    const abs = path.join(wt.worktreeAbs, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  wtGit('add', '-A');
  wtGit('commit', '-m', opts.commitMessage);

  await h.callIteration('iteration.git.record.capture', {
    iterationId: opts.iterationId,
    taskId: opts.taskId,
    attemptNo,
  });

  const run = await h.callIteration<LandingRunView>('iteration.landing.run', {
    iterationId: opts.iterationId,
    taskId: opts.taskId,
    attemptNo,
    actor: 'human:tester',
  });
  return { run, worktreeAbs: wt.worktreeAbs };
}

describe('F5 checked-out target branch landing integration', () => {
  it('1) clean repo on main: fast-forwards branch, index, and worktree with clean git status', async () => {
    const h = await bootHarness();
    const repoDir = path.join(h.workDir, 'repo-clean');
    const git = initMainRepo(repoDir);

    await setupLandingIteration(h, {
      iterationId: 'iter-f5-clean',
      title: 'Clean Run',
      repoDir,
      fallbackBranch: 'iteration/clean-run',
      tasks: [{ id: 'T1', title: 'Add outputs/t1.txt' }],
    });

    const { run } = await commitAndLandTask(h, {
      iterationId: 'iter-f5-clean',
      taskId: 'T1',
      repoDir,
      files: { 'outputs/t1.txt': 'clean-landing-output\n' },
      commitMessage: 'feat(T1): add outputs/t1.txt',
    });

    expect(run.landed).toBe(true);
    expect(run.run.state).toBe('landed');
    expect(fs.readFileSync(path.join(repoDir, 'outputs/t1.txt'), 'utf8')).toBe('clean-landing-output\n');
    expect(git('status', '--porcelain')).toBe('');
  }, 45_000);

  it('2) unrelated modified file: fast-forwards cleanly and preserves human edits byte-for-byte', async () => {
    const h = await bootHarness();
    const repoDir = path.join(h.workDir, 'repo-mod');
    const git = initMainRepo(repoDir);

    const humanBytes = Buffer.from('human-unstaged-edit\r\nwith-binary-\x00-marker\n', 'binary');
    fs.writeFileSync(path.join(repoDir, 'notes.txt'), humanBytes);

    await setupLandingIteration(h, {
      iterationId: 'iter-f5-mod',
      title: 'Unrelated Mod',
      repoDir,
      fallbackBranch: 'iteration/unrelated-mod',
      tasks: [{ id: 'T1', title: 'Add outputs/t1.txt' }],
    });

    const { run } = await commitAndLandTask(h, {
      iterationId: 'iter-f5-mod',
      taskId: 'T1',
      repoDir,
      files: { 'outputs/t1.txt': 'from-T1\n' },
      commitMessage: 'feat(T1): add outputs/t1.txt',
    });

    expect(run.landed).toBe(true);
    expect(run.run.state).toBe('landed');
    expect(fs.readFileSync(path.join(repoDir, 'outputs/t1.txt'), 'utf8')).toBe('from-T1\n');
    expect(Buffer.compare(fs.readFileSync(path.join(repoDir, 'notes.txt')), humanBytes)).toBe(0);
    expect(git('status', '--porcelain')).toBe('M notes.txt');
  }, 45_000);

  it('3) unrelated staged file: fast-forwards cleanly and preserves staged file byte-for-byte in index and worktree', async () => {
    const h = await bootHarness();
    const repoDir = path.join(h.workDir, 'repo-staged');
    const git = initMainRepo(repoDir);

    const stagedBytes = Buffer.from('human-staged-exact-bytes\nline2\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'staged.txt'), stagedBytes);
    git('add', 'staged.txt');

    await setupLandingIteration(h, {
      iterationId: 'iter-f5-staged',
      title: 'Unrelated Staged',
      repoDir,
      fallbackBranch: 'iteration/unrelated-staged',
      tasks: [{ id: 'T1', title: 'Add outputs/t1.txt' }],
    });

    const { run } = await commitAndLandTask(h, {
      iterationId: 'iter-f5-staged',
      taskId: 'T1',
      repoDir,
      files: { 'outputs/t1.txt': 'from-T1-staged\n' },
      commitMessage: 'feat(T1): add outputs/t1.txt',
    });

    expect(run.landed).toBe(true);
    expect(run.run.state).toBe('landed');
    expect(fs.readFileSync(path.join(repoDir, 'outputs/t1.txt'), 'utf8')).toBe('from-T1-staged\n');
    expect(Buffer.compare(fs.readFileSync(path.join(repoDir, 'staged.txt')), stagedBytes)).toBe(0);
    const indexBytes = execFileSync('git', ['show', ':staged.txt'], { cwd: repoDir });
    expect(Buffer.compare(indexBytes, stagedBytes)).toBe(0);
    expect(git('status', '--porcelain')).toBe('A  staged.txt');
  }, 45_000);

  it('4) overlapping untracked same-name file: untouched byte-for-byte, lands on fallback branch, surfaces in decisions', async () => {
    const h = await bootHarness();
    const repoDir = path.join(h.workDir, 'repo-untracked-overlap');
    const git = initMainRepo(repoDir);
    const initialMain = git('rev-parse', 'refs/heads/main');

    const humanUntracked = Buffer.from('my-untracked-draft-bytes\n', 'utf8');
    fs.mkdirSync(path.join(repoDir, 'outputs'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'outputs/t1.txt'), humanUntracked);

    await setupLandingIteration(h, {
      iterationId: 'iter-f5-untracked',
      title: 'Untracked Overlap',
      repoDir,
      fallbackBranch: 'iteration/untracked-overlap',
      tasks: [{ id: 'T1', title: 'Add outputs/t1.txt' }],
    });

    const { run } = await commitAndLandTask(h, {
      iterationId: 'iter-f5-untracked',
      taskId: 'T1',
      repoDir,
      files: { 'outputs/t1.txt': 'agent-generated-t1\n' },
      commitMessage: 'feat(T1): add outputs/t1.txt',
    });

    expect(run.landed).toBe(true);
    expect(run.run.state).toBe('landed');
    expect(run.fallbackBranch).toBe('iteration/untracked-overlap');
    // main must not move, and human's untracked file must be preserved byte-for-byte.
    expect(git('rev-parse', 'refs/heads/main')).toBe(initialMain);
    expect(Buffer.compare(fs.readFileSync(path.join(repoDir, 'outputs/t1.txt')), humanUntracked)).toBe(0);
    expect(git('show', 'refs/heads/iteration/untracked-overlap:outputs/t1.txt')).toBe('agent-generated-t1');

    // Surfaces in 「等我定」 with blocking dir & file details.
    const { callView } = await openIterationsView(h);
    const decisions = await callView<DecisionsListView>('ui.decisions.list', {});
    const holdItem = decisions.items.find((i) => i.kind === 'landing_hold' && i.iterationId === 'iter-f5-untracked');
    expect(holdItem).toBeDefined();
    expect(holdItem?.fallbackBranch).toBe('iteration/untracked-overlap');
    expect(holdItem?.blockingDir).toBe(repoDir);
    expect(holdItem?.blockingReason).toBe('overlap_files');
    expect(holdItem?.reasons).toContain('outputs/t1.txt');
  }, 45_000);

  it('5) overlapping modified same file: continues on fallback branch for T2, then merges back on human click', async () => {
    const h = await bootHarness();
    const repoDir = path.join(h.workDir, 'repo-mod-overlap');
    const git = initMainRepo(repoDir);
    const initialMain = git('rev-parse', 'refs/heads/main');

    const humanShared = Buffer.from('human-editing-shared-file\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'shared.txt'), humanShared);

    await setupLandingIteration(h, {
      iterationId: 'iter-f5-mod-overlap',
      title: 'Overlap Flow',
      repoDir,
      fallbackBranch: 'iteration/overlap-flow',
      tasks: [
        { id: 'T1', title: 'Update shared.txt' },
        { id: 'T2', title: 'Add outputs/t2.txt on top of T1' },
      ],
    });

    const t1 = await commitAndLandTask(h, {
      iterationId: 'iter-f5-mod-overlap',
      taskId: 'T1',
      repoDir,
      files: { 'shared.txt': 'agent-t1-shared\n' },
      commitMessage: 'feat(T1): update shared.txt',
    });
    expect(t1.run.landed).toBe(true);
    expect(t1.run.run.state).toBe('landed');
    expect(t1.run.fallbackBranch).toBe('iteration/overlap-flow');
    expect(git('rev-parse', 'refs/heads/main')).toBe(initialMain);
    expect(Buffer.compare(fs.readFileSync(path.join(repoDir, 'shared.txt')), humanShared)).toBe(0);

    // T2 worktree automatically bases on iteration/overlap-flow and lands onto it.
    const t2 = await commitAndLandTask(h, {
      iterationId: 'iter-f5-mod-overlap',
      taskId: 'T2',
      repoDir,
      files: { 'outputs/t2.txt': 'from-T2-on-fallback\n' },
      commitMessage: 'feat(T2): add outputs/t2.txt',
    });
    expect(t2.run.landed).toBe(true);
    expect(t2.run.run.state).toBe('landed');
    expect(t2.run.fallbackBranch).toBe('iteration/overlap-flow');
    expect(git('rev-parse', 'refs/heads/main')).toBe(initialMain);
    expect(Buffer.compare(fs.readFileSync(path.join(repoDir, 'shared.txt')), humanShared)).toBe(0);
    expect(git('show', 'refs/heads/iteration/overlap-flow:outputs/t2.txt')).toBe('from-T2-on-fallback');

    // Human clears their conflicting edit and clicks "Merge back now" in 「等我定」.
    git('checkout', '--', 'shared.txt');
    const { callView } = await openIterationsView(h);
    const mergeRes = await callView<{ result: { merged: boolean; targetRef: string } }>(
      'ui.decisions.landing.merge',
      { iterationId: 'iter-f5-mod-overlap' }
    );
    expect(mergeRes.result.merged).toBe(true);
    expect(fs.readFileSync(path.join(repoDir, 'shared.txt'), 'utf8')).toBe('agent-t1-shared\n');
    expect(fs.readFileSync(path.join(repoDir, 'outputs/t2.txt'), 'utf8')).toBe('from-T2-on-fallback\n');
    expect(git('status', '--porcelain')).toBe('');

    const decisionsAfter = await callView<DecisionsListView>('ui.decisions.list', {});
    expect(decisionsAfter.items.find((i) => i.iterationId === 'iter-f5-mod-overlap')).toBeUndefined();
  }, 45_000);

  it('6) in-progress git rebase: untouched byte-for-byte, falls back, merges back after rebase finishes', async () => {
    const h = await bootHarness();
    const repoDir = path.join(h.workDir, 'repo-rebase');
    const git = initMainRepo(repoDir);

    // Create a divergent branch and start a conflicting rebase on main.
    git('checkout', '-b', 'upstream-base');
    fs.writeFileSync(path.join(repoDir, 'shared.txt'), 'upstream-version\n', 'utf8');
    git('add', 'shared.txt');
    git('commit', '-m', 'upstream change');

    git('checkout', 'main');
    fs.writeFileSync(path.join(repoDir, 'shared.txt'), 'main-version\n', 'utf8');
    git('add', 'shared.txt');
    git('commit', '-m', 'main change');
    const mainBeforeRebase = git('rev-parse', 'refs/heads/main');

    let rebaseThrew = false;
    try {
      git('rebase', 'upstream-base');
    } catch {
      rebaseThrew = true;
    }
    expect(rebaseThrew).toBe(true);
    expect(fs.existsSync(path.join(repoDir, '.git/rebase-merge/head-name'))).toBe(true);
    const conflictBytes = fs.readFileSync(path.join(repoDir, 'shared.txt'));

    await setupLandingIteration(h, {
      iterationId: 'iter-f5-rebase',
      title: 'Rebase Hold',
      repoDir,
      fallbackBranch: 'iteration/rebase-hold',
      tasks: [{ id: 'T1', title: 'Add outputs/t1.txt during rebase' }],
    });

    const { run } = await commitAndLandTask(h, {
      iterationId: 'iter-f5-rebase',
      taskId: 'T1',
      repoDir,
      files: { 'outputs/t1.txt': 'during-rebase-output\n' },
      commitMessage: 'feat(T1): add outputs/t1.txt',
    });

    expect(run.landed).toBe(true);
    expect(run.run.state).toBe('landed');
    expect(run.fallbackBranch).toBe('iteration/rebase-hold');
    expect(git('rev-parse', 'refs/heads/main')).toBe(mainBeforeRebase);
    expect(fs.existsSync(path.join(repoDir, '.git/rebase-merge/head-name'))).toBe(true);
    expect(Buffer.compare(fs.readFileSync(path.join(repoDir, 'shared.txt')), conflictBytes)).toBe(0);

    const fbInfo = await h.callIteration<{ active: boolean; hold?: { blockingReason: string } }>(
      'iteration.landing.fallback.get',
      { iterationId: 'iter-f5-rebase' }
    );
    expect(fbInfo.active).toBe(true);
    expect(fbInfo.hold?.blockingReason).toBe('operation_in_progress');

    // Human aborts rebase, then merges fallback back into main.
    git('rebase', '--abort');
    const { callView } = await openIterationsView(h);
    const mergeRes = await callView<{ result: { merged: boolean } }>(
      'ui.decisions.landing.merge',
      { iterationId: 'iter-f5-rebase' }
    );
    expect(mergeRes.result.merged).toBe(true);
    expect(fs.readFileSync(path.join(repoDir, 'outputs/t1.txt'), 'utf8')).toBe('during-rebase-output\n');
    expect(git('status', '--porcelain')).toBe('');
  }, 45_000);

  it('7) three consecutive landings onto checked-out main leave git status completely clean', async () => {
    const h = await bootHarness();
    const repoDir = path.join(h.workDir, 'repo-three-consecutive');
    const git = initMainRepo(repoDir);

    await setupLandingIteration(h, {
      iterationId: 'iter-f5-three',
      title: 'Three Landings',
      repoDir,
      fallbackBranch: 'iteration/three-landings',
      tasks: [
        { id: 'T1', title: 'Task 1' },
        { id: 'T2', title: 'Task 2' },
        { id: 'T3', title: 'Task 3' },
      ],
    });

    for (const n of [1, 2, 3] as const) {
      const { run } = await commitAndLandTask(h, {
        iterationId: 'iter-f5-three',
        taskId: `T${n}`,
        repoDir,
        files: { [`outputs/t${n}.txt`]: `consecutive-${n}\n` },
        commitMessage: `feat(T${n}): add outputs/t${n}.txt`,
      });
      expect(run.landed).toBe(true);
      expect(run.run.state).toBe('landed');
      expect(git('status', '--porcelain')).toBe('');
    }

    expect(fs.readFileSync(path.join(repoDir, 'outputs/t1.txt'), 'utf8')).toBe('consecutive-1\n');
    expect(fs.readFileSync(path.join(repoDir, 'outputs/t2.txt'), 'utf8')).toBe('consecutive-2\n');
    expect(fs.readFileSync(path.join(repoDir, 'outputs/t3.txt'), 'utf8')).toBe('consecutive-3\n');
    expect(git('status', '--porcelain')).toBe('');
  }, 60_000);

  it('8) SIGKILL gateway mid-landing: restarts, reconciles cleanly with no duplicate merge, human file intact byte-for-byte', async () => {
    const ch = await bootCrashHarness();
    const repoDir = ch.workDir;
    const git = makeGit(repoDir);
    // Ensure branch is named main.
    git('branch', '-M', 'main');

    const humanBytes = Buffer.from('human-crash-survival-bytes\nline2\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'human-notes.txt'), humanBytes);

    const iterId = 'iter-f5-sigkill';
    const markerFile = path.join(ch.rootDir, 'premerge-entered.flag');
    const gateFile = path.join(ch.rootDir, 'premerge-release.flag');
    // Pre-merge check signals entry and waits until gateFile exists so we can SIGKILL mid-landing.
    const slowCheckCmd = `sh -c 'touch "${markerFile}"; while [ ! -f "${gateFile}" ]; do sleep 0.05; done'`;

    const grant = await ch.approveScopeGrantByClick({
      scopeId: iterId,
      roots: [repoDir],
      agents: ['worker-a'],
      purposes: ['work'],
      commands: {
        check: [slowCheckCmd],
      },
      git: {
        targetBranches: ['main', 'iteration/sigkill-landing'],
        branchPrefixes: ['iter/'],
        allowCheckoutFastForward: true,
      },
    });

    const now = Date.now();
    const db = new DatabaseSync(ch.iterationDbPath);
    try {
      db.prepare(
        `INSERT INTO iterations (id, title, direction, status, max_concurrency, verification_mode, created_at, updated_at)
         VALUES (?, ?, ?, 'running', 1, 'none', ?, ?)`
      ).run(iterId, 'SIGKILL Landing', 'Verify crash recovery mid-landing', now, now);
      db.prepare(
        `INSERT INTO tasks (iteration_id, id, seq, title, description, acceptance_criteria, kind, source, priority, originator, status, created_at, updated_at)
         VALUES (?, 'T1', 1, 'Write crash-safe output', 'Write outputs/t1.txt', 'Landed', 'complete', 'manual', 0, 'human:tester', 'queued', ?, ?)`
      ).run(iterId, now, now);
    } finally {
      db.close();
    }
    await ch.callIteration('iteration.landing.config.set', {
      iterationId: iterId,
      host: 'local',
      repoRoot: repoDir,
      targetRef: 'main',
      grantId: grant.grantId,
      checkCommands: [slowCheckCmd],
    });

    const wt = await ch.callIteration<{ worktreeAbs: string; baseCommit: string }>(
      'iteration.worktree.create',
      {
        iterationId: iterId,
        taskId: 'T1',
        attemptNo: 1,
        host: 'local',
        repoRoot: repoDir,
        baseRef: 'main',
      }
    );
    const wtGit = makeGit(wt.worktreeAbs);
    fs.mkdirSync(path.join(wt.worktreeAbs, 'outputs'), { recursive: true });
    fs.writeFileSync(path.join(wt.worktreeAbs, 'outputs/t1.txt'), 'survived-sigkill\n', 'utf8');
    wtGit('add', '-A');
    wtGit('commit', '-m', 'feat(T1): survived sigkill');

    await ch.callIteration('iteration.git.record.capture', {
      iterationId: iterId,
      taskId: 'T1',
      attemptNo: 1,
    });

    // Fire landing in background; wait until it enters the pre-merge check, then SIGKILL gateway!
    const landingPromise = ch
      .callIteration<LandingRunView>('iteration.landing.run', {
        iterationId: iterId,
        taskId: 'T1',
        attemptNo: 1,
        actor: 'human:tester',
      })
      .catch(() => null);

    await waitFor(() => fs.existsSync(markerFile), {
      timeoutMs: 15_000,
      intervalMs: 50,
      label: 'landing entered pre-merge check',
    });

    // SIGKILL the gateway mid-landing, then restart it.
    await ch.killGatewayAndRestart();
    await landingPromise;

    // Release gate so re-landing (if needed) proceeds cleanly, then remove slow check and re-run landing.
    fs.writeFileSync(gateFile, 'go\n', 'utf8');

    // On restart, reconcile recovered the interrupted landing attempt (marked failed or landed, no leftover merge worktree).
    await ch.callIteration('iteration.landing.recover', {});
    const wtDir = path.join(repoDir, '.worktrees');
    const leftoverMerge = fs.existsSync(wtDir)
      ? fs.readdirSync(wtDir).filter((name) => name.startsWith('iter-merge-'))
      : [];
    expect(leftoverMerge).toEqual([]);

    // Re-running landing now completes cleanly once, with no duplicate merge and human file intact byte-for-byte.
    const finalRun = await ch.callIteration<LandingRunView>('iteration.landing.run', {
      iterationId: iterId,
      taskId: 'T1',
      attemptNo: 1,
      actor: 'human:tester',
    });
    expect(finalRun.landed).toBe(true);
    expect(finalRun.run.state).toBe('landed');
    expect(fs.readFileSync(path.join(repoDir, 'outputs/t1.txt'), 'utf8')).toBe('survived-sigkill\n');
    expect(Buffer.compare(fs.readFileSync(path.join(repoDir, 'human-notes.txt')), humanBytes)).toBe(0);
    expect(git('status', '--porcelain')).toBe('?? human-notes.txt');

    // Exactly 1 landing commit for T1 on main (no duplicate merge).
    const logSubjects = git('log', '--first-parent', '--format=%s', 'refs/heads/main').split('\n');
    expect(logSubjects.filter((s) => s.includes('T1'))).toHaveLength(1);
  }, 60_000);
});
