# Shared Memory Hub v3 运维、API、安全与维护手册

> 适用版本：`agent-memory` v0.6.0 / SQLite schema v6（2026-12-29）  
> 部署目标：**本地单用户（`local-user`）、多 Agent 身份隔离**。ChatGPT Web 远程 MCP / OAuth / HTTPS 不在本期范围。  
> **安全铁律**：严禁把任何 Token、API Key、密码、私钥或验证码写入回复、记忆、文档、日志或代码仓库。

---

## 1. 部署与启动

### 环境要求
- Node.js >= 22.5（本机 24.16.0，使用内置 `node:sqlite` 与 FTS5）
- 默认数据库：`~/.agent-memory/memory.db`（WAL 模式，可用 `AGENT_MEMORY_DB` 覆盖）
- 管理员 Token 文件：`~/.agent-memory/admin-token.txt`（仅本机受保护文件，严禁外泄或打印）

### 常用命令
```powershell
cd <REPO_DIR>/agent-memory

# 初始化/幂等检查 admin 与 codex 身份及 token（不会打印 raw token）
npm run hub:init

# 启动本地管理 HTTP API 与面板（仅绑定 127.0.0.1:3847）
npm run hub

# 运行全部自动化测试（全部使用临时数据库，不污染生产库）
npm test
```

- 管理面板地址：`http://127.0.0.1:3847/admin`
- HTTP 服务**仅绑定 `127.0.0.1`**，无 TLS/OAuth，严禁暴露公网。

---

## 2. API 参考

### 2.1 MCP 工具面（stdio，强制 `AGENT_MEMORY_TOKEN`）

无 `AGENT_MEMORY_TOKEN` 启动 MCP stdio 会直接拒绝（`AUTH_REQUIRED`）。旧 `memory_*` 工具仅存于历史代码，不再作为正常入口。

| 工具 | 权限 | 说明 |
|---|---|---|
| `search_memory` | `search` | 检索共享记忆；默认 `mode="lexical"`（FTS5/BM25）。`semantic`/`hybrid` 仅在已注册且可用 Embedding Provider 且有向量时启用，否则自动降级回 FTS5 并返回 `fallback: true` |
| `get_memory` | `read` | 按 id 读取完整记录 |
| `list_memories` | `read` | 按条件分页浏览 |
| `get_recent_memories` | `read` | 读取最近更新的记录 |
| `get_related_memories` | `read` | 读取显式关联及标题相似记录 |
| `create_memory` | `create` | 新建记忆（自动合并精确重复；`owner_agent_id` 强制等于认证身份） |
| `update_memory` | `update` | 更新记忆；**必传 `expectedVersion`**，冲突返回 `VERSION_CONFLICT` 及当前记录 |
| `append_memory` | `update` | 向正文末尾追加内容；**必传 `expectedVersion`** |
| `archive_memory` | `archive` | 归档记忆；**必传 `expectedVersion`** |
| `delete_memory` | `delete` | 硬删除记忆；**必传 `expectedVersion`**（保留历史删除快照；同时清理对应 `memory_embeddings`） |
| `restore_memory` | `update` | 从历史版本恢复为新版本；**必传 `targetVersion` 与 `expectedVersion`** |
| `get_memory_history` | `read` | 读取不可变历史快照（受可见性策略保护） |
| `get_memory_stats` | `read` | 读取统计信息与 schema 版本 |
| `get_agent_info` | 已认证 | 查看当前身份与权限；仅 `admin` 可查询其他 `agentId` |
| `health_check` | 已认证 | 健康检查、schema 版本与最新 event seq |
| `create_task` | `create` | 创建共享任务（支持 `dependsOn`、`priority`、`visibility`、`handoff`） |
| `list_tasks` | `read` | 列出可见任务（支持 `onlyMine`、`onlyClaimable`、`scope`、`status`） |
| `get_task` | `read` | 读取任务详情、未完成依赖与关联消息数 |
| `claim_task` | `update` | 原子抢单 / 续租 / 接管过期租约（冲突返回 `TASK_ALREADY_CLAIMED` 或 `TASK_BLOCKED_BY_DEPS`） |
| `update_task` | `update` | 更新任务进度/状态/交接包；**必传 `expectedVersion`** |
| `release_task` | `update` | 释放已认领任务回 `open`；**必传 `expectedVersion`** |
| `complete_task` | `update` | 标记完成或提交评审；**必传 `expectedVersion`**；指定 `handoffToAgent` 自动发交接消息 |
| `send_message` | `create` | 发点对点私信或全体广播（`handoff/question/blocker/review/info`） |
| `get_inbox` | `read` | 查看当前 Agent 收件箱（支持 `unreadOnly`、`kind`、`taskId`） |
| `ack_message` | `read` | 标记一条或多条收件箱消息为已读（广播消息按 Agent 独立记录） |
| `acquire_lock` | `update` | 对文件/模块/分支加带租约和单调 `fencingToken` 的软资源锁（冲突返回 `LOCK_HELD`） |
| `release_lock` | `update` | 释放自己持有的资源锁或按 `taskId` 释放关联锁（`force=true` 仅 `admin` 可用） |
| `list_locks` | `read` | 查看活跃资源锁列表 |
| `set_agent_status` | 已认证 | 更新当前 Agent 自己的 `presence`、`capabilities`、`currentTaskId`、`statusNote` |
| `list_agents_directory` | `read` | 查看同 owner 活跃 Agent 协作名录（按 `capability`/`presence` 过滤，不暴露 token 信息） |
| `enqueue_task` | `create` | 入队可派单代码任务（发 `task.queued` 事件；支持 `dedupeKey`、`goal`、`acceptanceCriteria`、`repoPath`、`baseBranch`、`reviewerAgentId`、`maxAttempts`） |
| `transition_task` | `update` | 按状态机显式流转任务状态（必传 `expectedVersion`；终态不可逆；记 `task_transitions`） |
| `retry_task` | `update` | 重试失败/阻塞任务（检查 `maxAttempts`；发 `task.retry_requested` 事件） |
| `cancel_task` | `update` | 取消任务（终态）并自动释放关联资源锁 |
| `submit_task_review` | `update` | 提交独立结构化审查结论（禁止自审 `SELF_REVIEW_FORBIDDEN`） |
| `get_task_history` | `read` | 读取任务状态迁移历史与执行/审查运行日志（受可见性保护） |
| `get_dispatcher_status` | `read` | 读取派单器持久化事件游标、Leader Lease 与统计 |

