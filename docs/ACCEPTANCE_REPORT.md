# Shared Memory Hub v3 验收报告

日期：2026-12-26（Asia/Shanghai）
目标：本地 Codex + 多 Agent 的 Shared Memory Hub；ChatGPT Web 远程 MCP/OAuth/HTTPS 不在本期范围。
生产数据库：`~/.agent-memory/memory.db`，schema v3，owner 默认 `local-user`。

## 1. 自动化回归测试

命令：`node --test`（完整权限下运行，因为测试会启动子进程和临时数据库；全部测试使用临时目录，不污染生产库）。

结果：**20/20 通过**（原有 14 项 + 本轮新增 `test/embeddings.test.js` 6 项）。用例包括：

1. Antigravity PreInvocation hook injects shared memory on the first invocation
2. Antigravity hook returns an empty object when there is no prompt or match
3. CLI stores and retrieves a memory
4. DSH recall plugin injects relevant shared memory into the prompt context
5. embedding vector encoding, decoding and cosine similarity
6. OpenAI and Local providers report unavailable when unconfigured
7. provider registration, model switching, reindex and hard-delete cleanup
8. hybrid and semantic search respect private/restricted visibility and fall back safely to FTS5
9. mergeHybridResults blends lexical and semantic scores deterministically
10. concurrent optimistic lock conflict and SQLite backup/restore verification
11. Hub HTTP API authenticates, enforces scopes and serves the admin panel
12. authenticated MCP client gets the Hub tool surface and scoped permissions
13. Hub enforces optimistic locks, history, permissions and token revocation
14. Hub private memories stay hidden from other agent tokens and token permissions take effect
15. MCP stdio refuses unauthenticated startup
16. auto-recall finds global and matching project memories
17. memory-recall-hook writes standard additionalContext JSON
18. remember, dedupe, search, filters, update, and forget
19. two agents share one SQLite database
20. validation and expiry are enforced

其中验证：token 撤销即时生效、401/403/409 状态、错误码 `VERSION_CONFLICT`/`FORBIDDEN`、admin 不绕过 private/restricted、全局/私有/受限可见性和 allowedAgents（含 semantic/hybrid 路径）、无 token MCP 拒绝、Embedding provider 未配置/失败自动降级回 FTS5、模型原子切换与 `content_hash` 增量/强制 reindex、硬删除清理向量、SQLite backup + `PRAGMA integrity_check` + restore 副本验证。

## 2. 真实 Codex 桌面端验收

入口：OpenAI Codex 桌面 App（进程/包名 OpenAI.Codex，开始菜单显示 ChatGPT），在窗口左上方模式下拉中切换到 **Codex**（不是 ChatGPT 模式），新建 Codex 会话；模型 UI 显示 `6 Luna 中`，使用已认证的本地 `agent_memory` MCP（token 身份 `codex`）。在真实会话中发送测试指令后，Codex 执行了以下 MCP 工具并返回结果：

| 步骤 | 工具 | 观察到的真实 Codex 输出/结果 | 状态 |
|---|---|---|---|
| 读身份 | `get_agent_info` | `agent id: codex`；`permissions: read, search, create, update, archive`；`CODEX_MCP_OK` | 通过 |
| 新建 | `create_memory` | `memory id: 60d08d13-3b82-4350-be48-e64d91d03c08`；`version: 1`；`sourceAgent: codex`；`CODEX_WRITE_OK` | 通过 |
| 修改 | `update_memory`（expectedVersion=1） | `version: 2`；title 更新为「Codex 本地 Hub 读写验收通过（2026-12-26，已修改）」；`CODEX_EDIT_OK` | 通过 |
| 搜索 | `search_memory` | `count: 3`；第一条 id 为验收记忆；title 已修改；version 2；`CODEX_SEARCH_OK` | 通过 |
| 越权删除尝试 | `delete_memory` | Codex 客户端弹出工具审批，选择「拒绝」；Codex 回复：用户拒绝了 MCP 工具调用；没有执行到服务端，也没有删除 | 客户端拦截；不是服务端 FORBIDDEN 实测 |

生产库旁证（Hub API/审计）：

- `get_memory` 返回验收记忆：`sourceAgent=codex`、`ownerAgentId=codex`、`ownerId=local-user`、`visibility=global`、`version=2`、`importance=5`、`confirmed=false`。
- `get_memory_history` 两条历史：version 1 action=create actor=codex；version 2 action=update actor=codex。
- Dashboard 审计的 `actor=codex` 包含 `create`（id 18）和 `update`（id 20），状态 ok。
- 截图中曾观察到点击删除后内存仍为 active/version 2；随后 Hub `get_memory` 再次确认未改变。

