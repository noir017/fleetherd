import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { useTempDirs } from '../test-utils/temp-dir.test-helpers.js';
import { agentMark, findStrays } from './iterate-strays.js';
import { agentLeaves, alive, endNoted, pidsIn } from './iterate-strays.test-helpers.js';
import { localWorkspace, type Workspace } from './workspace.js';

const tmp = useTempDirs('fleetherd-iterate-strays-');
const noted: number[] = [];
afterEach(() => endNoted(noted));

describe.skipIf(process.platform !== 'linux')('what an agent left running', () => {
  function rig(): { root: string; copy: string; look: (clean?: string[]) => ReturnType<typeof findStrays> } {
    // As an iteration has them, which is what an agent's mark is told by.
    const root = path.join(tmp(), '.fleetherd', 'iterate', 'abc123');
    const copy = path.join(root, 'check');
    fs.mkdirSync(path.join(copy, 'src'), { recursive: true });
    return { root, copy, look: (clean) => findStrays(localWorkspace(root), copy, clean) };
  }

  let seq = 0;
  /** Run `script`, which writes what it starts to $PIDS; its own shell stays with `held`. */
  async function run(root: string, cwd: string, mark: Record<string, string>, o: { held?: true; script?: string } = {}): Promise<number> {
    const file = path.join(root, `pids-${++seq}`);
    const script = `${o.script ?? 'sleep 300 & echo $! >> "$PIDS"'}; echo . >> "$PIDS"${o.held ? '; wait' : ''}`;
    const sh = spawn('sh', ['-c', script], { cwd, env: { ...process.env, ...mark, PIDS: file }, stdio: 'ignore', detached: true });
    if (o.held) noted.push(sh.pid!);
    else await new Promise((r) => sh.on('exit', r));
    const pids = await pidsIn(file);
    noted.push(...pids);
    return pids[0]!;
  }

  it('is told by its mark and where it works, once nobody holds it, and goes on running', async () => {
    const r = rig();
    const mark = agentMark(r.copy);
    // The topmost stands for what runs under it.
    const nested = await run(r.root, path.join(r.copy, 'src'), mark, { script: `sh -c 'echo $$ >> "$PIDS"; sleep 300 & echo $! >> "$PIDS"; echo . >> "$PIDS"; wait' "two\nlines" & while ! [ -s "$PIDS" ]; do sleep 0.1; done` });
    const plain = await run(r.root, r.copy, mark);
    const others = [
      // An agent at work and its server, as they are under the gateway or the helper.
      await run(r.root, r.copy, mark, { held: true }),
      await run(r.root, r.root, mark),
      await run(r.root, r.copy, {}),
      await run(r.root, r.copy, agentMark(path.join(r.root, 'work'))),
      await run(r.root, r.copy, { ITERATION_COPY: `${r.copy}2` }),
      await run(r.root, r.copy, { MY_ITERATION_COPY: r.copy }),
    ];
    const found = await r.look();
    expect(found.map((p) => p.pid).sort()).toEqual([nested, plain].sort());
    expect(found.find((p) => p.pid === plain)).toMatchObject({ name: 'sleep', cwd: r.copy, command: 'sleep 300', start: expect.stringMatching(/^\d+$/) });
    expect(found.find((p) => p.pid === nested)).toMatchObject({ name: 'sh', cwd: path.join(r.copy, 'src'), command: expect.stringMatching(/^sh -c echo .* two lines$/) });
    expect([nested, plain, ...others].map(alive)).toEqual(Array(8).fill(true));
  }, 30_000);

  it('has that mark from the gateway, which gives it to an agent it starts there and to none elsewhere', async () => {
    const r = rig();
    const elsewhere = path.join(r.root, 'project');
    fs.mkdirSync(elsewhere);
    const [there, other] = [await agentLeaves(r.root, r.copy), await agentLeaves(r.root, elsewhere)];
    noted.push(there.server, other.server);
    expect(await r.look()).toEqual([]);
    for (const { child } of [there, other]) {
      const over = new Promise((resolve) => child.on('exit', resolve));
      child.kill('SIGTERM');
      await over;
    }
    expect((await r.look()).map((p) => p.pid)).toEqual([there.server]);
    expect(fs.readFileSync(`/proc/${other.server}/environ`, 'utf8')).not.toContain('ITERATION_COPY');
  }, 30_000);

  it('is not said to be nothing where it could not be looked for', async () => {
    const r = rig();
    await run(r.root, r.copy, agentMark(r.copy));
    const bin = path.join(r.root, 'bin');
    fs.mkdirSync(bin);
    for (const code of [126, 127]) {
      fs.writeFileSync(path.join(bin, 'grep'), `#!/bin/sh\nexit ${code}\n`, { mode: 0o755 });
      await expect(r.look(['env', `PATH=${bin}:${process.env.PATH}`])).rejects.toThrow('exit 1');
    }
    const away = { ...localWorkspace(r.root), run: async () => ({ code: null, output: Buffer.alloc(0), stderr: '', truncated: false, timedOut: true }) } as unknown as Workspace;
    await expect(findStrays(away, r.copy)).rejects.toThrow('did not finish in time');
  }, 30_000);
});
