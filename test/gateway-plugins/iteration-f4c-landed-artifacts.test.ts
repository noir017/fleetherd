/**
 * Package F4c Integration Tests — Landed code task artifacts remain readable & verifiable
 * after worktree reclamation (git-backed verify, handoff, verification freshness, web preview,
 * 50 MiB chunked download for large/binary/directory artifacts, legacy backfill, and
 * non-landed worktree retention).
 */
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  assertBuiltIterationPlugin,
  startIterationHarness,
  type IterationTestHarness,
} from './iteration-test-helpers.js';
import { waitFor } from './plugin-test-helpers.js';

interface SqliteDb {
  prepare(sql: string): { run(...params: unknown[]): unknown };
  close(): void;
}

function openSqlite(dbPath: string): SqliteDb {
  const mod = createRequire(import.meta.url)('node:sqlite') as {
    DatabaseSync: new (file: string) => SqliteDb;
  };
  return new mod.DatabaseSync(dbPath);
}

function sha256Hex(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

const activeHarnesses = new Set<IterationTestHarness>();

beforeAll(() => {
  assertBuiltIterationPlugin();
});

afterEach(async () => {
  for (const h of [...activeHarnesses]) {
    activeHarnesses.delete(h);
    await h.stop();
  }
});

async function bootHarness(): Promise<IterationTestHarness> {
  const h = await startIterationHarness();
  activeHarnesses.add(h);
  return h;
}

async function openOutcomesView(h: IterationTestHarness, sessionKey = 'web:f4c-human') {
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
    params?: Record<string, unknown>,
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
  return { opened, callView, views, streams: h.daemon().gatewayPlugins().viewStreams(), sessionKey };
}

async function downloadStream(
  streams: ReturnType<ReturnType<IterationTestHarness['daemon']>['gatewayPlugins']>['viewStreams'],
  instance: string,
  sessionKey: string,
  params: Record<string, unknown>,
): Promise<Buffer> {
  const openRes = await streams.openStream({
    instance,
    sessionKey,
    purpose: 'artifact-download',
    mode: 'download',
    params,
  });
  if (!openRes.ok) {
    throw new Error(`openStream failed (${openRes.code}): ${openRes.error}`);
  }
  const att = streams.attachStream(openRes.streamId, sessionKey, 'download');
  if (!att) {
    throw new Error('attachStream returned undefined');
  }
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => reject(new Error('download stream timed out')), 30_000);
    att.onFrame((frame) => chunks.push(frame));
    att.onClose((reason, isErr) => {
      clearTimeout(timer);
      if (isErr) reject(new Error(`stream closed with error: ${reason}`));
      else resolve(Buffer.concat(chunks));
    });
  });
}

