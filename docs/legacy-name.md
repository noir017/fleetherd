# The old name, `talkcode`

What this project still reads or writes under the name it had from 2.0.0 (2026-10-10) until 3.0.0.
Contributor-facing; read it before changing anything named here, and delete it with the shims.

It was `agent-anywhere` before 2.0.0 — a fork of
[l0ng-ai/agent-anywhere](https://github.com/l0ng-ai/agent-anywhere), whose maintainer asked for a
distinct name — and that rename kept nothing working. 3.0.0 renamed everything again, but what already
ran under the old name keeps running. Each shim below reads or writes the old name only through
`src/legacy-name.ts` or `remote/legacy.go`, except three that spell it themselves: `package.json`'s
`bin`, the host bootstrap in `src/remote/connection.ts` and `docker/fleetherd-host`. **The next major
removes them all** — delete both files, fix what stops compiling, clean up those three, delete the
tests that name the old spelling, and drop this page, what points here, and the CHANGELOG notes. Until
then, a change that touches one of these places keeps both names working.

`src/legacy-name.ts` imports only Node built-ins. `config/`, `platform/`, `ipc/`, `daemon/` and
`commands/` may import it, because the old name is read at every one of those layers (an environment
variable, a directory, a metadata key); `core/`, `history/`, `remote/` and `api-agent/` never do
(`src/layering.test.ts`).

| What | Old name still honoured | Where |
|---|---|---|
| CLI | `talkcode` as an alias of `fleetherd`: package `bin`, the reverse-CLI shim (`<configDir>/bin/talkcode`), the host-side link `<version>/bin/talkcode`, the host wrapper (`/usr/local/bin/talkcode` → `fleetherd`) | `package.json`, `daemon/reverse-cli-shim.ts`, `remote/attach.go`, `docker/fleetherd-host` |
| Environment | `TALKCODE_*` read when `FLEETHERD_*` is unset; agents (local and remote), hooks and the host daemon's agents get both names, because a host may run a CLI older than 3.0.0 | `envOf` / `withLegacyNames`, `remote/legacy.go` |
| Config directory | `~/.config/talkcode` used as it is when `~/.config/fleetherd` does not exist, logged once; never moved (a bind mount, absolute paths in config.yaml) | `defaultConfigDir`, `config/load.ts` |
| Host directory | `~/.talkcode` moved to `~/.fleetherd` with a link left at the old name: on every host by the bootstrap, on the gateway's own machine at start; links that name the old path count as the gateway's own | `remote/connection.ts`, `migrateHostDir`, `isUnderEitherName`, `remote/ops.go` `under` |
| Skill metadata | `talkcode-resident` / `-category` / `-hosts` / `-harnesses` read; the resident guard (invariant 8) treats both spellings as one key, either `"true"` meaning resident | `skills-store.ts` `metaValue` / `residentOf` |
| Skills repository | commits authored `talkcode*` are the gateway's; `Talkcode-` trailers read like `Fleetherd-` ones | `skills-git.ts`, `webui/client/features/skills/editor.ts` |
| Skill links | the bundled skill's old `talkcode` link is taken back where `fleetherd` is linked; `talkcode` stays a reserved skill name | `skill-link.ts`, `remote-hosts.ts`, `skills-store.ts` |
| Transcripts | `talkcode skills …` and `~/.talkcode/skills/…` count as skill use and administration | `skill-usage.ts`, `review-prompt.ts` |
| Remote host | a `talkcode-remote` daemon or version directory is retired like a `fleetherd-remote` one | `remote/attach.go` |
| Host wrapper | `TALKCODE_APP_DIR`, `~/apps/talkcode`, a container named `talkcode`, either package's version | `docker/fleetherd-host` |

Also remove `src/history/import-webui.ts` in the next major alongside `src/legacy-name.ts` (one-time,
idempotent Web UI transcript migration since 2.13.0).

Not compatibility but history: CHANGELOG entries before 3.0.0, and the history of
`noir017/agent-anywhere` and of this repository before then, use the old names; read them as this
project.
