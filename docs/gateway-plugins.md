# Gateway Plugins

English | [简体中文](zh-CN/gateway-plugins.md)

Gateway plugins run as separate local processes that talk to `fleetherd` over stdio JSON-RPC. They are distinct from [Web UI plugins](webui-plugins.md) (`fleetherd-plugin.json`); a single directory may contain both manifests without interfering with each other.

## Configuration and trust

Gateway plugins are **off by default**. They live in the top-level `plugins:` list in `config.yaml` (separate from `platforms.<webui>.plugins`):

```yaml
plugins:
  - path: /opt/fleetherd-plugins/demo
    enabled: true
```

- **Enable**: add an entry with `path` and boolean `enabled: true` directly in `config.yaml`, then run `/reload` (or `fleetherd reload`). String values such as `"true"` or `${VAR}`, or misspelled keys such as `enable`, fail config validation.
- **Disable**: set `enabled: false`, omit `enabled` (defaults to `false`), or remove the entry, then reload. Disabled entries are skipped without reading the directory or claiming a plugin `id`.
- **Only `config.yaml` may configure or enable plugins**: `/setting plugins` is refused, and no web route, reverse command, or MCP tool can install or enable plugins.
- **Forbidden directories**: enabled plugins placed inside any Web UI instance's `files.roots`, any local agent's `cwd`, or `~/.fleetherd/agents/<id>` (including via symlinks) are rejected. A bad or incompatible entry is rejected with a reason and does not block other plugins or gateway startup.
- **Duplicate IDs**: if two enabled entries declare the same `id`, the earlier entry wins and the later one is rejected.
- **What trust means**: enabling a gateway plugin trusts it to execute code as the OS account running `fleetherd`. A separate process only isolates crashes and does not stop the plugin from reading or writing that account's files or using the network. `fleetherd doctor` lists every registered entry, its status, and this trust warning.

## Lifecycle, updates, environment, and logs

- **When plugins start and stop**: enabled plugins are launched asynchronously after platforms and the IPC server are up, so a slow or failing plugin never blocks gateway startup or other plugins. On `/reload` (or `SIGHUP`), `fleetherd` re-validates all entries — including against newly added agent `cwd` or Web UI `files.roots` — starts newly enabled plugins, stops removed, disabled, or newly rejected ones, and leaves unchanged plugins running. On gateway shutdown (`SIGTERM`/`SIGINT`), all plugins stop in parallel with the rest of shutdown (`protocol.shutdown`, `protocol.exit`, then `SIGTERM` and `SIGKILL` after grace periods). During a restart handover, plugins are not carried over: the old daemon stops them and the new daemon starts them again.
- **Applying a new plugin version**: replace the plugin files (manifest or entry file) on disk and run `/reload` (or `fleetherd reload`). When the plugin directory, manifest content, entry path, or entry file modification time or size changes, the gateway stops the old process, waits for it to exit, and starts the new one. Unchanged plugins keep running with the same PID.
- **Environment variables visible to plugins**: plugins receive a minimal allowlist instead of inheriting the gateway's full `process.env` — `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `LANG`, `LANGUAGE`, `TZ`, `TMPDIR`, and `LC_*` (plus `SystemRoot`, `ComSpec`, `PATHEXT`, `TEMP`, `TMP`, `USERPROFILE`, `APPDATA`, and `LOCALAPPDATA` on Windows). Any environment variable referenced via `${VAR}` in `config.yaml` is excluded, and gateway session tokens or unrelated secrets are never passed.
- **Where to view logs**: plugin `stderr` lines and lifecycle events are redacted and written to the gateway log with a `[plugin:<id>]` prefix — visible in standard output and in the daemon log files under `<configDir>/logs/`.

## Manifest (`fleetherd-gateway-plugin.json`)

Every gateway plugin directory must contain a `fleetherd-gateway-plugin.json` file at its root. Validation is strict: unknown fields are rejected at every level, and both the manifest file and the declared entry file must be regular files inside the plugin directory (symlinks resolving outside the directory are rejected).

### Minimal example

```json
{
  "id": "example-gateway",
  "name": "Example Gateway Plugin",
  "version": "0.1.0",
  "apiVersion": 1,
  "entry": {
    "runtime": "node",
    "path": "dist/index.mjs"
  }
}
```

