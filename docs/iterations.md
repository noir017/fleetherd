# Iterations

English | [简体中文](zh-CN/iterations.md)

The legacy built-in `iterate` Web UI, `fleetherd iterate` CLI commands, `schedule --iterate`, `/setting iterate.*`, and external MCP `iterate` tool have been removed.

Iterations are now provided by the bundled **Iteration plugin** (`id: iteration`):

- **Enable & configure**: see [Gateway plugins and the iteration plugin](configuration.md#gateway-plugins-and-the-iteration-plugin).
- **Web UI**: once enabled, the plugin adds its **Iterations** entry to the right activity bar and manages its own **Iterations** section in the topic list.
- **Agent CLI**: agents operate iterations via the standalone `iterations` command (`iterations --help`), or via `fleetherd plugin-actions` / `fleetherd plugin-call iteration ...` (and via the `plugins` tool for trusted external MCP callers).
