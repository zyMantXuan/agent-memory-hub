# agent-memory-hub v0.7.0 项目框架梳理

> 核对基线：`README.md`、`docs/ARCHITECTURE.md`、`src/direct-dispatch.js`、`src/run-progress.js`、`src/hub-tools.js`（Schema v6，全文档不含任何本机路径与凭据）。

## 1. 定位与范围

- 本地优先、策略强制的 **多 Agent 共享记忆与协作中枢**，面向 Codex、Claude Code / Desktop、Antigravity、DeepSeek Harness 等本地 AI 编码 Agent。
- 运行时：Node.js >= 22.5（使用内置 `node:sqlite` + FTS5），数据落地为单个 SQLite（WAL）数据库。
- 明确不在本期范围：ChatGPT Web 远程 MCP/OAuth/HTTPS、完整多用户/多租户 SaaS、自动 `git push`/`merge`/删除任务分支（合并与推送始终是人工步骤）。

## 2. 系统分层与核心模块职责

| 层次 | 组成 | 职责 |
|---|---|---|
| 接入层 | MCP stdio 服务（`AGENT_MEMORY_TOKEN` 强制）、本地 HTTP API + `/admin`（仅 `127.0.0.1:3847`）、`bin/dispatcher.js` CLI | 统一 Bearer 鉴权后转发至服务层；无 token 的 MCP 启动直接拒绝 |
| 服务层 | `SharedMemoryHub`（`src/hub.js`）、`MemoryPolicy`（`src/policy.js`）、`TaskDispatcher`（`src/dispatcher.js`）、直派（`src/direct-dispatch.js`）、进度（`src/run-progress.js`）、Worktree（`src/worktree.js`）、CLI 适配器（`src/adapters.js`）、协作底座（`src/collab.js`）、MCP 工具注册（`src/hub-tools.js`） | 鉴权、策略、任务/锁/信箱、事件驱动派单、受控直派、隔离执行、进度观测 |
| 存储层 | `memory.db`（SQLite WAL）与 `<dbDir>/run-logs/` | 记忆、版本、审计、事件、任务、状态机、运行记录、实时进度文件 |
| 检索层 | FTS5/BM25（默认 `lexical`），可选 `fastembed`/Ollama/OpenAI Embedding | `semantic`/`hybrid` 不可用时自动回退 FTS5 并返回 `fallback: true` |

其他模块：`store.js`（SQLite 持久化）、`embeddings.js`（Embedding Provider 注册表与向量持久化）、`recall.js`（自动召回 Hook 注入）、`tokenize.js`（CJK/代码分词）、`admin.html`（管理面板）。

调用关系概览：

```text
本地 Agent（Codex / Claude / Antigravity / DeepSeek Harness）
   │  stdio MCP + scoped token
   ▼
MCP 入口(39 tools) ──► SharedMemoryHub（鉴权 · Policy · 任务 · 锁 · 信箱）
本地 HTTP API + /admin ──►        │
bin/dispatcher.js ──► TaskDispatcher / direct-dispatch
                                  ├──► SQLite（WAL）memory.db
                                  ├──► GitWorktree + 无头 CLI 适配器（隔离分支）
                                  ├──► run-logs/（进度、日志、取消文件）
                                  └──► Embedding Provider（可选，失败回退 FTS5）
```

## 3. 数据模型：SQLite Schema v6

- **记忆与身份**：`memories`（`visibility`、`owner_id`、`owner_agent_id`、`allowed_agents`、`version` 等）、`memory_history`（不可变快照）、`audit_log`、`events`（递增序号游标）、`agents`、`agent_tokens`（仅存 SHA-256 哈希，可撤销/过期/轮换）、`embedding_models`、`memory_embeddings`（按 `(memory_id, model_id)` 存向量与 `content_hash`）。
- **v6 新增表**：`task_transitions`（不可变状态转换审计）、`dispatcher_state`（持久化事件游标 `last_event_seq` 与 Leader Lease）、`dispatcher_processed_events`（事件级幂等去重）、`task_runs`（执行/审查运行记录）。
- **v6 `tasks` 扩展列**：`goal`、`acceptance_criteria`、`repo_path`、`base_branch`、`reviewer_agent_id`、`source_event_seq`、`dedupe_key`、`attempt_count`、`max_attempts`、`last_error`、`worktree_path`、`worktree_branch`、`base_commit`、`head_commit`、`execution_result`、`review_result`。
- **任务状态机**：`queued → claimed → running → reviewing → succeeded | failed | cancelled`；终态不可逆，每次转换写入 `task_transitions`，兼容 Phase 1/2 旧状态。
- **并发与审计**：`update/append/archive/restore` 等必须携带 `expectedVersion`，冲突返回 `VERSION_CONFLICT` 与当前记录；`claim_task` 在 `BEGIN IMMEDIATE` 中原子占用带过期时间的租约。

