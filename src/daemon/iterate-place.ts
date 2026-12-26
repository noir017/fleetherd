import path from 'node:path';
import { handedAt, type IterateItem, type IterateProject } from '../core/iterate.js';
import { readStatusPage, writePageIn, type IterateSite, type StatusPage, type WorkState } from './iterate-site.js';
import type { Workspace, WorkspaceWriteExpect } from './workspace.js';

const MKDIR_MS = 30_000;
const DELETE_MS = 5 * 60_000;

/**
 * The place of a project whose jobs are done in its own directory (core/iterate.ts `inPlace`). The gateway does nothing
 * there: it neither reads what the agents make nor undoes any of it. What it writes is under `home`, for the agents to read.
 */
export class IteratePlace implements IterateSite {
  constructor(private readonly o: { ws: Workspace; project: IterateProject; home: string }) {}

  dir(): string {
    return this.o.project.dir;
  }

  evidenceDir(n: number, check: number): string {
    return path.posix.join(this.o.home, 'evidence', `${n}-${check}`);
  }

  async showMain(): Promise<void> {
    await this.there();
  }

  async work(item: IterateItem): Promise<WorkState> {
    return { head: handedAt(item) ?? '', files: [], dirty: [] };
  }

  async workRules(): Promise<string[]> {
    await this.there();
    return [];
  }

  async check(item: IterateItem): Promise<{ change: string; rules: string[] }> {
    await this.there();
    await this.makeHome();
    await this.o.ws.mkdirp(this.evidenceDir(item.n, item.checks));
    return { change: '', rules: [] };
  }

  async remove(): Promise<string | undefined> {
    const { home, ws } = this.o;
    if (!/\/\.fleetherd\/iterate\/[a-z0-9]{6}$/.test(home)) throw new Error(`refusing to delete ${home}`);
    const r = await ws.run(['rm', '-rf', '--', home], { cwd: '/', timeoutMs: DELETE_MS });
    return r.code === 0 ? undefined : home;
  }

  async writePage(name: string, text: string): Promise<void> {
    await this.makeHome();
    await writePageIn(this.o.ws, path.posix.join(this.o.home, name), text);
  }

  async statusPage(max?: number): Promise<StatusPage> {
    return readStatusPage(this.o.ws, this.page, max);
  }

  /** Over the version they read, and no other (security invariant 9). */
  async writeStatusPage(text: string, expect: WorkspaceWriteExpect): Promise<void> {
    await this.makeHome();
    await this.o.ws.writeFile(this.page, Buffer.from(text, 'utf8'), expect);
  }

  private get page(): string {
    return path.posix.join(this.o.home, 'status.md');
  }

  /** An agent is never started in a directory that is gone: some take the home directory then. */
  private async there(): Promise<void> {
    const { dir } = this.o.project;
    if (!(await this.o.ws.stat(dir)).dir) throw new Error(`${dir} is gone`);
  }

  private async makeHome(): Promise<void> {
    const { home, ws } = this.o;
    const r = await ws.run(['sh', '-c', 'umask 077; mkdir -p "$1" && chmod 700 "$1"', 'sh', home], { cwd: '/', timeoutMs: MKDIR_MS });
    if (r.code !== 0) throw new Error(`${home} could not be made: ${(r.stderr.trim() || r.spawnError) ?? ''}`);
  }
}