说明：最初在 ChatGPT 模式发送同一只读 Prompt 时，模型回答“当前会话中没有发现可调用的 agent_memory MCP 工具 get_agent_info”，即 **ChatGPT 模式看不到本地 MCP**。切换到 Codex 模式后上述步骤才成功；这验证了必须区分 ChatGPT 与 Codex。`codex exec` CLI 尝试因网络请求超时和免费 ChatGPT 账号不支持默认 CLI 模型 `gpt-6.3-astra` 失败；真实桌面端 Codex 模式验收通过。

## 3. A–J 验收映射（Codex 本地目标）

原始方案的部分 A–J 条目以 ChatGPT 为对象；以下是本期 Codex 本地目标的等价映射，**不宣称 ChatGPT Web 已连接**。

| 项 | 内容 | 本期证据 | 状态 |
|---|---|---|---|
| A | Hub 服务部署 | 生产库 schema v3；`/api/health` 返回 `ok:true`；管理 HTTP 仅绑定 127.0.0.1:3847 | 通过 |
| B | MCP 工具可调用 | DSH 经认证 MCP 调用 `get_agent_info`/`health_check`/`get_memory`；真实 Codex 模式调用四类工具成功；14 项测试 | 通过 |
| C/D | OpenAI 客户端读取/搜索 | 真实 Codex 模式 `get_agent_info` 与 `search_memory` 成功 | 通过（Codex） |
| E/F | OpenAI 客户端写入/修改 | 真实 Codex 模式 `create_memory` 与 `update_memory` 成功，审计/历史交叉验证 | 通过（Codex） |
| G | 同时修改冲突 | `hub.test.js`：过期 expectedVersion 返回 VERSION_CONFLICT（含 currentVersion/current）；HTTP 测试 409 | 通过（自动化；非真实 Codex 并发） |
| H | 撤销授权后拒绝 | `hub.test.js`/`http.test.js`：撤销 token 后旧 hub 调用 AUTH_FAILED，HTTP 401 | 通过（自动化；未撤销真实 Codex token） |
| I | 越权删除被拒 | 自动化 hub/HTTP 测试验证无 delete 权限返回 FORBIDDEN 且记忆保留；真实 Codex 的 delete 尝试被客户端审批拦截并拒绝，未到达服务端 | 自动化通过；真实 Codex 仅客户端层拒绝 |
| J | 备份恢复 | 对当前生产库做 SQLite 在线备份、integrity_check=ok，在恢复副本上读取 Codex 验收 version 2 和 stats 成功；见下 | 通过 |

## 4. 备份恢复（J）实测

- 备份目录：`<REPO_DIR>/.backups/hub-v3-acceptance-20261226-192005`
- 备份文件 `memory.db`：SQLite backup API 一致性快照。
- `PRAGMA integrity_check`：`ok`。
- 备份时生产数据：schema v3，37 条记忆，39 条历史；包含真实 Codex 创建的验收记忆及其 version 2。
- 把备份复制为 `restore-check.db` 后用 `AgentMemory` 打开：stats schema 3、total 37、active 36、archived 1、history 39、event seq 3；按 id 读取验收记忆得到 title 已修改、version 2、status active、sourceAgent codex、importance 5。
- 未用备份覆盖生产库（只做 restore 副本验证）。

## 5. 明确未完成 / 限制

- **ChatGPT Web 远程 MCP + OAuth/HTTPS 未实现**；ChatGPT 模式看不到本机 MCP 工具（实测）；须企业/商业工作区及远程连接方案，不在本期。
- **本地 Embedding 服务已部署并实测（2026-12-26 晚）**：使用本机 Python 3.12 + `fastembed 0.10.0` + `BAAI/bge-small-zh-v1.5`（512 维，约 90 MB，缓存于 `D:\fastembed-cache`），服务 `scripts/local-embed-server.py` 绑定 `127.0.0.1:11435`。已在 SQLite 一致备份（`.backups/hub-v3-pre-embed-20261226/memory.db`，`integrity_check=ok`）后为生产库 37 条活跃记忆完成向量索引（`fastembed::BAAI/bge-small-zh-v1.5::1::512`），实测中文自然语言查询下 `lexical`、`semantic`、`hybrid` 均返回准确结果且 `fallback: false`。默认检索模式仍保持 `fts5_bm25_lexical`；启用需设置 `AGENT_MEMORY_EMBEDDING_PROVIDER=fastembed` 并保持本地服务运行。
- **客户端进程状态**：升级后新启动的 DSH、真实 Codex（Codex 模式）以及本轮 **Antigravity 新会话**（2026-12-26 19:37，`get_agent_info` 返回 `id: antigravity`、`schemaVersion: 3`）均已确认使用新认证 MCP；仍运行的旧 Claude 进程需重启对应 App 才加载新 token/工具。生产库当前 37 条记忆均为 global，尚无 private/restricted 生产数据；隔离由自动化测试验证。
- **G/H/I 的真实 Codex 并发/撤销/服务端越权删除**没有以真实 Codex 会话做破坏性测试；由自动化测试覆盖（含本轮新增的双 Hub 实例并发冲突与备份恢复测试）。真实 Codex 的删除尝试被客户端审批层拒绝。
- 本项目是单用户多 Agent 身份隔离；仅预留 owner_id 和可替换策略，不做完整多用户/多租户 UI、计费或配额。

