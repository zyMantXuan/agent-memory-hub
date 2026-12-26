# Agent memory for DeepSeek Harness

这个配置型 bundle 把本机的 `agent-memory` MCP server 注册到 DeepSeek Harness。

- 记忆数据库：`~/.agent-memory/memory.db`（单个 SQLite 文件）。
- 工具：`memory_search`、`memory_remember`、`memory_get`、`memory_update`、`memory_forget`、`memory_list`、`memory_stats`。
- 使用范围：`global` 放机器/用户级知识，`project:<name>` 放项目知识，`agent:<name>` 放仅某个 agent 需要的习惯。
- 写入者标记：本 bundle 以 `deepseek-harness` 记录来源，方便与 Claude 写入的记录区分。
- 同一台机器上其他 agent 只要连接同一个 MCP server、使用同一个数据库路径，就能读到同一份记忆。
- 本机同时已把同一个 server 接入 Claude Code 的用户级 MCP 配置和 Claude Desktop 的 `claude_desktop_config.json`；Claude 侧写入者标记为 `claude-code` / `claude-desktop`。
- 完整用法、CLI 示例和限制见上一级项目的 `README.md`。

实际 server 代码位于 `<REPO_DIR>/agent-memory`。移动项目目录后需要同步修改本 bundle 的 `cordis.patch.yml`。
