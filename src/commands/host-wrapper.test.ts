import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { LOCALES } from '../config/schema.js';
import { tCli } from '../core/i18n/cli.js';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';

/**
 * docker/fleetherd-host — the `fleetherd update` / `restart` on the gateway host — knows the gateway
 * is up by the line `start` prints when it is, and that line is in the gateway's locale. A wrapper
 * matching only the English one reported every update of a zh-CN gateway as "has not reported
 * running after 60s" (2026-12-11).
 */
describe('docker/fleetherd-host', () => {
  const scriptPath = new URL('../../docker/fleetherd-host', import.meta.url).pathname;
  const script = fs.readFileSync(scriptPath, 'utf8');
  const pattern = /grep -qE '([^']+)' <<<"\$\{log\}"; then up=1; fi/.exec(script)?.[1];

  it.each(LOCALES)('sees the gateway start in %s', (locale) => {
    expect(pattern).toBeDefined();
    expect(new RegExp(pattern!).test(tCli(locale, 'start.daemonRunning', { socket: '/x/daemon.sock' }))).toBe(true);
  });

  const makeTempDir = useTempDirs();

  interface FakeImage {
    version: string;
    statusOnStart: 'running' | 'exited' | 'restarting';
    logs: string;
    composeUpFails?: boolean;
    sourceLabel?: string;
  }

  interface FakeState {
    ref: string;
    tags: Record<string, string>;
    pulledImage: string;
    images: Record<string, FakeImage>;
    container: {
      name: string;
      imageId: string;
      status: string;
      startedAt: string;
      logs: string;
    } | null;
    pruned: string[];
    failDuringRecreate?: ('inspect' | 'logs')[];
    recreateFailures?: ('inspect' | 'logs')[];
  }

  const REF = 'ghcr.io/noir017/fleetherd:latest';
  const OLD_ID = 'sha256:1111111111111111111111111111111111111111111111111111111111111111';
  const NEW_ID = 'sha256:2222222222222222222222222222222222222222222222222222222222222222';
  const FIXED_ID = 'sha256:3333333333333333333333333333333333333333333333333333333333333333';

  function setupHarness(initial: Partial<FakeState> = {}) {
    const root = makeTempDir('fh-host-wrapper-');
    const appDir = path.join(root, 'app');
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(
      path.join(appDir, 'docker-compose.yml'),
      `services:\n  fleetherd:\n    image: ${REF}\n    container_name: fleetherd\n`
    );

    const stateFile = path.join(root, 'state.json');
    const callsFile = path.join(root, 'calls.jsonl');
    const state: FakeState = {
      ref: REF,
      tags: { [REF]: OLD_ID },
      pulledImage: NEW_ID,
      images: {
        [OLD_ID]: {
          version: '3.100.0',
          statusOnStart: 'running',
          logs: '[remote] box: connected\n🚀 fleetherd daemon is running\n',
          sourceLabel: 'https://github.com/noir017/fleetherd',
        },
        [NEW_ID]: {
          version: '3.101.0',
          statusOnStart: 'running',
          logs: '[remote] box: connected\n🚀 fleetherd daemon is running\n',
          sourceLabel: 'https://github.com/noir017/fleetherd',
        },
        [FIXED_ID]: {
          version: '3.101.1',
          statusOnStart: 'running',
          logs: '[remote] box: connected\n🚀 fleetherd daemon is running\n',
          sourceLabel: 'https://github.com/noir017/fleetherd',
        },
      },
      container: {
        name: 'fleetherd',
        imageId: OLD_ID,
        status: 'running',
        startedAt: '2026-12-31T00:00:00Z',
        logs: '[remote] box: connected\n🚀 fleetherd daemon is running\n',
      },
      pruned: [],
      ...initial,
    };
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2));

    const fakeDocker = `#!/usr/bin/env node
const fs = require('node:fs');
const stateFile = ${JSON.stringify(stateFile)};
const callsFile = ${JSON.stringify(callsFile)};
const args = process.argv.slice(2);
fs.appendFileSync(callsFile, JSON.stringify(args) + '\\n');
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const save = (next = state) => {
  const tmp = stateFile + '.' + process.pid + '.' + Math.random().toString(36).slice(2);
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
  fs.renameSync(tmp, stateFile);
};
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

if (args[0] === 'inspect') {
  const fmtIdx = args.indexOf('-f');
  const fmt = fmtIdx >= 0 ? args[fmtIdx + 1] : null;
  const target = args[args.length - 1];
  if (!state.container || state.container.name !== target) process.exit(1);
  if (fmt === '{{.State.StartedAt}}' && state.recreateFailures && state.recreateFailures[0] === 'inspect') {
    state.recreateFailures.shift();
    save();
    process.stderr.write('Error: No such container: ' + target + '\\n');
    process.exit(1);
  }
  if (fmt === '{{.State.Status}}') process.stdout.write(state.container.status + '\\n');
  else if (fmt === '{{.Image}}') process.stdout.write(state.container.imageId + '\\n');
  else if (fmt === '{{.State.StartedAt}}') process.stdout.write(state.container.startedAt + '\\n');
  else process.stdout.write('{}\\n');
  process.exit(0);
}

if (args[0] === 'image' && args[1] === 'inspect') {
  const ref = args[2];
  const fmtIdx = args.indexOf('-f');
  const fmt = fmtIdx >= 0 ? args[fmtIdx + 1] : '';
  const id = state.tags[ref] || (state.images[ref] ? ref : null);
  if (!id || !state.images[id]) process.exit(1);
  if (fmt === '{{.Id}}') process.stdout.write(id + '\\n');
  else if (fmt.includes('org.opencontainers.image.source')) process.stdout.write((state.images[id].sourceLabel || '') + '\\n');
  process.exit(0);
}

if (args[0] === 'image' && args[1] === 'prune') {
  const tagged = new Set(Object.values(state.tags));
  const used = state.container ? state.container.imageId : null;
  let count = 0;
  for (const id of Object.keys(state.images)) {
    if (!tagged.has(id) && id !== used) {
      state.pruned.push(id);
      count++;
    }
  }
  save();
  process.stdout.write('Total reclaimed space: ' + (count > 0 ? '42MB' : '0B') + '\\n');
  process.exit(0);
}

if (args[0] === 'tag') {
  const [, src, dst] = args;
  if (!state.images[src]) {
    process.stderr.write('No such image: ' + src + '\\n');
    process.exit(1);
  }
  state.tags[dst] = src;
  save();
  process.exit(0);
}

if (args[0] === 'compose') {
  const sub = args[1];
  if (sub === 'pull') {
    state.tags[state.ref] = state.pulledImage;
    save();
    process.exit(0);
  }
  if (sub === 'up') {
    let cur = state;
    if (cur.failDuringRecreate && cur.failDuringRecreate.length > 0) {
      cur.recreateFailures = cur.failDuringRecreate.slice();
      cur.failDuringRecreate = [];
      save(cur);
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        pause(10);
        cur = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        if (!cur.recreateFailures || cur.recreateFailures.length === 0) break;
      }
    }
    const id = cur.tags[cur.ref];
    const img = cur.images[id];
    if (!img) {
      process.stderr.write('unknown image\\n');
      process.exit(1);
    }
    cur.container = {
      name: 'fleetherd',
      imageId: id,
      status: img.composeUpFails ? 'exited' : img.statusOnStart,
      startedAt: new Date().toISOString(),
      logs: img.logs,
    };
    save(cur);
    if (img.composeUpFails) {
      process.stderr.write('Error response from daemon: container failed to start\\n');
      process.exit(1);
    }
    process.exit(0);
  }
  if (sub === 'restart') {
    if (!state.container) process.exit(1);
    const img = state.images[state.container.imageId];
    state.container.status = img.statusOnStart;
    state.container.startedAt = new Date().toISOString();
    state.container.logs = img.logs;
    save();
    process.exit(0);
  }
}

if (args[0] === 'stop') {
  if (state.container) state.container.status = 'exited';
  save();
  process.exit(0);
}

if (args[0] === 'start') {
  if (!state.container) process.exit(1);
  const img = state.images[state.container.imageId];
  state.container.status = img.statusOnStart;
  state.container.startedAt = new Date().toISOString();
  state.container.logs = img.logs;
  save();
  process.exit(0);
}

if (args[0] === 'logs') {
  if (!state.container) process.exit(1);
  const sinceIdx = args.indexOf('--since');
  if (sinceIdx >= 0 && !args[sinceIdx + 1]) {
    process.stderr.write('Error: invalid --since value\\n');
    process.exit(1);
  }
  if (state.recreateFailures && state.recreateFailures[0] === 'logs') {
    state.recreateFailures.shift();
    save();
    process.stderr.write('Error: No such container: ' + state.container.name + '\\n');
    process.exit(1);
  }
  process.stdout.write(state.container.logs);
  process.exit(0);
}

if (args[0] === 'exec') {
  if (!state.container) process.exit(1);
  const img = state.images[state.container.imageId];
  process.stdout.write((img ? img.version : 'unknown') + '\\n');
  process.exit(0);
}

process.exit(0);
`;
    fs.writeFileSync(path.join(binDir, 'docker'), fakeDocker, { mode: 0o755 });
    fs.writeFileSync(path.join(binDir, 'sleep'), '#!/bin/sh\nexec /bin/sleep 0.005\n', { mode: 0o755 });

    const run = (cmdArgs: string[]) => {
      try {
        const out = execFileSync(scriptPath, cmdArgs, {
          env: {
            ...process.env,
            PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
            FLEETHERD_APP_DIR: appDir,
            FLEETHERD_CONTAINER: 'fleetherd',
          },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        return { code: 0, stdout: out, stderr: '' };
      } catch (e) {
        const err = e as { status?: number; stdout?: string; stderr?: string };
        return { code: err.status ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
      }
    };

    const readState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8')) as FakeState;
    const writeState = (next: FakeState) => fs.writeFileSync(stateFile, JSON.stringify(next, null, 2));
    const readCalls = () =>
      fs.existsSync(callsFile)
        ? fs
            .readFileSync(callsFile, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l) as string[])
        : [];
    const readLog = () => (fs.existsSync(path.join(appDir, 'update.log')) ? fs.readFileSync(path.join(appDir, 'update.log'), 'utf8') : '');

    return { appDir, run, readState, writeState, readCalls, readLog };
  }

  it('rolls back when the new image crashes immediately, preserves the old image, and allows retrying on the next update', () => {
    const h = setupHarness();
    const st = h.readState();
    st.images[NEW_ID] = {
      version: '3.101.0',
      statusOnStart: 'exited',
      logs: 'SyntaxError: broken release\n',
      sourceLabel: 'https://github.com/noir017/fleetherd',
    };
    h.writeState(st);

    const res = h.run(['update']);
    expect(res.code).not.toBe(0);
    expect(h.readState().container?.imageId).toBe(OLD_ID);
    expect(h.readState().pruned).toEqual([]);
    const log = h.readLog();
    expect(log).toContain(OLD_ID.slice(7, 19));
    expect(log).toContain('SyntaxError: broken release');
    expect(log).toMatch(/rolled back/i);
    expect(log).toContain('3.100.0');
    expect(log).toContain('update.log');

    // Next update can still try a new image (even a fixed one) and prune the old image on success.
    const st2 = h.readState();
    st2.pulledImage = FIXED_ID;
    h.writeState(st2);
    const res2 = h.run(['update']);
    expect(res2.code).toBe(0);
    expect(h.readState().container?.imageId).toBe(FIXED_ID);
    expect(h.readState().pruned).toContain(OLD_ID);
  });

  it('rolls back when the new image stays running but never reports ready', () => {
    const h = setupHarness();
    const st = h.readState();
    st.images[NEW_ID] = {
      version: '3.101.0',
      statusOnStart: 'running',
      logs: '[daemon] hanging before ready\n',
      sourceLabel: 'https://github.com/noir017/fleetherd',
    };
    h.writeState(st);

    const res = h.run(['update']);
    expect(res.code).not.toBe(0);
    expect(h.readState().container?.imageId).toBe(OLD_ID);
    expect(h.readState().pruned).toEqual([]);
    const log = h.readLog();
    expect(log).toContain('[daemon] hanging before ready');
    expect(log).toMatch(/rolled back/i);
    expect(log).toContain('3.100.0');
  });

  it('rolls back when docker compose up -d fails', () => {
    const h = setupHarness();
    const st = h.readState();
    st.images[NEW_ID] = {
      version: '3.101.0',
      statusOnStart: 'exited',
      logs: 'entrypoint failed\n',
      composeUpFails: true,
      sourceLabel: 'https://github.com/noir017/fleetherd',
    };
    h.writeState(st);

    const res = h.run(['update']);
    expect(res.code).not.toBe(0);
    expect(h.readState().container?.imageId).toBe(OLD_ID);
    expect(h.readState().pruned).toEqual([]);
    expect(h.readLog()).toMatch(/rolled back/i);
  });

  it('stops after one rollback attempt when the old image also fails to start', () => {
    const h = setupHarness();
    const st = h.readState();
    st.images[NEW_ID] = {
      version: '3.101.0',
      statusOnStart: 'exited',
      logs: 'new crash\n',
      sourceLabel: 'https://github.com/noir017/fleetherd',
    };
    st.images[OLD_ID] = {
      version: '3.100.0',
      statusOnStart: 'exited',
      logs: 'old also broken\n',
      sourceLabel: 'https://github.com/noir017/fleetherd',
    };
    h.writeState(st);

    const res = h.run(['update']);
    expect(res.code).not.toBe(0);
    const tagCalls = h.readCalls().filter((c) => c[0] === 'tag');
    expect(tagCalls).toHaveLength(1);
    const upCalls = h.readCalls().filter((c) => c[0] === 'compose' && c[1] === 'up');
    expect(upCalls).toHaveLength(2);
    expect(h.readState().pruned).toEqual([]);
    expect(h.readLog()).toMatch(/rollback .*also failed/i);
  });

  it('does not roll back when the new gateway is up and only a host failed to connect', () => {
    const h = setupHarness();
    const st = h.readState();
    st.images[NEW_ID] = {
      version: '3.101.0',
      statusOnStart: 'running',
      logs: '🚀 fleetherd daemon is running\n',
      sourceLabel: 'https://github.com/noir017/fleetherd',
    };
    h.writeState(st);

    const res = h.run(['update']);
    expect(res.code).not.toBe(0);
    expect(h.readState().container?.imageId).toBe(NEW_ID);
    expect(h.readCalls().filter((c) => c[0] === 'tag')).toHaveLength(0);
    expect(h.readLog()).toContain('not connected after 60s: box');
  });

  it('keeps normal update, already up to date, --dry-run, --force, and restart behavior', () => {
    // 1. --dry-run
    const dry = setupHarness();
    expect(dry.run(['update', '--dry-run']).code).toBe(0);
    expect(dry.readState().container?.imageId).toBe(OLD_ID);

    // 2. normal update prunes old image and records old image ID in update.log
    const ok = setupHarness();
    expect(ok.run(['update']).code).toBe(0);
    expect(ok.readState().container?.imageId).toBe(NEW_ID);
    expect(ok.readState().pruned).toContain(OLD_ID);
    expect(ok.readLog()).toContain(OLD_ID.slice(7, 19));

    // 3. already up to date
    const same = setupHarness({ pulledImage: OLD_ID });
    expect(same.run(['update']).code).toBe(0);
    expect(same.readCalls().filter((c) => c[0] === 'compose' && c[1] === 'up')).toHaveLength(0);

    // 4. --force update
    const forced = setupHarness();
    expect(forced.run(['update', '--force']).code).toBe(0);
    expect(forced.readCalls().some((c) => c[0] === 'stop' && c.includes('SIGINT'))).toBe(true);
    expect(forced.readState().container?.imageId).toBe(NEW_ID);

    // 5. restart (no pull, no tag even on failure)
    const rst = setupHarness();
    expect(rst.run(['restart']).code).toBe(0);
    expect(rst.readCalls().some((c) => c[0] === 'compose' && c[1] === 'restart')).toBe(true);
    expect(rst.readCalls().some((c) => c[0] === 'compose' && c[1] === 'pull')).toBe(false);
  });

  it('keeps following when docker inspect or docker logs fails mid-switch, and exits with the switch result', () => {
    const ok = setupHarness({ failDuringRecreate: ['inspect', 'logs'] });
    const okRes = ok.run(['update']);
    expect(okRes.code).toBe(0);
    expect(ok.readState().recreateFailures).toEqual([]);
    expect(ok.readState().container?.imageId).toBe(NEW_ID);
    expect(ok.readLog()).toContain('done: fleetherd 3.101.0');

    const fail = setupHarness({ failDuringRecreate: ['inspect', 'logs'] });
    const st = fail.readState();
    st.images[NEW_ID] = {
      version: '3.101.0',
      statusOnStart: 'exited',
      logs: 'SyntaxError: broken release\n',
      sourceLabel: 'https://github.com/noir017/fleetherd',
    };
    fail.writeState(st);

    const failRes = fail.run(['update']);
    expect(failRes.code).not.toBe(0);
    expect(fail.readState().recreateFailures).toEqual([]);
    expect(fail.readState().container?.imageId).toBe(OLD_ID);
    expect(fail.readLog()).toMatch(/rolled back/i);
  });
});
