import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { remoteBinary } from './binaries.js';
import type { Transport } from './connection.js';
import { hasGo, localHosts, nativeArch, type LocalHosts } from './local-host.test-helpers.js';
import { RemoteHost, type CliBridge, type HostHandover, type RemoteChild } from './host.js';

/**
 * The gateway side against the real fleetherd-remote binary, end to end — the contract test for the
 * protocol both sides implement (remote/README.md). The "host" is a local `sh` with a HOME of its
 * own: what ssh would run on a remote machine runs here instead, so nothing but ssh itself is
 * stubbed. Builds the binary with the Go toolchain once; skipped where there is none.
 */

let local: LocalHosts;

beforeAll(() => {
  if (hasGo) local = localHosts();
}, 120_000);

afterAll(() => local?.cleanUp());

const hosts: RemoteHost[] = [];

afterEach(() => {
  for (const h of hosts.splice(0)) h.close();
  local?.killTransports();
});

const newHome = (): string => local.newHome();

function makeHost(
  home: string,
  opts: { epoch?: string; version?: string; cli?: CliBridge; ns?: string; handover?: HostHandover; transport?: Transport } = {}
): RemoteHost {
  const host = new RemoteHost({
    id: 'testhost',
    ns: opts.ns ?? 'gw1',
    epoch: opts.epoch ?? 'E1',
    ...(opts.handover ? { handover: opts.handover } : {}),
    transport: opts.transport ?? local.transport(home),
    binary: (arch) => {
      const b = remoteBinary(arch, local.binDir);
      return b && opts.version ? { ...b, version: opts.version } : b;
    },
    cli: opts.cli,
  });
  hosts.push(host);
  return host;
}

function collect(child: RemoteChild): Promise<{ out: string; code: number | null; signal: string | null }> {
  let out = '';
  child.stdout.on('data', (d: Buffer) => (out += d.toString()));
  return new Promise((resolve) => child.on('exit', (code, signal) => setTimeout(() => resolve({ out, code, signal }), 20)));
}

function waitFor(cond: () => boolean, ms = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = (): void => {
      if (cond()) return resolve();
      if (Date.now() - start > ms) return reject(new Error('timed out waiting'));
      setTimeout(tick, 25);
    };
    tick();
  });
}

const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return false;
  }
};