### 2.2 本地管理 HTTP API

所有受保护端点均需请求头：`Authorization: Bearer <token>`。

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| `GET` | `/api/health` | 公开（不含 dbPath） | 探活与 schema 版本 |
| `GET` | `/admin` | 页面静态 | 管理面板（需输入 admin token 登录） |
| `GET` | `/api/dashboard` | `admin` | 仪表盘汇总（Agent、最近读写、错误、同步事件） |
| `GET` | `/api/agent` | 已认证 | 当前 Agent 信息 |
| `GET` | `/api/agents` | `admin` | Agent 列表 |
| `POST` | `/api/agents` | `admin` | 新建 Agent |
| `GET/PATCH` | `/api/agents/:id` | `admin` | 查询/更新 Agent（权限、状态 active/disabled） |
| `POST` | `/api/agents/:id/tokens` | `admin` | 签发新 token（仅返回一次明文） |
| `GET` | `/api/tokens` | `admin` | 查看 token 元数据（不含明文与哈希） |
| `POST` | `/api/tokens/:id/revoke` | `admin` | 撤销指定 token（**立即生效**） |
| `GET` | `/api/audit` | `admin` | 审计日志（不记录完整查询文本） |
| `GET` | `/api/events?since=N` | `read` | 同步事件增量游标 |
| `GET` | `/api/stats` | `read` | 统计信息 |
| `POST` | `/api/search` | `search` | 检索；默认 `lexical`，响应包含 `retrieval`、`fallback`、`fallbackReason` |
| `GET/POST` | `/api/memories` | `read` / `create` | 列表 / 新建 |
| `GET` | `/api/recent` | `read` | 最近记忆 |
| `GET/PATCH/DELETE` | `/api/memories/:id` | `read` / `update` / `delete` | 读取 / 更新 / 删除（`DELETE` 需 `?expectedVersion=N`） |
| `POST` | `/api/memories/:id/append` | `update` | 追加（需 `expectedVersion`） |
| `POST` | `/api/memories/:id/archive` | `archive` | 归档（需 `expectedVersion`） |
| `POST` | `/api/memories/:id/restore` | `update` | 恢复（需 `targetVersion` 与 `expectedVersion`） |
| `GET` | `/api/memories/:id/history` | `read` | 版本历史 |
| `GET` | `/api/memories/:id/related` | `read` | 相关记忆 |
| `GET/POST` | `/api/tasks` | `read` / `create` | 列表 / 创建共享协作任务 |
| `GET/PATCH` | `/api/tasks/:id` | `read` / `update` | 读取 / 乐观锁更新任务 |
| `POST` | `/api/tasks/:id/claim` | `update` | 原子抢单 / 续租 / 接管过期租约 |
| `POST` | `/api/tasks/:id/release` | `update` | 释放任务 |
| `POST` | `/api/tasks/:id/complete` | `update` | 完成或提交评审（可选自动交接消息） |
| `GET` | `/api/inbox` | `read` | 当前 Agent 收件箱 |
| `POST` | `/api/messages` | `create` | 发送点对点或广播协作消息 |
| `POST` | `/api/messages/ack` | `read` | 标记消息已读 |
| `GET` | `/api/locks` | `read` | 查看活跃资源锁 |
| `POST` | `/api/locks/acquire` | `update` | 申请/续租/接管过期资源锁（冲突返回 `409 LOCK_HELD`） |
| `POST` | `/api/locks/release` | `update` | 释放资源锁 |
| `GET` | `/api/directory` | `read` | 同 owner 活跃 Agent 协作名录 |
| `PATCH` | `/api/agent/status` | 已认证 | 更新当前 Agent 自身状态与能力标签 |
| `POST` | `/api/tasks/enqueue` | `create` | 入队可派单任务（`task.queued` 事件 + 幂等 `dedupeKey`） |
| `POST` | `/api/tasks/:id/transition` | `update` | 状态机流转（冲突/非法转换返回 `409`） |
| `POST` | `/api/tasks/:id/retry` | `update` | 重试任务（超重试次数返回 `409 MAX_ATTEMPTS_EXCEEDED`） |
| `POST` | `/api/tasks/:id/cancel` | `update` | 取消任务 |
| `POST` | `/api/tasks/:id/review` | `update` | 提交独立审查结论（自审返回 `403 SELF_REVIEW_FORBIDDEN`） |
| `GET` | `/api/tasks/:id/history` | `read` | 读取任务转换审计与运行记录 |
| `GET` | `/api/dispatcher` | `read` | 查看派单器持久化游标与租约状态 |