### Full example

```json
{
  "id": "example-gateway",
  "name": "Example Gateway Plugin",
  "version": "1.2.0",
  "apiVersion": 1,
  "engines": {
    "fleetherd": ">=4.1.0 <5.0.0"
  },
  "entry": {
    "runtime": "exec",
    "path": "bin/plugin",
    "args": ["--stdio"]
  },
  "activation": ["onStartup"],
  "capabilities": {
    "required": ["events.subscribe", "history.read"],
    "optional": ["commands.register"]
  },
  "contributes": {
    "settings": [
      {
        "key": "poll.interval_sec",
        "title": "Poll interval (seconds)",
        "description": "How often to check for updates.",
        "type": "integer",
        "default": 60,
        "min": 10,
        "max": 3600
      },
      {
        "key": "mode",
        "title": "Operating mode",
        "type": "string",
        "default": "balanced",
        "enum": ["quiet", "balanced", "verbose"]
      },
      {
        "key": "api.token",
        "title": "External API token",
        "type": "string",
        "secret": true
      },
      {
        "key": "auto.retry",
        "title": "Retry automatically",
        "type": "boolean",
        "default": true
      }
    ],
    "commands": [
      {
        "id": "brief.now",
        "title": "Generate brief now",
        "description": "Summarize recent activity immediately."
      }
    ]
  }
}
```

## Field reference

| Field | Required | Description |
|---|---|---|
| `id` | Yes | Unique plugin identifier matching `^[a-z][a-z0-9-]{1,40}$`. Cannot collide with reserved built-in IDs (`topics`, `topic`, `history`, `schedules`, `reviews`, `skills`, `notifications`, `settings`, `changes`, `files`, `terminal`, `reader`, `status`, `palette`) or another loaded plugin in the same batch. |
| `name` | Yes | Non-empty display name. |
| `version` | Yes | Plugin version in SemVer 2.0.0 format (e.g. `1.0.0`, `0.2.0-beta.1`). |
| `apiVersion` | Yes | Positive integer protocol major version. Only `1` is supported in this version. |
| `engines.fleetherd` | No | Compatible gateway version range: one or more space-separated comparators (`>=`, `<`, or `^` followed by a full `major.minor.patch` version, all of which must match). |
| `entry.runtime` | Yes | How the entry file is launched: `"exec"` (direct executable) or `"node"` (run with the gateway's Node.js runtime). |
| `entry.path` | Yes | Relative POSIX path to a regular file inside the plugin directory (no leading `/`, no `..`, no `\`, no wildcards, no symlinks escaping the directory). |
| `entry.args` | No | Fixed array of string arguments passed to the entry process. Shell command strings are not accepted. |
| `activation` | No | Non-empty array of unique activation events. In v1 only `"onStartup"` is supported. |
| `capabilities.required` | No | Array of unique capability names required by the plugin. Format: `^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$`. Manifest validation checks syntax only; whether the gateway supports a capability is negotiated during handshake. |
| `capabilities.optional` | No | Array of unique optional capability names in the same format. A capability cannot appear in both `required` and `optional`. |
| `contributes.settings` | No | Array of declarative setting definitions with unique `key` (`^[a-z][a-z0-9._-]{0,63}$`). See below. |
| `contributes.commands` | No | Array of command declarations with unique `id` (`^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$`), required `title`, and optional `description`. |

### Declarative settings (`contributes.settings[]`)

Each setting declares `key`, `title`, optional `description`, optional `secret` (`boolean`), and `type`:

| `type` | Allowed fields | Constraints |
|---|---|---|
| `"string"` | `default` (`string`), `enum` (`string[]`) | `enum` must be non-empty with unique values; `default`, if set, must be in `enum`. |
| `"number"` | `default` (`number`), `min` (`number`), `max` (`number`), `enum` (`number[]`) | Finite numbers only; `min <= max`; `enum` values unique and within `[min, max]`; `default` within `[min, max]` and in `enum` if set. |
| `"integer"` | `default` (`integer`), `min` (`integer`), `max` (`integer`), `enum` (`integer[]`) | Same rules as `"number"`, restricted to integers. |
| `"boolean"` | `default` (`boolean`) | No `min`, `max`, or `enum`. |
