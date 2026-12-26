# Agent memory auto-recall for DeepSeek Harness

这是一个 Host 插件 bundle：在每次用户消息进入 DeepSeek Harness 的模型步骤前，自动调用共享记忆库的检索，并把相关记忆作为 runtime context 注入当前会话。

## 行为

- 每个用户消息触发一次检索（按消息缓存，同一 turn 的后续步骤不重复检索）。
- 检索 `global` scope；`project:<name>` 记忆仍由 `agent_memory` MCP 工具按需读取。
- 注入文本只包含命中的记忆标题、id、scope 和摘要，并提醒模型在结束任务前用 `memory_remember` 保存新知识。
- 检索失败、Node 进程失败或超时都不会阻止用户消息进入模型。
- 记忆内容由 `../bin/memory-recall-hook.js` 读取；数据库路径来自 `cordis.patch.yml` 的 `dbPath`。

## 依赖

- 系统 Node.js 24（当前配置为 `C:/Program Files/nodejs/node.exe`）
- 本项目（`agent-memory`）及其共享数据库
- 该 bundle 与 `@local/agent-memory-mcp` 是两个独立的 bundle；前者负责自动注入，后者负责让 agent 调用 MCP 记忆工具。

移动项目目录时，需要同步更新 `cordis.patch.yml` 中的 `nodePath` 和 `hookPath`。
