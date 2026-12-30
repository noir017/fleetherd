import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { annotation, refusal, verdict, waitForAll } from './latest-gate.mjs';

const run = (over = {}) => ({
  id: 1,
  event: 'push',
  status: 'completed',
  conclusion: 'success',
  run_started_at: '2026-12-01T10:00:00Z',
  html_url: `https://example.com/runs/${over.id ?? 1}`,
  ...over,
});

describe('verdict', () => {
  it('goes by the newest run, a re-run of an older one included', () => {
    const red = run({ id: 2, conclusion: 'failure', run_started_at: '2026-12-01T10:05:00Z' });
    expect(verdict([run(), red]).state).toBe('red');
    expect(verdict([red, run({ run_started_at: '2026-12-01T10:30:00Z' })]).state).toBe('green');
    expect(verdict([red, run({ run_started_at: '2026-12-01T10:30:00Z', status: 'in_progress', conclusion: null })]).state).toBe('pending');
  });

  it('is green for success only', () => {
    for (const conclusion of ['failure', 'cancelled', 'timed_out', 'skipped', 'startup_failure']) {
      expect(verdict([run({ conclusion })])).toMatchObject({ state: 'red', detail: conclusion });
    }
  });

  it('does not take no run, or a pull request\'s, for an answer', () => {
    expect(verdict([]).state).toBe('pending');
    expect(verdict([run({ event: 'pull_request' })]).state).toBe('pending');
  });
});

describe('waitForAll', () => {
  /** Drives the wait on a clock of its own; `answers[file]` is what each poll in turn sees. */
  const drive = async (answers, waitMs = 60_000) => {
    let t = 0;
    const polls = {};
    const results = await waitForAll({
      runsOf: async (file) => {
        const i = (polls[file] = (polls[file] ?? -1) + 1);
        const answer = answers[file][Math.min(i, answers[file].length - 1)];
        if (answer instanceof Error) throw answer;
        return answer;
      },
      waitMs,
      pollMs: 10_000,
      now: () => t,
      pause: async (ms) => void (t += ms),
    });
    return { results, t };
  };
  const running = [run({ status: 'in_progress', conclusion: null })];

  it('waits for the slower one, past an answer GitHub failed to give', async () => {
    const { results, t } = await drive({ 'ci.yml': [new Error('HTTP 502'), running, [run()]], 'webui-e2e.yml': [[run()]] });
    expect([results['ci.yml'].state, results['webui-e2e.yml'].state, t]).toEqual(['green', 'green', 20_000]);
  });

  it('hears both out before refusing, so the refusal names everything red', async () => {
    const red = [run({ conclusion: 'failure' })];
    const { results } = await drive({ 'ci.yml': [red], 'webui-e2e.yml': [running, red] });
    expect(Object.values(results).map((r) => r.state)).toEqual(['red', 'red']);
  });

  it('gives up at the limit', async () => {
    const { results, t } = await drive({ 'ci.yml': [[run()]], 'webui-e2e.yml': [running] });
    expect([results['webui-e2e.yml'].state, t]).toEqual(['pending', 60_000]);
  });
});

describe('refusal', () => {
  const about = { version: '1.2.0', latest: '1.1.0', waitMinutes: 20 };

  it('is nothing when both are green', () => {
    expect(refusal({ 'ci.yml': verdict([run()]), 'webui-e2e.yml': verdict([run()]) }, about)).toBeNull();
  });

  it('says which workflow, where latest stays, and what to do next', () => {
    const no = refusal({ 'ci.yml': verdict([run()]), 'webui-e2e.yml': verdict([run({ id: 7, conclusion: 'cancelled' })]) }, about);
    expect(no.title).toBe(':latest stays at 1.1.0, not 1.2.0');
    expect(no.lines[0]).toBe('Web UI E2E (webui-e2e.yml) is red (cancelled) on v1.2.0: https://example.com/runs/7');
    const text = no.lines.join('\n');
    expect(text).not.toContain('ci.yml');
    expect(text).toContain('release the next number');
    expect(text).toContain('-f version=1.2.0 -f force_latest=true');
    expect(annotation(no)).toMatch(/^::error title=%3Alatest stays at 1\.1\.0%2C not 1\.2\.0::Web UI E2E [^\n]+$/);
  });

  it('refuses on a timeout too, and without knowing where latest is', () => {
    const no = refusal({ 'ci.yml': verdict([]), 'webui-e2e.yml': verdict([run()]) }, { ...about, latest: '' });
    expect(no.title).toBe(':latest stays where it is, not 1.2.0');
    expect(no.lines[0]).toBe('CI (ci.yml) gave no result in 20 minutes (no run on this commit) on v1.2.0');
  });
});

// Nothing runs these files before a tag is public, so what they must agree on is held here.
describe('the workflows', () => {
  const load = (file) => parse(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8'));

  it('move latest in promote alone, after the gate', () => {
    const { jobs } = load('image.yml');
    const moves = Object.entries(jobs).filter(([, job]) => /imagetools create[^\n]*:latest/.test(JSON.stringify(job)));
    expect(moves.map(([name]) => name)).toEqual(['promote']);
    const steps = jobs.promote.steps.map((s) => s.run ?? '');
    const gate = steps.findIndex((s) => s.includes('latest-gate.mjs'));
    expect(gate).toBeGreaterThan(-1);
    expect(steps.findIndex((s) => s.includes('imagetools create'))).toBeGreaterThan(gate);
  });

  it('grant the called image workflow every permission it asks for, or the release run never starts', () => {
    expect(load('release.yml').jobs.image.permissions).toEqual(load('image.yml').permissions);
    expect(load('image.yml').permissions).toEqual({ contents: 'read', packages: 'write', actions: 'read' });
  });

  it('wait only for workflows every release runs: ci.yml on main, webui-e2e.yml on the tag', () => {
    expect(load('ci.yml').on.push).toEqual({ branches: ['main'] });
    // A tag push ignores `paths`, but a branch filter would leave tags out, and a release that does
    // not touch the web UI would then wait for a run that never comes.
    expect(Object.keys(load('webui-e2e.yml').on.push)).toEqual(['paths']);
  });

  it('build with one exact Go version: another one replaces the helper on every host', () => {
    const files = ['ci.yml', 'coverage.yml', 'build.yml', 'release.yml'];
    const byFile = files.map((file) =>
      Object.values(load(file).jobs).flatMap((job) =>
        (job.steps ?? []).filter((s) => s.uses?.startsWith('actions/setup-go@')).map((s) => s.with['go-version']),
      ),
    );
    for (const [i, list] of byFile.entries()) {
      expect(list.length, files[i]).toBeGreaterThanOrEqual(1);
    }
    const versions = byFile.flat();
    expect(new Set(versions).size).toBe(1);
    expect(versions[0]).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
