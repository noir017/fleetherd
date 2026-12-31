import { StateFile } from '../platform/state-file.js';

/** How far past the recorded point a context may get before the record is taken to be out of date. */
const PASSED = 1.1;

/**
 * Where each agent, on each model, last compacted its context by itself
 * (`<configDir>/compaction-points.json`), for a harness that says where only as it happens.
 *
 * Shaped like workdir-usage.ts: write-through, and a missing or corrupt file is an empty one. The
 * worst case of losing it is a meter without its tick until the next automatic compaction.
 */
export class CompactionPoints {
  private readonly points = new Map<string, Map<string, number>>();
  private readonly stateFile: StateFile;

  constructor(file: string) {
    this.stateFile = new StateFile(file, {
      tag: 'status',
      unsaved: 'compaction point updates will not be saved',
      lost: 'Recorded compaction points started empty.',
    });
    const res = this.stateFile.read();
    if ('missing' in res) return;
    if ('damage' in res) {
      this.stateFile.recover(res.damage, () => this.flush());
      return;
    }
    for (const [agent, models] of Object.entries(res.data)) {
      if (!models || typeof models !== 'object' || Array.isArray(models)) continue;
      for (const [model, tokens] of Object.entries(models)) {
        if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0) this.set(agent, model, tokens);
      }
    }
  }

  at(agent: string, model: string | undefined): number | undefined {
    return this.points.get(agent)?.get(model ?? '');
  }

  /** An automatic compaction happened with `tokens` in context. */
  record(agent: string, model: string | undefined, tokens: number): void {
    if (!(tokens > 0) || this.at(agent, model) === tokens) return;
    this.set(agent, model ?? '', tokens);
    this.flush();
  }

  /** A context of `used` tokens was reported: well past the record, the agent no longer compacts there. */
  seen(agent: string, model: string | undefined, used: number): void {
    const at = this.at(agent, model);
    if (at === undefined || used <= at * PASSED) return;
    this.points.get(agent)?.delete(model ?? '');
    this.flush();
  }

  private set(agent: string, model: string, tokens: number): void {
    const models = this.points.get(agent) ?? new Map<string, number>();
    models.set(model, tokens);
    this.points.set(agent, models);
  }

  private flush(): void {
    try {
      const plain = Object.fromEntries([...this.points].map(([agent, models]) => [agent, Object.fromEntries(models)]));
      this.stateFile.write(JSON.stringify(plain, null, 2) + '\n');
    } catch (e) {
      console.warn('[status] failed to persist a compaction point:', e instanceof Error ? e.message : e);
    }
  }
}