describe('F4c: landed code task artifacts stay verifiable, readable, previewable, and downloadable from git', () => {
  it('repoints artifacts to landed commit before worktree reclaim, supports large/binary/dir/backfill, and preserves failed worktrees', async () => {
    const h = await bootHarness();
    const repoDir = h.workDir;
    const git = (...args: string[]): string =>
      execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim();

    git('init', '-b', 'main');
    git('checkout', '-B', 'main');
    git('config', 'user.email', 'owner@example.com');
    git('config', 'user.name', 'Repo Owner');
    fs.writeFileSync(path.join(repoDir, 'shared.txt'), 'base-line\n', 'utf8');
    git('add', 'shared.txt');
    git('commit', '-m', 'init');

    const iterationId = 'iter-f4c-landed';
    h.seedIterationAndTasks({
      iterationId,
      title: 'F4c Landed Artifacts',
      direction: 'Verify git-backed artifact reads after worktree reclaim',
      tasks: [
        {
          id: 'T1',
          title: 'Deliver text, binary, large file, and dir',
          description: 'Produce diverse artifacts in isolated worktree',
          acceptanceCriteria: 'All artifacts committed and landed.',
        },
        {
          id: 'T2',
          title: 'Downstream consumer',
          description: 'Read T1 artifacts after T1 lands',
          acceptanceCriteria: 'Reads T1 artifacts from git.',
        },
        {
          id: 'T_FAIL',
          title: 'Conflicting task that fails landing',
          description: 'Should keep worktree intact when landing fails',
          acceptanceCriteria: 'Preserves worktree on failure.',
        },
      ],
      edges: [{ taskId: 'T2', dependsOnTaskId: 'T1' }],
    });

    const grant = await h.approveScopeGrantByClick({
      scopeId: iterationId,
      roots: [repoDir],
      agents: ['worker-a'],
      purposes: ['work', 'verify', 'landing'],
      git: { targetBranches: ['main'], branchPrefixes: ['iter/'], allowCheckoutFastForward: true },
    });

    await h.callIteration('iteration.landing.config.set', {
      iterationId,
      host: 'local',
      repoRoot: repoDir,
      targetRef: 'main',
      grantId: grant.grantId,
      reclaimTaskWorktree: true,
    });
    await h.callIteration('iteration.acceptance.policy.set', {
      iterationId,
      mode: 'auto',
      actor: 'human:owner',
    });
    await h.callIteration('iteration.verification.policy.set', {
      iterationId,
      mode: 'none',
      actor: 'human:owner',
    });

    // 1. Create T1 worktree and produce text, binary, large (>1 MiB), and directory artifacts
    const wt1 = await h.callIteration<{ worktreeAbs: string; branch: string }>(
      'iteration.worktree.create',
      {
        iterationId,
        taskId: 'T1',
        attemptNo: 1,
        host: 'local',
        repoRoot: repoDir,
        baseRef: 'main',
      },
    );
    expect(fs.existsSync(wt1.worktreeAbs)).toBe(true);

    const mdContent = '# Landed Report\n\nVerified after worktree deletion.\n';
    const binBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80, 0x01, 0x02]);
    // 2 MiB binary file (> DEFAULT_RUN_MAX = 1 MiB)
    const largeBytes = crypto.randomBytes(2 * 1024 * 1024);
    const largeDigest = sha256Hex(largeBytes);
    const subText = 'hello from nested bundle\n';
    const subBin = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe, 0xfd, 0xaa, 0x55]);

    fs.mkdirSync(path.join(wt1.worktreeAbs, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(wt1.worktreeAbs, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(wt1.worktreeAbs, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(wt1.worktreeAbs, 'out/bundle/sub'), { recursive: true });

    fs.writeFileSync(path.join(wt1.worktreeAbs, 'docs/report.md'), mdContent, 'utf8');
    fs.writeFileSync(path.join(wt1.worktreeAbs, 'assets/logo.bin'), binBytes);
    fs.writeFileSync(path.join(wt1.worktreeAbs, 'dist/big.bin'), largeBytes);
    fs.writeFileSync(path.join(wt1.worktreeAbs, 'out/bundle/a.txt'), subText, 'utf8');
    fs.writeFileSync(path.join(wt1.worktreeAbs, 'out/bundle/sub/b.bin'), subBin);

    const gitWT1 = (...args: string[]): string =>
      execFileSync('git', args, { cwd: wt1.worktreeAbs, encoding: 'utf8' }).trim();
    gitWT1('add', '.');
    gitWT1('commit', '-m', 'T1 deliverables');
    const t1Head = gitWT1('rev-parse', 'HEAD');

    // Register all 5 artifacts against T1's worktree
    const artMd = await h.callIteration<{ refId: string; digest: string }>('iteration.artifact.register', {
      iterationId,
      taskId: 'T1',
      attemptNo: 1,
      kind: 'file',
      title: 'Report',
      host: 'local',
      workspaceRoot: wt1.worktreeAbs,
      relPath: 'docs/report.md',
    });
    const artBin = await h.callIteration<{ refId: string; digest: string }>('iteration.artifact.register', {
      iterationId,
      taskId: 'T1',
      attemptNo: 1,
      kind: 'file',
      title: 'Binary Asset',
      host: 'local',
      workspaceRoot: wt1.worktreeAbs,
      relPath: 'assets/logo.bin',
    });
    const artLarge = await h.callIteration<{ refId: string; digest: string }>('iteration.artifact.register', {
      iterationId,
      taskId: 'T1',
      attemptNo: 1,
      kind: 'file',
      title: 'Large Binary',
      host: 'local',
      workspaceRoot: wt1.worktreeAbs,
      relPath: 'dist/big.bin',
    });
    const artDir = await h.callIteration<{ refId: string; digest: string }>('iteration.artifact.register', {
      iterationId,
      taskId: 'T1',
      attemptNo: 1,
      kind: 'directory',
      title: 'Output Bundle',
      host: 'local',
      workspaceRoot: wt1.worktreeAbs,
      relPath: 'out/bundle',
    });
    const artCommit = await h.callIteration<{ refId: string; digest: string }>('iteration.artifact.register', {
      iterationId,
      taskId: 'T1',
      attemptNo: 1,
      kind: 'git_commit',
      title: 'T1 Commit',
      host: 'local',
      workspaceRoot: wt1.worktreeAbs,
      commitSha: t1Head,
    });

    expect(artLarge.digest).toBe(largeDigest);

    // Record git delivery & attempt so acceptance/landing can proceed
    await h.callIteration('iteration.git.record.capture', {
      iterationId,
      taskId: 'T1',
      attemptNo: 1,
      host: 'local',
      repoRoot: repoDir,
      worktreeRoot: wt1.worktreeAbs,
      branch: wt1.branch,
      baseRef: 'main',
    });

    // Seed attempt 1 succeeded & mark T1 pending_accept so acceptance + landing runs cleanly
    const db = openSqlite(h.iterationDbPath);
    try {
      const now = Date.now();
      db.prepare(`
        INSERT INTO task_attempts (iteration_id, task_id, attempt_no, role, agent_id, status, summary, started_at, finished_at)
        VALUES (?, 'T1', 1, 'worker', 'worker-a', 'succeeded', 'T1 delivered all artifacts', ?, ?)
      `).run(iterationId, now - 1000, now);
      db.prepare(`UPDATE tasks SET current_attempt = 1, status = 'pending_accept' WHERE iteration_id = ? AND id = 'T1'`).run(iterationId);
    } finally {
      db.close();
    }

    // Waive verification (policy is none) & process acceptance -> triggers landing + worktree reclaim!
    await h.callIteration('iteration.verification.start', {
      iterationId,
      taskId: 'T1',
      attemptNo: 1,
    });
    const accRes = await h.callIteration<{ accepted: boolean; record: { status: string } }>(
      'iteration.acceptance.process',
      {
        iterationId,
        taskId: 'T1',
      },
    );
    expect(accRes.accepted).toBe(true);
    expect(accRes.record.status).toBe('accepted');

    // Confirm T1 worktree was reclaimed (deleted from disk)
    await waitFor(() => !fs.existsSync(wt1.worktreeAbs), { timeoutMs: 15_000, label: 'T1 worktree reclaimed' });

    // 2. Every artifact MUST still verify as 'verified' (NOT 'missing')
    for (const refId of [artMd.refId, artBin.refId, artLarge.refId, artDir.refId, artCommit.refId]) {
      const v = await h.callIteration<{ status: string; needsRepair: boolean; reason?: string }>(
        'iteration.artifact.verify',
        { iterationId, refId },
      );
      expect(v, `verify ${refId}`).toMatchObject({ status: 'verified', needsRepair: false });
    }

    // 3. Downstream T2 handoff inputs & on-demand reads MUST succeed after worktree deletion
    const inputs = await h.callIteration<{
      hasStaleInputs: boolean;
      prerequisites: Array<{ taskId: string; artifacts: Array<{ refId: string; status: string; needsRepair: boolean }> }>;
    }>('iteration.handoff.inputs', {
      iterationId,
      taskId: 'T2',
      bindAttemptNo: 1,
    });
    expect(Boolean(inputs.hasStaleInputs)).toBe(false);
    expect(inputs.prerequisites).toHaveLength(1);
    expect(inputs.prerequisites[0]!.artifacts.every((a) => a.status === 'verified' && !a.needsRepair)).toBe(true);

    const readMd = await h.callIteration<{ content: string; encoding: string }>('iteration.handoff.read', {
      iterationId,
      taskId: 'T2',
      attemptNo: 1,
      refId: artMd.refId,
    });
    expect(readMd.content).toBe(mdContent);

    const readBin = await h.callIteration<{ content: string; encoding: string }>('iteration.handoff.read', {
      iterationId,
      taskId: 'T2',
      attemptNo: 1,
      refId: artBin.refId,
    });
    const decodedBin =
      readBin.encoding === 'base64' ? Buffer.from(readBin.content, 'base64') : Buffer.from(readBin.content, 'utf8');
    expect(decodedBin.equals(binBytes)).toBe(true);

    const readDirList = await h.callIteration<{ entries: Array<{ name: string; dir: boolean }> }>(
      'iteration.handoff.read',
      {
        iterationId,
        taskId: 'T2',
        attemptNo: 1,
        refId: artDir.refId,
      },
    );
    expect(readDirList.entries.map((e) => e.name).sort()).toEqual(['a.txt', 'sub']);

    const readDirSub = await h.callIteration<{ content: string; encoding: string }>('iteration.handoff.read', {
      iterationId,
      taskId: 'T2',
      attemptNo: 1,
      refId: artDir.refId,
      subPath: 'sub/b.bin',
    });
    const decodedSubBin =
      readDirSub.encoding === 'base64'
        ? Buffer.from(readDirSub.content, 'base64')
        : Buffer.from(readDirSub.content, 'utf8');
    expect(decodedSubBin.equals(subBin)).toBe(true);

    // 4. Verification & acceptance freshness MUST remain fresh (manifest hash unchanged, live check verified)
    const verFresh = await h.callIteration<{ valid: boolean; stale: boolean; reason?: string }>(
      'iteration.verification.freshness',
      { iterationId, taskId: 'T1' },
    );
    expect(verFresh).toMatchObject({ valid: true, stale: false });

    const accFresh = await h.callIteration<{ valid: boolean; stale: boolean; reason?: string }>(
      'iteration.acceptance.freshness',
      { iterationId, taskId: 'T1' },
    );
    expect(accFresh).toMatchObject({ valid: true, stale: false });

    // 5. WebUI Outcomes Preview & Chunked Stream Download (including 2 MiB binary & dir subfile)
    const view = await openOutcomesView(h);
    const mdPrev = await view.callView<{ missing?: boolean; stale: boolean; content?: string }>(
      'ui.iteration.outcomes.preview',
      { iterationId, refId: artMd.refId },
    );
    expect(mdPrev.missing).toBeFalsy();
    expect(mdPrev.stale).toBe(false);
    expect(mdPrev.content).toBe(mdContent);

    const dirPrev = await view.callView<{ missing?: boolean; stale: boolean; entries?: Array<{ name: string; dir: boolean }> }>(
      'ui.iteration.outcomes.preview',
      { iterationId, refId: artDir.refId },
    );
    expect(dirPrev.missing).toBeFalsy();
    expect(dirPrev.stale).toBe(false);
    expect(dirPrev.entries?.map((e) => e.name).sort()).toEqual(['a.txt', 'sub']);

    const dirSubPrev = await view.callView<{ missing?: boolean; stale: boolean; content?: string }>(
      'ui.iteration.outcomes.preview',
      { iterationId, refId: artDir.refId, subPath: 'a.txt' },
    );
    expect(dirSubPrev.missing).toBeFalsy();
    expect(dirSubPrev.stale).toBe(false);
    expect(dirSubPrev.content).toBe(subText);

    const downloadedLarge = await downloadStream(view.streams, view.opened.instance, view.sessionKey, {
      iterationId,
      refId: artLarge.refId,
    });
    expect(downloadedLarge.length).toBe(largeBytes.length);
    expect(sha256Hex(downloadedLarge)).toBe(largeDigest);

    const downloadedBin = await downloadStream(view.streams, view.opened.instance, view.sessionKey, {
      iterationId,
      refId: artBin.refId,
    });
    expect(downloadedBin.equals(binBytes)).toBe(true);

    const downloadedSubBin = await downloadStream(view.streams, view.opened.instance, view.sessionKey, {
      iterationId,
      refId: artDir.refId,
      subPath: 'sub/b.bin',
    });
    expect(downloadedSubBin.equals(subBin)).toBe(true);

    // 6. Legacy backfill: simulate a pre-F4c landed artifact whose worktree is gone and landed_commit is empty
    const legacyRef = 'art_legacy_f4c_backfill';
    const db2 = openSqlite(h.iterationDbPath);
    try {
      const now = Date.now();
      db2.prepare(`
        INSERT INTO task_artifacts (
          ref_id, iteration_id, task_id, attempt_no, kind, title,
          host, workspace_root, rel_path, commit_sha, link_url,
          digest, size_bytes, mtime_ms, file_count, status, last_check_note,
          created_at, updated_at, verified_at
        ) VALUES (?, ?, 'T1', 1, 'file', 'Legacy Report', 'local', ?, 'docs/report.md', '', '', ?, ?, ?, 1, 'missing', 'old missing', ?, ?, ?)
      `).run(
        legacyRef,
        iterationId,
        wt1.worktreeAbs, // deleted worktree!
        sha256Hex(mdContent),
        Buffer.byteLength(mdContent),
        now,
        now,
        now,
        now,
      );
    } finally {
      db2.close();
    }
    const legacyVerify = await h.callIteration<{ status: string; needsRepair: boolean }>(
      'iteration.artifact.verify',
      { iterationId, refId: legacyRef },
    );
    expect(legacyVerify).toMatchObject({ status: 'verified', needsRepair: false });

    // 7. Non-landed (failed landing) task MUST keep its worktree & artifacts intact
    const wtFail = await h.callIteration<{ worktreeAbs: string; branch: string }>(
      'iteration.worktree.create',
      {
        iterationId,
        taskId: 'T_FAIL',
        attemptNo: 1,
        host: 'local',
        repoRoot: repoDir,
        baseRef: 'main',
      },
    );
    // Advance main on shared.txt so T_FAIL will conflict on merge
    fs.writeFileSync(path.join(repoDir, 'shared.txt'), 'main-conflict-line\n', 'utf8');
    git('add', 'shared.txt');
    git('commit', '-m', 'advance main with conflict');

    fs.writeFileSync(path.join(wtFail.worktreeAbs, 'shared.txt'), 'task-conflict-line\n', 'utf8');
    fs.writeFileSync(path.join(wtFail.worktreeAbs, 'failed-note.txt'), 'keep me\n', 'utf8');
    const gitWTFail = (...args: string[]): string =>
      execFileSync('git', args, { cwd: wtFail.worktreeAbs, encoding: 'utf8' }).trim();
    gitWTFail('add', '.');
    gitWTFail('commit', '-m', 'conflicting work');

    const artFail = await h.callIteration<{ refId: string }>('iteration.artifact.register', {
      iterationId,
      taskId: 'T_FAIL',
      attemptNo: 1,
      kind: 'file',
      title: 'Failed Note',
      host: 'local',
      workspaceRoot: wtFail.worktreeAbs,
      relPath: 'failed-note.txt',
    });
    await h.callIteration('iteration.git.record.capture', {
      iterationId,
      taskId: 'T_FAIL',
      attemptNo: 1,
      host: 'local',
      repoRoot: repoDir,
      worktreeRoot: wtFail.worktreeAbs,
      branch: wtFail.branch,
      baseRef: 'main',
    });
    const landFail = await h.callIteration<{ landed: boolean; run: { state: string } }>('iteration.landing.run', {
      iterationId,
      taskId: 'T_FAIL',
      attemptNo: 1,
    });
    expect(landFail.landed).toBe(false);
    // Worktree for failed landing MUST NOT be deleted, and its artifact MUST remain verified
    expect(fs.existsSync(wtFail.worktreeAbs)).toBe(true);
    const vFail = await h.callIteration<{ status: string; needsRepair: boolean }>('iteration.artifact.verify', {
      iterationId,
      refId: artFail.refId,
    });
    expect(vFail).toMatchObject({ status: 'verified', needsRepair: false });

    // No stray temporary read snapshot worktrees left behind
    const wtEntries = fs.existsSync(path.join(repoDir, '.worktrees'))
      ? fs.readdirSync(path.join(repoDir, '.worktrees'))
      : [];
    expect(wtEntries.filter((e) => e.startsWith('iter-read-'))).toEqual([]);
  }, 60_000);

  it('reads artifacts from git when F5 lands onto fallback branch iteration/<name> and after fallback merges back', async () => {
    const h = await bootHarness();
    const repoDir = h.workDir;
    const git = (...args: string[]): string =>
      execFileSync('git', args, { cwd: repoDir, encoding: 'utf8' }).trim();

    git('init', '-b', 'main');
    git('checkout', '-B', 'main');
    git('config', 'user.email', 'owner@example.com');
    git('config', 'user.name', 'Repo Owner');
    fs.writeFileSync(path.join(repoDir, 'shared.txt'), 'base-line\n', 'utf8');
    git('add', 'shared.txt');
    git('commit', '-m', 'init');
    const initialMain = git('rev-parse', 'refs/heads/main');

    const iterationId = 'iter-f4c-fallback';
    const fallbackBranch = 'iteration/f4c-fallback-branch';
    h.seedIterationAndTasks({
      iterationId,
      title: 'F4c Fallback Branch',
      direction: 'Verify artifacts stay readable when landed onto an F5 fallback branch',
      tasks: [
        {
          id: 'T1',
          title: 'Deliver artifacts onto fallback branch',
          description: 'Touches shared.txt and writes outputs',
          acceptanceCriteria: 'Artifacts committed and landed onto fallback branch.',
        },
        {
          id: 'T2',
          title: 'Downstream reader on fallback branch',
          description: 'Reads T1 artifacts from fallback commit',
          acceptanceCriteria: 'Reads T1 artifacts cleanly.',
        },
      ],
      edges: [{ taskId: 'T2', dependsOnTaskId: 'T1' }],
    });

    const grant = await h.approveScopeGrantByClick({
      scopeId: iterationId,
      roots: [repoDir],
      agents: ['worker-a'],
      purposes: ['work', 'verify', 'landing'],
      git: {
        targetBranches: ['main', fallbackBranch],
        branchPrefixes: ['iter/'],
        allowCheckoutFastForward: true,
      },
    });

    await h.callIteration('iteration.landing.config.set', {
      iterationId,
      host: 'local',
      repoRoot: repoDir,
      targetRef: 'main',
      grantId: grant.grantId,
      reclaimTaskWorktree: true,
    });
    await h.callIteration('iteration.acceptance.policy.set', {
      iterationId,
      mode: 'auto',
      actor: 'human:owner',
    });
    await h.callIteration('iteration.verification.policy.set', {
      iterationId,
      mode: 'none',
      actor: 'human:owner',
    });

    // Human edits shared.txt in checked-out main so F5 diverts landing to iteration/<name>
    fs.writeFileSync(path.join(repoDir, 'shared.txt'), 'human-local-wip\n', 'utf8');

    const wt1 = await h.callIteration<{ worktreeAbs: string; branch: string }>(
      'iteration.worktree.create',
      {
        iterationId,
        taskId: 'T1',
        attemptNo: 1,
        host: 'local',
        repoRoot: repoDir,
        baseRef: 'main',
      },
    );

    const reportText = '# Fallback Branch Report\n\nReadable directly from git.\n';
    const bundleItemText = 'bundle-item-on-fallback\n';
    fs.writeFileSync(path.join(wt1.worktreeAbs, 'shared.txt'), 'base-line\nt1-change\n', 'utf8');
    fs.mkdirSync(path.join(wt1.worktreeAbs, 'outputs', 'bundle'), { recursive: true });
    fs.writeFileSync(path.join(wt1.worktreeAbs, 'outputs', 'fallback-report.md'), reportText, 'utf8');
    fs.writeFileSync(path.join(wt1.worktreeAbs, 'outputs', 'bundle', 'item.txt'), bundleItemText, 'utf8');

    const gitWT1 = (...args: string[]): string =>
      execFileSync('git', args, { cwd: wt1.worktreeAbs, encoding: 'utf8' }).trim();
    gitWT1('add', '-A');
    gitWT1('commit', '-m', 'feat(T1): fallback branch deliverables');

    const artFile = await h.callIteration<{ refId: string }>('iteration.artifact.register', {
      iterationId,
      taskId: 'T1',
      attemptNo: 1,
      kind: 'file',
      title: 'Fallback Report',
      host: 'local',
      workspaceRoot: wt1.worktreeAbs,
      relPath: 'outputs/fallback-report.md',
    });
    const artDir = await h.callIteration<{ refId: string }>('iteration.artifact.register', {
      iterationId,
      taskId: 'T1',
      attemptNo: 1,
      kind: 'directory',
      title: 'Fallback Bundle',
      host: 'local',
      workspaceRoot: wt1.worktreeAbs,
      relPath: 'outputs/bundle',
    });

    await h.callIteration('iteration.git.record.capture', {
      iterationId,
      taskId: 'T1',
      attemptNo: 1,
      host: 'local',
      repoRoot: repoDir,
      worktreeRoot: wt1.worktreeAbs,
      branch: wt1.branch,
      baseRef: 'main',
    });

    const db = openSqlite(h.iterationDbPath);
    try {
      const now = Date.now();
      db.prepare(`
        INSERT INTO task_attempts (iteration_id, task_id, attempt_no, role, agent_id, status, summary, started_at, finished_at)
        VALUES (?, 'T1', 1, 'worker', 'worker-a', 'succeeded', 'T1 delivered on fallback', ?, ?)
      `).run(iterationId, now - 1000, now);
      db.prepare(`UPDATE tasks SET current_attempt = 1, status = 'pending_accept' WHERE iteration_id = ? AND id = 'T1'`).run(iterationId);
    } finally {
      db.close();
    }

    await h.callIteration('iteration.verification.start', {
      iterationId,
      taskId: 'T1',
      attemptNo: 1,
    });
    const accRes = await h.callIteration<{ accepted: boolean; record: { status: string } }>(
      'iteration.acceptance.process',
      { iterationId, taskId: 'T1' },
    );
    expect(accRes.accepted).toBe(true);
    expect(accRes.record.status).toBe('accepted');

    // Confirm landed onto fallback branch iteration/<name>, main untouched, and T1 worktree reclaimed
    expect(git('rev-parse', 'refs/heads/main')).toBe(initialMain);
    const fallbackTip = git('rev-parse', `refs/heads/${fallbackBranch}`);
    expect(fallbackTip).toMatch(/^[0-9a-f]{40}$/);
    expect(fs.readFileSync(path.join(repoDir, 'shared.txt'), 'utf8')).toBe('human-local-wip\n');
    await waitFor(() => !fs.existsSync(wt1.worktreeAbs), { timeoutMs: 15_000, label: 'T1 worktree reclaimed' });

    // 1. Verify artifacts point to fallback commit and pass verification
    for (const refId of [artFile.refId, artDir.refId]) {
      const v = await h.callIteration<{
        status: string;
        needsRepair: boolean;
        artifact: { landedCommit: string };
      }>('iteration.artifact.verify', { iterationId, refId });
      expect(v.status).toBe('verified');
      expect(v.needsRepair).toBe(false);
      expect(v.artifact.landedCommit).toBe(fallbackTip);
    }

    // 2. Downstream handoff inputs & reads succeed from fallback branch commit
    const inputs = await h.callIteration<{
      hasStaleInputs: boolean;
      prerequisites: Array<{ artifacts: Array<{ refId: string; status: string; needsRepair: boolean }> }>;
    }>('iteration.handoff.inputs', {
      iterationId,
      taskId: 'T2',
      bindAttemptNo: 1,
    });
    expect(Boolean(inputs.hasStaleInputs)).toBe(false);
    expect(inputs.prerequisites[0]!.artifacts.every((a) => a.status === 'verified' && !a.needsRepair)).toBe(true);

    const readFile = await h.callIteration<{ content: string }>('iteration.handoff.read', {
      iterationId,
      taskId: 'T2',
      attemptNo: 1,
      refId: artFile.refId,
    });
    expect(readFile.content).toBe(reportText);

    const readDirItem = await h.callIteration<{ content: string }>('iteration.handoff.read', {
      iterationId,
      taskId: 'T2',
      attemptNo: 1,
      refId: artDir.refId,
      subPath: 'item.txt',
    });
    expect(readDirItem.content).toBe(bundleItemText);

    // 3. WebUI Outcomes preview & stream download succeed from fallback branch commit
    const view = await openOutcomesView(h);
    const prevFile = await view.callView<{ missing?: boolean; stale: boolean; content?: string }>(
      'ui.iteration.outcomes.preview',
      { iterationId, refId: artFile.refId },
    );
    expect(prevFile.missing).toBeFalsy();
    expect(prevFile.stale).toBe(false);
    expect(prevFile.content).toBe(reportText);

    const downloaded = await downloadStream(view.streams, view.opened.instance, view.sessionKey, {
      iterationId,
      refId: artFile.refId,
    });
    expect(downloaded.toString('utf8')).toBe(reportText);

    // 4. After human clears local edit and merges fallback branch back into main (deleting iteration/<name>),
    // artifacts MUST remain verifiable and readable from git.
    git('checkout', '--', 'shared.txt');
    const merged = await h.callIteration<{ merged: boolean }>('iteration.landing.fallback.merge', {
      iterationId,
    });
    expect(merged.merged).toBe(true);

    const vAfterMerge = await h.callIteration<{ status: string; needsRepair: boolean }>('iteration.artifact.verify', {
      iterationId,
      refId: artFile.refId,
    });
    expect(vAfterMerge).toMatchObject({ status: 'verified', needsRepair: false });

    const prevAfterMerge = await view.callView<{ missing?: boolean; stale: boolean; content?: string }>(
      'ui.iteration.outcomes.preview',
      { iterationId, refId: artFile.refId },
    );
    expect(prevAfterMerge.missing).toBeFalsy();
    expect(prevAfterMerge.stale).toBe(false);
    expect(prevAfterMerge.content).toBe(reportText);

    const wtEntries = fs.existsSync(path.join(repoDir, '.worktrees'))
      ? fs.readdirSync(path.join(repoDir, '.worktrees'))
      : [];
    expect(wtEntries.filter((e) => e.startsWith('iter-read-'))).toEqual([]);
  }, 60_000);
});
