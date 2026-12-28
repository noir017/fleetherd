import { createHash } from 'node:crypto';
import type { IterateItem, LandHold } from '../core/iterate.js';
import type { CheckRun, Merged } from '../core/iterate-merging.js';
import type { MergeResult } from '../core/iterate-reduce.js';
import type { CopyName } from './iterate-tree.js';
import type { Workspace, WorkspaceWriteExpect } from './workspace.js';

/**
 * Where the jobs of an iteration are done, as the loop sees it (iterate-service.ts). The loop asks for the same steps
 * whatever the place is; what each comes to is the place's own: copies that are merged (iterate-git.ts), or the project's
 * directory itself (iterate-place.ts).
 */

const STATUS_BYTES = 64 * 1024;

/** The status page as it was read. */
export interface StatusPage {
  text: string;
  /** What a write that replaces exactly this expects (Workspace.writeFile). */
  version: { missing: true } | { mtimeMs?: number; size?: number; sha256?: string };
  /** The file is longer than what was read of it. */
  cut?: true;
}

/** Where the worker's copy stands. */
export interface WorkState {
  head: string;
  /** Changed since the job's base. */
  files: string[];
  /** Not committed. */
  dirty: string[];
}

export interface Synced {
  sha: string;
  /** Commits that came from the copies and that nobody but the program should have put there, one a line. */
  foreign: string[];
}

/** Of the project's other iterations: the merges the gateway made for them, and the commits of the jobs it is merging now. */
export interface Beside {
  merges: readonly string[];
  jobs: readonly string[];
}

export interface MergeOptions {
  /** Whether it goes in once it merges and passes; asked with the files the merge really changes, and once more with what the project's agents go by. */
  lands(files: string[], merged: Merged): boolean | LandHold;
  setup?: string;
  checks: readonly string[];
  /** The job on hand, whose worker's copy must still be at the checked commit and is given a new main to work on. */
  onHand: boolean;
  /** Of the job on hand: whose copy that is. */
  line?: number;
  /** Asked right before anything leaves the copies. */
  wanted(): boolean;
  /** The project's latest commit, looked at again before every try. */
  sync(): Promise<string>;
  signal: AbortSignal;
}

export interface AfterOptions {
  /** Told right before the command starts, for the command to run: from there on nobody can say that it did not. Throws to call it off. */
  begins(): string;
  env: Record<string, string>;
  setup?: string;
  /** The project's latest commit: what the repository is made anew on, should it have to be. */
  main: string;
  signal: AbortSignal;
}

/** What there is wherever jobs are done. */
export interface IterateSite {
  /** Where whoever has that part works, on that line. */
  dir(name: CopyName, line?: number): string;
  /** Where the checker of a job puts what it saw. */
  evidenceDir(n: number, check: number): string;
  /** Have the main agent see the project as it is now. */
  showMain(main: string, setup: string | undefined, signal: AbortSignal): Promise<void>;
  /** How far the worker is. */
  work(item: IterateItem, line?: number): Promise<WorkState>;
  /** The project's own rules, by file, for a worker. */
  workRules(item: IterateItem, line?: number): Promise<string[]>;
  /** Ready for the checker: what there is to check, and the project's own rules. */
  check(item: IterateItem, main: string, setup: string | undefined, signal: AbortSignal, line?: number): Promise<{ change: string; rules: string[] }>;
  /** All that is the iteration's own on that machine; what could not be deleted is the answer. */
  remove(): Promise<string | undefined>;

  /** A page beside it that agents read: what one changed there is written over. */
  writePage(name: string, text: string): Promise<void>;
  /** The main agent's page, which the person edits too. */
  statusPage(max?: number): Promise<StatusPage>;
  /** The one way that page is written, by either of them: over the version they read, and no other (security invariant 9). */
  writeStatusPage(text: string, expect: WorkspaceWriteExpect): Promise<void>;
}

/** … and what there is more where they are done in copies, and merged. */
export interface MergingSite extends IterateSite {
  /** The worker's branch for a job. */
  branchOf(n: number): string;
  /** The project as it is now. `from`: as it was when last looked at, `program`: the commits that are the gateway's doing. */
  sync(from: string | undefined, program: readonly string[], beside?: Beside): Promise<Synced>;
  /** Ready for the worker to begin. */
  prepare(item: IterateItem, main: string, setup: string | undefined, signal: AbortSignal, line?: number): Promise<void>;
  /** A job that is done goes in, or waits. Safe to do again from the start. */
  merge(item: IterateItem, o: MergeOptions): Promise<MergeResult>;
  /** What waits for the person is kept where no agent works. */
  keepResults(): Promise<unknown>;
  goesOnto(item: IterateItem, main: string): Promise<boolean>;
  collides(item: IterateItem, main: string): Promise<{ files: string[]; because: string[] } | undefined>;
  /** The person's command for once work is in. */
  after(sha: string, o: AfterOptions): Promise<CheckRun>;
  afterLeft(ms: number, signal: AbortSignal): Promise<void>;
  /** What an agent left running there goes to the log. */
  tellStrays(name: CopyName, line?: number): Promise<void>;
  /** Nobody works there any more for now. */
  leave(name: CopyName, line?: number): Promise<void>;
  drop(copy: string): Promise<void>;
}

export async function writePageIn(ws: Workspace, file: string, text: string): Promise<void> {
  await ws.writeFile(file, Buffer.from(text, 'utf8'), { force: true });
}

export async function readStatusPage(ws: Workspace, file: string, max = STATUS_BYTES): Promise<StatusPage> {
  const { exists, mtimeMs, size } = await ws.stat(file);
  if (!exists) return { text: '', version: { missing: true } };
  const parts: Uint8Array[] = [];
  for await (const piece of ws.readPieces(file, max)) parts.push(piece);
  const bytes = Buffer.concat(parts);
  const cut = size !== undefined && size > bytes.length;
  return {
    text: bytes.toString('utf8'),
    version: { mtimeMs, size, ...(cut ? {} : { sha256: createHash('sha256').update(bytes).digest('hex') }) },
    ...(cut ? { cut } : {}),
  };
}