HTTP 错误码：`401`（未认证/token 无效或已撤销）、`403`（权限不足或不可见）、`404`（未找到）、`409`（`VERSION_CONFLICT`，返回当前记录）、`429`（限流）、`400`（参数错误/缺 `expectedVersion`）。

---

## 3. 安全、权限、凭据与限流

### 身份与可见性
- **身份权威来源**：只从 `AGENT_MEMORY_TOKEN` 解析出的 `agent_id`、`owner_id`、`permissions` 生效；客户端自报参数一律不可信。
- **独立 Token 矩阵**：`admin`、`codex`、`claude-code`、`antigravity`、`deepseek-harness`。
- **可见性策略**（统一在 `src/policy.js` 的 `MemoryPolicy` 中执行）：
  - `global`：同一 `owner_id` 下有 `read/search` 权限的 Agent 可读。
  - `private`：仅 `owner_agent_id` 可读。
  - `restricted`：仅 `owner_agent_id` 和 `allowed_agents` 列表中的同 owner Agent 可读。
  - **`admin` 能力不自动绕过 `private`/`restricted` 可见性**。
  - 只有 `owner_agent_id` 本人可以修改 `visibility` 或 `allowed_agents`。
- **每次调用即时鉴权**：`SharedMemoryHub._refreshAuth()` 在每次操作时重新检查 token 是否撤销/过期、Agent 是否 disabled。

### 凭据存储
- 数据库 `agent_tokens` 表**只保存 SHA-256 哈希**，不保存明文 token。
- 管理员 token 仅保存在 `~/.agent-memory/admin-token.txt`。
- 客户端 MCP 配置（`~/.codex/config.toml`、`~/.gemini/config/mcp_config.json`、`dsh-bundle/cordis.patch.yml` 等）中的 `AGENT_MEMORY_TOKEN` 属敏感文件，不要提交到 Git 或发送到不可信处。

### 限流
- HTTP 管理 API 内置按 token 维度的滑动窗口限流：默认每 60 秒 **120** 次请求（可通过环境变量 `AGENT_MEMORY_RATE_LIMIT` 调整）。
- 请求体上限：1 MiB（超出返回 `400`）。
- 响应安全头：`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`。

