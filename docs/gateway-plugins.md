# Gateway Plugins

English | [简体中文](zh-CN/gateway-plugins.md)

Gateway plugins run as separate local processes that talk to `fleetherd` over stdio JSON-RPC. They are distinct from [Web UI plugins](webui-plugins.md) (`fleetherd-plugin.json`); a single directory may contain both manifests without interfering with each other.

## Configuration and trust

Gateway plugins are **off by default**. They live in the top-level `plugins:` list in `config.yaml` (separate from `platforms.<webui>.plugins`):

```yaml
plugins:
  # Bundled official plugin enabled by id (ships inside dist/gateway-plugins/<id>/linux-<arch>/)
  - id: iteration
    enabled: true
  # Local / third-party plugin enabled by directory path
  - path: /opt/fleetherd-plugins/demo
    enabled: true
```

- **Two ways to reference a plugin (`id` or `path`)**: each entry must set **either** `id` (a bundled official plugin shipped with `fleetherd`, resolved from `dist/gateway-plugins/<id>/linux-<amd64|arm64>/` for the current machine's architecture) **or** `path` (a local plugin directory). Setting both or neither fails config validation. Bundled plugins go through the exact same forbidden-directory, manifest, version, and duplicate-ID checks as `path` entries, and the manifest's `id` must match the configured `id`.
- **Enable**: add an entry with `id` or `path` and boolean `enabled: true` directly in `config.yaml`, then run `/reload` (or `fleetherd reload`). String values such as `"true"` or `${VAR}`, or misspelled keys such as `enable`, fail config validation.
- **Disable**: set `enabled: false`, omit `enabled` (defaults to `false`), or remove the entry, then reload. Disabled entries are skipped without reading the directory or claiming a plugin `id`.
- **Manage from ordinary chat (`fleetherd plugins`) without opening Web UI**: `/setting plugins` remains refused, and no web route or global MCP tool installs third-party plugins. From ordinary chat, agents can use the reverse command `fleetherd plugins list|enable|disable|settings|set|instructions` to enable, disable, or recover bundled or already-configured plugins, update plugin settings using the exact same `PluginSettingsStore` validation and persistence as the Web UI, and view/propose/apply/reject/rollback plugin behavioral instructions (`instructions.manage` capability, requiring explicit user confirmation from a non-duty/work session in a separate turn; when a manifest declares `contributes.defaultInstructions`, `get` shows that default before customization and `rollback` to version `0` restores it).
- **Bundled `super-agent` plugin**: ships disabled by default with zero processes spawned until enabled and zero new global MCP tools for ordinary sessions. When enabled, it ensures one pinned primary topic (`key: "main"`), supports independent `main` / `duty` / `work` agent roles (`duty` and `work` inherit `main` by default), delegates ordinary tasks using manual topic defaults (`routing.default` and default server working directory unless explicitly overridden) with automatic focus follow-up, shares one focus-follow toggle between chat actions (`watch.add`/`watch.remove`/`watch.toggle`) and the Web UI topic menu (`watch-toggle`), reads topic progress incrementally by message ID without tool logs unless `deepVerify` is requested, reports completion once before auto-unwatching, runs parallel background work sessions (up to `runtime.max_concurrent_work`, rejecting `private: true` agents) with interjection, pause/resume, takeover/handback, terminal stop, `pause-all`/`resume-all` (preserving per-topic paused and taken-over states), immediate runtime release on completion, immediate (`0`) or delayed archiving and click-to-reopen, bounded paginated history reading, session rotation that restores only unfinished items, and restart reconciliation of uncertain deliveries via `operations.get` plus target-topic history inspection; integrates with other plugins (such as `iteration`) and external event sources strictly through standard commands (`fleetherd plugin-call` / `plugin-actions`) and generic `source.ingest` into the unified duty queue with configurable intervention depth (`collaboration.default_depth`: `off` / `observe` / `assist` [default] / `manage`, plus per-source/per-target overrides that immediately invalidate queued out-of-scope actions on downgrade and surface timestamped fallback snapshots when an external source is offline), during `patrol_delta` duty batches (unless `iteration` depth is `off`) prompts the duty session to check active iterations via `iterations list` / `iterations view <id>` (or `plugins` `manage.view`), ignore normally progressing tasks, report only stuck or failed ones with cross-batch state-fingerprint deduplication backed by existing receipts (`duty.notify` `stateFingerprint`), and degrade cleanly when `iteration` is disabled; on return from offline (whether permission proxy is enabled or not), sends at most one programmatic handover summary per offline period in the gateway's current language—skipping empty offline periods, omitting internal codes, capping each section with an unlisted count, and linking back to each topic across three sections (what was done, problems, and items waiting for your decision)—while still revoking proxy eligibility immediately; and persists its own state in a private pure-Go SQLite store while leaving ordinary topics and other plugins intact and usable if disabled.
- **Super Agent primary topic & behavioral instructions**: user messages in the pinned primary topic are forwarded verbatim to the `main` agent as user-initiated turns (preserving attachments, busy queueing/merging, offline replay on reconnect, and gateway pause/takeover rules). Active (confirmed) behavioral instructions—falling back to the short built-in default when none are customized—are delivered once at the start of each primary, duty, and background work session and once again when the active version changes; unconfirmed proposals are never delivered.
- **Forbidden directories**: enabled plugins placed inside any Web UI instance's `files.roots`, any local agent's `cwd`, or `~/.fleetherd/agents/<id>` (including via symlinks) are rejected. A bad or incompatible entry is rejected with a reason and does not block other plugins or gateway startup.
- **Duplicate IDs**: if two enabled entries declare the same `id`, the earlier entry wins and the later one is rejected.
- **What trust means**: enabling a gateway plugin trusts it to execute code as the OS account running `fleetherd`. A separate process only isolates crashes and does not stop the plugin from reading or writing that account's files or using the network. Its views (`ui.views`) run in the Web UI page with the signed-in session, as Web UI plugins do. `fleetherd doctor` lists every registered entry, its status, and this trust warning.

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
  "description": {
    "default": "Watches topics and sends scheduled reminders",
    "zh-CN": "盯住话题并按时发提醒"
  },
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
        "group": "Polling & Alerts",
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
    "settingGroups": [
      { "name": "Polling & Alerts", "collapsed": true }
    ],
    "commands": [
      {
        "id": "brief.now",
        "title": "Generate brief now",
        "description": "Summarize recent activity immediately."
      }
    ]
  },
  "services": {
    "provides": [
      {
        "id": "notes.store",
        "version": "1.2.0",
        "title": "Notes Store",
        "actions": [
          { "id": "get", "title": "Read Note", "effect": false },
          { "id": "put", "title": "Save Note", "effect": true }
        ],
        "events": [
          { "id": "changed", "title": "Note Changed" }
        ]
      }
    ],
    "uses": [
      {
        "id": "search.index",
        "version": "^1.0.0",
        "optional": true,
        "actions": ["query"],
        "events": ["reindexed"]
      }
    ]
  }
}
```

## Field reference

| Field | Required | Description |
|---|---|---|
| `id` | Yes | Unique plugin identifier matching `^[a-z][a-z0-9-]{1,40}$`. Cannot collide with reserved built-in IDs (`topics`, `topic`, `history`, `schedules`, `reviews`, `skills`, `notifications`, `settings`, `changes`, `files`, `terminal`, `reader`, `status`, `palette`) or another loaded plugin in the same batch. |
| `name` | Yes | Non-empty display name (`LocalizedText`: plain string or `{ "default": "...", "<locale>": "..." }`). |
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
| `contributes.settingGroups` | No | Optional array of group presentation metadata (`{ name, collapsed? }`). `name` must be unique and match a group used by `contributes.settings` (or `"基础设置"` when a setting omits `group`). Groups with `collapsed: true` start collapsed in the Web UI; undeclared groups start expanded. |
| `contributes.commands` | No | Array of command declarations with unique `id` (`^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)*$`), required `title` (`LocalizedText`), and optional `description` (`LocalizedText`). |
| `contributes.topicSection` | No | Says that the plugin lists its managed topics on a page of its own, so the topic list leaves out the stopped ones. Currently accepts `"iterate"`, which puts the others in the **Iterations** section. |
| `services.provides` | No | Array of services this plugin exposes, with unique `id` (lowercase dot-separated segments, no uppercase or spaces), full SemVer `version`, non-empty `title` (`LocalizedText`), optional `actions` (unique `id`, `title` as `LocalizedText`, boolean `effect`), and optional `events` (unique `id`, `title` as `LocalizedText`). |
| `services.uses` | No | Array of services this plugin may discover and use, with unique `id`, SemVer range `version` (same comparator syntax as `engines.fleetherd`), optional `optional` boolean, and optional unique `actions` / `events` ID lists. Enabling a plugin in `config.yaml` grants access only to what it declares in `services.uses`. |

### Localized manifest text (`LocalizedText`)

All human-facing manifest strings (`name`, optional top-level `description` up to 120 characters, `contributes.entries[].title`, `contributes.views[].title`, `contributes.settings[]` `title` / `description` / `group` / `itemTitle` / `fields[].title` / `fields[].description`, `contributes.commands[]` `title` / `description`, and `services.provides[]` `title` / `actions[].title` / `events[].title`) accept either:

- A plain string (fully compatible with existing manifests), or
- A JSON object mapping locale tags to non-blank strings with a required `"default"` key, e.g. `{ "default": "Iterations", "zh-CN": "迭代" }`. Every other key must be a valid BCP-47 locale tag matching `^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$`, and every value must satisfy the field's length constraints.

The Web UI resolves localized text against the active interface language (exact match, then parent subtag fallback such as `zh-Hans-CN` → `zh-Hans` → `zh`, then `"default"`) and updates immediately when the user switches language without reloading the page. Agent-facing instructions (`contributes.sessionActions`, `contributes.tools`) remain plain strings.

### Inter-plugin services (`services`)

- **Discovery scope**: A plugin can only discover services listed in its own `services.uses`. Undeclared services are completely hidden from both `services.list` and `gateway.services` events.
- **Conflicts and precedence**: If two enabled plugins provide the same service `id`, the earlier entry in `config.yaml` wins; the later entry is not registered as a provider and emits a conflict diagnostic in `fleetherd doctor` and the Web UI plugin detail view.
- **Startup independence and reload**: A missing required service does not block a plugin from starting; mutually dependent plugins both start normally regardless of order. Changes to `services` on disk take effect only after `/reload`.

### Declarative settings (`contributes.settings[]`)

Each setting declares `key`, `title`, optional `description`, optional `group` (1–40 characters display label; omitted settings fall under the default group `基础设置`, ordered by manifest order within each group), optional `secret` (`boolean`), and `type`:

To make a group start collapsed in the Web UI, declare an entry in `contributes.settingGroups` with a unique `name` (matching the default text of a group declared by `contributes.settings`, or `"基础设置"` for settings without `group`) and `"collapsed": true` (see the full manifest example above). Undeclared groups remain expanded by default. Collapsed groups show a compact status summary (enabled count for all-boolean groups, the shared `emptyLabel` when every item in the group is empty and shares the same resolved `emptyLabel`, or default/modified count otherwise) and auto-expand if validation or save fails for an item inside.

| `type` | Allowed fields | Constraints |
|---|---|---|
| `"string"` | `default` (`string`), `enum` (`string[]`), `enumLabels` (`Record<string, LocalizedText>`), `kind` (`"agent" \| "model" \| "agents"`), `agentSetting` (`string \| string[]`), `emptyLabel` (`LocalizedText`) | `enum` must be non-empty with unique values; `default`, if set, must be in `enum`. `enumLabels` requires `enum` and every key must exist in `enum` (omitted values display as-is). `kind` cannot be combined with `secret: true` or `enum`: `"agent"` picks one configured agent ID, `"agents"` picks multiple agent IDs stored as a comma-separated string, and `"model"` picks or enters a model ID. `agentSetting` requires `kind: "model"` and references one or more declared `type: "string"`, `kind: "agent"` setting keys (checked in order) so model candidates follow the linked agent; manual entry remains available when candidates cannot be fetched. `emptyLabel` cannot be used on `secret: true` settings and overrides the empty-state display text (e.g., `"Follow Main Agent"`). |
| `"number"` | `default` (`number`), `min` (`number`), `max` (`number`), `enum` (`number[]`), `enumLabels` (`Record<string, LocalizedText>`) | Finite numbers only; `min <= max`; `enum` values unique and within `[min, max]`; `default` within `[min, max]` and in `enum` if set; `enumLabels` requires `enum` and keys must match stringified `enum` values. |
| `"integer"` | `default` (`integer`), `min` (`integer`), `max` (`integer`), `enum` (`integer[]`), `enumLabels` (`Record<string, LocalizedText>`) | Same rules as `"number"`, restricted to integers. |
| `"boolean"` | `default` (`boolean`) | No `min`, `max`, or `enum`. |
| `"list"` | `itemTitle` (`string`), `keyField` (`string`), `fields` (field declaration array) | Top-level `secret: true` is forbidden; max 50 items per list; nested lists are forbidden. Each field declares `key`, `title`, optional `description` / `required` / `secret` / `default`, and `type` in `"string"` / `"number"` / `"integer"` / `"boolean"` / `"host"` (scalar fields reuse the `min` / `max` / `enum` rules above). `keyField` must reference a non-secret required `"string"` field in `fields` and values must be unique within the list. `"host"` references a host ID from `hosts:` in `config.yaml` (empty means the gateway's local host) and cannot be `secret: true`. |

## Runtime settings storage, secrets, and live updates

- **Where settings live**: Runtime parameter values are stored separately from `config.yaml` in `<configDir>/plugin-settings.json` (mode `0600`). `config.yaml` only controls which plugins are registered and enabled (`path`, `enabled`). Each plugin entry tracks a monotonically increasing `revision` (starting at `0`) and only modified values; unmodified settings use manifest defaults and are not written to disk. If `plugin-settings.json` is damaged, the gateway moves it aside as `plugin-settings.json.damaged-<timestamp>` (`0600`), logs the error, and starts normally with defaults.
- **Validation and upgrades**: Updates check `revision` first (rejecting stale writes with the current `revision`) and validate every key against the plugin's declared `contributes.settings[]` (list errors report exact paths such as `connections[2].url`, enforcing unique `keyField`, max 50 items, and valid `"host"` IDs; any error or undeclared key such as `path`, `enabled`, `entry`, or capability names rejects the entire update without modifying the file). If a manifest upgrade makes a previously saved value or list field invalid, or if a referenced host is later removed from `config.yaml`, the gateway preserves the stored value on disk and flags the affected setting or item in the settings view.
- **Secrets**: Settings marked `"secret": true` (including secret fields inside `"list"` items) never accept plaintext. They must be stored as an environment variable reference `{ "$env": "UPPER_SNAKE_NAME" }` (matching `^[A-Z_][A-Z0-9_]*$`). Values are resolved from `<configDir>/.env` or the gateway environment, immediately added to the gateway secret redactor, and never exposed in views, errors, or logs. If a referenced variable is unset, the view flags the specific setting or list item/field as unset and omits that field from the config sent to the plugin.
- **When changes take effect**: Resolved settings are passed in `protocol.initialize` (`params.config`) at plugin start. Saving a change while the plugin is running sends a `settings.changed` (`{ revision, values }`) request without restarting the plugin:
  - Plugin replies `{}`: saved and applied immediately (same PID).
  - Plugin replies `-32602` (`INVALID_PARAMS`): previous values are restored to disk with `revision` incremented again, and the plugin's redacted, truncated reason is returned.
  - Plugin replies `-32601` (`METHOD_NOT_FOUND`): saved on disk; takes effect on next plugin start.
  - Plugin is not running, disconnects, or times out: saved on disk (timeout is reported as saved, not confirmed as applied; restart if needed).
- **Interaction with `/reload`**: `/reload` reloads `config.yaml` and `.env` without resetting `plugin-settings.json`. If a `.env` reload changes a secret variable referenced by a running plugin, the gateway pushes `settings.changed` with the updated resolved values without restarting the plugin.
- **Manifest compatibility order**: Validation checks `apiVersion` first, then `engines.fleetherd` (reporting both the required range and the current gateway version), and only then runs strict field validation. If `engines` is omitted and an unrecognized field is encountered, the error notes that the plugin may require a newer version of `fleetherd`.

## Collaborative plugin examples

## Session actions and MCP tools

Plugins can expose actions directly to gateway-driven agent sessions (both local and remote hosts) without any human confirmation card:

- **CLI entry point (`fleetherd plugin-call`)**: Declare `capabilities.required: ["sessions.actions"]` and `contributes.sessionActions: [{ id, title, params? }]`, where `params` says what JSON object the action takes. `fleetherd plugin-actions [plugin]` lists, for the session that runs it, the actions it may call with their title and `params`, so an agent can call one without reading the manifest. Agents invoke `fleetherd plugin-call <plugin> <action> [<json> | -]` using their session turn token; the gateway attaches verified session identity (`conversation`, `platform`, `agent`, plus optional `topic`, `host`, `cwd`) on the `sessions.call` RPC and never merges caller params into `context`. Trusted external MCP callers (`trusted: true`) on a `hosted` topic (`agents:`) can reach the same actions through the `plugins` tool (`tools` / `actions` / `call`); untrusted callers, coordination topics, and non-hosted topics are rejected.
- **Standalone plugin CLI commands (`contributes.cli`)**: Plugins declaring `sessions.actions` may also declare `contributes.cli: { name, description?, subcommands: [{ name, action, description?, args?, options? }] }`, mapping each subcommand to a declared `sessionActions` ID with typed positional args (`string`, `number`, `integer`, `boolean`, `json`) and options (`string`, `number`, `integer`, `boolean`, `string[]`, `number[]`, `integer[]`, `json`). The gateway generates the executable shim (`<configDir>/plugin-bin/<name>` locally, `~/.fleetherd/remote/run/<ns>/bin/<name>` per gateway on remote hosts, plus a `BASH_ENV` hook for login shells such as Codex) and `--help` automatically, routes calls through the exact same `sessions.call` path and exit codes as `plugin-call`, and accepts `--json <json|->` for complex/stdin payloads. For actions mapped to a CLI subcommand, `plugin-actions` derives `params` from `contributes.cli` automatically when `sessionActions[].params` is omitted. Commands colliding with existing executables on `PATH`, gateway commands (`fleetherd`, `fh`, `talkcode`), or an earlier plugin's command are skipped with an explanation in logs and the Plugins page.
- **Optional MCP tool exposure (`contributes.tools`)**: Plugins may additionally declare `contributes.tools[]` entries (`{ name, description, action, inputSchema }`), where `action` references a declared `sessionActions` ID and `inputSchema` follows a strict JSON Schema subset (`type: "object"` with `string`/`number`/`integer`/`boolean` properties, optional `enum`, `required`, and `additionalProperties`; `array`, nested `object`, `null`, `$ref`, `oneOf`/`anyOf`/`allOf`, and `patternProperties` are rejected at load time).
- **Naming and collision precedence**: Enabled, running plugins appear in `fleetherd mcp`'s `tools/list` as `<plugin>_<tool>` (replacing `-` with `_` in `<plugin>`). Built-in native tools (`send_file`, `schedule`, `skills`) always win; among plugins, earlier entries in `config.yaml` win and later colliding tools are omitted with a notice in the plugin detail view.
- **Context overhead and deferred loading**: Plugin tools intentionally omit `_meta["anthropic/alwaysLoad"]` (reserved for the 3 native tools) so harnesses like Claude Code and Codex can defer them. Measured on `fleetherd mcp` `tools/list`: adding 1 typical 2-parameter plugin tool adds **267 bytes** (~70 tokens) to the JSON tool list; when no plugin exposes tools, `tools/list` output is byte-for-byte identical to before.
- **Safety and availability**: `tools/call` validates arguments against `inputSchema`, routes through `sessions.call`, caps returned text at **64 KiB** (UTF-8) with an explicit truncation notice, and turns invalid arguments, plugin rejections, timeouts, or mid-session plugin stops into `isError: true` tool results without breaking the session. Note: `connect` agents do not use `fleetherd mcp` and continue to use CLI commands (`fleetherd plugin-call`) where available.

Two standalone cross-language examples demonstrate inter-plugin discovery, read/write service calls, event subscriptions, KV persistence, and live settings updates without confirmation prompts:

- `examples/gateway-collab-go` (`collab-go`, provides `collab.go`, uses `collab.typescript`)
- `examples/gateway-collab-typescript` (`collab-typescript`, provides `collab.typescript`, uses `collab.go`)

Each exposes a read-only `list` action, a side-effecting `append` action (stored in its own KV namespace), an `entry.added` event with snapshots, and a `peer.access` setting (`"read"` or `"write"`, default `"write"`) that immediately controls whether peer writes are accepted.

### Build

Run from the repository root:

```bash
# Go collaborative plugin (CGO disabled, standalone binary)
(cd examples/gateway-collab-go && CGO_ENABLED=0 go build -o bin/collab-go .)