## 6. 入口

- 管理面板：`http://127.0.0.1:3847/admin`（`npm run hub` 启动；管理员 token 在 `~/.agent-memory/admin-token.txt`，不得写入记忆/聊天）。
- 架构：`docs/ARCHITECTURE.md` · 运维：`docs/OPERATIONS.md`
- 备份：`.backups/hub-v2-20261226-170200`、`.backups/hub-v3-20261226-185531`、`.backups/hub-v3-acceptance-20261226-192005`、`.backups/hub-v3-pre-v4-20261229`、`.backups/hub-v4-pre-v5-20261229`、`.backups/hub-v5-pre-v6-20261229`。

## 7. Phase 3 演进验收补充（2026-12-29，v0.6.0 / schema v6）

- **目标仓库核验**：`<REPO_DIR>/agent-memory`，base branch `main`，主工作区干净。
- **备份与迁移**：v5 → v6 迁移前已做在线一致性备份 `.backups/hub-v5-pre-v6-20261229/memory.db`（`integrity_check=ok`，schema 5，47 条记忆）；在临时副本验证无损升级至 schema 6（47 条记忆、37 条向量完好）后已平滑升级生产库。

### 7.1 模拟 CLI 与自动化回归测试（0 次真实模型调用）
- 命令：`node --test` → **36/36 全部通过**；另运行 `node scripts/accept-phase3-claude.mjs --mode mock` 全项通过且临时目录清理干净。
- 覆盖路径：
  - 非任务事件过滤与持久化游标推进、重启恢复、重复事件与 `dedupeKey` 去重；
  - 并发 dispatcher Leader Lease 互斥、并发抢单竞争、租约过期崩溃恢复与重试上限；
  - 显式状态机守卫与终态不可逆、RBAC 越权拦截、私有任务隔离、禁止自审（`SELF_REVIEW_FORBIDDEN`）；
  - 真实临时 Git 仓库 worktree 隔离（主工作区零修改、清理 worktree 保留分支）；
  - **CLI 非零退出码失败（exit 2）**、**超时（`timed_out`）**、**运行中取消（`cancelled`）**、**review 阻塞（`changes_requested`）→ 重试复用同一 worktree → `approved` 通过**；
  - `runSubprocess` 无 shell 注入、输出截断上限、剥离 `AGENT_MEMORY_TOKEN` 与日志/错误信息自动脱敏。

### 7.2 真实 Claude Code CLI 隔离闭环验收（经用户批准执行）
- 验收脚本：`node scripts/accept-phase3-claude.mjs --mode live --confirm-paid-call --timeout-ms 180000 --max-budget-usd 0.25`
- 隔离环境：全新 `%TEMP%\agent-memory-accept-p3-*` 下的临时 SQLite DB + 临时 Git 仓库（`main` 分支）+ 独立 sibling worktree；子进程启用 `--strict-mcp-config --disable-slash-commands --no-session-persistence` 并将 `AGENT_MEMORY_DB` 指向临时库，**零触碰生产仓库与生产记忆库**。
- 调用与计费：实际执行 **2 次**真实 `claude.exe 2.1.357` 调用（1 次 Executor `claude-code` + 1 次独立只读 Reviewer `codex`，`--tools ""` + `--disallowedTools "Edit,Write,Bash,NotebookEdit"`），总耗时约 62s；路由走 `https://api.deepseek.com/anthropic`（模型 `deepseek-flash[1M]`）。因该第三方兼容模型名未内置在 Claude CLI 价格表中（stderr 出现 `unrecognized_model` 提示），CLI 未返回精确 USD 账单字段，实际费用由 DeepSeek API 余额按量计费。
- 实测结果：
  - 任务 ID：`d6632249-cfb0-4ba5-b69e-c3e8bffb480b`
  - 状态机轨迹：`null → queued → claimed → running → reviewing → succeeded`（`attemptCount: 1`）
  - Worktree 与分支：`baseCommit: 09584c5...` → `headCommit: c25bb13...`（独立分支，未 push/merge）
  - 最终 diff 核对：`README.md` 仅第 3 行从 `STATUS: PENDING` 精确改为 `STATUS: VERIFIED_PHASE3`
  - Executor（`claude-code`）：`exitCode: 0`，返回规范 JSON（`summary`、`filesChanged: ["README.md"]`、`testResults`、`remainingIssues: []`）
  - 独立只读 Reviewer（`codex`）：`exitCode: 0`，返回 `verdict: "approved"`、`blockingIssues: []` 及结构化审查意见
  - 隔离与清理验证：`mainWorkspaceClean: true`、`branchPreserved: true`、`cleanup.removed: true`、`cleanup.branchDeleted: false`；清理前校验所有路径严格位于本次临时目录内，`tempRootCleaned: true`。

