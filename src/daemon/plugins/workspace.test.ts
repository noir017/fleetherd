import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { secretEnvNames, setSecretEnvNames } from '../../config/env-expand.js';
import type { RemoteHost } from '../../remote/host.js';
import { localWorkspace, WorkspaceConflictError, type Workspace, type WorkspaceRunResult } from '../workspace.js';
import { createPluginCapabilityRegistry } from './capabilities.js';
import { PROTOCOL_ERROR_CODES } from './protocol.js';
import { PluginRpcError } from './rpc.js';
import {
  PluginWorkspaceService,
  WORKSPACE_EXEC_CAPABILITY,
  WORKSPACE_FILES_CAPABILITY,
  WORKSPACE_METHODS,
  registerWorkspaceExecCapability,
  registerWorkspaceFilesCapability,
} from './workspace.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

/** A host without links, asked where paths lead (`placesOf`): each to itself. */
function placesWithoutLinks(argv: readonly string[]): WorkspaceRunResult | undefined {
  if (argv[3] !== 'fleetherd' || !['follow', 'entry'].includes(argv[4] ?? '')) return undefined;
  const output = Buffer.from(argv.slice(5).map((p) => `${p}\0none\x000\0`).join(''));
  return { code: 0, output, stderr: '', truncated: false, timedOut: false };
}

function expectRpcError(
  err: unknown,
  code: number,
  reason: string
): PluginRpcError {
  expect(err).toBeInstanceOf(PluginRpcError);
  const rpc = err as PluginRpcError;
  expect(rpc.code).toBe(code);
  expect((rpc.data as { reason?: string } | undefined)?.reason).toBe(reason);
  return rpc;
}

