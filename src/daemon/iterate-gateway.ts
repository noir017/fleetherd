import fs from 'node:fs';
import path from 'node:path';
import { beganAt, unfinishedOver } from './shell-run.js';
import type { Workspace } from './workspace.js';

/** The step was called off while it ran: the job is not wanted any more, or the gateway is stopping. */
export class CalledOff extends Error {
  constructor() {
    super('called off');
    this.name = 'CalledOff';
  }
}

/** For a `catch` that goes on with something else: not when it was called off. Taken for a failure that would be on record as one. */
export function unlessCalledOff<T>(then: (e: Error) => T): (e: unknown) => T {
  return (e) => {
    if (e instanceof CalledOff) throw e;
    return then(e as Error);
  };
}

/** Longer than any command of ours may take: one that is there after that hangs, and so would the next. */
const LEFT_MS = 10 * 60_000;
let seq = 0;

/**
 * An iteration's copies for one gateway process, from which the next one takes over whatever state they are in. So a
 * process that was told to stop begins no other command there, though a step has some left: what it would clear away by
 * then is somebody's work. And one on this machine that outlives its process is on record in `running`, for the next
 * to begin with nothing before that is over. It is not ended: it may be moving the person's branch. On a host the helper
 * ends it, as soon as another gateway process connects (remote/daemon.go resetAll) or this one hands over.
 */
export function oneGateway(ws: Workspace, o: { stopping: AbortSignal; running: string }): Workspace {
  let left: Promise<void> | undefined;
  const begin = async (): Promise<void> => {
    if (ws.host === 'local') await (left ??= leftOver(o.running, o.stopping));
    if (o.stopping.aborted) throw new CalledOff();
  };
  return {
    ...ws,
    run: async (argv, opts) => {
      await begin();
      const record = path.join(o.running, `${process.pid}-${++seq}`);
      try {
        return await ws.run(argv, { ...opts, onSpawn: (pid) => write(record, pid) });
      } finally {
        fs.rmSync(record, { force: true });
      }
    },
  };
}

function write(record: string, pid: number): void {
  const began = beganAt(pid);
  if (began === undefined) return;
  try {
    fs.mkdirSync(path.dirname(record), { recursive: true, mode: 0o700 });
    fs.writeFileSync(record, `${pid} ${began}`, { mode: 0o600 });
  } catch (e) {
    console.warn(`[iterate] cannot write ${record}: ${e instanceof Error ? e.message : e}`);
  }
}

async function leftOver(dir: string, stopping: AbortSignal): Promise<void> {
  const records = (await fs.promises.readdir(dir).catch(() => [])).map((name) => path.join(dir, name));
  await Promise.all(
    records.map(async (record) => {
      await unfinishedOver(record, LEFT_MS, stopping);
      if (!stopping.aborted) await fs.promises.rm(record, { force: true });
    })
  );
}