### 7.3 真实代码任务小范围试运行（D 盘可丢弃测试仓库，2026-12-29，经用户批准）
- **试运行目标**：在非生产、可丢弃的独立 Git 仓库（`D:\agent-memory-phase3-pilot\repo`，base branch `main`，初始提交 `fcc646f`，含 `src/utils.js` + `test/utils.test.js` + `README.md`）与临时 SQLite 库中，依次用 3 个独立真实任务验证 Phase 3 的日常可操作性；**零触碰生产仓库与生产记忆库**。
- **重试上下文补丁（试运行前初版 + 复盘后按轮次加固）**：
  - 试运行前：在 `src/adapters.js` 的 `buildExecutionPrompt()` 补齐上轮评审反馈透传，支撑场景 2 真实打回修复。
  - 试运行复盘加固（纯本地自动化测试覆盖，`node --test` 增至 **39/39 全部通过**，且 `accept-phase3-claude.mjs --mode mock` 4/4 通过，未额外消耗真实模型调用）：在 `src/collab.js`、`src/hub.js`、`src/dispatcher.js`、`src/adapters.js`、`src/http-server.js` 中把 `reviewResult` 与 `executionResult`/`lastError` 显式绑定到 `attempt` 轮次；`retryTask` 保留并兼容旧版无 `.attempt` 的 `executionResult` 字段，`resetAttempts: true` 全量清空历史重试上下文；崩溃恢复严格区分 `claimed` 过期（保留上轮有效评审）与 `running`/`in_progress` 中途崩溃（清空旧评审并绑定崩溃错误）；新一轮进入 `reviewing` / `succeeded` / 执行失败时自动清空旧 `reviewResult` 避免第 3 轮串用；HTTP `POST /api/tasks/:id/retry` 仅放行显式字段白名单；`buildExecutionPrompt()` 严格仅在 `attemptCount > 1` 且 `verdict` 为有效非 `approved`（`changes_requested` / `rejected`）且匹配 `attemptCount - 1` 时注入评审反馈，并对反馈和错误信息做脱敏与长度截断。