## 4. 隔离与权限：MemoryPolicy

- **身份来源**：`principal = { ownerId, agentId, permissions }` 严格由服务端 token 解析，客户端提交的 agent 字段一律不可信；`_refreshAuth()` 在每次操作重新校验撤销、过期与 Agent 状态。
- **可见性**：`global`（同 `owner_id` 且有 read/search 权限的 Agent）、`private`（仅 `owner_agent_id`）、`restricted`（`owner_agent_id` + `allowed_agents` 白名单）。仅拥有者可修改 `visibility`/`allowed_agents`。
- **能力**：`read`、`search`、`create`、`update`、`archive`、`delete`、`admin`。`admin` 仅用于 Agent/Token 管理与系统配置，**不绕过 `private`/`restricted` 可见性和点对点私信**。
- **策略接口**：`authorize`、`assertAllowed`、`readFilter(principal, alias)`（同时保护 `memories` 与 `tasks`）、`canChangeVisibility`、`canSetAllowedAgents`；单用户只是默认 owner 配置，表结构已预留 `owner_id` 以便扩展多租户。

## 5. MCP 工具面：39 个认证工具（`src/hub-tools.js`）

| 分组 | 数量 | 工具 |
|---|---|---|
| 记忆核心 | 15 | `search_memory`、`get_memory`、`list_memories`、`get_recent_memories`、`get_related_memories`、`create_memory`、`update_memory`、`append_memory`、`archive_memory`、`delete_memory`、`restore_memory`、`get_memory_history`、`get_memory_stats`、`get_agent_info`、`health_check` |
| 任务板与信箱（v4） | 10 | `create_task`、`list_tasks`、`get_task`、`claim_task`、`update_task`、`release_task`、`complete_task`、`send_message`、`get_inbox`、`ack_message` |
| 资源锁与名录（v5） | 5 | `acquire_lock`、`release_lock`、`list_locks`、`set_agent_status`、`list_agents_directory` |
| 派单队列与审查（v6） | 7 | `enqueue_task`、`transition_task`、`retry_task`、`cancel_task`、`submit_task_review`、`get_task_history`、`get_dispatcher_status` |
| 受控直派与进度（Phase 4A） | 2 | `dispatch_task`、`get_task_progress` |

- 合计 **15 + 10 + 5 + 7 + 2 = 39**；旧 `memory_*` 工具仅作迁移兼容，不能读取私有/受限内容。
- 错误统一以 `{ error: { message, code, ... } }` 返回，并附带结构化上下文（如 `VERSION_CONFLICT` 的 `current`、`TASK_ALREADY_CLAIMED`、`TASK_BLOCKED_BY_DEPS`、`LOCK_HELD`、`INVALID_STATE_TRANSITION`、`MAX_ATTEMPTS_EXCEEDED`）。

## 6. 本地 HTTP API 与 `/admin`

- 仅绑定回环地址，Bearer 鉴权，安全响应头（`no-store`/`nosniff`/`DENY`/`no-referrer`），请求体上限 1 MiB，每 token 限流 120 次/分钟。
- 路由覆盖：`/admin`、`/api/health`、`/api/dashboard`、`/api/agent(/status)`、`/api/agents`、`/api/tokens`、`/api/audit`、`/api/stats`、`/api/events`、`/api/search`、`/api/memories`、`/api/recent`、`/api/tasks`、`/api/tasks/enqueue`、`/api/dispatcher`、`/api/dispatches`、`/api/tasks/:id/progress`、`/api/tasks/:id/stream`（SSE）、`/api/tasks/:id/dispatch`、`/api/tasks/:id/cancel`、`/api/inbox`、`/api/messages(/ack)`、`/api/locks(/acquire|/release)`。
- `/admin` 提供记忆、Agent、任务、实时派单监视器与取消按钮；面板如实标注远程 ChatGPT Web 未配置，不宣称已连接。

## 7. 4×4 互调直派与双层防递归护栏