# TypeScript SDK (must be built before installing the TypeScript example)
(cd sdk/typescript && npm install && npm run build)

# TypeScript collaborative plugin (self-contained node_modules via install-links)
(cd examples/gateway-collab-typescript && npm install && npm run build)
```

### Run

Copy the built directories outside the repository (and outside any agent `cwd` or Web UI `files.roots`), then enable both in `config.yaml` and reload:

```yaml
plugins:
  - path: /opt/fleetherd-plugins/gateway-collab-go
    enabled: true
  - path: /opt/fleetherd-plugins/gateway-collab-typescript
    enabled: true
```

## Plugin Views (`ui.views`)

Plugins can declare web views in `manifest.json` under `contributes.views` alongside the `ui.views` capability. Each view entry declares `{ "id", "title", "place" }`, where `place` is:

- `"page"`: opened in an editor tab of the Web UI (from an entry, a card, another view, or the plugin management page);
- `"side"`: shown in the right side bar, behind a button on the right activity bar. Only an `activity` entry can show it (`ui.entries`): an `activity` entry whose `view` is a side view gets its button on the right edge instead of the left, and on a phone the view is in the right drawer like the built-in ones;
- `"topic"`: attached to a topic (opened from a topic tool, topic menu or message menu entry, beside that topic).

An optional positive integer `"ui"` (currently `1`) states the version of the page's component runtime the view needs; a gateway that supports less refuses to open the view and says to upgrade.

```json
{
  "apiVersion": 1,
  "id": "demo-views",
  "name": "Demo Views",
  "version": "1.0.0",
  "entry": {
    "runtime": "node",
    "path": "index.mjs"
  },
  "capabilities": {
    "required": ["ui.views", "ui.entries"],
    "optional": []
  },
  "contributes": {
    "views": [
      { "id": "dashboard", "title": "Dashboard", "place": "page", "ui": 1 },
      { "id": "dashboard-list", "title": "Dashboard", "place": "side", "ui": 1 }
    ],
    "entries": [
      { "id": "nav", "where": "activity", "title": "Dashboard", "icon": "plug", "show": "always", "view": "dashboard-list" }
    ]
  }
}
```

**Views run on the page.** There is no iframe: a view's code is an ES module the Web UI imports and mounts into an element of its own, with the page's components, styles, icons and language. Like a Web UI plugin it runs as the signed-in page; enabling a plugin trusts it, which only `config.yaml` can do.

When a view is first opened, the gateway fetches the view's `index.html` (markup put into the view's element before it is mounted), `index.js` and `index.css` from the plugin via `views.asset` (chunked at up to 256 KiB per reply, 5 MiB per file), and answers `views/open` with the markup and the addresses of the script and stylesheet: `api/gateway-plugins/views/assets/<plugin>/<hash>/index.js`, where `<hash>` hashes the script and stylesheet. Files the script imports (`import('./chunk-<hash>.js')`) are served from the same directory and fetched from the plugin by name (`views.asset` part `file`) the first time the browser asks. Every file is served behind the sign-in, compressed (gzip, or brotli once ready) and `Cache-Control: private, max-age=31536000, immutable`, so a second open, and a reload, download no code. Views with identical code (one bundle for a page view and a side view) share one address and one module instance.

A view's stylesheet applies to the whole page. Rules whose selector names the document (`html`, `body`, `:root`) or every element (`*`, a bare tag) are confined by the gateway to the plugin's views (`[data-gwp-view-plugin="<id>"]`); give everything else a class prefix of your own. The page mounts each view once and keeps it: hidden, switched away from, or closed (the last six closed page views), it comes back as it was left, scroll positions included.

Both the Go SDK (`Plugin.ServeViewsFS` / `Plugin.ServeViewsDir`, `ReadViewAsset`) and the TypeScript SDK (`serveViewsDir`) serve `<view>/index.{html,js,css}` and the chunks beside them, with UTF-8-safe chunking; `ViewAssetOptions.Dirs` / `dirs` maps several views to one bundle directory.

### Frontend SDK (`sdk/webview/`)

`sdk/webview/` is a zero-runtime-dependency TypeScript SDK for a view's code:

- `export default defineView<Methods, Events>((client, root) => { ... })`: the module's default export. The page calls it once per open view with that view's `client` and the element to draw in (`root`, holding `index.html`'s markup); return a function to run when the view goes away. Find your elements inside `root`, never by document-wide id: the same view can be open more than once.
- `client.call(method, params?, { signal?, timeoutMs? })`: typed RPC over `views.call`; rejects with `WebviewBridgeError` (`closed` once the view is gone, `aborted`, `timeout`, or the plugin's error code, `status`, `rpcCode`, `data`).
- `client.on(event, handler)`: typed subscription to `ui.emit` pushes; `client.onMissedEvents` fires after the page's event stream reconnected, so catch up then.
- `client.context` (`plugin`, `view`, `instance`, `topic?`, `params?`, `locale`), `client.theme`, `client.locale`, `client.visible`, and `onThemeChange`, `onLocaleChange`, `onVisibilityChange`, `onClose`.
- `client.openView(view, { params?, key?, title?, mode? })`: open one of the plugin's page views in the editor area, or bring forward the one already open under the same `key` (by default, the same params) and hand it the new params, which it sees in `client.onParamsChange` and `client.context.params`. Optional `mode` selects `'tab'` (opens as a new tab in the active editor group without splitting or maximizing, leaving sidebars and existing splits untouched), `'fullscreen'` (opens in the active editor group without creating a new split and maximizes the group, restoring the layout on exit or close), `'right'` (beside the topic on wide desktops), or `'new-tab'` (standalone browser tab). A side view is shown in its side bar instead. From a side view on a phone, going back from the page shows the side view again, where it was.
- `client.setTitle(title)`, `client.openTopic(topicId)`, `client.openSettings()`, `client.close()`, `client.openStream(purpose, opts)`, `client.downloadFile(purpose, opts)`.
- `requireUI()` / `getUI()`: the page's component runtime (below).
- **Storage**: the view runs on the page's origin; prefer the plugin backend (`client.call` and `storage.*`) for anything that must outlive the browser.
- **Bundling**: `fleetherd-webview-sdk/build` (`sdk/webview/build.mjs`) builds `<outDir>/index.js` (an ES module, code-split: `import()` chunks become `chunk-<hash>.js` beside it), `index.css` and `index.html`.

### The Page's WebUI Components (`requireUI()`)

Views use the Web UI's own components instead of bundling a toolkit: `requireUI()` (or `getUI()`) from `fleetherd-webview-sdk` returns the page's component runtime (`window.__FLEETHERD_UI__`), and the page's stylesheet already styles them. `sdk/webview/` contains only types and this accessor. Menus and dialogs stack with the page's own; `ui.getLocale()` is the page's language, which the page owns (`ui.setLocale` changes nothing).

- **Available components (`ui: 1`)**:
  - **Actions & buttons**: `createActionBar`, `renderActionBar`, `.fh-btn` (`--primary`, `--secondary`, `--ghost`, `--danger`)
  - **Overlays & menus**: `openDialog`, `openConfirmDialog`, `openBottomSheet`, `createMenu`, `openQuickPick`
  - **Feedback & status**: `createNotice`, `renderNotice`, `createEmptyState`, `renderEmptyState`, `showToast`, `mountBadge`/`renderBadge`, `mountTag`/`renderTag`, `mountStatusDot`/`renderStatusDot`
  - **Forms & dropdowns**: `renderFieldRow`, `renderTextInput`, `renderSelect`, `renderSwitch`, `renderRadioGroup`, `renderSegmentedField`, `renderGroupedList`, custom elements `<fh-dropdown>` and `<fh-combobox>`
  - **Navigation, data & layout**: `createTabs`/`renderTabs`, `createSegmented`/`renderSegmented`, `createFilterBar` (in-memory state by default), `createList` (`framed: true` for bordered, spaced rows matching the topic list), `createTree`, `createSplitter`, `.fh-card` (`.fh-card-head`, `.fh-card-body`, `.fh-card-foot`)
  - **Icons & templates**: `ui.icon(name)` (inline SVG from the gateway's own icon set; `ui.iconNames` lists available names), `ui.html`, `ui.nothing`, `ui.render`
- **Not included**: Host-specific pickers (`agentpicker`, `workdirpicker`) are intentionally excluded because they are coupled to gateway-internal agent lists and filesystem browsing APIs; plugins that need those values should accept them via view `params` or backend RPC.

### Embedded Go + TypeScript Example (`examples/gateway-webview/`)

`examples/gateway-webview/` packages a TypeScript view (`web/`) into a single Go binary via `//go:embed web/dist`:

