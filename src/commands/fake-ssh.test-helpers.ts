import { PassThrough } from 'node:stream';
import { FakeHost } from '../remote/fake-host.test-helpers.js';

/** Run in place of `ssh` by a gateway of start-failure.test.ts: a host that answers, whose pod declares the agent `cc`. */
const host = new FakeHost();
host.files.set('/home/u/.fleetherd/pod.yaml', 'agents: [{ id: cc, harness: claude }]\n');
const ssh = host.transport('');
process.stdin.pipe(ssh.stdin as PassThrough);
(ssh.stdout as PassThrough).pipe(process.stdout);
process.stdin.on('end', () => process.exit(0));