---

## 4. Token 轮换与撤销

### 撤销（立即生效）
1. 打开 `http://127.0.0.1:3847/admin` 登录，或通过 admin token 调用：
   - 查询 token ID：`GET /api/tokens?agentId=<agentId>`
   - 撤销：`POST /api/tokens/<tokenId>/revoke`
2. 撤销后，已建立的 MCP 连接在**下一次工具调用**时立即收到 `AUTH_FAILED`，HTTP 调用立即返回 `401`。

### 轮换（零中断建议顺序）
1. 调用 `POST /api/agents/<agentId>/tokens`（如 `{ "label": "rotated-2026-12" }`）签发新 token。
2. 将新 token 写入对应客户端配置的 `AGENT_MEMORY_TOKEN`。
3. 重启对应客户端（或新开会话），调用 `get_agent_info` 确认新身份正常。
4. 撤销旧 token（`POST /api/tokens/<oldTokenId>/revoke`）。

---

## 5. 备份与恢复

### 在线一致性备份（推荐，不锁写）
使用 Node 内置 SQLite backup API：
```powershell
node -e "
import('node:sqlite').then(async ({ DatabaseSync, backup }) => {
  const src = new DatabaseSync('<USER_HOME>/.agent-memory/memory.db');
  await backup(src, '<REPO_DIR>/agent-memory/.backups/manual-backup.db');
  src.close();
  console.log('Backup complete');
});
"
```

### 校验备份完整性
```powershell
node -e "
import('node:sqlite').then(({ DatabaseSync }) => {
  const db = new DatabaseSync('<REPO_DIR>/agent-memory/.backups/manual-backup.db');
  console.log(db.prepare('PRAGMA integrity_check').get());
  console.log('schema:', db.prepare('PRAGMA user_version').get());
  db.close();
});
"
```

### 恢复步骤
1. 停止 `npm run hub` 及所有正在读写数据库的客户端进程（确保 WAL 合并干净）。
2. 先将当前生产 `memory.db`（及可能存在的 `-wal`/`-shm`）改名留作故障现场备份。
3. 在**副本**上通过 `PRAGMA integrity_check` 与 `get_memory_stats` 校验通过后，再将备份文件复制为 `~/.agent-memory/memory.db`。
4. 重启 Hub 与客户端，执行 `health_check` 确认 schemaVersion、total、latestEventSeq 正常。

---

## 6. Embedding Provider 配置说明（已实测本地 fastembed；默认检索仍保持 FTS5）

当前生产库默认 `search_memory` 仍为 **FTS5/BM25 词法检索**，无需联网也无需 API key。本机已部署轻量本地 Embedding 服务（`fastembed` + `onnxruntime`）：

- **模型**：`BAAI/bge-small-zh-v1.5`（512 维，约 90 MB，缓存目录 `D:\fastembed-cache`，默认走 `hf-mirror.com` 镜像）
- **本地服务**：`scripts/local-embed-server.py`（仅绑定 `127.0.0.1:11435`，OpenAI 兼容 `POST /v1/embeddings` 与 `GET /health`）
- **启动服务**：
  ```powershell
  npm run embeddings:server
  # 或指定模型/端口/缓存：
  # python scripts/local-embed-server.py --model BAAI/bge-small-zh-v1.5 --port 11435 --cache-dir D:\fastembed-cache
  ```
- **注册/激活并增量索引记忆**：
  ```powershell
  node bin/embeddings-index.js --provider fastembed --endpoint http://127.0.0.1:11435/v1/embeddings --model BAAI/bge-small-zh-v1.5 --model-version 1 --dimensions 512
  # 强制全量重算加 --force
  ```
- **让 MCP / HTTP 服务启用该 Provider**：设置环境变量（未设置时保持纯 FTS5）：
  - `AGENT_MEMORY_EMBEDDING_PROVIDER=fastembed`（也支持 `ollama` / `local` / `openai`）
  - `AGENT_MEMORY_EMBEDDING_ENDPOINT=http://127.0.0.1:11435/v1/embeddings`（默认）
  - `AGENT_MEMORY_EMBEDDING_MODEL=BAAI/bge-small-zh-v1.5`（默认）
  - `AGENT_MEMORY_EMBEDDING_DIMENSIONS=512`（默认）