describe('PluginWorkspaceService (I15 & I16)', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const d of dirs.splice(0)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  function setupLocal(): {
    baseDir: string;
    allowedRoot: string;
    outsideDir: string;
    service: PluginWorkspaceService;
  } {
    const baseDir = makeTempDir('fl-ws-base-');
    const allowedRoot = makeTempDir('fl-ws-root-');
    const outsideDir = makeTempDir('fl-ws-out-');
    dirs.push(baseDir, allowedRoot, outsideDir);

    const service = new PluginWorkspaceService({
      baseDir,
      allowedRoots: { local: [allowedRoot] },
      redact: (text) => text.replace(/TOP_SECRET_VALUE/g, '***'),
    });
    return { baseDir, allowedRoot, outsideDir, service };
  }

  it('rejects unauthorized roots, unknown hosts, wrong host assertions, and escaping paths (I15)', async () => {
    const { allowedRoot, outsideDir, service } = setupLocal();

    await expect(
      service.open('plugin-a', { host: 'local', root: outsideDir })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'unauthorized_root');
      return true;
    });

    await expect(
      service.open('plugin-a', { host: 'ghost-host', root: '/srv/app' })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'unknown_host');
      return true;
    });

    const opened = await service.open('plugin-a', { host: 'local', root: allowedRoot });
    expect(opened.host).toBe('local');
    expect(opened.root).toBe(fs.realpathSync(allowedRoot));

    await expect(
      service.stat('plugin-a', { workspaceRef: opened.workspaceRef, host: 'other-host', path: '.' })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'host_mismatch');
      return true;
    });

    await expect(
      service.stat('plugin-b', { workspaceRef: opened.workspaceRef, path: '.' })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'unknown_workspace_ref');
      return true;
    });

    await expect(
      service.stat('plugin-a', { workspaceRef: opened.workspaceRef, path: '../outside.txt' })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'path_outside_workspace');
      return true;
    });

    fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'nope', 'utf8');
    fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(allowedRoot, 'escape-link'));
    await expect(
      service.readFile('plugin-a', { workspaceRef: opened.workspaceRef, path: 'escape-link' })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'path_outside_workspace');
      return true;
    });
  });

  it('asks git where a repository begins only for a directory that no allowed one contains', async () => {
    const baseDir = makeTempDir('fl-ws-auth-base-');
    const repo = makeTempDir('fl-ws-auth-repo-');
    const other = makeTempDir('fl-ws-auth-other-');
    dirs.push(baseDir, repo, other);
    initGitRepo(repo);
    const app = path.join(repo, 'app');
    fs.mkdirSync(app);
    fs.mkdirSync(path.join(repo, 'lib'));

    const asked: string[] = [];
    const service = new PluginWorkspaceService({
      baseDir,
      allowedRoots: { local: [other, app, app] },
      workspaceFor: (_host, root) => {
        const ws = localWorkspace(root);
        return {
          ...ws,
          run: (argv, opts) => {
            if (argv.includes('--show-toplevel')) asked.push(argv[2] ?? '');
            return ws.run(argv, opts);
          },
        };
      },
    });

    const inside = await service.open('plugin-a', { host: 'local', root: app });
    await service.stat('plugin-a', { workspaceRef: inside.workspaceRef, path: '.' });
    expect(asked).toEqual([]);

    // The repository around an allowed directory is allowed as before; what is outside it is not.
    const lib = await service.open('plugin-a', { host: 'local', root: path.join(repo, 'lib') });
    expect(lib.root).toBe(fs.realpathSync(path.join(repo, 'lib')));
    expect(asked).toEqual([fs.realpathSync(other), fs.realpathSync(app)]);
    await expect(service.open('plugin-a', { host: 'local', root: baseDir })).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'unauthorized_root');
      return true;
    });
  });

  it('supports version-checked writes and rejects stale versions (I15)', async () => {
    const { allowedRoot, service } = setupLocal();
    const { workspaceRef } = await service.open('plugin-a', { host: 'local', root: allowedRoot });

    await service.mkdirp('plugin-a', { workspaceRef, path: 'sub/dir' });
    const created = await service.writeFile('plugin-a', {
      workspaceRef,
      path: 'sub/dir/note.txt',
      content: 'v1',
      expect: { missing: true },
    });
    expect(created.size).toBe(2);

    const read1 = await service.readFile('plugin-a', { workspaceRef, path: 'sub/dir/note.txt' });
    expect(read1.content).toBe('v1');
    expect(read1.sha256).toBe(created.sha256);

    const updated = await service.writeFile('plugin-a', {
      workspaceRef,
      path: 'sub/dir/note.txt',
      content: 'v2-longer',
      expect: { sha256: read1.sha256, size: read1.size, mtimeMs: read1.mtimeMs },
    });
    expect(updated.size).toBe(9);

    // Stale version write using old sha256/size must fail with version_conflict
    await expect(
      service.writeFile('plugin-a', {
        workspaceRef,
        path: 'sub/dir/note.txt',
        content: 'v3-stale',
        expect: { sha256: read1.sha256, size: read1.size },
      })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.INVALID_PARAMS, 'version_conflict');
      return true;
    });

    await service.rename('plugin-a', {
      workspaceRef,
      from: 'sub/dir/note.txt',
      to: 'sub/dir/renamed.txt',
    });
    const list = await service.listDir('plugin-a', { workspaceRef, path: 'sub/dir' });
    expect(list.entries.map((e) => e.name)).toContain('renamed.txt');

    const removed = await service.remove('plugin-a', { workspaceRef, path: 'sub/dir/renamed.txt' });
    expect(removed.removed).toBe(true);
    expect(service.close('plugin-a', { workspaceRef }).closed).toBe(true);
  });

  it('supports remote workspaces and enforces remote root boundaries (I15)', async () => {
    const baseDir = makeTempDir('fl-ws-rem-base-');
    const backingDir = makeTempDir('fl-ws-rem-backing-');
    dirs.push(baseDir, backingDir);
    const localBacking = localWorkspace(backingDir);

    const fakeRemoteWs: Workspace = {
      ...localBacking,
      host: 'build-box',
      root: '/srv/project',
      run: async (argv) => {
        const places = placesWithoutLinks(argv);
        if (places) return places;
        if (argv[0] === 'sh' && argv[1] === '-c' && argv[2]?.includes('pwd -P')) {
          const target = argv[4] ?? '';
          if (target === '/srv/project' || target === '/srv/project/app') {
            return { code: 0, output: Buffer.from(`${target}\n`), stderr: '', truncated: false, timedOut: false };
          }
          if (target === '/etc') {
            return { code: 0, output: Buffer.from('/etc\n'), stderr: '', truncated: false, timedOut: false };
          }
          return { code: 1, output: Buffer.alloc(0), stderr: 'not found', truncated: false, timedOut: false };
        }
        return { code: 1, output: Buffer.alloc(0), stderr: '', truncated: false, timedOut: false };
      },
      writeFile: async (_p, _d, expectOpt) => {
        if (expectOpt.sha256 === '0'.repeat(64)) {
          throw new WorkspaceConflictError('stale remote file', true, 12, 1000);
        }
        return { mtimeMs: 2000, size: 5 };
      },
    };

    const service = new PluginWorkspaceService({
      baseDir,
      getHosts: () => ['build-box'],
      allowedRoots: { 'build-box': ['/srv/project'] },
      workspaceFor: (host) => (host === 'build-box' ? fakeRemoteWs : undefined),
    });

    await expect(
      service.open('plugin-a', { host: 'build-box', root: '/etc' })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'unauthorized_root');
      return true;
    });

    const opened = await service.open('plugin-a', { host: 'build-box', root: '/srv/project/app' });
    expect(opened.host).toBe('build-box');
    expect(opened.root).toBe('/srv/project/app');

    await expect(
      service.writeFile('plugin-a', {
        workspaceRef: opened.workspaceRef,
        host: 'build-box',
        path: 'a.txt',
        content: 'hello',
        expect: { sha256: '0'.repeat(64) },
      })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.INVALID_PARAMS, 'version_conflict');
      return true;
    });
  });

  it('enforces command grants, re-approval on change, deploy separation, env isolation, and redaction (I16)', async () => {
    const { allowedRoot, service } = setupLocal();
    const { workspaceRef, root } = await service.open('plugin-a', { host: 'local', root: allowedRoot });

    // Unapproved check fails
    await expect(
      service.exec(
        'plugin-a',
        { workspaceRef, kind: 'check', command: 'echo ok' },
        new AbortController().signal
      )
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'command_not_granted');
      return true;
    });

    // Grant check command
    service.grantCommand({
      pluginId: 'plugin-a',
      host: 'local',
      root,
      kind: 'check',
      command: 'echo "ok TOP_SECRET_VALUE $MY_CUSTOM_VAR ${FLEETHERD_SECRET_TEST:-none} ${UNIT_TEST_SECRET_ENV:-none}"',
    });

    // Secret env var in gateway process must not leak into child
    process.env.FLEETHERD_SECRET_TEST = 'leaked-gateway-env';
    process.env.UNIT_TEST_SECRET_ENV = 'leaked-registered-secret';
    const prevSecrets = [...secretEnvNames()];
    setSecretEnvNames([...prevSecrets, 'UNIT_TEST_SECRET_ENV']);
    try {
      const receipt = await service.exec(
        'plugin-a',
        {
          workspaceRef,
          kind: 'check',
          command: 'echo "ok TOP_SECRET_VALUE $MY_CUSTOM_VAR ${FLEETHERD_SECRET_TEST:-none} ${UNIT_TEST_SECRET_ENV:-none}"',
          env: { MY_CUSTOM_VAR: 'safe123' },
        },
        new AbortController().signal
      );
      expect(receipt.status).toBe('completed');
      expect(receipt.exitCode).toBe(0);
      expect(receipt.tail).toContain('ok *** safe123 none none');
      expect(receipt.tail).not.toContain('TOP_SECRET_VALUE');
      expect(receipt.tail).not.toContain('leaked-gateway-env');
      expect(receipt.tail).not.toContain('leaked-registered-secret');

      // Querying receipt works for owning plugin, fails for other plugin
      expect(service.execReceipt('plugin-a', { execId: receipt.execId }).status).toBe('completed');
      expect(() => service.execReceipt('plugin-b', { execId: receipt.execId })).toThrow(PluginRpcError);
    } finally {
      delete process.env.FLEETHERD_SECRET_TEST;
      delete process.env.UNIT_TEST_SECRET_ENV;
      setSecretEnvNames(prevSecrets);
    }

    // Forbidden env key in overlay is rejected
    await expect(
      service.exec(
        'plugin-a',
        {
          workspaceRef,
          kind: 'check',
          command: 'echo "ok TOP_SECRET_VALUE $MY_CUSTOM_VAR ${FLEETHERD_SECRET_TEST:-none} ${UNIT_TEST_SECRET_ENV:-none}"',
          env: { NODE_OPTIONS: '--require /tmp/evil.js' },
        },
        new AbortController().signal
      )
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'forbidden_env_key');
      return true;
    });

    // Modified command requires re-approval
    await expect(
      service.exec(
        'plugin-a',
        { workspaceRef, kind: 'check', command: 'echo changed' },
        new AbortController().signal
      )
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'command_changed_reapproval_required');
      return true;
    });

    // Deploy requires dedicated deploy grant
    await expect(
      service.exec(
        'plugin-a',
        { workspaceRef, kind: 'deploy', command: 'echo deploy' },
        new AbortController().signal
      )
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'deploy_grant_required');
      return true;
    });

    service.grantCommand({
      pluginId: 'plugin-a',
      host: 'local',
      root,
      kind: 'deploy',
      command: 'echo deploy',
    });
    const deployReceipt = await service.exec(
      'plugin-a',
      { workspaceRef, kind: 'deploy', command: 'echo deploy' },
      new AbortController().signal
    );
    expect(deployReceipt.status).toBe('completed');
  });

  it('cancels running commands and preserves queryable cancellation receipt (I16)', async () => {
    const { allowedRoot, service } = setupLocal();
    const { workspaceRef, root } = await service.open('plugin-a', { host: 'local', root: allowedRoot });
    service.grantCommand({
      pluginId: 'plugin-a',
      host: 'local',
      root,
      kind: 'prepare',
      command: 'sleep 30',
    });

    const execId = 'exec-cancel-test-1';
    const running = service.exec(
      'plugin-a',
      { workspaceRef, kind: 'prepare', command: 'sleep 30', execId },
      new AbortController().signal
    );

    await new Promise((r) => setTimeout(r, 100));
    const cancelRes = service.execCancel('plugin-a', { execId, reason: 'user_stopped' });
    expect(cancelRes.cancelled).toBe(true);
    expect(cancelRes.status).toBe('cancelled');

    const finalReceipt = await running;
    expect(finalReceipt.status).toBe('cancelled');
    expect(finalReceipt.cancelled).toBe(true);
    expect(finalReceipt.cancelReason).toBe('user_stopped');
    expect(finalReceipt.finishedAt).toBeGreaterThanOrEqual(finalReceipt.startedAt);

    const queried = service.execReceipt('plugin-a', { execId });
    expect(queried.status).toBe('cancelled');
    expect(queried.cancelReason).toBe('user_stopped');
  });

  it('supports structured workspace.git and blocks forbidden subcommands/flags/escaping worktree paths (I16)', async () => {
    const { allowedRoot, service } = setupLocal();
    initGitRepo(allowedRoot);
    const { workspaceRef } = await service.open('plugin-a', { host: 'local', root: allowedRoot });

    const rev = await service.git('plugin-a', {
      workspaceRef,
      args: ['rev-parse', '--abbrev-ref', 'HEAD'],
    });
    expect(rev.exitCode).toBe(0);
    expect(rev.stdout.trim()).toBe('main');

    await expect(
      service.git('plugin-a', { workspaceRef, args: ['reset', '--hard'] })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'git_subcommand_forbidden');
      return true;
    });

    await expect(
      service.git('plugin-a', { workspaceRef, args: ['status', '-c', 'core.pager=cat'] })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'git_flag_forbidden');
      return true;
    });

    await expect(
      service.git('plugin-a', {
        workspaceRef,
        args: ['worktree', 'add', '-b', 'iter/test', '../escaped-wt', 'HEAD'],
      })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'path_outside_workspace');
      return true;
    });

    // Creating a branch via worktree add -b without a git grant is denied (F7).
    await expect(
      service.git('plugin-a', {
        workspaceRef,
        args: ['worktree', 'add', '-b', 'iter/test-1', '.worktrees/wt-1', 'HEAD'],
      })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'git_write_not_granted');
      return true;
    });

    service.approveScopeGrant({
      pluginId: 'plugin-a',
      scopeId: 'wt-basic',
      host: 'local',
      roots: [allowedRoot],
      git: { branchPrefixes: ['iter/'] },
    });

    const added = await service.git('plugin-a', {
      workspaceRef,
      args: ['worktree', 'add', '-b', 'iter/test-1', '.worktrees/wt-1', 'HEAD'],
    });
    expect(added.exitCode).toBe(0);

    const removed = await service.git('plugin-a', {
      workspaceRef,
      args: ['worktree', 'remove', '--force', '.worktrees/wt-1'],
    });
    expect(removed.exitCode).toBe(0);
  });

  it('registers workspace.files and workspace.exec capabilities on PluginCapabilityRegistry', () => {
    const { service } = setupLocal();
    const registry = createPluginCapabilityRegistry();
    registerWorkspaceFilesCapability(registry, service);
    registerWorkspaceExecCapability(registry, service);

    expect(registry.hasCapability(WORKSPACE_FILES_CAPABILITY)).toBe(true);
    expect(registry.hasCapability(WORKSPACE_EXEC_CAPABILITY)).toBe(true);

    const resolved = registry.resolveForManifest({
      capabilities: {
        required: [WORKSPACE_FILES_CAPABILITY],
        optional: [WORKSPACE_EXEC_CAPABILITY],
      },
    });
    expect(resolved.availableCapabilities).toEqual([
      WORKSPACE_EXEC_CAPABILITY,
      WORKSPACE_FILES_CAPABILITY,
    ]);
    expect(Object.keys(resolved.methods)).toContain(WORKSPACE_METHODS.open);
    expect(Object.keys(resolved.methods)).toContain(WORKSPACE_METHODS.exec);
    expect(Object.keys(resolved.methods)).toContain(WORKSPACE_METHODS.git);
  });

  it('routes remote exec through runRemoteBash without leaking local env (I16)', async () => {
    const baseDir = makeTempDir('fl-ws-rem-exec-');
    dirs.push(baseDir);
    let capturedEnv: Record<string, string> | undefined;
    const fakeRemoteHost = { id: 'build-box' } as unknown as RemoteHost;
    const fakeRemoteWs: Workspace = {
      ...localWorkspace(baseDir),
      host: 'build-box',
      root: '/srv/app',
      run: async (argv) => {
        const places = placesWithoutLinks(argv);
        if (places) return places;
        if (argv[0] === 'sh' && argv[4] === '/srv/app') {
          return { code: 0, output: Buffer.from('/srv/app\n'), stderr: '', truncated: false, timedOut: false };
        }
        return { code: 1, output: Buffer.alloc(0), stderr: '', truncated: false, timedOut: false };
      },
    };

    const service = new PluginWorkspaceService({
      baseDir,
      getHosts: () => ['build-box'],
      allowedRoots: { 'build-box': ['/srv/app'] },
      workspaceFor: (host) => (host === 'build-box' ? fakeRemoteWs : undefined),
      remoteHostFor: (host) => (host === 'build-box' ? fakeRemoteHost : undefined),
      runRemoteBash: async (_host, opts) => {
        capturedEnv = opts.env;
        return { exitCode: 0, timedOut: false, aborted: false, tail: 'remote-ok\n', bytes: 10 };
      },
    });

    const opened = await service.open('plugin-a', { host: 'build-box', root: '/srv/app' });
    service.grantCommand({
      pluginId: 'plugin-a',
      host: 'build-box',
      root: '/srv/app',
      kind: 'post',
      command: 'npm test',
    });

    const receipt = await service.exec(
      'plugin-a',
      { workspaceRef: opened.workspaceRef, host: 'build-box', kind: 'post', command: 'npm test', env: { CI: '1' } },
      new AbortController().signal
    );
    expect(receipt.status).toBe('completed');
    expect(receipt.tail).toBe('remote-ok\n');
    expect(capturedEnv).toEqual({ CI: '1' });
  });

  it('supports startup scope grant, worktree inheritance, restart persistence, human edit approval, task-scoped refusal, revocation, and separate deploy (decisions.md)', async () => {
    const { baseDir, allowedRoot, service } = setupLocal();
    const worktreeDir = path.join(allowedRoot, '.worktrees', 'iter-1-t1-a1');
    fs.mkdirSync(worktreeDir, { recursive: true });

    // 1. One-click startup approval covers root + prepare/check/post (never deploy).
    const scopeGrant = service.approveScopeGrant({
      pluginId: 'iteration',
      scopeId: 'iter-1',
      host: 'local',
      roots: [allowedRoot],
      commands: {
        prepare: ['echo prep'],
        check: ['echo test-v1'],
        post: ['echo post-merge'],
      },
    });

    // Repeated execution in repo root and inside worktree subdir passes with zero re-approval.
    const wtOpen = await service.open('iteration', {
      host: 'local',
      root: worktreeDir,
      grantId: scopeGrant.grantId,
    });
    for (const [kind, command] of [
      ['prepare', 'echo prep'],
      ['check', 'echo test-v1'],
      ['post', 'echo post-merge'],
      ['check', 'echo test-v1'],
    ] as const) {
      const r = await service.exec(
        'iteration',
        { workspaceRef: wtOpen.workspaceRef, kind, command },
        new AbortController().signal
      );
      expect(r.status).toBe('completed');
    }

    // 2. Deploy is still separately authorized even under an active startup scope grant.
    await expect(
      service.exec(
        'iteration',
        { workspaceRef: wtOpen.workspaceRef, kind: 'deploy', command: 'echo release' },
        new AbortController().signal
      )
    ).rejects.toSatisfy((e) => {
      const rpc = expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'deploy_grant_required');
      expect((rpc.data as { holdScope?: string }).holdScope).toBe('task');
      return true;
    });

    // 3. Agent changing a command outside approved scope fails with holdScope='task'; other approved tasks continue.
    await expect(
      service.exec(
        'iteration',
        { workspaceRef: wtOpen.workspaceRef, kind: 'check', command: 'echo agent-mutated' },
        new AbortController().signal
      )
    ).rejects.toSatisfy((e) => {
      const rpc = expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'command_changed_reapproval_required');
      expect((rpc.data as { holdScope?: string }).holdScope).toBe('task');
      return true;
    });
    const siblingRun = await service.exec(
      'iteration',
      { workspaceRef: wtOpen.workspaceRef, kind: 'prepare', command: 'echo prep' },
      new AbortController().signal
    );
    expect(siblingRun.status).toBe('completed');

    // 4. Human editing command = immediate approval.
    service.updateScopeCommandsByHuman(scopeGrant.grantId, { check: ['echo test-v2'] });
    const v2Run = await service.exec(
      'iteration',
      { workspaceRef: wtOpen.workspaceRef, kind: 'check', command: 'echo test-v2' },
      new AbortController().signal
    );
    expect(v2Run.status).toBe('completed');
    expect(v2Run.tail.trim()).toBe('test-v2');

    // 5. Gateway restart: fresh PluginWorkspaceService loads persisted grants and runs without human click.
    const restarted = new PluginWorkspaceService({
      baseDir,
      allowedRoots: { local: [allowedRoot] },
    });
    const reopened = await restarted.open('iteration', {
      host: 'local',
      root: worktreeDir,
      grantId: scopeGrant.grantId,
    });
    const afterRestart = await restarted.exec(
      'iteration',
      { workspaceRef: reopened.workspaceRef, kind: 'check', command: 'echo test-v2' },
      new AbortController().signal
    );
    expect(afterRestart.status).toBe('completed');
    expect(afterRestart.tail.trim()).toBe('test-v2');

    // 6. Revoking grant immediately blocks file ops and execs on that grant.
    expect(restarted.revokeGrant(scopeGrant.grantId)).toBe(true);
    await expect(
      restarted.stat('iteration', { workspaceRef: reopened.workspaceRef, path: '.' })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'grant_revoked');
      return true;
    });
    await expect(
      restarted.exec(
        'iteration',
        { workspaceRef: reopened.workspaceRef, kind: 'check', command: 'echo test-v2' },
        new AbortController().signal
      )
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'grant_revoked');
      return true;
    });
  });

  it('enforces grant-scoped git write boundaries: isolated merge, CAS fast-forward update-ref, opt-in push, and refuses force/history rewrite/other branches (I26)', async () => {
    const { baseDir, allowedRoot } = setupLocal();
    const bareRemote = path.join(baseDir, 'remote.git');
    fs.mkdirSync(bareRemote, { recursive: true });
    execFileSync('git', ['init', '--bare', bareRemote]);

    const repoDir = path.join(allowedRoot, 'repo-landing');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main', repoDir]);
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test User']);
    execFileSync('git', ['-C', repoDir, 'remote', 'add', 'origin', bareRemote]);
    fs.writeFileSync(path.join(repoDir, 'base.txt'), 'base\n', 'utf8');
    execFileSync('git', ['-C', repoDir, 'add', '.']);
    execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init']);
    execFileSync('git', ['-C', repoDir, 'push', '-u', 'origin', 'main']);
    const baseSha = execFileSync('git', ['-C', repoDir, 'rev-parse', 'refs/heads/main'], { encoding: 'utf8' }).trim();

    // Create a feature branch commit and a second unapproved branch.
    execFileSync('git', ['-C', repoDir, 'checkout', '-b', 'other']);
    const otherSha = execFileSync('git', ['-C', repoDir, 'rev-parse', 'refs/heads/other'], { encoding: 'utf8' }).trim();
    execFileSync('git', ['-C', repoDir, 'checkout', '-b', 'feat-1', 'main']);
    fs.writeFileSync(path.join(repoDir, 'feat.txt'), 'feat-1\n', 'utf8');
    execFileSync('git', ['-C', repoDir, 'add', '.']);
    execFileSync('git', ['-C', repoDir, 'commit', '-m', 'feat 1']);
    const featSha = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    execFileSync('git', ['-C', repoDir, 'checkout', 'main']);

    // Create a detached merge worktree for testing merge/update-ref.
    const service = new PluginWorkspaceService({
      baseDir,
      allowedRoots: { local: [allowedRoot] },
    });

    // Without any git write grant, merge, update-ref, and push are all refused.
    const noGrantOpen = await service.open('iteration', { host: 'local', root: repoDir });
    const addRes = await service.git('iteration', {
      workspaceRef: noGrantOpen.workspaceRef,
      args: ['worktree', 'add', '--detach', '.worktrees/merge-1', baseSha],
    });
    expect(addRes.exitCode).toBe(0);

    await expect(
      service.git('iteration', {
        workspaceRef: noGrantOpen.workspaceRef,
        cwd: '.worktrees/merge-1',
        args: ['merge', '--no-ff', '--no-edit', featSha],
      })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'git_write_not_granted');
      return true;
    });

    // Approve startup scope grant with targetBranches=['main'] and allowPush omitted (default false).
    const grantNoPush = service.approveScopeGrant({
      pluginId: 'iteration',
      scopeId: 'iter-git-1',
      host: 'local',
      roots: [repoDir],
      git: { targetBranches: ['main'] },
    });
    const opened = await service.open('iteration', {
      host: 'local',
      root: repoDir,
      grantId: grantNoPush.grantId,
    });

    // Merge in repo root (user checkout) is strictly forbidden.
    await expect(
      service.git('iteration', {
        workspaceRef: opened.workspaceRef,
        cwd: '.',
        args: ['merge', '--no-ff', '--no-edit', featSha],
      })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'git_merge_root_forbidden');
      return true;
    });

    // Merge inside isolated worktree succeeds.
    const mergeRes = await service.git('iteration', {
      workspaceRef: opened.workspaceRef,
      cwd: '.worktrees/merge-1',
      args: ['merge', '--no-ff', '--no-edit', '-m', 'merge feat-1', featSha],
    });
    expect(mergeRes.exitCode).toBe(0);
    const mergedSha = (
      await service.git('iteration', {
        workspaceRef: opened.workspaceRef,
        cwd: '.worktrees/merge-1',
        args: ['rev-parse', 'HEAD'],
      })
    ).stdout.trim();

    // Forbidden branch mutations via `git branch -f` / `-M` are rejected.
    for (const badBranchArgs of [
      ['branch', '-f', 'main', mergedSha],
      ['branch', '-M', 'other', 'main'],
    ]) {
      await expect(
        service.git('iteration', { workspaceRef: opened.workspaceRef, args: badBranchArgs })
      ).rejects.toSatisfy((e) => {
        expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'git_flag_forbidden');
        return true;
      });
    }

    // update-ref without CAS old-oid is refused.
    await expect(
      service.git('iteration', {
        workspaceRef: opened.workspaceRef,
        args: ['update-ref', 'refs/heads/main', mergedSha],
      })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'git_cas_required');
      return true;
    });

    // update-ref on unapproved branch is refused.
    await expect(
      service.git('iteration', {
        workspaceRef: opened.workspaceRef,
        args: ['update-ref', 'refs/heads/other', mergedSha, otherSha],
      })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'git_ref_not_granted');
      return true;
    });

    // update-ref delete is refused.
    await expect(
      service.git('iteration', {
        workspaceRef: opened.workspaceRef,
        args: ['update-ref', '-d', 'refs/heads/main', baseSha],
      })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'git_flag_forbidden');
      return true;
    });

    // update-ref CAS fast-forward on approved branch succeeds.
    const updRes = await service.git('iteration', {
      workspaceRef: opened.workspaceRef,
      args: ['update-ref', 'refs/heads/main', mergedSha, baseSha],
    });
    expect(updRes.exitCode).toBe(0);
    expect(
      execFileSync('git', ['-C', repoDir, 'rev-parse', 'refs/heads/main'], { encoding: 'utf8' }).trim()
    ).toBe(mergedSha);

    // update-ref attempting history rewind (mergedSha -> baseSha) is refused.
    await expect(
      service.git('iteration', {
        workspaceRef: opened.workspaceRef,
        args: ['update-ref', 'refs/heads/main', baseSha, mergedSha],
      })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'git_history_rewrite_forbidden');
      return true;
    });

    // Push is refused by default when allowPush is not approved.
    await expect(
      service.git('iteration', {
        workspaceRef: opened.workspaceRef,
        args: ['push', 'origin', 'refs/heads/main:refs/heads/main'],
      })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'git_push_not_granted');
      return true;
    });

    // Grant with allowPush=true permits non-force push to approved remote & branch, while still blocking force/delete/other.
    const grantPush = service.approveScopeGrant({
      pluginId: 'iteration',
      scopeId: 'iter-git-push',
      host: 'local',
      roots: [repoDir],
      git: { targetBranches: ['main'], allowPush: true, pushRemotes: ['origin'] },
    });
    const openedPush = await service.open('iteration', {
      host: 'local',
      root: repoDir,
      grantId: grantPush.grantId,
    });

    for (const [args, reason] of [
      [['push', '--force', 'origin', 'main'], 'git_flag_forbidden'],
      [['push', '-f', 'origin', 'main'], 'git_flag_forbidden'],
      [['push', 'origin', '+refs/heads/main:refs/heads/main'], 'git_force_push_forbidden'],
      [['push', 'origin', ':main'], 'git_force_push_forbidden'],
      [['push', 'origin', 'other'], 'git_ref_not_granted'],
      [['push', 'upstream', 'main'], 'git_remote_not_granted'],
    ] as const) {
      await expect(
        service.git('iteration', { workspaceRef: openedPush.workspaceRef, args: [...args] })
      ).rejects.toSatisfy((e) => {
        expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, reason);
        return true;
      });
    }

    const pushRes = await service.git('iteration', {
      workspaceRef: openedPush.workspaceRef,
      args: ['push', 'origin', 'refs/heads/main:refs/heads/main'],
    });
    expect(pushRes.exitCode).toBe(0);
    expect(
      execFileSync('git', ['--git-dir', bareRemote, 'rev-parse', 'refs/heads/main'], { encoding: 'utf8' }).trim()
    ).toBe(mergedSha);

    // Revoking the grant immediately blocks further git writes.
    service.revokeGrant(grantPush.grantId);
    await expect(
      service.git('iteration', {
        workspaceRef: openedPush.workspaceRef,
        args: ['push', 'origin', 'refs/heads/main:refs/heads/main'],
      })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'grant_revoked');
      return true;
    });
  });

  it('enforces grant-scoped fast-forward checkout updates in repo root (F5)', async () => {
    const { baseDir, allowedRoot } = setupLocal();
    const repoDir = path.join(allowedRoot, 'repo-ff');
    fs.mkdirSync(repoDir, { recursive: true });
    const git = (args: string[], cwd = repoDir) =>
      execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.com',
          GIT_COMMITTER_NAME: 'Test',
          GIT_COMMITTER_EMAIL: 'test@example.com',
        },
      }).trim();

    git(['init', '-b', 'main']);
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'base-a\n');
    fs.writeFileSync(path.join(repoDir, 'b.txt'), 'base-b\n');
    git(['add', '.']);
    git(['commit', '-m', 'init']);
    const baseSha = git(['rev-parse', 'HEAD']);

    git(['branch', 'other', baseSha]);
    git(['worktree', 'add', '--detach', '.worktrees/m1', baseSha]);
    fs.writeFileSync(path.join(repoDir, '.worktrees/m1/a.txt'), 'new-a\n');
    fs.writeFileSync(path.join(repoDir, '.worktrees/m1/c.txt'), 'new-c\n');
    git(['add', '.'], path.join(repoDir, '.worktrees/m1'));
    git(['commit', '-m', 'feat'], path.join(repoDir, '.worktrees/m1'));
    const newSha = git(['rev-parse', 'HEAD'], path.join(repoDir, '.worktrees/m1'));
    git(['worktree', 'remove', '--force', '.worktrees/m1']);

    const service = new PluginWorkspaceService({
      baseDir,
      allowedRoots: { local: [allowedRoot] },
    });

    // Without allowCheckoutFastForward, merge --ff-only in repo root is refused.
    const grantNoFF = service.approveScopeGrant({
      pluginId: 'iteration',
      scopeId: 'iter-ff-no',
      host: 'local',
      roots: [repoDir],
      git: { targetBranches: ['main'] },
    });
    const openedNoFF = await service.open('iteration', { host: 'local', root: repoDir, grantId: grantNoFF.grantId });
    await expect(
      service.git('iteration', { workspaceRef: openedNoFF.workspaceRef, cwd: '.', args: ['merge', '--ff-only', newSha] })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'git_checkout_ff_not_granted');
      return true;
    });

    // With allowCheckoutFastForward: true, non-ff / non-SHA / unapproved branch / detached / rebase / rewind are still refused.
    const grantFF = service.approveScopeGrant({
      pluginId: 'iteration',
      scopeId: 'iter-ff-yes',
      host: 'local',
      roots: [repoDir],
      git: { targetBranches: ['main'], allowCheckoutFastForward: true },
    });
    const openedFF = await service.open('iteration', { host: 'local', root: repoDir, grantId: grantFF.grantId });

    for (const badArgs of [
      ['merge', '--no-ff', newSha],
      ['merge', '--ff-only', 'main'],
      ['merge', '--ff-only', newSha, '--no-edit'],
      ['merge', '--ff-only', '--overwrite-ignore', newSha],
      ['merge', '--no-overwrite-ignore', newSha],
      ['merge', '--ff-only', '--no-overwrite-ignore', 'main'],
      ['merge', '--ff-only', '--no-overwrite-ignore', newSha, '--no-edit'],
      ['merge', '--ff-only', '0000000000000000000000000000000000000000'],
    ]) {
      await expect(
        service.git('iteration', { workspaceRef: openedFF.workspaceRef, cwd: '.', args: badArgs })
      ).rejects.toSatisfy((e) => {
        expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'git_merge_root_forbidden');
        return true;
      });
    }

    // Unapproved branch checked out -> refused.
    git(['checkout', 'other']);
    await expect(
      service.git('iteration', { workspaceRef: openedFF.workspaceRef, cwd: '.', args: ['merge', '--ff-only', newSha] })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'git_ref_not_granted');
      return true;
    });

    // Detached HEAD -> refused.
    git(['checkout', '--detach', baseSha]);
    await expect(
      service.git('iteration', { workspaceRef: openedFF.workspaceRef, cwd: '.', args: ['merge', '--ff-only', newSha] })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'git_checkout_not_on_branch');
      return true;
    });
    git(['checkout', 'main']);

    // Simulated in-progress merge (MERGE_HEAD present) -> refused.
    fs.writeFileSync(path.join(repoDir, '.git/MERGE_HEAD'), `${newSha}\n`);
    await expect(
      service.git('iteration', { workspaceRef: openedFF.workspaceRef, cwd: '.', args: ['merge', '--ff-only', newSha] })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'git_operation_in_progress');
      return true;
    });
    fs.unlinkSync(path.join(repoDir, '.git/MERGE_HEAD'));

    // Overlapping untracked c.txt -> git refuses without moving HEAD or overwriting c.txt.
    fs.writeFileSync(path.join(repoDir, 'c.txt'), 'human-c\n');
    const overlapRes = await service.git('iteration', {
      workspaceRef: openedFF.workspaceRef,
      cwd: '.',
      args: ['merge', '--ff-only', newSha],
    });
    expect(overlapRes.exitCode).not.toBe(0);
    expect(git(['rev-parse', 'HEAD'])).toBe(baseSha);
    expect(fs.readFileSync(path.join(repoDir, 'c.txt'), 'utf8')).toBe('human-c\n');
    // The same when git ignores c.txt, which it would otherwise overwrite without a word.
    fs.appendFileSync(path.join(repoDir, '.git/info/exclude'), 'c.txt\n');
    const ignoredRes = await service.git('iteration', {
      workspaceRef: openedFF.workspaceRef,
      cwd: '.',
      args: ['merge', '--ff-only', '--no-overwrite-ignore', newSha],
    });
    expect(ignoredRes.exitCode).not.toBe(0);
    expect(ignoredRes.stderr).toContain('c.txt');
    expect(git(['rev-parse', 'HEAD'])).toBe(baseSha);
    expect(fs.readFileSync(path.join(repoDir, 'c.txt'), 'utf8')).toBe('human-c\n');
    fs.unlinkSync(path.join(repoDir, 'c.txt'));

    // Unrelated unstaged + staged + untracked files are preserved byte-for-byte while HEAD/index/files advance.
    fs.writeFileSync(path.join(repoDir, 'b.txt'), 'human-b-unstaged\n');
    fs.writeFileSync(path.join(repoDir, 'staged.txt'), 'human-staged\n');
    git(['add', 'staged.txt']);
    fs.writeFileSync(path.join(repoDir, 'untracked.txt'), 'human-untracked\n');

    const okRes = await service.git('iteration', {
      workspaceRef: openedFF.workspaceRef,
      cwd: '.',
      args: ['merge', '--ff-only', '--no-overwrite-ignore', newSha],
    });
    expect(okRes.exitCode).toBe(0);
    expect(git(['rev-parse', 'HEAD'])).toBe(newSha);
    expect(fs.readFileSync(path.join(repoDir, 'a.txt'), 'utf8')).toBe('new-a\n');
    expect(fs.readFileSync(path.join(repoDir, 'c.txt'), 'utf8')).toBe('new-c\n');
    expect(fs.readFileSync(path.join(repoDir, 'b.txt'), 'utf8')).toBe('human-b-unstaged\n');
    expect(fs.readFileSync(path.join(repoDir, 'staged.txt'), 'utf8')).toBe('human-staged\n');
    expect(fs.readFileSync(path.join(repoDir, 'untracked.txt'), 'utf8')).toBe('human-untracked\n');

    // History rewind (newSha -> baseSha) is refused.
    await expect(
      service.git('iteration', { workspaceRef: openedFF.workspaceRef, cwd: '.', args: ['merge', '--ff-only', baseSha] })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'git_history_rewrite_forbidden');
      return true;
    });

    // Revoking grant blocks further checkout fast-forwards.
    service.revokeGrant(grantFF.grantId);
    await expect(
      service.git('iteration', { workspaceRef: openedFF.workspaceRef, cwd: '.', args: ['merge', '--ff-only', newSha] })
    ).rejects.toSatisfy((e) => {
      expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, 'grant_revoked');
      return true;
    });
  });

  it('takes back a fast-forward the branch lock stopped half way, and nothing else', async () => {
    const { baseDir, allowedRoot } = setupLocal();
    const repoDir = path.join(allowedRoot, 'repo-undo');
    fs.mkdirSync(repoDir, { recursive: true });
    const identity = { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' };
    const git = (args: string[], cwd = repoDir) =>
      execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...identity } }).trimEnd();
    const write = (name: string, text: string) => fs.writeFileSync(path.join(repoDir, name), text);
    git(['init', '-b', 'main']);
    for (const name of ['a.txt', 'mine.txt', 'staged.txt']) write(name, `base ${name}\n`);
    git(['add', '.']);
    git(['commit', '-m', 'init']);
    const base = git(['rev-parse', 'HEAD']);
    const wt = path.join(repoDir, '.worktrees/m');
    git(['worktree', 'add', '--detach', wt, base]);
    fs.writeFileSync(path.join(wt, 'a.txt'), 'new a\n');
    fs.writeFileSync(path.join(wt, 'c.txt'), 'new c\n');
    git(['add', '.'], wt);
    git(['commit', '-m', 'feat'], wt);
    const merged = git(['rev-parse', 'HEAD'], wt);
    git(['worktree', 'remove', '--force', wt]);

    const service = new PluginWorkspaceService({ baseDir, allowedRoots: { local: [allowedRoot] } });
    const open = async (allowCheckoutFastForward: boolean) => {
      const { grantId } = service.approveScopeGrant({
        pluginId: 'iteration',
        host: 'local',
        roots: [repoDir],
        git: { targetBranches: ['main'], allowCheckoutFastForward },
      });
      return (await service.open('iteration', { host: 'local', root: repoDir, grantId })).workspaceRef;
    };
    const workspaceRef = await open(true);
    const run = (args: string[], ref = workspaceRef) => service.git('iteration', { workspaceRef: ref, cwd: '.', args });
    const refused = async (args: string[], reason: string, ref = workspaceRef) =>
      expect(run(args, ref)).rejects.toSatisfy((e) => {
        expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, reason);
        return true;
      });
    const undo = ['read-tree', '-m', '-u', merged, 'HEAD'];

    write('mine.txt', 'being written\n');
    write('staged.txt', 'staged by the person\n');
    git(['add', 'staged.txt']);
    write('note.txt', 'not in git\n');
    const before = git(['status', '--porcelain=v1', '-uall']);

    for (const lock of ['refs/heads/main.lock', 'HEAD.lock']) {
      fs.writeFileSync(path.join(repoDir, '.git', lock), '');
      expect((await run(['merge', '--ff-only', merged])).exitCode).not.toBe(0);
      expect(git(['status', '--porcelain=v1', '-uall'])).not.toBe(before); // what git leaves behind
      expect((await run(undo)).exitCode).toBe(0);
      fs.unlinkSync(path.join(repoDir, '.git', lock));
      expect(git(['status', '--porcelain=v1', '-uall'])).toBe(before);
      expect(git(['rev-parse', 'HEAD'])).toBe(base);
    }
    expect(fs.readFileSync(path.join(repoDir, 'a.txt'), 'utf8')).toBe('base a.txt\n');
    expect(fs.existsSync(path.join(repoDir, 'c.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(repoDir, 'mine.txt'), 'utf8')).toBe('being written\n');
    expect(git(['show', ':staged.txt'])).toBe('staged by the person');

    for (const args of [
      ['read-tree', merged],
      ['read-tree', 'HEAD'],
      ['read-tree', '-m', '-u', 'main', 'HEAD'],
      ['read-tree', '-m', '-u', merged, base],
      ['read-tree', '--reset', '-u', merged, 'HEAD'],
      ['read-tree', '-m', '-u', merged, 'HEAD', '--prefix=x'],
      ['read-tree', '--index-output=/tmp/x', '-u', merged, 'HEAD'],
      ['read-tree', '-m', '-u', '0'.repeat(40), 'HEAD'],
    ]) {
      await refused(args, 'git_flag_forbidden');
    }
    await refused(['read-tree', '-m', '-u', base, 'HEAD'], 'git_nothing_to_undo');
    await refused(undo, 'git_checkout_ff_not_granted', await open(false));
    git(['checkout', '-q', '--detach']);
    await refused(undo, 'git_checkout_not_on_branch');
    git(['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(repoDir, '.git/MERGE_HEAD'), `${merged}\n`);
    await refused(undo, 'git_operation_in_progress');
  });

  it('supports ranged readFile with offset/maxBytes and full-file sha256 over 512 KiB', async () => {
    const { allowedRoot, service } = setupLocal();
    const { workspaceRef } = await service.open('plugin-a', { host: 'local', root: allowedRoot });

    // 1.2 MiB file (> 512 KiB single-frame limit)
    const total = 1_200_000;
    const payload = Buffer.alloc(total);
    for (let i = 0; i < total; i += 1) {
      payload[i] = (i * 31 + 7) & 0xff;
    }
    const expectedHash = createHash('sha256').update(payload).digest('hex');
    fs.writeFileSync(path.join(allowedRoot, 'big.bin'), payload);

    const st = await service.stat('plugin-a', { workspaceRef, path: 'big.bin', includeSha256: true });
    expect(st.exists).toBe(true);
    expect(st.size).toBe(total);
    expect(st.sha256).toBe(expectedHash);

    // Without offset, whole-file readFile still rejects > 512 KiB.
    await expect(service.readFile('plugin-a', { workspaceRef, path: 'big.bin' })).rejects.toThrow(/limit/);

    // With offset + maxBytes, stream-read in 256 KiB chunks and verify full sha256.
    const chunkSize = 256 * 1024;
    const hasher = createHash('sha256');
    let offset = 0;
    let chunks = 0;
    for (;;) {
      const res = await service.readFile('plugin-a', {
        workspaceRef,
        path: 'big.bin',
        offset,
        maxBytes: chunkSize,
        encoding: 'base64',
      });
      expect(res.offset).toBe(offset);
      expect(res.totalSize).toBe(total);
      const buf = Buffer.from(res.content, 'base64');
      expect(buf.length).toBe(res.size);
      hasher.update(buf);
      offset += buf.length;
      chunks += 1;
      if (res.eof) break;
    }
    expect(offset).toBe(total);
    expect(chunks).toBe(Math.ceil(total / chunkSize));
    expect(hasher.digest('hex')).toBe(expectedHash);

    // Offset at or past EOF returns empty slice with eof=true.
    const tail = await service.readFile('plugin-a', {
      workspaceRef,
      path: 'big.bin',
      offset: total + 100,
      maxBytes: 1024,
      encoding: 'base64',
    });
    expect(tail.size).toBe(0);
    expect(tail.eof).toBe(true);
  });

  it('falls back to a fixed committer identity for git merge when unconfigured, and preserves user config when set', async () => {
    const baseDir = makeTempDir('ws-git-id-base-');
    const allowedRoot = makeTempDir('ws-git-id-root-');
    const emptyHome = makeTempDir('ws-git-id-home-');
    const repoDir = path.join(allowedRoot, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    const gitWithId = (args: string[], cwd = repoDir) =>
      execFileSync(
        'git',
        ['-c', 'user.name=Init', '-c', 'user.email=init@example.test', ...args],
        { cwd, encoding: 'utf8' }
      ).trim();

    gitWithId(['init', '-b', 'main']);
    fs.writeFileSync(path.join(repoDir, 'base.txt'), 'base\n');
    gitWithId(['add', '.']);
    gitWithId(['commit', '-m', 'init']);
    const baseSha = gitWithId(['rev-parse', 'HEAD']);

    // Create two divergent branches to force real merge commits.
    gitWithId(['checkout', '-b', 'feat-a', baseSha]);
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'a\n');
    gitWithId(['add', '.']);
    gitWithId(['commit', '-m', 'feat-a']);
    const featASha = gitWithId(['rev-parse', 'HEAD']);

    gitWithId(['checkout', '-b', 'feat-b', baseSha]);
    fs.writeFileSync(path.join(repoDir, 'b.txt'), 'b\n');
    gitWithId(['add', '.']);
    gitWithId(['commit', '-m', 'feat-b']);
    const featBSha = gitWithId(['rev-parse', 'HEAD']);

    gitWithId(['checkout', 'main']);

    const service = new PluginWorkspaceService({
      baseDir,
      allowedRoots: { local: [allowedRoot] },
    });
    const grant = service.approveScopeGrant({
      pluginId: 'iteration',
      scopeId: 'iter-git-id',
      host: 'local',
      roots: [repoDir],
      git: { targetBranches: ['main'] },
    });
    const opened = await service.open('iteration', { host: 'local', root: repoDir, grantId: grant.grantId });

    const origHome = process.env.HOME;
    const origGlobal = process.env.GIT_CONFIG_GLOBAL;
    const origNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
    try {
      process.env.HOME = emptyHome;
      process.env.GIT_CONFIG_GLOBAL = path.join(emptyHome, '.gitconfig');
      process.env.GIT_CONFIG_NOSYSTEM = '1';

      // Case 1: No user.name/user.email configured -> falls back to fleetherd <fleetherd@local>.
      const wt1 = '.worktrees/m-fallback';
      const add1 = await service.git('iteration', {
        workspaceRef: opened.workspaceRef,
        cwd: '.',
        args: ['worktree', 'add', '--detach', wt1, baseSha],
      });
      expect(add1.exitCode).toBe(0);

      const merge1 = await service.git('iteration', {
        workspaceRef: opened.workspaceRef,
        cwd: wt1,
        args: ['merge', '--no-ff', '-m', 'merge feat-a', featASha],
      });
      expect(merge1.exitCode).toBe(0);
      const committer1 = gitWithId(['log', '-1', '--format=%cn <%ce>'], path.join(repoDir, wt1));
      expect(committer1).toBe('fleetherd <fleetherd@local>');

      // Case 2: User identity configured in repo -> preserved, not overwritten by fallback.
      gitWithId(['config', 'user.name', 'Alice Person']);
      gitWithId(['config', 'user.email', 'alice@example.test']);

      const wt2 = '.worktrees/m-user';
      const add2 = await service.git('iteration', {
        workspaceRef: opened.workspaceRef,
        cwd: '.',
        args: ['worktree', 'add', '--detach', wt2, baseSha],
      });
      expect(add2.exitCode).toBe(0);

      const merge2 = await service.git('iteration', {
        workspaceRef: opened.workspaceRef,
        cwd: wt2,
        args: ['merge', '--no-ff', '-m', 'merge feat-b', featBSha],
      });
      expect(merge2.exitCode).toBe(0);
      const committer2 = gitWithId(['log', '-1', '--format=%cn <%ce>'], path.join(repoDir, wt2));
      expect(committer2).toBe('Alice Person <alice@example.test>');
    } finally {
      if (origHome === undefined) delete process.env.HOME;
      else process.env.HOME = origHome;
      if (origGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = origGlobal;
      if (origNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
      else process.env.GIT_CONFIG_NOSYSTEM = origNoSystem;
    }
  });

  it('enforces grant-scoped branch and ref authorization across branch, worktree, symbolic-ref, merge, update-ref, push, tag, and bypasses (F7)', async () => {
    const { baseDir, allowedRoot } = setupLocal();
    const bareRemote = path.join(baseDir, 'f7-remote.git');
    fs.mkdirSync(bareRemote, { recursive: true });
    execFileSync('git', ['init', '--bare', bareRemote]);

    const repoDir = path.join(allowedRoot, 'repo-f7');
    fs.mkdirSync(repoDir, { recursive: true });
    const git = (args: string[], cwd = repoDir) =>
      execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test User']);
    git(['remote', 'add', 'origin', bareRemote]);
    fs.writeFileSync(path.join(repoDir, 'base.txt'), 'base\n', 'utf8');
    git(['add', '.']);
    git(['commit', '-m', 'init']);
    git(['push', '-u', 'origin', 'main']);
    const baseSha = git(['rev-parse', 'HEAD']);

    // Unapproved branch and a feature commit for merge/update-ref checks.
    git(['branch', 'other', baseSha]);
    git(['checkout', '-b', 'feat-src', 'main']);
    fs.writeFileSync(path.join(repoDir, 'feat.txt'), 'feat\n', 'utf8');
    git(['add', '.']);
    git(['commit', '-m', 'feat']);
    const featSha = git(['rev-parse', 'HEAD']);
    git(['checkout', 'main']);

    const service = new PluginWorkspaceService({
      baseDir,
      allowedRoots: { local: [allowedRoot] },
    });

    // Read-only git branch & symbolic-ref work even without a git grant.
    const noGrantOpen = await service.open('iteration', { host: 'local', root: repoDir });
    expect((await service.git('iteration', { workspaceRef: noGrantOpen.workspaceRef, args: ['branch'] })).exitCode).toBe(0);
    expect(
      (await service.git('iteration', { workspaceRef: noGrantOpen.workspaceRef, args: ['branch', '--show-current'] })).stdout.trim()
    ).toBe('main');
    expect(
      (await service.git('iteration', { workspaceRef: noGrantOpen.workspaceRef, args: ['branch', '--list', 'main'] })).exitCode
    ).toBe(0);
    expect(
      (await service.git('iteration', { workspaceRef: noGrantOpen.workspaceRef, args: ['symbolic-ref', '--short', 'HEAD'] })).stdout.trim()
    ).toBe('main');

    // Approve grant for exact targetBranches + scoped scratch branchPrefixes.
    const grant = service.approveScopeGrant({
      pluginId: 'iteration',
      scopeId: 'f7-scope',
      host: 'local',
      roots: [repoDir],
      git: {
        targetBranches: ['main', 'iteration/f7-fallback'],
        branchPrefixes: ['iter/f7/'],
        allowPush: true,
        pushRemotes: ['origin'],
      },
    });
    const { workspaceRef } = await service.open('iteration', {
      host: 'local',
      root: repoDir,
      grantId: grant.grantId,
    });

    const expectDenied = async (args: string[], reason: string, cwd?: string) => {
      await expect(
        service.git('iteration', { workspaceRef, ...(cwd ? { cwd } : {}), args })
      ).rejects.toSatisfy((e) => {
        expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, reason);
        return true;
      });
    };

    // 1. `git branch` create/delete/flag/bypass matrix
    for (const [args, reason] of [
      [['branch', 'unapproved', baseSha], 'git_ref_not_granted'],
      [['branch', '--', 'unapproved', baseSha], 'git_ref_not_granted'],
      [['branch', 'MAIN', baseSha], 'git_ref_not_granted'],
      [['branch', 'refs/heads/main', baseSha], 'git_ref_not_granted'],
      [['branch', 'REFS/HEADS/main', baseSha], 'git_ref_not_granted'],
      [['branch', 'refs/tags/v1', baseSha], 'git_ref_not_granted'],
      [['branch', 'HEAD', baseSha], 'git_ref_not_granted'],
      [['branch', 'head', baseSha], 'git_ref_not_granted'],
      [['branch', 'iter/other/t1', baseSha], 'git_ref_not_granted'],
      [['branch', 'iter/f7/../evil', baseSha], 'git_ref_not_granted'],
      [['branch', '-D', 'other'], 'git_ref_not_granted'],
      [['branch', '-D', '--', 'other'], 'git_ref_not_granted'],
      [['branch', '-D', 'iteration/f7-fallback', 'other'], 'git_ref_not_granted'],
      [['branch', '-d', 'refs/heads/main'], 'git_ref_not_granted'],
      [['branch', '-Df', 'main'], 'git_flag_forbidden'],
      [['branch', '-fD', 'main'], 'git_flag_forbidden'],
      [['branch', '-C', 'main', 'iteration/f7-fallback'], 'git_flag_forbidden'],
      [['branch', '-m', 'main', 'iteration/f7-fallback'], 'git_flag_forbidden'],
      [['branch', '--list', '-D', 'main'], 'git_flag_forbidden'],
    ] as const) {
      await expectDenied([...args], reason);
    }

    // Authorized branch create & delete succeed (both exact targetBranches and branchPrefixes).
    expect(
      (await service.git('iteration', { workspaceRef, args: ['branch', 'iteration/f7-fallback', baseSha] })).exitCode
    ).toBe(0);
    expect(
      (await service.git('iteration', { workspaceRef, args: ['branch', '-D', 'iteration/f7-fallback'] })).exitCode
    ).toBe(0);
    expect(
      (await service.git('iteration', { workspaceRef, args: ['branch', 'iter/f7/t1/a1', baseSha] })).exitCode
    ).toBe(0);
    expect(
      (await service.git('iteration', { workspaceRef, args: ['branch', '-D', 'iter/f7/t1/a1'] })).exitCode
    ).toBe(0);

    // 2. `git worktree add` & `remove` matrix
    for (const [args, reason] of [
      [['worktree', 'add', '-b', 'unapproved', '.worktrees/wt-bad', baseSha], 'git_ref_not_granted'],
      [['worktree', 'add', '-b', 'refs/heads/main', '.worktrees/wt-bad', baseSha], 'git_ref_not_granted'],
      [['worktree', 'add', '-b', 'MAIN', '.worktrees/wt-bad', baseSha], 'git_ref_not_granted'],
      [['worktree', 'add', '-b', 'iter/other/t1', '.worktrees/wt-bad', baseSha], 'git_ref_not_granted'],
      [['worktree', 'add', '-B', 'main', '.worktrees/wt-bad', baseSha], 'git_flag_forbidden'],
      [['worktree', 'add', '--orphan', '-b', 'iter/f7/o1', '.worktrees/wt-bad'], 'git_flag_forbidden'],
      [['worktree', 'add', '.worktrees/implicit-evil', baseSha], 'git_worktree_branch_required'],
      [['worktree', 'add', '.worktrees/implicit-evil'], 'git_worktree_branch_required'],
      [['worktree', 'add', '--', '.worktrees/implicit-evil', baseSha], 'git_worktree_branch_required'],
      [['worktree', 'remove', '--', '../outside'], 'path_outside_workspace'],
    ] as const) {
      await expectDenied([...args], reason);
    }

    // Authorized worktree add -b with prefix succeeds and cleans up cleanly.
    expect(
      (await service.git('iteration', {
        workspaceRef,
        args: ['worktree', 'add', '-b', 'iter/f7/t1/a1', '.worktrees/wt-ok', baseSha],
      })).exitCode
    ).toBe(0);
    expect(
      (await service.git('iteration', { workspaceRef, args: ['worktree', 'remove', '--force', '.worktrees/wt-ok'] })).exitCode
    ).toBe(0);
    expect(
      (await service.git('iteration', { workspaceRef, args: ['branch', '-D', 'iter/f7/t1/a1'] })).exitCode
    ).toBe(0);

    // 3. `git symbolic-ref` write/delete matrix
    for (const [args, reason] of [
      [['symbolic-ref', 'HEAD', 'refs/heads/other'], 'git_symbolic_ref_write_forbidden'],
      [['symbolic-ref', 'refs/heads/evil', 'refs/heads/main'], 'git_symbolic_ref_write_forbidden'],
      [['symbolic-ref', '-d', 'HEAD'], 'git_flag_forbidden'],
      [['symbolic-ref', '--delete', 'HEAD'], 'git_flag_forbidden'],
      [['symbolic-ref', '-m', 'hijack', 'HEAD', 'refs/heads/other'], 'git_flag_forbidden'],
    ] as const) {
      await expectDenied([...args], reason);
    }

    // 4. `git merge` inside a sub-worktree checked out on an unapproved branch is refused.
    git(['worktree', 'add', '.worktrees/wt-other', 'other']);
    await expectDenied(['merge', '--no-ff', '--no-edit', featSha], 'git_ref_not_granted', '.worktrees/wt-other');
    git(['worktree', 'remove', '--force', '.worktrees/wt-other']);

    // 5. `git update-ref` bypasses (case, prefix-only branch, tag ref, `--` smuggling)
    git(['branch', 'iter/f7/prefix-only', baseSha]);
    for (const [args, reason] of [
      [['update-ref', 'refs/heads/MAIN', featSha, baseSha], 'git_ref_not_granted'],
      [['update-ref', 'REFS/HEADS/main', featSha, baseSha], 'git_ref_not_granted'],
      [['update-ref', 'refs/tags/main', featSha, baseSha], 'git_ref_not_granted'],
      [['update-ref', '--', 'refs/heads/main', featSha, baseSha], 'git_flag_forbidden'],
      [['update-ref', 'refs/heads/iter/f7/prefix-only', featSha, baseSha], 'git_ref_not_granted'],
    ] as const) {
      await expectDenied([...args], reason);
    }

    // 6. `git push` bypasses (same-name tag ambiguity, case, prefix-only branch, `--`)
    git(['tag', 'main', baseSha]);
    for (const [args, reason] of [
      [['push', 'origin', 'main'], 'git_ambiguous_ref'],
      [['push', 'origin', 'main:main'], 'git_ambiguous_ref'],
      [['push', 'origin', 'MAIN'], 'git_ref_not_granted'],
      [['push', 'origin', 'refs/tags/main:refs/heads/main'], 'git_ref_not_granted'],
      [['push', 'origin', 'iter/f7/prefix-only'], 'git_ref_not_granted'],
      [['push', '--', 'origin', 'refs/heads/main:refs/heads/main'], 'git_flag_forbidden'],
    ] as const) {
      await expectDenied([...args], reason);
    }
    // Explicit refs/heads/main:refs/heads/main succeeds even when a same-name tag exists.
    expect(
      (await service.git('iteration', {
        workspaceRef,
        args: ['push', 'origin', 'refs/heads/main:refs/heads/main'],
      })).exitCode
    ).toBe(0);

    // 7. `git tag`, `-C` directory switch, and `--namespace=` are all refused.
    for (const [args, reason] of [
      [['tag', 'v1'], 'git_subcommand_forbidden'],
      [['tag', 'main'], 'git_subcommand_forbidden'],
      [['-C', bareRemote, 'branch', 'main'], 'git_subcommand_forbidden'],
      [['-C', bareRemote, 'status'], 'git_subcommand_forbidden'],
      [['status', '--namespace=evil'], 'git_flag_forbidden'],
    ] as const) {
      await expectDenied([...args], reason);
    }

    // Confirm no unauthorized branch was created anywhere in the repo.
    const branches = git(['for-each-ref', '--format=%(refname)', 'refs/heads'])
      .split('\n')
      .filter(Boolean)
      .sort();
    expect(branches).toEqual([
      'refs/heads/feat-src',
      'refs/heads/iter/f7/prefix-only',
      'refs/heads/main',
      'refs/heads/other',
    ]);
  });

  it('enforces strict per-subcommand allowlists on read git subcommands and blocks file writes or out-of-repo reads (F7/E1b)', async () => {
    const { service, allowedRoot } = setupLocal();
    const tempRoot = path.dirname(allowedRoot);
    initGitRepo(allowedRoot);
    const victimFile = path.join(tempRoot, 'victim.txt');
    const secretFile = path.join(tempRoot, 'secret.txt');
    fs.writeFileSync(victimFile, 'keep-me');
    fs.writeFileSync(secretFile, 'SECRET-VALUE-991');

    const { workspaceRef } = await service.open('iteration', { host: 'local', root: allowedRoot });
    const expectDenied = async (args: string[], reason: string): Promise<void> => {
      await expect(
        service.git('iteration', { workspaceRef, args })
      ).rejects.toSatisfy((e) => {
        expectRpcError(e, PROTOCOL_ERROR_CODES.PERMISSION_DENIED, reason);
        return true;
      });
    };

    for (const [args, reason] of [
      [['log', `--output=${victimFile}`], 'git_flag_forbidden'],
      [['log', '--output', victimFile], 'git_flag_forbidden'],
      [['show', `--output=${victimFile}`], 'git_flag_forbidden'],
      [['show', '--output', victimFile], 'git_flag_forbidden'],
      [['diff', `--output=${victimFile}`], 'git_flag_forbidden'],
      [['diff', '--no-index', '/dev/null', secretFile], 'git_flag_forbidden'],
      [['diff', '--ext-diff'], 'git_flag_forbidden'],
      [['diff', '--textconv'], 'git_flag_forbidden'],
      [['diff', 'HEAD', '--', '../secret.txt'], 'path_outside_workspace'],
      [['diff', 'HEAD', '--', secretFile], 'path_outside_workspace'],
      [['diff', 'HEAD', '--', ':(top)../secret.txt'], 'path_outside_workspace'],
      [['status', '../secret.txt'], 'path_outside_workspace'],
      [['status', '--ignored=matching', '--unknown-flag'], 'git_flag_forbidden'],
      [['ls-files', '--exclude-from=/etc/passwd'], 'git_flag_forbidden'],
      [['ls-files', '../secret.txt'], 'path_outside_workspace'],
      [['rev-parse', '--git-path', '../../etc/passwd'], 'path_outside_workspace'],
      [['rev-parse', '--resolve-git-dir', tempRoot], 'git_flag_forbidden'],
      [['cat-file', '--batch'], 'git_flag_forbidden'],
      [['worktree', 'list', '--unknown'], 'git_flag_forbidden'],
      [['worktree', 'prune', '--expire=now'], 'git_flag_forbidden'],
      [['worktree', 'lock', '.worktrees/x'], 'git_subcommand_forbidden'],
    ] as const) {
      await expectDenied([...args], reason);
    }

    expect(fs.readFileSync(victimFile, 'utf8')).toBe('keep-me');

    // Legitimate allowlisted read commands still work without a git write grant.
    for (const args of [
      ['rev-parse', '--verify', 'HEAD^{commit}'],
      ['rev-parse', '--git-path', 'MERGE_HEAD'],
      ['status', '--porcelain=v1', '-uall', '-z'],
      ['log', '--reverse', '-n', '5', '--format=%H', 'HEAD'],
      ['diff', '--name-status', '--find-renames', '-z', 'HEAD'],
      ['show', '--stat', '--no-color', 'HEAD'],
      ['ls-files', '--cached'],
      ['ls-tree', 'HEAD'],
      ['cat-file', '-t', 'HEAD'],
      ['for-each-ref', '--format=%(refname)'],
      ['merge-base', '--is-ancestor', 'HEAD', 'HEAD'],
      ['show-ref', '--verify', '--quiet', 'refs/heads/main'],
      ['rev-list', '--count', 'refs/heads/main'],
      ['worktree', 'list', '--porcelain'],
      ['worktree', 'prune'],
    ]) {
      const res = await service.git('iteration', { workspaceRef, args });
      expect(res.exitCode, `git ${args.join(' ')}`).toBe(0);
    }
  });
});
