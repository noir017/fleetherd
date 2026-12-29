/**
 * Iteration Outcomes Tab & Artifact Stream Integration Tests (I44 / D2b).
 *
 * Runs the real fleetherd Daemon + compiled `plugins/iteration/bin/iteration`
 * through `daemon.gatewayPlugins().views()` to verify:
 * 1. `ui.iteration.outcomes` separates waived vs undelivered, does not count pending_accept
 *    as accepted, flags stale verification when artifact manifest hash diverges, and returns
 *    C7b completion summaries.
 * 2. `ui.iteration.outcomes.preview` serves markdown, text, image, directory, git_commit, and
 *    link previews via workspace RPCs, and rejects cross-iteration refIds.
 * 3. `ui.iteration.outcomes.diff` returns unified diff and landing failure info.
 * 4. `ui.iteration.outcomes.accept-batch` accepts ready tasks and rejects stale tasks.
 * 5. `views.openStream` / `views.attachStream` (`artifact-download`) streams fresh artifacts
 *    and rejects expired / modified artifacts whose SHA-256 no longer matches.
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

async function openOutcomesView(h: IterationTestHarness, sessionKey = 'web:d2b-human') {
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

describe('Iteration D2b outcomes view RPCs and views.stream artifact transfer', () => {
  it('separates waived/undelivered/pending_accept, flags stale verification, previews all 4 kinds, diffs, batch-accepts, and blocks expired downloads', async () => {
    const h = await bootHarness();
    const grant = await h.approveScopeGrantByClick({
      roots: [h.workDir],
      purposes: ['execution', 'review', 'landing'],
    });

    // Create real workspace artifacts + a git commit in h.workDir
    const mdContent = '# Report\n\n<script>alert(1)</script>\n\n[safe](https://example.com)\n';
    const mdPath = path.join(h.workDir, 'report.md');
    fs.writeFileSync(mdPath, mdContent, 'utf8');
    const mdDigest = sha256Hex(mdContent);

    // 1x1 valid PNG
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    );
    const pngPath = path.join(h.workDir, 'chart.png');
    fs.writeFileSync(pngPath, pngBytes);
    const pngDigest = sha256Hex(pngBytes);

    // 6 MiB binary artifact (> 5 MiB) to verify chunked streaming download without 512 KiB cap
    const bigBytes = Buffer.alloc(6 * 1024 * 1024);
    for (let i = 0; i < bigBytes.length; i += 1) {
      bigBytes[i] = (i * 29 + 11) & 0xff;
    }
    fs.writeFileSync(path.join(h.workDir, 'big-bundle.bin'), bigBytes);
    const bigDigest = sha256Hex(bigBytes);

    const outDir = path.join(h.workDir, 'bundle');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'notes.txt'), 'bundle notes\n', 'utf8');

    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: h.workDir, encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(h.workDir, 'feature.ts'), 'export const answer = 42;\n', 'utf8');
    execFileSync('git', ['add', 'feature.ts'], { cwd: h.workDir });
    execFileSync(
      'git',
      ['-c', 'user.name=iter-it', '-c', 'user.email=iter-it@example.test', 'commit', '-qm', 'add feature'],
      { cwd: h.workDir },
    );
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: h.workDir, encoding: 'utf8' }).trim();

    h.seedIterationAndTasks({
      iterationId: 'iter-d2b-1',
      title: 'D2b Outcomes Integration',
      direction: 'Verify outcomes tab, preview, diff, batch accept, and stream download',
      status: 'running',
      tasks: [
        { id: 'T1', title: 'Verified markdown & image', status: 'pending_accept', priority: 30 },
        { id: 'T2', title: 'Waived directory & link', status: 'pending_accept', priority: 25 },
        { id: 'T3', title: 'Stale verdict task', status: 'pending_accept', priority: 20 },
        { id: 'T4', title: 'Undelivered task', status: 'queued', priority: 10 },
        { id: 'T5', title: 'Already accepted code task', status: 'accepted', priority: 15 },
      ],
    });
    h.seedIterationAndTasks({
      iterationId: 'iter-d2b-other',
      title: 'Other Iteration',
      status: 'running',
      tasks: [{ id: 'OT1', title: 'Other task', status: 'pending_accept', priority: 10 }],
    });

    const db = openSqlite(h.iterationDbPath);
    const now = Date.now();
    try {
      db.prepare(
        `UPDATE tasks SET current_attempt = 1 WHERE iteration_id = 'iter-d2b-1' AND id IN ('T1', 'T2', 'T3', 'T5')`,
      ).run();
      db.prepare(
        `INSERT INTO landing_configs (iteration_id, host, repo_root, target_ref, grant_id, updated_at)
         VALUES (?, 'local', ?, 'main', ?, ?)`,
      ).run('iter-d2b-1', h.workDir, grant.grantId, now);

      const insertArt = db.prepare(
        `INSERT INTO task_artifacts (
          ref_id, iteration_id, task_id, attempt_no, kind, title, host, workspace_root,
          rel_path, commit_sha, link_url, digest, size_bytes, mtime_ms, file_count,
          status, last_check_note, created_at, updated_at, verified_at
        ) VALUES (?, ?, ?, 1, ?, ?, 'local', ?, ?, ?, ?, ?, ?, ?, ?, 'verified', '', ?, ?, ?)`,
      );
      insertArt.run('art-md', 'iter-d2b-1', 'T1', 'file', 'Report', h.workDir, 'report.md', '', '', mdDigest, Buffer.byteLength(mdContent), now, 0, now, now, now);
      insertArt.run('art-png', 'iter-d2b-1', 'T1', 'file', 'Chart', h.workDir, 'chart.png', '', '', pngDigest, pngBytes.length, now, 0, now, now, now);
      insertArt.run('art-big', 'iter-d2b-1', 'T1', 'file', 'Large bundle', h.workDir, 'big-bundle.bin', '', '', bigDigest, bigBytes.length, now, 0, now, now, now);
      insertArt.run('art-dir', 'iter-d2b-1', 'T1', 'directory', 'Bundle', h.workDir, 'bundle', '', '', '', 0, now, 1, now, now, now);
      insertArt.run('art-link', 'iter-d2b-1', 'T2', 'link', 'External doc', '', '', '', 'https://example.com/spec', '', 0, now, 0, now, now, now);
      insertArt.run('art-stale', 'iter-d2b-1', 'T3', 'file', 'Changed report', h.workDir, 'report.md', '', '', mdDigest, Buffer.byteLength(mdContent), now, 0, now, now, now);
      insertArt.run('art-git', 'iter-d2b-1', 'T5', 'git_commit', 'Feature commit', h.workDir, '', headSha, '', '', 0, now, 0, now, now, now);
      insertArt.run('art-other', 'iter-d2b-other', 'OT1', 'file', 'Other file', h.workDir, 'report.md', '', '', mdDigest, Buffer.byteLength(mdContent), now, 0, now, now, now);

      const insertVerif = db.prepare(
        `INSERT INTO verification_runs (
          iteration_id, task_id, verification_no, attempt_no, policy_mode, decision_source,
          outcome, control_status, artifact_manifest_hash, verdict_summary, evidence_json,
          findings_json, created_at, updated_at, finished_at
        ) VALUES (?, ?, 1, 1, 'all', 'policy', ?, 'finished', ?, ?, ?, '[]', ?, ?, ?)`,
      );
      // T2 waived
      insertVerif.run('iter-d2b-1', 'T2', 'waived', '', 'Waived by rule', '[]', now, now, now);
      // T3 passed against an old manifest hash -> stale!
      insertVerif.run('iter-d2b-1', 'T3', 'passed', 'old-manifest-hash-does-not-match', 'Passed old version', '["old check"]', now, now, now);

      // T5 landing record with failed_check output
      db.prepare(
        `INSERT INTO landing_runs (
          id, iteration_id, task_id, attempt_no, repo_key, host, repo_root, target_ref,
          grant_id, task_branch, task_head_commit, base_target_commit, landed_commit,
          state, conflict_files_json, failed_command, failure_reason, failure_output,
          created_at, updated_at
        ) VALUES (?, 'iter-d2b-1', 'T5', 1, 'repo-1', 'local', ?, 'main', ?, 'iter/t5', ?, ?, ?, 'failed_check', '[]', 'npm test', 'check_failed', 'FAIL expected 1 to be 2', ?, ?)`,
      ).run('land-1', h.workDir, grant.grantId, headSha, baseSha, headSha, now, now);

      // C7b completion summary
      db.prepare(
        `INSERT INTO iteration_completion_summaries (
          iteration_id, active, stop_reason, stop_detail, succeeded_count, failed_count,
          waiting_human_count, skipped_or_cancelled_count, total_tasks, total_tokens,
          summary_text, completed_at
        ) VALUES ('iter-d2b-1', 1, 'queue_drained', 'All done', 1, 0, 3, 0, 5, 12345, 'Wrap-up complete', ?)`,
      ).run(now);
    } finally {
      db.close();
    }

    const { opened, callView, streams, sessionKey } = await openOutcomesView(h);

    // 1. ui.iteration.outcomes
    const outcomes = await callView<{
      counts: {
        totalTasks: number;
        acceptedCount: number;
        pendingAcceptCount: number;
        waivedCount: number;
        undeliveredCount: number;
        staleCount: number;
      };
      completionSummary?: { stopReason: string; totalTokens: number; summaryText: string };
      tasks: Array<{
        taskId: string;
        deliveryState: string;
        verification: { state: string; stale: boolean };
        acceptance: { canAccept: boolean; expectedManifestHash?: string };
      }>;
    }>('ui.iteration.outcomes', { iterationId: 'iter-d2b-1' });

    expect(outcomes.counts.totalTasks).toBe(5);
    expect(outcomes.counts.acceptedCount).toBe(1); // Only T5; pending_accept T1/T2/T3 are NOT counted as accepted
    expect(outcomes.counts.pendingAcceptCount).toBe(3);
    expect(outcomes.counts.waivedCount).toBe(1);
    expect(outcomes.counts.undeliveredCount).toBe(1);
    expect(outcomes.counts.staleCount).toBe(1);
    expect(outcomes.completionSummary?.stopReason).toBe('queue_drained');
    expect(outcomes.completionSummary?.totalTokens).toBe(12345);

    const byId = new Map(outcomes.tasks.map((t) => [t.taskId, t]));
    expect(byId.get('T2')?.verification.state).toBe('waived');
    expect(byId.get('T2')?.deliveryState).toBe('pending_accept');
    expect(byId.get('T4')?.deliveryState).toBe('undelivered');
    expect(byId.get('T4')?.verification.state).toBe('none');
    expect(byId.get('T3')?.verification.stale).toBe(true);
    expect(byId.get('T3')?.acceptance.canAccept).toBe(false);

    // 2. ui.iteration.outcomes.preview across all 4 kinds + cross-iteration rejection
    const mdPrev = await callView<{ previewKind: string; content: string }>('ui.iteration.outcomes.preview', {
      iterationId: 'iter-d2b-1',
      refId: 'art-md',
    });
    expect(mdPrev.previewKind).toBe('markdown');
    expect(mdPrev.content).toContain('# Report');

    const imgPrev = await callView<{ previewKind: string; encoding: string; content: string }>('ui.iteration.outcomes.preview', {
      iterationId: 'iter-d2b-1',
      refId: 'art-png',
    });
    expect(imgPrev.previewKind).toBe('image');
    expect(imgPrev.encoding).toBe('base64');
    expect(imgPrev.content).toBe(pngBytes.toString('base64'));

    const dirPrev = await callView<{ previewKind: string; entries: Array<{ name: string }> }>('ui.iteration.outcomes.preview', {
      iterationId: 'iter-d2b-1',
      refId: 'art-dir',
    });
    expect(dirPrev.previewKind).toBe('directory');
    expect(dirPrev.entries.some((e) => e.name === 'notes.txt')).toBe(true);

    const commitPrev = await callView<{ previewKind: string; content: string }>('ui.iteration.outcomes.preview', {
      iterationId: 'iter-d2b-1',
      refId: 'art-git',
    });
    expect(commitPrev.previewKind).toBe('git_commit');
    expect(commitPrev.content).toContain('feature.ts');

    const linkPrev = await callView<{ previewKind: string; linkUrl: string }>('ui.iteration.outcomes.preview', {
      iterationId: 'iter-d2b-1',
      refId: 'art-link',
    });
    expect(linkPrev.previewKind).toBe('link');
    expect(linkPrev.linkUrl).toBe('https://example.com/spec');

    // Cross-iteration artifact refId must be rejected
    await expect(
      callView('ui.iteration.outcomes.preview', {
        iterationId: 'iter-d2b-1',
        refId: 'art-other',
      }),
    ).rejects.toThrow();

    // 3. ui.iteration.outcomes.diff
    const diffRes = await callView<{ diff: string; failedCommand: string; failureOutput: string }>(
      'ui.iteration.outcomes.diff',
      { iterationId: 'iter-d2b-1', taskId: 'T5' },
    );
    expect(diffRes.diff).toContain('export const answer = 42;');
    expect(diffRes.failedCommand).toBe('npm test');
    expect(diffRes.failureOutput).toContain('FAIL expected 1 to be 2');

    // 4. views.stream fresh artifact download succeeds
    const streamOpen = await streams.openStream({
      instance: opened.instance,
      sessionKey,
      purpose: 'artifact-download',
      mode: 'download',
      params: { iterationId: 'iter-d2b-1', refId: 'art-md' },
    });
    expect(streamOpen.ok).toBe(true);
    if (!streamOpen.ok) throw new Error('expected streamOpen.ok');
    expect(streamOpen.filename).toBe('report.md');

    const att = streams.attachStream(streamOpen.streamId, sessionKey, 'download');
    expect(att).toBeDefined();
    const downloaded = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => reject(new Error('download stream timed out')), 5000);
      att!.onFrame((frame) => chunks.push(frame));
      att!.onClose((_reason, isErr) => {
        clearTimeout(timer);
        if (isErr) reject(new Error(`stream closed with error: ${_reason}`));
        else resolve(Buffer.concat(chunks));
      });
    });
    expect(downloaded.toString('utf8')).toBe(mdContent);

    // 4b. views.stream 6 MiB artifact downloads in chunks with exact byte & SHA-256 match
    const bigOpen = await streams.openStream({
      instance: opened.instance,
      sessionKey,
      purpose: 'artifact-download',
      mode: 'download',
      params: { iterationId: 'iter-d2b-1', refId: 'art-big' },
    });
    expect(bigOpen.ok).toBe(true);
    if (!bigOpen.ok) throw new Error('expected bigOpen.ok');
    expect(bigOpen.filename).toBe('big-bundle.bin');

    const bigAtt = streams.attachStream(bigOpen.streamId, sessionKey, 'download');
    expect(bigAtt).toBeDefined();
    const bigHash = await new Promise<{ bytes: number; sha256: string }>((resolve, reject) => {
      const hasher = crypto.createHash('sha256');
      let bytes = 0;
      const timer = setTimeout(() => reject(new Error('6 MiB download stream timed out')), 30_000);
      bigAtt!.onFrame((frame) => {
        hasher.update(frame);
        bytes += frame.length;
      });
      bigAtt!.onClose((_reason, isErr) => {
        clearTimeout(timer);
        if (isErr) reject(new Error(`6 MiB stream closed with error: ${_reason}`));
        else resolve({ bytes, sha256: hasher.digest('hex') });
      });
    });
    expect(bigHash.bytes).toBe(bigBytes.length);
    expect(bigHash.sha256).toBe(bigDigest);

    // 5. Modify file on disk -> expired/stale download MUST be rejected
    fs.writeFileSync(mdPath, '# Tampered after delivery\n', 'utf8');
    const staleOpen = await streams.openStream({
      instance: opened.instance,
      sessionKey,
      purpose: 'artifact-download',
      mode: 'download',
      params: { iterationId: 'iter-d2b-1', refId: 'art-md' },
    });
    expect(staleOpen.ok).toBe(false);
    if (!staleOpen.ok) {
      expect(staleOpen.error).toMatch(/artifact_stale|changed/i);
    }

    // 6. Batch accept T2 (waived, fresh); T3 (stale verdict) should fail
    // Bind T2's waived verification record to its current manifest hash (as StartVerification does in production).
    const t2Hash = byId.get('T2')?.acceptance.expectedManifestHash ?? '';
    expect(t2Hash).toBeTruthy();
    const db2 = openSqlite(h.iterationDbPath);
    try {
      db2
        .prepare(`UPDATE verification_runs SET artifact_manifest_hash = ? WHERE iteration_id = 'iter-d2b-1' AND task_id = 'T2'`)
        .run(t2Hash);
    } finally {
      db2.close();
    }

    const batch = await callView<{
      acceptedCount: number;
      failedCount: number;
      results: Array<{ taskId: string; ok: boolean; error?: string }>;
    }>('ui.iteration.outcomes.accept-batch', {
      iterationId: 'iter-d2b-1',
      items: [
        { taskId: 'T2', expectedManifestHash: t2Hash },
        { taskId: 'T3', expectedManifestHash: byId.get('T3')?.acceptance.expectedManifestHash },
      ],
      reason: 'Batch check',
    });
    expect(batch.results.find((r) => r.taskId === 'T2'), JSON.stringify(batch.results)).toMatchObject({ ok: true });
    expect(batch.acceptedCount).toBe(1);
    expect(batch.failedCount).toBe(1);
    expect(batch.results.find((r) => r.taskId === 'T3')?.ok).toBe(false);
  });
});