- **模型切换与降级**：
  - `setActiveEmbeddingModel(modelId)` 仅在 `embedding_models` 元数据中原子切换激活标记，**不会删除旧模型的向量**，可随时回滚。
  - `reindexEmbeddings({ modelId, force })` 按 `content_hash` 跳过未变更记录；`force: true` 强制全量重算。
  - **安全降级**：任何时候本地服务未启动、报错或没有向量，`search_memory` / `POST /api/search` 都会自动回退到 FTS5，并明确返回 `retrieval: "fts5_bm25_lexical"`、`fallback: true` 及 `fallbackReason`。

---

## 6.5 Phase 3/4A 任务派单器、双模直派与 Worktree 隔离运行

```powershell
# 1) 单任务受控直派预检（零模型调用，校验白名单仓库、分支、状态与身份；token 从文件读取不进命令行历史）
node bin/dispatcher.js `
  --token-file ~/.agent-memory/claude-code-token.txt `
  --task <TASK_ID> `
  --repo <REPO_DIR>/agent-memory `
  --base-branch main `
  --adapter claude `
  --reviewer-agent codex `
  --dry-run

# 2) 确认预检通过后执行单任务直派（默认保留 worktree 与分支；不自动 push/merge/删分支）
node bin/dispatcher.js `
  --token-file ~/.agent-memory/claude-code-token.txt `
  --task <TASK_ID> `
  --repo <REPO_DIR>/agent-memory `
  --base-branch main `
  --adapter claude `
  --reviewer-agent codex `
  --timeout-ms 300000

# 3) 单次队列轮询模式（按游标消费 queued 事件）
$env:AGENT_MEMORY_TOKEN = "<EXECUTOR_AGENT_TOKEN>"
node bin/dispatcher.js `
  --repo <REPO_DIR>/agent-memory `
  --base-branch main `
  --adapter claude `
  --reviewer-agent codex `
  --timeout-ms 300000 `
  --concurrency 1 `
  --once
