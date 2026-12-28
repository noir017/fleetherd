# Gateway Plugins

English | [简体中文](zh-CN/gateway-plugins.md)

> **Not wired up yet.** Only the manifest format and validator exist at this stage; gateway plugins cannot be configured, enabled, or started yet.

Gateway plugins run as separate local processes that talk to `fleetherd` over stdio JSON-RPC. They are distinct from [Web UI plugins](webui-plugins.md) (`fleetherd-plugin.json`); a single directory may contain both manifests without interfering with each other.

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
