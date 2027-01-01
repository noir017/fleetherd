# Releasing

From a finished change to the running gateway. Contributor-facing; the short form is
[Shipping](../AGENTS.md#shipping) in AGENTS.md. Read this page whole before step 1.

**Do not stop at "the change is written" and wait to be told to commit.** Once the work is done and
verified, carry it to the last step you are able to reach, and say where you stopped. Half-delivered
work is the expensive state: the operator has to reconstruct what you did before they can finish it.

Deployment spans two repositories and three steps. **Do all three**, in order, each once the one
before it is green.

Since 2026-10-29 the gateway runs in a container of its own (from `ghcr.io/noir017/fleetherd`; named
`fleetherd`, or `talkcode` where a compose file from before 3.0.0 still says so) on the gateway host,
and every agent runs in the `uniagent` container beside it as a [remote host](remote-hosts.md). The
operator's notes for that pair are in `~/apps/fleetherd/README.md` on the host (`~/apps/talkcode/` on
a host set up before 3.0.0).

| # | step | who |
|---|---|---|
| 1 | `npm run release -- X.Y.Z --push` → pushes `main` + the tag → `release.yml` publishes a GitHub Release (tarball + `SHA256SUMS`) and calls `image.yml`, which publishes `ghcr.io/noir017/fleetherd:X.Y.Z`, then moves `:latest` to it once CI and E2E are green on that commit. Done when the whole `release.yml` run is green | **you** |
| 2 | in the `uniagent` repo: `gh workflow run bump-fleetherd.yml -f version=X.Y.Z` → multi-arch image to GHCR. The gateway no longer runs there, but the `claude-agent-acp` on that host's `PATH` is the one bundled in this package, so the bump keeps the adapter in step with the gateway's contract tests | **you** |
| 3 | on the gateway host: `fleetherd update` | **you** (since 2026-12-11) |

## Before step 1

- **Which changes get a release.** A code change must take a new version number. The image pins the
  tarball's SHA256, so re-cutting an existing version produces different bytes under the same tag and
  simply fails to bake in. Docs- and tests-only changes do not get a release. Commit and push them and
  stop there: the image bakes a published tarball, so nothing that cannot reach `dist/` can reach the
  running daemon, and burning a version number on it only adds noise between the releases that mean
  something.
- **Verify before releasing, not after.** `npm run release` runs the gates, but gates are not
  verification — exercise the changed behaviour first ([verification.md](verification.md)). The
  running daemon you can check only after step 3, in a later turn; until you have, say so plainly
  instead of implying it was checked.