```

- **双模共存（后台直派 + 手动打开窗口接力，同一份账本互不打架）**：
  - 手动交互任务（`create_task`，`status: open`）绝不会被直派或派单器抢走，等你亲自打开对应 Agent 窗口时由 `memory-recall-hook` 自动提醒。
  - 可派单任务（`enqueue_task`，`status: queued`）既可由总控通过 MCP `dispatch_task` / HTTP `POST /api/tasks/:id/dispatch` / `bin/dispatcher.js --task <id>` 直接拉起无头执行器，也可由你手动打开窗口先 `claim_task` 领走（原子抢单防重做）。
  - 后台派单完成（`succeeded`）或阻塞/失败（`failed`）后，自动向任务创建者与审查者发送 Inbox 通知（严格遵守 `private`/`restricted` 可见性）；同时 `src/recall.js` 在自动召回中注入任务的 `goal`、`worktreeBranch`/`worktreePath`、上轮评审/错误摘要，以及近 24 小时内刚完成未合并的派单任务，确保你随时切回任意 Agent 窗口都能无缝接上上下文。
- **4×4 全互联适配路由与真异构互审（`claude` / `codex` / `dsh` / `agy`）**：
  - `adapter: "auto"`（默认）按执行者身份自动路由：`claude-code → claude`（`claude.exe -p`）、`codex → codex`（`codex.exe exec --sandbox workspace-write`）、`deepseek-harness → dsh`（`DeepSeek Harness.exe --profile headless --permission-mode workspace-write`，`ELECTRON_RUN_AS_NODE=1`、`shell: false`）、`antigravity → agy`（`agy --output-format json --mode auto -p`，通过 `stdin` 传完整任务上下文）。
  - `reviewerAdapter: "auto"`（默认）与 `defaultReviewerAgentId: "auto"` 优先挑选**第三方**（既非调用方也非执行方）已配置的物理只读审查器（Claude `--tools ""`、Codex `--sandbox read-only`、DSH `--permission-mode read-only`、Antigravity `agy --mode plan`），实现真正的跨模型/跨供应商异构互审。
  - 可通过中心配置文件或环境变量 `AGENT_MEMORY_CLAUDE_BIN`、`AGENT_MEMORY_CODEX_BIN`、`AGENT_MEMORY_DSH_DIR`、`AGENT_MEMORY_AGY_BIN` 指定本机路径；未显式设置 `agyBin` 时自动探测 `%LOCALAPPDATA%\agy\bin\agy.exe`（或 `~/.local/bin/agy`）。
- **中心配置与双层防递归护栏（Fail-Closed）**：
  - `AGENT_MEMORY_DISPATCH_CONFIG_FILE`（推荐）：指向一份仅本机可读的 `dispatch-config.json`（包含 `allowedRepos`、`defaultReviewerAgentId`、`maxDepth`、`maxConcurrentDispatches`、二进制路径和 `executorTokensFile`；**绝不保存明文 token**）。4 个客户端的 MCP 配置只需写这 1 行环境变量，且 MCP 每次调用 `dispatch_task` 热加载，修改白名单或安装 `agy` 后无需重启各客户端。
  - `AGENT_MEMORY_DISPATCH_ALLOWED_REPOS`：单变量覆盖允许操作 Git 仓库白名单（`;` 或换行分隔）；白名单为空时 MCP `dispatch_task` 与 HTTP `POST /api/tasks/:id/dispatch` 默认拒绝（`REPO_NOT_ALLOWED` / 403）。
  - `AGENT_MEMORY_EXECUTOR_TOKENS_FILE`：指向仅本机可读的 JSON 映射（`{"claude-code": "...", "codex": "...", "deepseek-harness": "...", "antigravity": "..."}`）；跨 Agent 直派时服务端使用目标 Agent 真实独立 token 鉴权，绝不伪造身份。
  - **实时进度流、后台异步派单与跨进程中途取消（Phase 4D）**：
    - `dispatch_task` / `POST /api/tasks/:id/dispatch` 支持 `background: true`，通过预检并拿到并发槽位后立即返回，避免阻塞对话或触发 MCP 超时。
    - 子进程流式输出实时脱敏落盘至 `<dbDir>/run-logs/<taskId>.{state.json,log}`（单文件上限 2 MiB），支持 MCP `get_task_progress`、HTTP `GET /api/dispatches` / `GET /api/tasks/:id/progress` / `GET /api/tasks/:id/stream`（Bearer SSE，不把 token 放进 URL）以及 `/admin` 面板「实时派单监视器」实时盯盘；严格遵循 `MemoryPolicy` 隔离 `private`/`restricted` 任务。
    - 任意客户端调用 `cancel_task` 或在 `/admin` 点击「取消」都会立即写跨进程取消信号并触发 `AbortController`，秒杀正在跑的后台子进程、释放并发槽位并保留 worktree 现场。
  - **防死循环 / 防套娃双层护栏**：
    1. **深度 & 调用链防环**：向所有无头子进程透传 `AGENT_MEMORY_DISPATCH_DEPTH`、`AGENT_MEMORY_DISPATCH_MAX_DEPTH`（默认 `1`，上限 `5`）与 `AGENT_MEMORY_DISPATCH_CALL_CHAIN`；深度达上限报 `DISPATCH_DEPTH_EXCEEDED`（409），调用链闭环回跳报 `DISPATCH_CYCLE_DETECTED`（409）。
    2. **SQLite 全局并发槽位锁**：利用 `dispatcher_state` 租约槽位（`direct-dispatch-slot-0..N-1`，默认 `maxConcurrentDispatches = 1`），即使子进程 CLI 裁剪环境变量，嵌套二次派单仍会被服务端直接拦截（`DISPATCH_CONCURRENCY_LIMIT` / 429），且进程异常退出后租约到期自动释放不死锁。
    3. 可选 `allowSelfDispatch: false` 禁止深度 0 自己无头调自己（`SELF_DISPATCH_FORBIDDEN` / 403）。
- `AGENT_MEMORY_TOKEN`（或 `--token-file`）必填且不会传入子进程环境或写入日志。
- 默认隔离参数：Executor 使用 `--strict-mcp-config --disable-slash-commands --no-session-persistence --permission-mode acceptEdits` 并显式通过 `--disallowedTools` 拦截 `git push/merge/rebase/branch -D/reset --hard`；Reviewer 默认使用 `--tools ""` + `--disallowedTools "Edit,Write,Bash,NotebookEdit"` 实现物理只读 diff 评审。
- 重试与按轮次反馈透传：
  - `reviewResult` 与执行失败的 `executionResult`/`lastError` 均显式绑定到对应 `attempt` 轮次；`retryTask` 保留并兼容旧版无 `.attempt` 的 `executionResult`（`resetAttempts: true` 时统一清空历史重试上下文）；HTTP `POST /api/tasks/:id/retry` 仅接受显式字段白名单。
  - 崩溃恢复区分阶段：`claimed` 租约过期（尚未开始执行）仅重排队并保留上轮有效评审/错误；`running`/`in_progress` 执行中途崩溃才清空旧评审并把崩溃原因绑定到当前 `attempt`。
  - 新一轮产生结果（进入 `reviewing`、`succeeded` 或执行失败）时自动清空旧 `reviewResult` 与过期上下文，避免第 3 轮拿到第 1 轮过期反馈。
  - `buildExecutionPrompt()` 仅在 `attemptCount > 1` 且 `attempt === attemptCount - 1` 时注入上轮上下文：评审反馈仅在 `verdict` 有效且非 `approved`（`changes_requested` / `rejected`）时注入，否则回退注入上轮执行错误；所有注入文本统一做凭据脱敏与长度截断。
- 失败/超时 Worktree 策略：默认 `cleanupWorktreeOnFailure: false`，失败或超时后会保留 worktree 便于人工排障或重试复用；确定放弃任务时，应先校验路径位于预期 worktree 根目录内，再显式调用清理逻辑移除 worktree（默认保留 `agent-task/*` 分支）。
- 第三方兼容端点费用边界：若 Claude CLI 路由至第三方 Anthropic 兼容端点（如 DeepSeek 兼容模型），stderr 可能出现 `unrecognized_model` 且不输出精确 USD 账单，`--max-budget-usd` 不可替代服务端限额；应以 `--timeout-ms`、`maxAttempts` 与服务商控制台账单/配额作为主要费用防线。
- 运行建议与实测边界：当前仅建议以按需单任务直派（`dispatch_task` / `--task`）或 `--once` 模式做人工触发的受控试运行，**暂不建议开启常驻 daemon 自动派单**；`claude` / `codex` / `dsh` / `agy` 四端异构适配器、防循环护栏及实时进度/SSE/取消链路已通过自动化模拟测试（`node --test` 45/45），但真实付费模型试运行目前仅完成 `claude.exe` 闭环，`codex` / `dsh` / `agy` 的真实模型调用尚待单独批准与试运行验收。
- 模拟与真实试运行分离：`node --test` 与 `node scripts/accept-phase3-claude.mjs --mode mock` 为零费用模拟覆盖；`--mode live --confirm-paid-call` 及小范围真实代码试运行须在可丢弃非生产仓库和临时库中执行，绝不触碰生产库或生产仓库。
- 未配置 `--repo` 时不会擅自对任何目录建 worktree；任务若引用白名单外仓库直接标记 `failed`。
- 合并、推送与删除 `agent-task/*` 分支保留为人工操作。

---

## 7. 排障与客户端状态检查

| 现象 | 可能原因与处理 |
|---|---|
| MCP 启动失败报 `AGENT_MEMORY_TOKEN is required` | 客户端配置缺少 `env.AGENT_MEMORY_TOKEN`，用独立 token 补齐后重启客户端 |
| 某客户端仍看到旧 `memory_*` 工具 | 旧运行进程尚未重启；完全退出该客户端并新开会话 |
| 调用工具报 `AUTH_FAILED` | token 已被撤销、过期，或所属 Agent 被 disabled；检查 `/admin` 或轮换 token |
| 更新报 `VERSION_CONFLICT` | 其他 Agent 已先修改了该记忆；读取返回的 `current` 记录合并后再带新 `expectedVersion` 重试 |
| 删除报 `FORBIDDEN` | 当前 Agent 身份没有 `delete` 权限（默认 `codex` / `claude-code` / `antigravity` / `deepseek-harness` 均无 `delete`） |
| `search_memory` 返回 `fallback: true` | 传入了 `semantic`/`hybrid` 但未启用或未生成对应 Embedding 向量；已安全回退 FTS5 |
| 自动召回没注入 | 检查对应 hook 是否指向 `bin/memory-recall-hook-*.js`；Codex 非托管 hook 需在 `/hooks` 中信任一次 |

---

## 8. 目录与文件清单

```text
agent-memory/
  bin/
    agent-memory.js                     CLI / MCP stdio 入口
    hub-bootstrap.js                    幂等初始化 admin/codex 身份与 token（不打印明文）
    memory-hub.js                       启动本地 HTTP 管理服务与 /admin 面板
    dispatcher.js                       Phase 3 轻量任务派单器守护/单次运行入口
    memory-recall-hook.js               Claude/Codex/DSH 共用自动召回脚本
    memory-recall-hook-antigravity.js   Antigravity PreInvocation hook
    memory-recall-hook-claude.js        Claude Code/Desktop wrapper（hub + claude-code）
    memory-recall-hook-codex.js         Codex wrapper（hub + codex）
  src/
    store.js                            SQLite schema v6、FTS5、版本/历史/审计/事件、embedding 表读写
    collab.js                           多 Agent 协作存储（tasks 状态机、fencing 资源锁、dispatcher 状态、task_runs、信箱）
    dispatcher.js                       事件驱动任务派单器（持久化游标、去重、Leader Lease、崩溃恢复、单任务直派、Inbox 通知）
    direct-dispatch.js                  Phase 4A–4D 4×4 全互联双模受控直派（中心配置热加载、background 异步执行、fail-closed 白名单、防递归/防环/并发槽位护栏、非伪造跨 Agent 执行 token）
    run-progress.js                     Phase 4D 跨进程实时进度跟踪、脱敏流式日志（run-logs）与跨进程中止信号
    worktree.js                         Git worktree 隔离管理（独立分支、只读 diff、绝不 push/merge/删分支）
    adapters.js                         安全子进程封装（流式 onLine/onSpawn）、Adapter Registry（claude / codex / dsh / agy 无头执行与物理只读 Reviewer）
    policy.js                           MemoryPolicy 统一权限与可见性过滤接口
    hub.js                              SharedMemoryHub 统一服务层（认证、策略、检索、embedding 管理）
    hub-tools.js                        新 MCP 工具面（39 个认证 Hub 工具：15 记忆 + 24 协作/派单/实时进度）
    http-server.js                      本地 HTTP API（127.0.0.1、Bearer、限流、安全头）
    admin.html                          本地管理面板 UI
    embeddings.js                       EmbeddingProvider、Registry、OpenAI/Local 适配层、向量/Hybrid 工具
    mcp-server.js                       MCP stdio 服务（强制 token）
    recall.js                           自动召回（按调用 Agent 身份过滤可见性）
    tokenize.js                         中英文与代码标识符分词
    instructions.js                     MCP instructions
    cli.js                              CLI 实现
    paths.js                            默认数据库路径解析
  scripts/
    local-embed-server.py               本地 fastembed HTTP 服务（127.0.0.1:11435）
    accept-phase3-claude.mjs            Phase 3 隔离验收脚本（--mode mock / --mode live --confirm-paid-call）
  test/
    direct-dispatch.test.js             Phase 4A/4B/4C 测试（4×4 全互联、中心配置、防递归/防环/并发槽位、claude/codex/dsh/agy 路由与异构互审、双模保护、HTTP/MCP/CLI 直派）
    worktree-adapters.test.js           Phase 3B 测试（真实 git worktree、成功/失败/超时/取消、防注入、独立只读评审、3 轮防串用）
    dispatcher.test.js                  Phase 3A 测试（游标持久化、去重、并发派单互斥、崩溃恢复、状态机与权限）
    phase2.test.js                      Phase 2 测试（fencing 资源锁、能力名录/匹配、标准 handoff、HTTP/MCP/Hook）
    collab.test.js                      Phase 1 测试（任务依赖、原子抢单、租约接管、私信隔离、MCP/HTTP/Hook）
    embeddings.test.js                  Embedding/模型切换/reindex/Hybrid 降级/隔离/并发冲突/备份恢复
    hub.test.js                         Hub 核心、乐观锁、历史、撤销、隔离
    hub-mcp.test.js                     认证 MCP 工具面测试
    http.test.js                        HTTP API 认证、权限、409、面板
    mcp.test.js                         无 token MCP 启动拒绝
    antigravity-recall-hook.test.js     Antigravity hook 测试
    dsh-recall-plugin.test.js           DSH 自动召回插件测试
    recall.test.js                      自动召回与 hook 输出格式测试
    store.test.js                       底层存储、去重、分词、过期测试
    cli.test.js                         CLI 测试
  docs/
    ARCHITECTURE.md                     架构决策与最新实现状态
    ACCEPTANCE_REPORT.md                真实 Codex 验收报告与 A–J 映射
    OPERATIONS.md                       本手册（API、安全、部署、运维、排障、清单）
  dsh-bundle/                           DeepSeek Harness MCP 配置型 bundle
  dsh-recall-bundle/                    DeepSeek Harness 自动召回 Host 插件
```