- **4 套无头适配器自动路由**：`claude-code → claude`（`-p --output-format stream-json --verbose`）、`codex → codex`（`exec --sandbox workspace-write|read-only --json`）、`deepseek-harness → dsh`（`--profile headless --permission-mode workspace-write|read-only`，`shell: false`）、`antigravity → agy`（`--output-format stream-json --mode auto|plan -p`，提示词经 stdin 传入）。
- **三条入口**：MCP `dispatch_task`、HTTP `POST /api/tasks/:id/dispatch`、CLI `bin/dispatcher.js --task <id> [--config <file>] [--dry-run] [--token-file <path>]`。
- **中心配置**：`AGENT_MEMORY_DISPATCH_CONFIG_FILE` 每次调用热加载；`allowedRepos` 失败即拒绝（fail-closed）；显式 `defaultRepoPath: null` 防止误派到任意仓库；配置只保存 token **文件路径**映射（`executorTokensFile` / `executorTokenFiles` 或环境变量 `AGENT_MEMORY_EXECUTOR_TOKENS_FILE`），不支持请求体传明文 token。
- **身份不可伪造**：跨 Agent 直派时由服务端读取目标 Agent 的 token 文件新建 Hub 句柄，并校验认证得到的 `agentId` 与目标一致；显式指派任务不得改派给其他执行者。
- **独立异构审查**：显式 reviewer 与执行者相同一律 `SELF_REVIEW_FORBIDDEN`；`defaultReviewerAgentId: "auto"` 按 `reviewerFallbackOrder`（默认 `codex → claude-code → deepseek-harness → antigravity`）优先选择既非调用方也非执行方的第三方只读审查器；Reviewer 适配器按 reviewer 身份独立解析，只读执行（禁用写/Shell 工具），结果标记 `heterogeneousReview`。
- **隔离执行**：`GitWorktreeManager` 校验真实 Git 根目录与基础分支，在独立同级 worktree（`.agent-worktrees/<repo>/task-<id>`）与 `agent-task/<id>` 分支运行，不触碰主工作区；重试复用 worktree；默认保留分支与目录供人工审核，绝不自动合并/推送/删分支。
- **护栏第一层（环境透传，防套娃与回环）**：子进程环境注入 `AGENT_MEMORY_DISPATCH_DEPTH`（+1）、`AGENT_MEMORY_DISPATCH_MAX_DEPTH`（默认 1，上限 5）、`AGENT_MEMORY_DISPATCH_CALL_CHAIN`；`currentDepth >= maxDepth` → `DISPATCH_DEPTH_EXCEEDED`；目标或审查者已在调用链中 → `DISPATCH_CYCLE_DETECTED`。
- **护栏第二层（SQLite 槽位，防环境变量被裁剪）**：通过 `dispatcher_state` 租约占用 `direct-dispatch-slot-0..N-1`（默认 `maxConcurrentDispatches = max(1, maxDepth)`，上限 8），租约 TTL 按 `timeoutMs × (有审查者 ? 2 : 1) + 60s` 计算并收敛到 60–3600s；槽位全满 → `DISPATCH_CONCURRENCY_LIMIT`；同步/后台路径均在 `finally` 释放槽位。
- **参数收敛**：超时 1s–15min（默认 5min）；`maxBudgetUsd` 可选；`allowSelfDispatch` 默认 true。
- **中心配置示例**（仅路径，不含任何明文 token）：

```json
{
  "allowedRepos": ["/path/to/repo-a", "/path/to/repo-b"],
  "defaultRepoPath": null,
  "defaultBaseBranch": "main",
  "defaultAdapter": "auto",
  "defaultReviewerAgentId": "auto",
  "maxDepth": 1,
  "maxConcurrentDispatches": 1,
  "timeoutMs": 300000,
  "executorTokenFiles": {
    "claude-code": "/path/to/token-files/claude-code.token",
    "codex": "/path/to/token-files/codex.token"
  }
}
```

- **双模协作边界**：手动 `open` 任务绝不被后台直派抢占（`skipped_manual_task`）；已被 `claimed`/`running`/`in_progress` 占用的任务跳过（`skipped_already_claimed`）；非 `queued` 状态、依赖未满足（`skipped_unmet_deps`）同样跳过；`dryRun: true` 只校验白名单、状态、Git 仓库并返回命令预览，不创建 worktree、不产生模型调用；`background: true` 非阻塞返回 `dispatched_background`，后续用 `get_task_progress` 观察、`cancel_task` 中止。

