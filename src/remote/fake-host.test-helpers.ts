import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { Transport } from './connection.js';
import { encodeFrame, FrameDecoder, type FrameHeader } from './frame.js';
import { ReliableLink } from './link.js';

/**
 * A remote host inside the test: the host's half of the protocol as remote/daemon.go speaks it, over
 * pipes, and a network that can be pulled out. It needs neither Go nor real time, so an outage of
 * hours is a jump of a fake clock. What it is asked to run is recorded, not run.
 */
export class FakeHost {
  /** Every `bash` command it started (what the gateway runs for itself, like git, is not one). */
  readonly ran: string[] = [];
  /** Commands the gateway called off after they had started. */
  readonly cancelled: string[] = [];
  /** How long each command takes, and what it ends with. */
  takesMs = 0;
  result: { code: number; output: string } = { code: 0, output: 'done\n' };
  /** What its files hold, by path; any other reads as empty. */
  readonly files = new Map<string, string>();

  private readonly link = new ReliableLink();
  private readonly running = new Map<string, { bash: string; timer: ReturnType<typeof setTimeout> }>();
  private epoch: string | undefined;
  private online = true;
  private ssh: FakeSsh | undefined;

  /** What `ssh` would start. Offline, it gives up the way ssh does with no route. */
  readonly transport: Transport = () => {
    const ssh = new FakeSsh();
    if (!this.online) {
      process.nextTick(() => ssh.over(255, 'ssh: connect to host box port 22: No route to host\n'));
      return ssh as unknown as ChildProcess;
    }
    this.ssh = ssh;
    ssh.stdout.write('TCR-READY\n');
    const decoder = new FrameDecoder();
    ssh.stdin.on('data', (chunk: Buffer) => {
      for (const { h, body } of decoder.push(chunk)) this.take(ssh, h, body.length);
    });
    return ssh as unknown as ChildProcess;
  };

  /** The machine goes to sleep, or its network does: what runs on it runs on. */
  goOffline(): void {
    this.online = false;
    this.link.detach();
    this.ssh?.over(255);
    this.ssh = undefined;
  }

  comeBack(): void {
    this.online = true;
  }

  private take(ssh: FakeSsh, h: FrameHeader, bodyBytes: number): void {
    if (h.t === 'hello') {
      const resumed = this.epoch === h.epoch;
      if (!resumed) this.link.reset();
      this.epoch = h.epoch;
      const write = (buf: Buffer): void => void ssh.stdout.write(buf);
      write(encodeFrame({ t: 'welcome', version: 'fake', instance: 'i', home: '/home/u', pid: 1, os: 'linux', arch: 'amd64', resumed, recv: this.link.recvSeq }));
      this.link.attach({ write }, h.recv ?? 0);
      return;
    }
    if (h.t === 'ping') return this.link.control({ t: 'pong', n: h.n });
    if (!this.link.receive(h, bodyBytes)) return;
    const rid = h.rid ?? '';
    if (h.t === 'rpc' && h.op === 'run') {
      const bash = h.bash ?? '';
      if (bash) this.ran.push(bash);
      const end = (): void => {
        this.running.delete(rid);
        this.link.send({ t: 'rpc-ok', rid, res: { code: this.result.code } }, Buffer.from(this.result.output));
      };
      this.running.set(rid, { bash, timer: setTimeout(end, this.takesMs) });
    } else if (h.t === 'rpc' && h.op === 'readFile') {
      const body = Buffer.from(this.files.get(h.path ?? '') ?? '');
      this.link.send({ t: 'rpc-ok', rid, res: { exists: true, dir: true, size: body.length } }, body);
    } else if (h.t === 'rpc') {
      this.link.send({ t: 'rpc-ok', rid, res: { exists: true, dir: true } });
    } else if (h.t === 'rpc-cancel') {
      const run = this.running.get(rid);
      if (!run) return;
      clearTimeout(run.timer);
      this.running.delete(rid);
      this.cancelled.push(run.bash);
    }
  }
}

/** The parts of a ChildProcess a connection uses. */
class FakeSsh extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  over(code: number, said = ''): void {
    if (this.exitCode !== null) return;
    if (said) this.stderr.write(said);
    this.exitCode = code;
    process.nextTick(() => {
      this.emit('exit', code, null);
      this.emit('close', code, null);
    });
  }

  kill(): boolean {
    this.over(137);
    return true;
  }
}