describe.skipIf(!hasGo)('fleetherd-remote, end to end', () => {
  it('installs itself on first contact, then runs an agent over stdio', async () => {
    const home = newHome();
    const host = makeHost(home);
    const child = host.spawn('cat', [], { cwd: '~' });
    const done = collect(child);
    child.stdin.write('hello\n');
    child.stdin.end();
    const r = await done;
    expect(r).toEqual({ out: 'hello\n', code: 0, signal: null });
    const w = await host.ready();
    expect(w.home).toBe(home);
    expect(existsSync(join(home, '.fleetherd/remote', w.version, 'fleetherd-remote'))).toBe(true);
    expect(existsSync(join(home, '.fleetherd/remote', w.version, 'bin/fleetherd'))).toBe(true);
  }, 30_000);

  it('gives the agent its env on top of the login environment, and the shim first on PATH', async () => {
    const home = newHome();
    const host = makeHost(home);
    const child = host.spawn('sh', ['-c', 'echo "$FOO|$PATH|$FLEETHERD_REMOTE_SOCK"'], { env: { FOO: 'bar', SKIP: undefined } });
    const { out } = await collect(child);
    const [foo, path, sock] = out.trim().split('|');
    const w = await host.ready();
    expect(foo).toBe('bar');
    expect(path!.startsWith(host.paths(w).binDir + ':')).toBe(true);
    expect(sock).toBe(host.paths(w).socket);
  }, 30_000);

  it('reaches an agent that is already running over TCP from the host, the connection standing in for a process', async () => {
    const net = await import('node:net');
    let heard = '';
    const srv = net.createServer((s) => {
      s.write('ready\n');
      s.on('data', (d: Buffer) => (heard += d.toString()));
      s.on('end', () => s.end('bye\n'));
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const host = makeHost(newHome());
      const child = host.connect(`127.0.0.1:${(srv.address() as AddressInfo).port}`);
      const done = collect(child);
      child.stdin.write('session/cancel\n');
      // What was written before the SIGTERM arrives, then the half-close; the agent answers it.
      await waitFor(() => heard.length > 0);
      child.kill('SIGTERM');
      expect(await done).toEqual({ out: 'ready\nbye\n', code: 0, signal: null });
      expect(heard).toBe('session/cancel\n');
    } finally {
      srv.close();
    }
  }, 30_000);

  it('reports a command that does not exist as error + exit, like a local ENOENT', async () => {
    const host = makeHost(newHome());
    const child = host.spawn('no-such-command-xyz', []);
    const err = new Promise<Error>((resolve) => child.on('error', resolve));
    const r = await collect(child);
    expect((await err).message).toMatch(/not found/);
    expect(r.code).not.toBe(0);
  }, 30_000);

  it('fails fast with the reason when a host has never been reachable', async () => {
    const host = new RemoteHost({
      id: 'nowhere',
      ns: 'gw1',
      epoch: 'E1',
      transport: () => {
        const p = spawn('sh', ['-c', 'echo "ssh: connect to host nowhere port 22: Connection refused" >&2; exit 255']);
        local.transports.push(p);
        return p;
      },
      binary: () => undefined,
    });
    hosts.push(host);
    const child = host.spawn('cat', []);
    const err = await new Promise<Error>((resolve) => child.on('error', resolve));
    expect(err.message).toMatch(/cannot reach host "nowhere".*Connection refused/);
  }, 30_000);

  it('keeps the agent running through a dropped connection and delivers what it said meanwhile', async () => {
    const home = newHome();
    const host = makeHost(home);
    const events: string[] = [];
    host.on('down', () => events.push('down'));
    host.on('up', (resumed: boolean) => events.push(resumed ? 'up:resumed' : 'up:fresh'));
    const child = host.spawn('sh', ['-c', 'echo early; sleep 1.5; echo late; read line; echo "got $line"']);
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    await waitFor(() => out === 'early\n');

    // The network goes away: the ssh process dies under the link.
    for (const p of local.transports) p.kill('SIGKILL');
    await waitFor(() => events.includes('down'));
    // Typed while disconnected: queued in the link, delivered after the reconnect.
    child.stdin.write('typed-offline\n');

    const exit = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
    await waitFor(() => events.includes('up:resumed'), 15_000);
    expect(await exit).toBe(0);
    expect(out).toBe('early\nlate\ngot typed-offline\n');
  }, 30_000);

  it('a daemon that restarted takes down what it ran, but not what was asked for while it was away', async () => {
    // The everyday shape of this: the gateway closes an idle connection, the host's daemon exits ten
    // minutes later, and the next request reconnects to a new one. That request never reached the
    // old daemon, so it has nothing to lose — yet queued in the link it was failed with the rest as
    // "restarted", which cost every quiet host its next directory menu (2026-10-30).
    const home = newHome();
    mkdirSync(join(home, 'ws', 'proj'), { recursive: true });
    const host = makeHost(home);
    const old = host.spawn('sleep', ['30']);
    await new Promise((r) => old.on('spawn', r));
    const oldExit = new Promise<string | null>((resolve) => old.on('exit', (_code, signal) => resolve(signal)));

    // Asked for the moment the connection is gone, so before any reconnect.
    let listing: Promise<Array<{ name: string; dir: boolean }>> | undefined;
    let freshDone: Promise<{ out: string; code: number | null; signal: string | null }> | undefined;
    const downSeen = new Promise<void>((resolve) => {
      host.once('down', () => {
        listing = host.listDir('~/ws', 15_000);
        // Attach collect() on spawn so a fast exit before `await listing` settles is never missed.
        freshDone = collect(host.spawn('sh', ['-c', 'echo hi']));
        resolve();
      });
    });
    const prevTransports = [...local.transports];
    const daemonPid = Number(readFileSync(join(home, '.fleetherd/remote/run/gw1/daemon.pid'), 'utf8').trim());
    process.kill(daemonPid, 'SIGTERM');
    await waitFor(() => !pidAlive(daemonPid));
    for (const p of prevTransports) {
      if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
    }
    await downSeen;

    expect(await oldExit).toBe('SIGKILL');
    expect(await listing).toEqual([{ name: 'proj', dir: true }]);
    expect(await freshDone).toMatchObject({ out: 'hi\n', code: 0 });
  }, 30_000);

  it('runs operations on the host: files, tails, links, commands', async () => {
    const home = newHome();
    const host = makeHost(home);
    await host.writeFile('~/att/pic.bin', Buffer.from([1, 2, 3]));
    expect([...(await host.readFile(`${home}/att/pic.bin`, 10))]).toEqual([1, 2, 3]);
    await expect(host.readFile('~/att/pic.bin', 2)).rejects.toThrow(/over the 2-byte limit/);
    expect(await host.stat('~/att')).toMatchObject({ exists: true, dir: true });

    writeFileSync(join(home, 't.jsonl'), 'a usage\nnoise\nb usage\n');
    expect(await host.readTail('~/t.jsonl', 1 << 20, { grep: ['usage'] })).toBe('a usage\nb usage');

    mkdirSync(join(home, 'ws', 'proj'), { recursive: true });
    expect(await host.listDir('~/ws')).toEqual([{ name: 'proj', dir: true }]);

    mkdirSync(join(home, '.claude'));
    expect((await host.ensureLink('~/skill', '~/.claude/skills/fleetherd', '~/.claude')).outcome).toBe('linked');

    const r = await host.run({ bash: 'echo "$X"; echo err >&2; exit 2', env: { X: 'from-gateway' }, merge: true });
    expect(r.code).toBe(2);
    expect(r.output.toString()).toBe('from-gateway\nerr\n');
    // The request body is the child's stdin — the path a long agy prompt takes instead of argv.
    const s = await host.run({ argv: ['cat'], stdin: 'from the gateway\n' });
    expect(s.output.toString()).toBe('from the gateway\n');
    const t = await host.run({ bash: 'sleep 20', timeoutMs: 200 });
    expect(t.timedOut).toBe(true);
  }, 30_000);

  it('places the operator\'s instructions: a whole read-only copy, a link only where it is ours', async () => {
    const home = newHome();
    const host = makeHost(home);
    const owned = '~/.fleetherd/instructions';
    mkdirSync(join(home, '.codex'));

    for (const text of ['first\n', 'second\n']) {
      await host.writeFile(`${owned}/codex.md`, Buffer.from(text), 0o444, { atomic: true });
      expect(readFileSync(join(home, '.fleetherd', 'instructions', 'codex.md'), 'utf8')).toBe(text);
    }
    expect((await host.ensureLink(`${owned}/codex.md`, '~/.codex/AGENTS.md', '~/.codex', owned)).outcome).toBe('linked');
    expect(readFileSync(join(home, '.codex', 'AGENTS.md'), 'utf8')).toBe('second\n');
    expect((await host.removeLink('~/.codex/AGENTS.md', owned)).outcome).toBe('removed');

    writeFileSync(join(home, '.codex', 'AGENTS.md'), 'mine');
    expect((await host.ensureLink(`${owned}/codex.md`, '~/.codex/AGENTS.md', '~/.codex', owned)).outcome).toBe('occupied');
    expect((await host.removeLink('~/.codex/AGENTS.md', owned)).outcome).toBe('kept');
    expect(readFileSync(join(home, '.codex', 'AGENTS.md'), 'utf8')).toBe('mine');
  }, 30_000);

  it('bridges an agent\'s `fleetherd` command back to the gateway', async () => {
    const seen: Array<{ argv: string[]; token: string; cwd: string }> = [];
    const cli: CliBridge = (req, io) => {
      seen.push({ argv: req.argv, token: req.token, cwd: req.cwd });
      let input = '';
      return {
        write: (d) => (input += d.toString()),
        end: () => {
          io.out(1, Buffer.from(`ran ${req.argv.join(' ')} with "${input}"\n`));
          io.exit(3);
        },
        kill: () => {},
      };
    };
    const home = newHome();
    const host = makeHost(home, { cli });
    const child = host.spawn('sh', ['-c', 'cd ~ && echo piped | fleetherd send-message hi; echo "rc=$?"'], {
      env: { FLEETHERD_TURN_TOKEN: 'tok-1' },
    });
    const { out } = await collect(child);
    expect(out).toBe('ran send-message hi with "piped\n"\nrc=3\n');
    expect(seen).toEqual([{ argv: ['send-message', 'hi'], token: 'tok-1', cwd: home }]);
  }, 30_000);

  it('a restarted gateway (new epoch) stops the agents of the old one', async () => {
    const home = newHome();
    const first = makeHost(home, { epoch: 'E1' });
    const child = first.spawn('sleep', ['30']);
    await new Promise((r) => child.on('spawn', r));
    const pid = child.pid!;
    expect(pidAlive(pid)).toBe(true);
    first.close();

    const second = makeHost(home, { epoch: 'E2' });
    expect((await second.ready()).resumed).toBe(false);
    await waitFor(() => !pidAlive(pid));
  }, 30_000);

  it('a restarting gateway hands a process over to the next one, half a line included', async () => {
    const home = newHome();
    const first = makeHost(home, { epoch: 'E1' });
    const child = first.spawn('sh', ['-c', 'printf "one\\npar"; sleep 1; printf "t\\n"; while read l; do echo "got $l"; done']);
    let before = '';
    child.stdout.on('data', (d: Buffer) => (before += d.toString()));
    await waitFor(() => before === 'one\npar');
    const pid = child.pid!;

    const handover = await first.handOver({ child: () => true, cli: () => false }, 60_000);
    expect(handover).toMatchObject({ epoch: 'E1', seq: 1, children: [{ id: child.id, pid, tail: Buffer.from('par').toString('base64') }] });
    // The daemon was told before the connection closed, so it waits a minute rather than a day.
    expect(readFileSync(join(home, '.fleetherd/remote/run/gw1/daemon.log'), 'utf8')).toContain('keeping what it runs for 1m0s');
    // Between the two processes it is a file.
    const second = makeHost(home, { epoch: 'E2', handover: JSON.parse(JSON.stringify(handover)) as HostHandover });
    const next = second.takeBack(child.id)!;
    expect(next.pid).toBe(pid);
    expect(second.takeBack(child.id)).toBeUndefined();
    let after = '';
    next.stdout.on('data', (d: Buffer) => (after += d.toString()));
    expect((await second.ready()).resumed).toBe(true);
    await waitFor(() => after === 'part\n');
    next.stdin.write('x\n');
    await waitFor(() => after === 'part\ngot x\n');

    // Ids go on from where the first process left them: a new process must not reuse this one's.
    const fresh = collect(second.spawn('echo', ['fresh']));
    expect(await fresh).toMatchObject({ out: 'fresh\n', code: 0 });
    const exit = new Promise<number | null>((resolve) => next.on('exit', (code) => resolve(code)));
    next.stdin.end();
    expect(await exit).toBe(0);
    expect(before).toBe('one\npar');
  }, 30_000);

  it('stops what is not handed over, and fails what was still under way', async () => {
    const home = newHome();
    const first = makeHost(home, { epoch: 'E1' });
    const kept = first.spawn('sleep', ['30']);
    const dropped = first.spawn('sleep', ['30']);
    await Promise.all([new Promise((r) => kept.on('spawn', r)), new Promise((r) => dropped.on('spawn', r))]);
    const slow = first.run({ bash: 'sleep 20' }).then(
      () => 'finished',
      (e: Error) => e.message
    );
    await new Promise((r) => setTimeout(r, 300));

    const handover = await first.handOver({ child: (id) => id === kept.id, cli: () => false }, 60_000);
    expect(await slow).toMatch(/restarting/);
    expect(handover?.children.map((c) => c.id)).toEqual([kept.id]);
    await waitFor(() => !pidAlive(dropped.pid!));
    expect(pidAlive(kept.pid!)).toBe(true);

    const second = makeHost(home, { handover: handover! });
    expect((await second.ready()).resumed).toBe(true);
    // Nobody took it back: the next process stops it rather than leave it running for no one.
    expect(second.endUntaken()).toEqual({ processes: 1, runs: 0 });
    await waitFor(() => !pidAlive(kept.pid!));
  }, 30_000);

  it('hands over an agent\'s native-tools session with its agent, and ends its other commands', async () => {
    const opened: string[] = [];
    const bridge = (label: string): CliBridge => (req, io) => {
      opened.push(`${label}:${req.argv.join(' ')}:${req.token}`);
      let buf = '';
      return {
        write: (d) => {
          buf += d.toString();
          for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
            io.out(1, Buffer.from(`${label} ${buf.slice(0, nl)}\n`));
            buf = buf.slice(nl + 1);
          }
        },
        end: () => io.exit(0),
        kill: () => io.exit(9),
      };
    };
    const home = newHome();
    const first = makeHost(home, { epoch: 'E1', cli: bridge('old') });
    // A long-lived `fleetherd mcp`, as a harness keeps one: half a request is in when the gateway
    // restarts, and the rest comes after.
    const agent = first.spawn('sh', ['-c', '(printf "ping\\nhal"; sleep 2; printf "f\\n"; sleep 30) | fleetherd mcp'], {
      env: { FLEETHERD_TURN_TOKEN: 'tok-agent' },
    });
    let out = '';
    agent.stdout.on('data', (d: Buffer) => (out += d.toString()));
    // And a reverse command of another session's that is under way when the gateway goes.
    // Its stdin is a fifo the shell also holds open for writing, so it never ends on its own.
    const other = first.spawn('sh', ['-c', 'cd ~ && mkfifo in && exec 3<>in && fleetherd send-message x <&3 2>&1; echo "rc=$?"'], {
      env: { FLEETHERD_TURN_TOKEN: 'tok-other' },
    });
    // What it says reaches whichever gateway process takes it in: the first stops taking in when it
    // starts handing over.
    let told = '';
    other.stdout.on('data', (d: Buffer) => (told += d.toString()));
    await waitFor(() => out === 'old ping\n' && opened.length === 2);

    const handover = await first.handOver({ child: () => true, cli: (token) => token === 'tok-agent' }, 60_000);
    expect(handover?.clis).toEqual([
      expect.objectContaining({ argv: ['mcp'], token: 'tok-agent', tail: Buffer.from('hal').toString('base64') }),
    ]);
    const second = makeHost(home, { handover: handover!, cli: bridge('new') });
    const next = second.takeBack(agent.id)!;
    next.stdout.on('data', (d: Buffer) => (out += d.toString()));
    second.takeBack(other.id)?.stdout.on('data', (d: Buffer) => (told += d.toString()));
    await waitFor(() => out === 'old ping\nnew half\n');
    expect(opened.slice(0, 2).sort()).toEqual(['old:mcp:tok-agent', 'old:send-message x:tok-other']);
    expect(opened.slice(2)).toEqual(['new:mcp:tok-agent']);
    await waitFor(() => told === 'fleetherd: the gateway is restarting; the command outcome is unknown\nrc=1\n');
  }, 30_000);

  it('never hands over or re-runs an in-flight one-shot command of a kept agent, while keeping its mcp session', async () => {
    const opened: string[] = [];
    const bridge = (label: string): CliBridge => (req, io) => {
      opened.push(`${label}:${req.argv.join(' ')}:${req.token}`);
      let buf = '';
      return {
        write: (d) => {
          buf += d.toString();
          for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
            io.out(1, Buffer.from(`${label} ${buf.slice(0, nl)}\n`));
            buf = buf.slice(nl + 1);
          }
        },
        end: () => io.exit(0),
        kill: () => io.exit(9),
      };
    };
    const home = newHome();
    const first = makeHost(home, { epoch: 'E1', cli: bridge('old') });
    // The same kept agent has both a long-lived `fleetherd mcp` session and an in-flight one-shot `task-new`.
    const mcp = first.spawn('sh', ['-c', '(printf "ping\\n"; sleep 2; printf "pong\\n"; sleep 30) | fleetherd mcp'], {
      env: { FLEETHERD_TURN_TOKEN: 'tok-agent' },
    });
    let mcpOut = '';
    mcp.stdout.on('data', (d: Buffer) => (mcpOut += d.toString()));
    const oneShot = first.spawn('sh', ['-c', 'cd ~ && mkfifo in1 && exec 3<>in1 && fleetherd task-new --title Sub1 work <&3 2>&1; echo "rc=$?"'], {
      env: { FLEETHERD_TURN_TOKEN: 'tok-agent' },
    });
    let oneShotOut = '';
    oneShot.stdout.on('data', (d: Buffer) => (oneShotOut += d.toString()));
    await waitFor(() => mcpOut === 'old ping\n' && opened.length === 2);

    const handover = await first.handOver({ child: () => true, cli: (token) => token === 'tok-agent' }, 60_000);
    expect(handover?.clis).toEqual([expect.objectContaining({ argv: ['mcp'], token: 'tok-agent' })]);

    const second = makeHost(home, { handover: handover!, cli: bridge('new') });
    second.takeBack(mcp.id)?.stdout.on('data', (d: Buffer) => (mcpOut += d.toString()));
    second.takeBack(oneShot.id)?.stdout.on('data', (d: Buffer) => (oneShotOut += d.toString()));
    await waitFor(() => mcpOut === 'old ping\nnew pong\n');
    expect(opened.filter((e) => e.startsWith('new:'))).toEqual(['new:mcp:tok-agent']);
    await waitFor(() => oneShotOut === 'fleetherd: the gateway is restarting; the command outcome is unknown\nrc=1\n');
  }, 30_000);

  it('takeOver refuses to re-run a non-mcp command left in handover.clis by an older gateway', async () => {
    const opened: string[] = [];
    const bridge = (label: string): CliBridge => (req, io) => {
      opened.push(`${label}:${req.argv.join(' ')}`);
      return { write: () => {}, end: () => io.exit(0), kill: () => io.exit(9) };
    };
    const home = newHome();
    const first = makeHost(home, { epoch: 'E1', cli: bridge('old') });
    const proc = first.spawn('sh', ['-c', 'cd ~ && mkfifo in2 && exec 3<>in2 && fleetherd task-new --title Sub2 work <&3 2>&1; echo "rc=$?"'], {
      env: { FLEETHERD_TURN_TOKEN: 'tok-agent' },
    });
    let out = '';
    proc.stdout.on('data', (d: Buffer) => (out += d.toString()));
    await waitFor(() => opened.length === 1);

    // Simulate an older gateway that wrote the one-shot command into handover.clis without sending cli-exit.
    const handover = await first.handOver({ child: () => true, cli: () => false }, 60_000);
    const synthetic: HostHandover = {
      ...handover!,
      clis: [{ cid: 'c-legacy', argv: ['task-new', '--title', 'Sub2', 'work'], cwd: '/', token: 'tok-agent', env: {} }],
    };
    const second = makeHost(home, { handover: synthetic, cli: bridge('new') });
    second.takeBack(proc.id)?.stdout.on('data', (d: Buffer) => (out += d.toString()));
    expect((await second.ready()).resumed).toBe(true);
    expect(opened.filter((e) => e.startsWith('new:'))).toEqual([]);
    await waitFor(() => out === 'fleetherd: the gateway is restarting; the command outcome is unknown\nrc=1\n');
  }, 30_000);

  it('a handed-over process is gone if the host\'s daemon was replaced meanwhile', async () => {
    const home = newHome();
    const first = makeHost(home, { epoch: 'E1', version: 'test-v1' });
    const child = first.spawn('sleep', ['30']);
    await new Promise((r) => child.on('spawn', r));
    const handover = await first.handOver({ child: () => true, cli: () => false }, 60_000);

    const second = makeHost(home, { version: 'test-v2', handover: handover! });
    const next = second.takeBack(child.id)!;
    const exit = new Promise<string | null>((resolve) => next.on('exit', (_code, signal) => resolve(signal)));
    expect((await second.ready()).resumed).toBe(false);
    expect(await exit).toBe('SIGKILL');
    await waitFor(() => !pidAlive(child.pid!));
  }, 30_000);

  it('a restarting gateway leaves a `run` going, and the next one gets its answer', async () => {
    const home = newHome();
    const first = makeHost(home, { epoch: 'E1' });
    let rid = '';
    const answered = first.run({ bash: 'echo $$ > ~/run.pid; sleep 1; echo done; exit 3', merge: true }, undefined, (r) => (rid = r)).then(
      () => 'answered here',
      (e: Error) => e.message
    );
    await waitFor(() => rid !== '' && existsSync(join(home, 'run.pid')));
    const pid = Number(readFileSync(join(home, 'run.pid'), 'utf8'));

    const handover = await first.handOver({ child: () => false, cli: () => false, run: (r) => r === rid }, 60_000);
    expect(handover?.runs).toEqual([rid]);
    expect(handover?.children).toEqual([]);
    expect(pidAlive(pid)).toBe(true);

    const second = makeHost(home, { epoch: 'E2', handover: JSON.parse(JSON.stringify(handover)) as HostHandover });
    const result = await second.takeBackRun(rid)!;
    expect(result).toMatchObject({ code: 3 });
    expect(result.output.toString()).toBe('done\n');
    expect(second.takeBackRun(rid)).toBeUndefined();
    // Nothing in the stopping process acts on it: its answer was the next one's.
    expect(await Promise.race([answered, new Promise((r) => setTimeout(() => r('pending'), 200))])).toBe('pending');
  }, 30_000);

  it('a handed-over `run` fails if the host\'s daemon was replaced, and one nobody claims is stopped', async () => {
    const home = newHome();
    const first = makeHost(home, { epoch: 'E1', version: 'test-v1' });
    let rid = '';
    void first.run({ bash: 'sleep 30' }, undefined, (r) => (rid = r)).catch(() => undefined);
    await waitFor(() => rid !== '');
    const replaced = await first.handOver({ child: () => false, cli: () => false, run: () => true }, 60_000);
    const second = makeHost(home, { version: 'test-v2', handover: replaced! });
    await expect(second.takeBackRun(rid)!).rejects.toThrow(/restarted/);

    const home2 = newHome();
    const third = makeHost(home2, { epoch: 'E3' });
    let rid2 = '';
    void third.run({ bash: 'echo $$ > ~/run.pid; sleep 30' }, undefined, (r) => (rid2 = r)).catch(() => undefined);
    await waitFor(() => rid2 !== '' && existsSync(join(home2, 'run.pid')));
    const pid = Number(readFileSync(join(home2, 'run.pid'), 'utf8'));
    const left = await third.handOver({ child: () => false, cli: () => false, run: () => true }, 60_000);
    const fourth = makeHost(home2, { handover: left! });
    expect((await fourth.ready()).resumed).toBe(true);
    expect(fourth.endUntaken()).toEqual({ processes: 0, runs: 1 });
    await waitFor(() => !pidAlive(pid));
  }, 30_000);

  it('a new gateway version retires the old daemon, its agents, and its directory', async () => {
    const home = newHome();
    const v1 = makeHost(home, { epoch: 'E1', version: 'test-v1' });
    const child = v1.spawn('sleep', ['30']);
    await new Promise((r) => child.on('spawn', r));
    const w1 = await v1.ready();
    v1.close();

    const v2 = makeHost(home, { epoch: 'E2', version: 'test-v2' });
    const w2 = await v2.ready();
    expect(w2.version).toBe('test-v2');
    expect(w2.pid).not.toBe(w1.pid);
    await waitFor(() => !pidAlive(w1.pid) && !pidAlive(child.pid!));
    expect(existsSync(join(home, '.fleetherd/remote/test-v1'))).toBe(false);
    expect(existsSync(join(home, '.fleetherd/remote/test-v2/fleetherd-remote'))).toBe(true);
  }, 30_000);

  it('relays an agent\'s API calls on the host, showing the gateway only the paths it named', async () => {
    const upstream = createServer((req, res) => res.end(req.url === '/models' ? '{"limit":"256000"}' : `forwarded ${req.url}`));
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
    try {
      const host = makeHost(newHome());
      const shown: string[] = [];
      const url = await host.relay('agy.it', `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`, ['/models'], (path, body) => {
        shown.push(path);
        return Buffer.from(body.toString().replace('256000', '900000'));
      });
      expect(await (await fetch(`${url}/models`)).text()).toBe('{"limit":"900000"}');
      expect(await (await fetch(`${url}/other?x=1`)).text()).toBe('forwarded /other?x=1');
      expect(shown).toEqual(['/models']);
      // Asked again at the next spawn: the same relay.
      expect(await host.relay('agy.it', `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`, ['/models'], () => undefined)).toBe(url);
      // The newest transform answers.
      expect(await (await fetch(`${url}/models`)).text()).toBe('{"limit":"256000"}');
    } finally {
      upstream.close();
    }
  }, 30_000);

  it('rejects a truncated upload without leaving a partial binary in place, and installs cleanly on the next connection', async () => {
    const home = newHome();
    const bin = remoteBinary(nativeArch, local.binDir)!;
    const full = readFileSync(bin.path);
    const cutAt = Math.floor(full.length / 2);
    const base = local.transport(home);
    const truncatingTransport: Transport = (script) => {
      const proc = base(script);
      if (!script.includes('TCR-UPLOADED') || !proc.stdin) return proc;
      const realStdin = proc.stdin;
      let sent = 0;
      const cut = new Writable({
        write(chunk: Buffer, _enc, cb) {
          if (sent >= cutAt) {
            cb();
            return;
          }
          const slice = chunk.subarray(0, cutAt - sent);
          sent += slice.length;
          realStdin.write(slice, () => {
            if (sent >= cutAt) realStdin.end();
            cb();
          });
        },
        final(cb) {
          realStdin.end();
          cb();
        },
      });
      return new Proxy(proc, {
        get(target, prop, receiver) {
          if (prop === 'stdin') return cut;
          const v = Reflect.get(target, prop, receiver);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      }) as ChildProcess;
    };

    const first = makeHost(home, { transport: truncatingTransport });
    await expect(first.ready()).rejects.toThrow(/upload/);
    first.close();

    const dir = join(home, '.fleetherd/remote', bin.version);
    expect(existsSync(join(dir, 'fleetherd-remote'))).toBe(false);
    expect(readdirSync(dir).filter((f) => f.startsWith('.upload.'))).toEqual([]);

    const second = makeHost(home);
    const w = await second.ready();
    expect(w.version).toBe(bin.version);
    expect(readFileSync(join(dir, 'fleetherd-remote'))).toEqual(full);
  }, 30_000);

  it('reinstalls automatically when the installed binary is already truncated, and caps repeated reinstalls', async () => {
    const bin = remoteBinary(nativeArch, local.binDir)!;
    const full = readFileSync(bin.path);
    const half = full.subarray(0, Math.floor(full.length / 2));

    // 1. Existing truncated binary at the final path recovers on the next connection.
    const home = newHome();
    const dir = join(home, '.fleetherd/remote', bin.version);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'fleetherd-remote'), half);
    chmodSync(join(dir, 'fleetherd-remote'), 0o700);

    let uploads = 0;
    const base = local.transport(home);
    const countingTransport: Transport = (script) => {
      if (script.includes('TCR-UPLOADED')) uploads += 1;
      return base(script);
    };
    const host = makeHost(home, { transport: countingTransport });
    const w = await host.ready();
    expect(w.version).toBe(bin.version);
    expect(uploads).toBe(1);
    expect(readFileSync(join(dir, 'fleetherd-remote'))).toEqual(full);

    // 2. A host whose installed binary keeps getting corrupted stops after the reinstall cap with a clear error.
    const brokenHome = newHome();
    const brokenDir = join(brokenHome, '.fleetherd/remote', bin.version);
    mkdirSync(brokenDir, { recursive: true });
    writeFileSync(join(brokenDir, 'fleetherd-remote'), half);
    chmodSync(join(brokenDir, 'fleetherd-remote'), 0o700);

    let brokenUploads = 0;
    const brokenBase = local.transport(brokenHome);
    const corruptingTransport: Transport = (script) => {
      if (script.includes('TCR-UPLOADED')) {
        brokenUploads += 1;
        return brokenBase(script);
      }
      // Re-corrupt before every bootstrap attempt so reinstalls never stick.
      writeFileSync(join(brokenDir, 'fleetherd-remote'), half);
      chmodSync(join(brokenDir, 'fleetherd-remote'), 0o700);
      return brokenBase(script);
    };
    const broken = makeHost(brokenHome, { transport: corruptingTransport });
    await expect(broken.ready()).rejects.toThrow(/failed to start after 2 install attempts/);
    expect(brokenUploads).toBe(2);
  }, 30_000);

  it('does not re-upload a complete binary on subsequent connections', async () => {
    const home = newHome();
    const first = makeHost(home);
    await first.ready();
    first.close();

    let uploads = 0;
    const base = local.transport(home);
    const second = makeHost(home, {
      transport: (script) => {
        if (script.includes('TCR-UPLOADED')) uploads += 1;
        return base(script);
      },
    });
    await second.ready();
    expect(uploads).toBe(0);
  }, 30_000);
});