```bash
# 1. Build sdk/webview (if building inside this repository)
(cd sdk/webview && npm ci && npm run build)

# 2. Build the frontend bundle into web/dist/board/
(cd examples/gateway-webview/web && npm ci && npm run build)

# 3. Compile the single-binary Go plugin
(cd examples/gateway-webview && CGO_ENABLED=0 go build -o bin/webview-demo-go .)
```

To copy `examples/gateway-webview/` outside this repository, point `replace github.com/noir017/fleetherd/sdk/go` in `go.mod` and `"fleetherd-webview-sdk"` in `web/package.json` to your local `fleetherd/sdk/go` and `fleetherd/sdk/webview` directories, run steps 2 and 3, then add the directory under `gatewayPlugins.plugins` in `config.yaml` and open **Live Task Board** from the Plugins page.

## Topic Cards (`ui.cards`)

Plugins granted `ui.cards` post declarative cards with `cards.post` and change them with `cards.update` / `cards.close`. Payloads: [`ui-cards.json`](../protocol/gateway-plugins/v1/payloads/ui-cards.json).

- **Where**: topics the plugin manages, and any other topic where an agent has called one of its [session actions](#session-actions-and-mcp-tools). That second kind lasts until the conversation ends or the gateway restarts; cards already posted can still be updated after that. Anything else is refused with `-32008` (`not_topic_owner`).
- **Same card again**: posting with the `cardKey` of a card still open in that topic updates it.
- **Icon**: `icon` is one of `bell`, `bolt`, `browser`, `check`, `clock`, `done`, `failed`, `folder`, `git`, `note`, `pause`, `play`, `search`, `star`, `tag`; any other name is refused.
- **Languages**: `title`, `statusText` and an action's `label` may each be a [localized text](#localized-text) instead of a plain string. The Web UI shows the reader's language and follows a switch; other platforms, events and results get `default`.
- **Buttons**: a click is delivered as `card.action` on the `gateway.cards` event source, and the topic shows as waiting for the person while such a button is up.
- **Buttons that open a view**: give the action `openView: { view, params?, key? }`, naming one of the plugin's `contributes.views` (`params` up to 4 KiB). The Web UI opens it beside the topic (full page on a phone). A view already open under the same `key` comes forward with the new `params`. No event is sent, `closeOnAction` does not apply, and the topic does not show as waiting. Other platforms show a line saying to open the topic in the web UI.

## Declarative WebUI Entries (`ui.entries`)

Plugins granted the `ui.entries` capability can register declarative WebUI entry points in `manifest.json` under `contributes.entries` without shipping custom frontend code:

```json
{
  "id": "demo-entries",
  "name": "Demo Entries Plugin",
  "version": "1.0.0",
  "apiVersion": 1,
  "entry": { "runtime": "node", "path": "index.mjs" },
  "capabilities": {
    "required": ["ui.views", "ui.entries"],
    "optional": []
  },
  "contributes": {
    "views": [
      { "id": "dashboard", "title": "Dashboard", "place": "page" },
      { "id": "browser-pane", "title": "Browser", "place": "topic" }
    ],
    "entries": [
      { "id": "board", "where": "activity", "title": "Board", "icon": "browser", "show": "always", "view": "dashboard" },
      { "id": "browser-open", "where": "topic-tool", "title": "Browser", "icon": "browser", "show": "set", "view": "browser-pane" },
      { "id": "topic-sync", "where": "topic-menu", "title": "Sync Topic", "icon": "refresh", "show": "always", "action": "sync" },
      { "id": "msg-inspect", "where": "message-menu", "title": "Inspect", "icon": "search", "show": "always", "action": "inspect" }
    ]
  }
}
```

- **Four entry locations (`where`)**:
  - `activity`: left activity bar (placed after built-in items, order `>= 100`); an entry whose `view` is a `side` view is on the right activity bar and reveals that view in the right side bar.
  - `topic-tool`: topic toolbar (tab strip actions on desktop; topic header on mobile, overflowing into the `...` menu on narrow screens).
  - `topic-menu`: topic row context menu.
  - `message-menu`: message context menu.
- **Icons, titles, and visibility**:
  - `icon` must be a plain built-in icon name (no raw SVG, URL, or HTML); unknown names fall back to `plug` and show a warning on the plugin detail page.
  - `title` is rendered as truncated plain text (never HTML).
  - `show: "always"` makes the entry visible while the plugin is running; `show: "set"` keeps it hidden until enabled via `ui.set-entries` (global or per-conversation scope) with optional numeric or `"dot"` badges.
  - Each entry declares either `view` (matching a declared `contributes.views` ID) or `action` (invoking `ui.action` on the plugin), never both.
- **Lifecycle**: Dynamic state clears automatically when a plugin stops, crashes, is disabled, or a conversation ends. Clicking a stale menu item shows a clear notice. When no enabled plugin declares `entries`, the WebUI skips fetching `/api/gateway-plugins/entries`.

## Managed-Topic Toolbar Controls

Topics created and managed by a gateway plugin expose human control buttons directly in the topic toolbar (tab strip on desktop; topic header and overflow menu on mobile):

- **Per-topic controls**: **Pause**, **Resume**, **Take over**, **Hand back**, and **Terminate**.
- **Plugin-wide controls (primary topic only)**: **Pause all** / **Resume all**.
- **State-aware visibility**: Only actions valid for the topic's current control state (`active`, `paused`, `taken_over`, `terminated`) and plugin-wide `pausedAll` flag are shown (`terminated` shows no control buttons).
- **Confirmation & availability**: **Terminate** asks for confirmation once before calling `POST /api/topics/managed-control`; all other actions take effect immediately. Controls remain available even when the owning plugin is stopped or disabled. Ordinary topics are unaffected.

## Sidebar Grouping for Scoped Work Sessions

Managed topics opened or ensured (`topics.open` / `topics.ensure`) by the same gateway plugin with a shared `scopeId` (for example, all sessions belonging to one iteration in the Iteration plugin) are grouped under a single collapsible top-level entry in the WebUI topic list, matching the sub-agent fold UX:

- **Group entry selection**: When the scope has a persistent primary topic (`role: "primary"`, such as an iteration's main chat), it anchors the group above temporary management sessions (`role: "work"`, `purpose: "manager"`) and worker/review sessions; if no primary topic exists (such as legacy manager topics), `purpose: "manager"` anchors the group, and without either, the earliest-created session acts as the stable group entry.
- **Finished work sessions (`topics.set-visibility`)**: A plugin may collapse completed work sessions via `topics.set-visibility` with `visibility: "collapsed"` and an optional `finished: { badge, title, finishedAt }` summary (persisted across restarts). In the WebUI sidebar, collapsed sessions with `finished` fold under a collapsible **Finished ({count})** row beneath their group anchor (paginated in pages of 20) showing the role badge, title, and relative completion time; clicking a row opens the original session without pulling it back into the active list, while sending a new message via `topics.send` or explicitly restoring visibility moves it back into the active list.
- **Display-only hierarchy**: Grouping is derived purely for display from persisted managed-topic metadata (`pluginId`, `scopeId`, `purpose`, `createdAt`), so it covers both existing and newly opened sessions across restarts without mutating real delegation (`Topic.parent`), delegation depth limits, or child-ended notifications, and without spawning any extra agent. Real sub-agents delegated from any session remain nested beneath the session that spawned them.
- **A page of the plugin's own (`contributes.topicSection`)**: A plugin may declare `contributes.topicSection` (for example `"iterate"` in the Iteration plugin) in its manifest to say that its own page lists its managed topics. The topic list then shows a group in the counted **Iterations** section while it runs or is idle, and leaves it out once it is stopped, until it runs again; searching still finds it, and while the plugin is off its stopped topics stay in the list. Groups still surface for user attention, failures, or unread completion on the group's main entry (`role: "primary"`, a non-collapsed `purpose: "manager"` entry, or a completed managerless group's anchor while any collapsed work session is still unread) until opened or cleared with **Mark all read**.
- **Sidebar status label & hover tooltip (`topics.set-status`)**: A plugin may set a short plain-text status label (`text`, up to 160 characters, supporting localized strings; a long one is cut off at the edge of the row) and optional hover tooltip (`tooltip`, up to 500 characters, supporting localized strings), plus `tone: "warn"` when it waits for the person, on an owned topic, or clear them (`text: null` or omitted). The status persists across gateway restarts and is hidden whenever the owning plugin is stopped or disabled. For example, the Iteration plugin says on each iteration's top-level topic row how many tasks are done out of all, and the most pressing thing about it: what waits for you, what is stuck and why, the task under way, or when it goes on. The main row of a plugin's own section shows this status in place of the agent, machine and directory, which move to the tooltip.

### Super Agent Offline Permission Proxy & Handover

- **Off by default**: `proxy.enabled` defaults to `false`. When disabled, all ACP tool permission requests wait for direct human approval (card click or chat reply) with no proxy routing.
- **Merged real-human presence**: The gateway merges real human input across WebUI devices (`POST /api/activity` for pointer/keyboard/touch/scroll/topic switches) and IM platforms (excluding bot/agent/plugin traffic, SSE heartbeats, and `visibilitychange`). After a gateway restart, unknown presence fails closed to human approval.
- **Scopes & single-use guardrails**: `proxy.scope` supports `work_sessions` (default, Super Agent's own work sessions only), `agents` (`proxy.allowed_agents`), and `all_except` (`proxy.excluded_agents`). Focus follow-up watches never expand proxy scope; private agents, self-approval, permanent (`always`) options, and human-controlled (`taken_over`/`paused`/`terminated`) topics are always denied.
- **Chat-only approval & handover**: Online users can list pending requests (`permission.list`) and submit single-use decisions (`permission.decide` with `mode: "chat_user"`). `chat_user` is accepted only during a gateway-verified human-prompted turn (`askedByPerson`) on a non-background topic — scheduled runs, plugin/agent-triggered turns, idle topics, and duty/work sessions fail closed (`not_human_turn` / `proxy_forbidden`). When idle time reaches `runtime.offline_threshold_minutes` (default `30`), eligible requests automatically queue for the next duty batch without extending the original 1 h deadline. Returning on any device/IM immediately revokes unused proxy eligibility and emits one handover report for that offline period.
- **Rollback**: Set `proxy.enabled` to `false` or disable `super-agent` (`fh plugins disable super-agent`); pending proxy queue items are revoked immediately and ordinary agent permissions plus `delegation.confirm` remain unaffected.
