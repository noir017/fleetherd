# 迭代

[English](../iterations.md) | 简体中文

旧版内置迭代的后台模块、`iterate:` 配置段、网页入口、`fleetherd iterate` 命令、`schedule --iterate`、`/setting iterate.*` 以及外部 MCP `iterate` 工具均已下线移除。旧配置中的 `iterate:` 段会被忽略并在启动时打印一行提示，`<configDir>/iterate/` 下的旧文件保持原样不读写。

迭代功能现由随包**迭代插件**（`id: iteration`）提供：

- **启用与配置**：见[配置 → 网关插件与新版迭代插件](configuration.md#网关插件与新版迭代插件)。
- **网页端**：启用后，插件会在右侧活动栏注册**迭代**入口，并在话题列表中维护自己的**迭代**分组。
- **智能体命令**：智能体统一使用独立命令 `iterations`（`iterations --help`），或 `fleetherd plugin-actions` / `fleetherd plugin-call iteration ...`（受信任外部 MCP 调用方使用 `plugins` 工具）。