## 8. 实时进度流、SSE 与跨进程取消链路（`src/run-progress.js`）

- **落盘目录**（文件名对 `taskId` 做安全化）：

```text
<dbDir>/
  memory.db
  run-logs/
    <taskId>.state.json    # 实时状态（原子写）
    <taskId>.log           # 脱敏 NDJSON 事件流（2 MiB 上限）
    <taskId>.cancel.json   # 跨进程取消信号
```

- **文件语义**：
  - `<taskId>.state.json`：原子写（临时文件 + rename），节流 350ms，`stage/spawn/finish/error` 等关键事件强制落盘；
  - `<taskId>.log`：脱敏后的 NDJSON 事件流，单文件上限 2 MiB，超限写入 `truncated` 标记；
  - `<taskId>.cancel.json`：跨进程取消信号，记录 `taskId`、`requestedBy`、`requestedAt`、`reason`。
- **流式摘要**：`summarizeStreamLine` 按协议解析 Claude/Agy `stream-json`、Codex `--json`（`thread.*`/`turn.*`/`item.*`）与 DSH stdout/stderr，过滤 `thinking_tokens`、`hook_*`、`stream_event`、`ping` 等噪声帧；所有文本经 `sanitizeSensitiveText` 脱敏并截断。
- **状态字段**：`stage`、`active`、调用方/执行方/审查方 Agent、适配器与异构标志、调用链、`repoRoot`/`branch`/`worktreePath`、`pid`/`ownerPid`、时间戳、`eventCount`、`logTruncated`、`cancelRequested*`、`outcome`、`error`。
- **读取与增量轮询**：`readTaskProgress` 支持 `sinceSeq` 增量与 `tailLines`（1–500），返回 `hasMore`、`elapsedMs`，并探测 `ownerPid`/`pid` 存活（`ownerAlive`/`childAlive`）以及合并 `.cancel.json` 标记；`listDispatchProgress` 扫描 `*.state.json`，活跃优先、按更新时间倒序。
- **观测入口**：MCP `get_task_progress`（带 `id` 返回任务摘要 + 进度 + 事件，不带 `id` 返回可见派单列表）；HTTP `GET /api/tasks/:id/progress`、`GET /api/dispatches`、`GET /api/tasks/:id/stream`（Bearer 鉴权 SSE，`text/event-stream`）；`/admin` 实时派单监视器。所有读取都先经 `hub.getTask` 做 `MemoryPolicy` 过滤，私有任务对包括 admin 在内的其他 Agent 均不可见。
- **取消链路**：`cancel_task`、`POST /api/tasks/:id/cancel` 或 `/admin` 取消按钮 → `hub.cancelTask`（置终态并释放该任务资源锁）→ `requestDispatchCancel(dbPath, taskId, { actor, reason })`：

```text
cancel_task / POST /api/tasks/:id/cancel / /admin 取消按钮
  └─► hub.cancelTask（任务置 cancelled 终态，释放关联资源锁）
  └─► requestDispatchCancel(dbPath, taskId, { actor, reason })
        ├─ 1. 中止同进程 ACTIVE_CONTROLLERS 中该任务的 AbortController
        ├─ 2. 原子写入 <taskId>.cancel.json（跨进程信号）
        └─ 3. 同步更新 state.json 的 cancelRequested*
另一进程派单器 ──► hasDispatchCancelRequest 轮询取消文件 ──► 终止无头子进程
                └─► finally 释放 SQLite 并发槽位
下次派发开始前 clearDispatchCancel 清理旧取消信号
```

- 该链路使任意 MCP 客户端、HTTP 调用方或 `/admin` 面板都能跨进程立即停止运行中的无头子进程，且不依赖调用方与执行进程处于同一 Node 进程。
- **脱敏**：取消操作者/原因、子进程错误、日志文本均经敏感信息清洗（覆盖常见 token 前缀与 `Bearer` 凭据模式），运行日志只保存摘要而非原始协议帧。

## 9. 已知边界与文档备注

- 远程 MCP/OAuth/HTTPS 与多租户管理不在范围内；生产默认检索仍为 `fts5_bm25_lexical`，语义检索需显式配置 Embedding Provider。
- 真实付费执行 Codex / DSH / `agy` 适配器待另行批准试运行，当前以自动化模拟测试与零费用 `dryRun` 覆盖。