- **CI does not hold a release back; it holds `:latest` back.** The full Vitest suite runs in `ci.yml`
  (sharded in parallel, on pushes to `main` and pull requests) alongside `test:remote`, SDK checks,
  and gateway plugin integration tests; coverage runs separately in `coverage.yml` (pushes to `main`)
  and does not gate `:latest`. `build.yml` runs the fast build gates (typecheck, lint, `test:remote`)
  and packs the tarball on every push without re-running Vitest, and `webui-e2e.yml` runs the browser
  tests (pushes that touch the web UI, and every tag). Testing and releasing are decoupled: neither
  `npm run release` nor the Release and the `X.Y.Z` image wait for them
  (2026-11-20). `:latest`, which the gateway host pulls, does ([below](#when-latest-stays-back)). So
  look at the last runs on `main` before step 1: released on a red `main`, a version does not reach the
  host.

## Step 1: `npm run release`

- **Collect the changelog first.** Changes carry their entry in the commit message, after
  `Changelog:`, so that parallel work does not conflict in one file. Before the release, read them
  (`git log vPREV..HEAD --no-merges --format='%h %s%n%b'`), write them under `## [Unreleased]` in
  `CHANGELOG.md` grouped by kind, one entry per thing the user notices, and commit.
- **`npm run release` is the whole of "commit + compile".** It stamps the CHANGELOG, bumps
  `package.json`, runs typecheck/lint/test:remote/build as local gates, commits, and tags — and
  deliberately does **not** push unless given `--push`. Do not hand-roll those edits: four things have
  to agree and every way they can disagree fails *after* the tag is public.
- **It needs Go**, for `test:remote` and the build of the host's helper.
- **From inside an agent, drop that agent's environment.** Its `test:remote` gate runs the Go tests
  with it, and `TestLegacyEnvIsReadWhenTheNewOneIsUnset` fails on an inherited
  `FLEETHERD_TURN_TOKEN` (2026-12-10, 3.82.1). `BASH_ENV` goes too: with the agent's, the bash that
  `TestRunKillsTermIgnoringGroupMembers` starts crashes (2027-01-01, 4.17.1):

  ```bash
  env $(env | grep -oE '^(FLEETHERD|TALKCODE)_[A-Z_]+' | sed 's/^/-u /') -u BASH_ENV npm run release -- X.Y.Z --push
  ```

### When `:latest` stays back

`image.yml`'s last job, `promote`, waits for `ci.yml` and `webui-e2e.yml` on the released commit, up to
20 minutes, and moves `:latest` only when the newest run of each succeeded. Red, cancelled or no result
in time: the job fails, and with it the `release.yml` run; its error names the workflow, its run and the
version `:latest` stays at. The Release and the `X.Y.Z` image are out either way, and `fleetherd update`
finds nothing new. Do not go on to steps 2 and 3. Then one of:

- **Fix it and release the next number.** The usual way, a test that had only gone stale included. The
  tag stays.
- **It was a flake:** `gh run rerun <run> --failed` on the red run, then the same on the `release.yml`
  run, which waits for the first.
- **Force it**, for a red you have read and know is not the product:
  `gh workflow run image.yml -f version=X.Y.Z -f force_latest=true -f reason='…'`. It rebuilds the image
  and writes the reason into the run's summary; say so in the report.

Only the newest Release ever moves `:latest`, forced or not, so rebuilding an older version by hand
never rolls the host back to it. `scripts/latest-gate.mjs` is the check, and run by hand it only reads.

## Step 3: `fleetherd update`

**Step 3 restarts the gateway that serves your own conversation**, so it is done this way:

- **Plain `fleetherd update`, run on the gateway host** — the host-side wrapper in
  `docker/fleetherd-host`, installed as `/usr/local/bin/fleetherd` (with `talkcode` linked to it).
  How to reach that host is in the operator's notes and your own memory, not here. Never `--force`
  unless the operator asks for it: it cuts off what cannot be handed over, other people's included.
  Run it as it is; do not expand it into the `docker compose pull && up -d` it runs, and do not
  reconstruct some other invocation from memory.
- **It restarts at once, under your turn.** Since 3.89.0 nothing an agent on a host is doing holds a
  restart: its turn is handed over to the next process, and what was sent and not yet delivered is
  carried with it ([remote-hosts.md](remote-hosts.md#when-the-gateway-restarts)); nor does a scheduled
  bash command running on a host, whose result the next process reports. So the wrapper follows the
  switch until the gateway is back — your own turn, and the command you ran it from, go on through the
  restart — and the switch runs detached anyway, so it survives the session that started it. If the
  gateway is waiting for something it cannot hand over (an agent or a scheduled bash command on the
  gateway's own machine), the wrapper says what and returns at once: then end the turn, and the gateway
  restarts once that is done (at most 30 minutes).
- **Verify it once the wrapper is back** — in the same turn when it followed the switch through,
  otherwise in a turn of its own (a scheduled prompt survives the restart:
  `fleetherd schedule add --at +10m --prompt '…'`). On the host, `fleetherd status` names the version
  running, and `fleetherd logs` the lines `[handover] took back N of M` — every agent the old process
  left, taken back — and `[handover] delivered what …`, what it carried over.
- **A release that changes the host's helper stops every agent there once**, mid-background-work
  included. The helper (`fleetherd-remote`) is installed under a hash of its own bytes, so what counts
  is the binary, not the source: a diff of `remote/` that comes up empty proves nothing, because a new
  Go compiler changes the bytes with no change to the source (3.96.1). That is why `ci.yml`,
  `coverage.yml`, `build.yml` and `release.yml` pin one exact Go version. Upgrading it, for a security
  fix in Go's standard library say, is a release that changes the helper: move all four together, and
  treat it as one. Compare the
  published binaries once step 1 is done:

  ```bash
  for v in PREV X.Y.Z; do
    gh release download "v$v" --repo noir017/fleetherd --pattern "fleetherd-$v.tgz" --output - |
      tar -xzO package/dist/remote-bin/fleetherd-remote-linux-arm64 | sha256sum
  done
  ```

  Say so in the report when they differ; the operator's notes may also keep such a release out of
  certain hours.
- **`docker/fleetherd-host` is not in the image.** When a release changed it, install it on the host as
  well: diff the installed copy against the repository's first (a host may carry its own edit), keep
  the old one as a backup, and install to a new file and `mv` it into place — never overwrite the
  script in place, which a running switch is still reading.
- **`uniagent update` is a separate command** for the agents' container, and stays the operator's: it
  recreates the container your own agent runs in. A release needs it only when it changed the
  `@agentclientprotocol/claude-agent-acp` dependency (step 2) — say so in the report when it did.

Until 2026-12-11 this step was the operator's alone. On 2026-11-18 an agent ran an update from
out-of-turn work, the gateway — which did not count that as work — stopped at once with the agent and
its ssh session, the switch died with them, and the gateway was down for nine hours. What made it safe
to hand over since: the switch runs detached and the drain counts out-of-turn work (3.13.2), and a
restart hands the agents on hosts over instead of stopping them (3.86.0), mid-turn too (3.88.0), with
what no agent had yet carried along instead of waited for (3.89.0).

## The report

Report what you did in the order it happened, with the version: that step 3 is under way (what the
wrapper said was in progress), and how and when it will be checked — or, from the later turn, what
`status` and the `[handover]` line showed.

One line of it is always **CI / E2E**: green, or red in which test (`gh run view <run> --log-failed`
names it), and then which version `:latest` is at.

If any of this stops being true, fix it here rather than guessing at the call site.
