// Whether `ghcr.io/noir017/fleetherd:latest` may move to a version: only once CI and the browser
// tests are green on the commit it was released from. Run by image.yml's `promote` job; by hand it
// only reads (docs/releasing.md):
//
//   GITHUB_REPOSITORY=noir017/fleetherd WAIT_MINUTES=0 node scripts/latest-gate.mjs X.Y.Z
//
// Exit 0: green. Exit 1: red, or no answer in time.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const WORKFLOWS = { 'ci.yml': 'CI', 'webui-e2e.yml': 'Web UI E2E' };

/** What a workflow's runs on one commit (GitHub's `workflow_runs`) say: the newest one decides. */
export function verdict(runs) {
  // `run_started_at`, not `created_at`: re-running an old run moves only the first. A pull request's
  // run tested a merge with its base, not this commit.
  const [newest] = runs
    .filter((run) => run.event !== 'pull_request')
    .sort((a, b) => Date.parse(b.run_started_at) - Date.parse(a.run_started_at) || b.id - a.id);
  if (!newest) return { state: 'pending', detail: 'no run on this commit' };
  const at = { id: newest.id, url: newest.html_url };
  if (newest.status !== 'completed' || !newest.conclusion) return { ...at, state: 'pending', detail: newest.status };
  return { ...at, state: newest.conclusion === 'success' ? 'green' : 'red', detail: newest.conclusion };
}

/** Polls until every workflow has finished, so that one refusal names everything that is red. */
export async function waitForAll({ runsOf, waitMs, pollMs = 15_000, now = Date.now, pause = sleep, log = () => {} }) {
  const until = now() + waitMs;
  const said = {};
  for (;;) {
    const results = {};
    for (const file of Object.keys(WORKFLOWS)) {
      try {
        results[file] = verdict(await runsOf(file));
      } catch (err) {
        results[file] = { state: 'pending', detail: `could not be read: ${err.message}` };
      }
      const line = `${WORKFLOWS[file]} (${file}): ${results[file].detail}`;
      if (said[file] !== line) log((said[file] = line));
    }
    if (Object.values(results).every((r) => r.state !== 'pending') || now() >= until) return results;
    await pause(pollMs);
  }
}

/** The refusal to print, or null when every workflow is green. */
export function refusal(results, { version, latest, waitMinutes }) {
  const bad = Object.entries(results).filter(([, r]) => r.state !== 'green');
  if (bad.length === 0) return null;
  const red = bad.filter(([, r]) => r.state === 'red');
  const stays = latest ? `stays at ${latest}` : 'stays where it is';
  return {
    title: `:latest ${stays}, not ${version}`,
    lines: [
      ...bad.map(([file, r]) => {
        const what = r.state === 'red' ? `is red (${r.detail})` : `gave no result in ${waitMinutes} minutes (${r.detail})`;
        return `${WORKFLOWS[file]} (${file}) ${what} on v${version}${r.url ? `: ${r.url}` : ''}`;
      }),
      `The Release and the ${version} image are published; only :latest waits.`,
      ...red.map(([, r]) => `Which test: gh run view ${r.id} --log-failed`),
      'Next: fix it and release the next number. If it was only a flake, re-run that workflow, then this job.',
      `To move :latest anyway: gh workflow run image.yml -f version=${version} -f force_latest=true -f reason='why'`,
    ],
  };
}

const escapeData = (s) => s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
/** A GitHub error annotation; a property also has to escape what separates properties. */
export const annotation = ({ title, lines }) =>
  `::error title=${escapeData(title).replace(/:/g, '%3A').replace(/,/g, '%2C')}::${escapeData(lines.join('\n'))}`;

async function main() {
  const [version] = process.argv.slice(2);
  const repo = process.env.GITHUB_REPOSITORY;
  const waitMinutes = Number(process.env.WAIT_MINUTES ?? 20);
  if (!version || !repo || !Number.isFinite(waitMinutes)) {
    throw new Error('usage: GITHUB_REPOSITORY=owner/repo [WAIT_MINUTES=20] latest-gate.mjs X.Y.Z');
  }
  const gh = (route, jq) => {
    try {
      return execFileSync('gh', ['api', route, '--jq', jq], { encoding: 'utf8', stdio: 'pipe' }).trim();
    } catch (err) {
      throw new Error(String(err.stderr || err.message).trim(), { cause: err });
    }
  };
  let sha;
  try {
    sha = gh(`repos/${repo}/commits/v${version}`, '.sha');
  } catch (err) {
    throw new Error(`v${version} names no commit in ${repo}: ${err.message}`, { cause: err });
  }
  console.log(`v${version} is ${sha}`);
  const results = await waitForAll({
    runsOf: (file) =>
      JSON.parse(
        gh(
          `repos/${repo}/actions/workflows/${file}/runs?head_sha=${sha}&per_page=100`,
          '[.workflow_runs[] | {id, event, status, conclusion, run_started_at, html_url}]',
        ),
      ),
    waitMs: waitMinutes * 60_000,
    log: console.log,
  });
  const no = refusal(results, { version, latest: process.env.LATEST_NOW, waitMinutes });
  if (!no) {
    console.log(`CI and E2E are green on v${version}: :latest may move`);
    return;
  }
  console.log(annotation(no));
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### ${no.title}\n\n${no.lines.map((l) => `- ${l}`).join('\n')}\n`);
  }
  process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.log(annotation({ title: ':latest was not moved', lines: [err.message] }));
    process.exitCode = 1;
  });
}