- **真实调用与计费**：共发起 **7 次**真实 `claude.exe 2.1.357` 调用（走 `https://api.deepseek.com/anthropic`，模型 `deepseek-flash[1M]`），总耗时约 1 分 50 秒；因第三方兼容模型名未在 Claude CLI 价格表中注册（stderr 提示 `unrecognized_model`），CLI 无法返回精确 USD 费用，实际费用须从 DeepSeek 控制台账单核对。
- **3 个独立场景结果（全部通过，无提前中止）**：
  1. **场景 1（正常低风险代码任务完成，2 次调用）**：
     - 任务 ID：`32d460d8-adcb-43eb-b7f0-12c1e11b08f1`（`attemptCount: 1`，重试 `0` 次）
     - 状态轨迹：`null → queued → claimed → running → reviewing → succeeded`
     - 身份与退出码：Executor `claude-code`（`exitCode: 0`，约 `16.9s`）→ 独立只读 Reviewer `codex`（`exitCode: 0`，`verdict: approved`）
     - Diff 与独立验证：在分支 `agent-task/32d460d8-adcb-43eb-b7f0`（`fcc646f → 72ee771`）于 `src/utils.js` 新增 `clamp(value, min, max)` 并在 `test/utils.test.js` 补充边界与 `RangeError` 单测；独立运行 `node --test` **5/5 通过**
     - 隔离与清理：`main` 未改动；worktree 已安全移除，任务分支保留（`branchDeleted: false`）
  2. **场景 2（Reviewer 要求修改 → 重试复用 Worktree → 另一 Agent 复审通过，4 次调用）**：
     - 任务 ID：`0dae32b9-975b-401e-b971-9eea7721ea5d`（`attemptCount: 2`，重试 `1` 次）
     - 状态轨迹：`null → queued → claimed → running → reviewing → failed → queued → claimed → running → reviewing → succeeded`
     - 第 1 轮（任务说明故意引导先提交最小骨架以真实触发评审打回链路）：Executor `claude-code`（`exitCode: 0`，提交 `a2273a5`）提交最小版 `parsePositiveInt` → 独立只读 Reviewer `codex`（`exitCode: 0`，`verdict: changes_requested`，准确拦截 3 项校验与测试缺失）→ 任务转 `failed` 且保留 worktree
     - 第 2 轮：`retryTask` 复用**同一 worktree**（`reusedSameWorktree: true`）与同一分支 `agent-task/0dae32b9-975b-401e-b971`；Executor `claude-code`（`exitCode: 0`，约 `24.2s`，提交 `8deabb3`）按注入的 `Previous Review Feedback` 补齐严格正整数校验与全部单测 → 另一独立只读 Reviewer `antigravity`（`exitCode: 0`，`verdict: approved`，`blockingIssues: []`）→ 任务转 `succeeded`
     - 独立验证：在提交 `8deabb3` 上运行 `node --test` **9/9 通过**；`main` 未改动；worktree 已移除，任务分支保留
  3. **场景 3（可控短超时终止与现场保留策略，1 次调用）**：
     - 任务 ID：`8f70b7db-d7d6-4931-af17-fcf705d87861`（`attemptCount: 1`，重试 `0` 次，`timeoutMs: 2500`）
     - 状态轨迹：`null → queued → claimed → running → failed`
     - 身份与退出码：Executor `claude-code` 运行记录 `status: timed_out`、`exitCode: -1`、`error: "Process timed out after 2500ms"`，未进入评审阶段
     - 隔离与清理：超时后按默认策略 `cleanupWorktreeOnFailure: false` 保留 worktree（`worktreeKeptAfterFailure: true`），随后经绝对路径校验显式移除 worktree 并保留分支 `agent-task/8f70b7db-d7d6-4931-af17`；`main` 未改动
- **最终现场核验**：临时 SQLite 库与 3 个 worktree 目录均已清理（路径均严格校验位于 `D:\agent-memory-phase3-pilot` 内）；测试仓库 `main` 仍停留在 `fcc646f` 且 `git status` 为空，3 个 `agent-task/*` 分支均保留供人工检查，未执行 `merge`、`push` 或删分支。

### 7.4 明确未完成 / 限制与运行建议（区分真实试运行与模拟覆盖）
- **当前运行定位**：Phase 3 小范围试运行已通过，可进入**人工检查与合并准备**；**暂不建议直接开启常驻自动派单**。
- **首版仅对接单一 CLI / 模型后端（非异构 Reviewer）**：本机未安装 `codex` CLI，独立 Reviewer 身份（`codex` / `antigravity`）当前虽在服务端强制独立 Agent 身份并以 `--tools ""` 物理只读运行，但**底层实际仍是同一 Claude CLI 子进程与同一底层模型/供应商，并非跨模型或跨供应商的异构审查**。
- **真实试运行 vs 模拟覆盖边界**：
  - 已由**真实 `claude.exe` 试运行**覆盖：正常代码实现与单测、独立只读评审通过、评审阻塞（`changes_requested`）→ 重试复用 worktree → 更换 Reviewer 复审通过、可控短超时终止与失败 worktree 保留/显式清理。
  - 仅由**自动化/模拟 CLI 测试**覆盖：CLI 非超时非零退出码（exit 2）、运行中主动取消（`AbortSignal` → `cancelled`）、并发 dispatcher Leader Lease 竞争、进程崩溃租约过期回收，以及复盘后新增的 3 轮跨轮次防过期上下文（评审打回 → 执行失败清旧评审 → 第 3 轮仅见第 2 轮错误）回归。
- **第三方兼容端点无精确 CLI 费用回显**：走 DeepSeek 兼容模型时触发 `unrecognized_model`，`--max-budget-usd` 不可作为精确账单硬限额；须依赖 `--timeout-ms`、`maxAttempts` 与服务商控制台账单/额度控制费用。
- **失败任务 Worktree 需显式清理**：默认 `cleanupWorktreeOnFailure: false` 以保留排障/重试现场；若放弃失败任务，需人工或运维脚本调用清理逻辑（仅删 worktree，保留分支）。
- **不自动合并、推送或删分支**：合并、推送与删除 `agent-task/*` 分支刻意保留为人工操作。
