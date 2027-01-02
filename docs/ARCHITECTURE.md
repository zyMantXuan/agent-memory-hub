# Shared Memory Hub 架构设计

> 状态：2026-12-26，按用户最新架构决策更新。
> 部署目标：**本地 Codex + 本地多 Agent**。ChatGPT 网页版的自定义 MCP/OAuth/HTTPS 接入不在本期范围；不得把本地 Codex 连接表述为 ChatGPT 已连接。

## 1. 范围与原则

Shared Memory Hub 在现有 `agent-memory` 上增量升级，继续使用同一份 SQLite 数据库、现有 MCP stdio 和自动召回链路，优先保证：

- 架构简单：一个 SQLite 数据库、一个共享服务层、一个权限策略接口。
- 权限明确：服务端从凭据解析 Agent 身份，所有读取、写入、历史和管理操作都走策略检查。
- 数据安全：私有记忆严格隔离；凭据只以哈希形式入库；不把密钥写进记忆。
- 记忆一致：更新必须带 `expectedVersion`，冲突返回当前版本；每个写入生成历史与同步事件。
- 可持续扩展：数据带 `owner_id`；权限策略与业务逻辑分离；Embedding 是可选插件，不影响基础读写。
- 不夸大：当前检索是 FTS5/BM25，不是语义检索；尚未实现的远程连接和 Embedding 服务明确标为未实现。

## 2. 组件

```text
本地 Agent（Claude / DSH / Antigravity / Codex）
        │  stdio MCP + Agent Token
        ▼
  MCP 服务入口（新 Hub 工具；旧工具仅作迁移兼容）
        │
        ▼
  SharedMemoryHub 统一服务层
        ├── AgentAuth：token → agent_id → owner_id / permissions
        ├── MemoryPolicy：可见性 + 能力检查（可替换策略接口）
        ├── 版本/冲突/历史/审计/事件
        └── 检索：FTS5（未来可接 Embedding Provider / Hybrid）
        │
        ▼
  SQLite（WAL） memory.db
        ▲
        │  Bearer Token（仅本机 127.0.0.1）
  本地管理 HTTP API + 管理面板
```

自动召回脚本是本地只读辅助路径：按调用 Agent 的身份应用同一可见性过滤，只把允许看到的记忆注入模型上下文。

## 3. 决策一：检索架构

### 3.1 第一阶段

- `search_memory` 使用 SQLite FTS5 + BM25 词法检索，并可叠加重要性、时效、置信度重排。
- 所有工具描述、管理面板和文档必须称其为“关键词/全文检索”，**不得称为语义搜索**。
- 基础记忆的 create/get/update/archive、版本历史、审计和权限检查不依赖 Embedding。

### 3.2 Embedding Provider 接口（预留）

统一接口位于 `src/embeddings.js`：

```text
EmbeddingProvider
  name              provider 标识
  model             模型名称
  modelVersion      模型版本
  dimensions        向量维度
  embed(texts)      返回向量数组（可异步）
  isAvailable()     可选能力探测
```

- 实现通过注册表登记；后续分别提供 OpenAI Embeddings 与本地模型实现。
- 模型元数据写入 `embedding_models`（provider、model、model_version、dimensions）。
- 向量按 `(memory_id, model_id)` 存入 `memory_embeddings`，并记录内容哈希，便于检测过期、换模型、批量重新生成。
- 后续检索模式：`lexical`（当前默认）、`semantic`、`hybrid`。只有 Embedding 真的生成并参与排序时才可标为 semantic/hybrid。
- 更换模型不删除旧模型记录，先生成新向量，再原子切换默认模型；Embedding 失败不影响基础 CRUD。

**当前状态**：FTS5 已实现；Provider 接口与存储结构为预留；OpenAI/本地 Embedding 实现、向量生成和 Hybrid Search **尚未实现**。

## 4. 决策二：单用户、多 Agent 隔离

### 4.1 两个所有权维度

- `owner_id`：单用户主体/未来租户的所有者标识。当前唯一默认值为 `local-user`；不把这个字符串硬编码进各业务模块，统一从请求上下文取得。
- `owner_agent_id`：写入或拥有这条记忆的 Agent。它用于隔离私有数据，与 `source_agent`（来源署名/原始写入者）分开保存。

### 4.2 可见性（替代旧的 shared/private/admin）

统一使用 `visibility` 字段，取值为：

| 可见性 | 读取范围 | 说明 |
|---|---|---|
| `global` | 同一 `owner_id` 下、具有 read/search 权限的任意已认证 Agent | 用户授权的共享记忆；仍受能力权限约束 |
| `private` | 仅 `owner_agent_id` 对应的 Agent | 不同 Agent 的私有记忆严格隔离；管理员能力不自动绕过私有可见性 |
| `restricted` | `owner_agent_id` 以及 `allowed_agents` 中列出的同 owner Agent | 显式授权列表；不能由客户端自行声称身份 |

- 新建记忆时 `owner_agent_id` 强制等于认证身份，`owner_id` 来自认证上下文，客户端不能自报。
- `private` 不能被其他 Agent 通过 get/search/list/history 读取；`restricted` 只对 allowlist 可见。
- 只允许 `owner_agent_id` 本人修改 `visibility` 或 `allowed_agents`；修改时校验所列 Agent 存在、启用且属于同一 owner。
- `global` 是否允许其他 Agent 修改：需要同时具有 update/archive 能力并通过可见性检查。自身私有记忆的修改必须有 update 能力。

### 4.3 认证与能力权限

- 每个 Agent 有独立 `agent_id` 和认证凭据。当前本地 MCP 使用 Bearer Token；每个 token 入库只保存 SHA-256 哈希，可撤销、过期、轮换；原始 token 只保存在受保护的本机配置/管理员文件中。
- 凭据解析出的 `permissions` 是服务端权威来源，客户端传入的 agent 参数一律不可信。
- 能力：`read`、`search`、`create`、`update`、`archive`、`delete`、`admin`。
- `admin` 只用于 Agent/Token 管理和系统配置；**不覆盖记忆的内容可见性策略**。
- 每次服务调用都重新检查 token 是否已撤销/过期、Agent 是否 disabled，使撤销对已建立连接立即生效。
- 目标状态下所有 MCP Agent 都使用独立 token。迁移期间旧的无 token stdio 通道仅作为兼容路径，不能读取私有/受限记忆，并应在完成各客户端配置后关闭；不能以旧通道仍可用为由宣称权限隔离已完成。

### 4.4 策略接口

权限判断集中在 `src/policy.js` 的 `MemoryPolicy`，业务模块只调用：

```text
authorize(principal, action, resource) → { allowed, reason }
assertAllowed(principal, action, resource)
readFilter(principal) → SQL 条件/参数（供 search/list 使用）
canChangeVisibility(principal, resource)
canSetAllowedAgents(principal, resource, allowedAgents)
```

- `principal` = `{ ownerId, agentId, permissions }`，只来自认证上下文。
- `resource` = 记忆的 `{ owner_id, owner_agent_id, visibility, allowed_agents }`。
- 单用户逻辑只出现在默认 owner 的 bootstrap 配置中，不在各业务模块中判断“是否只有一个用户”。
- 将来增加多用户/租户时，由身份层解析不同的 `owner_id`，替换策略实现/扩展条件；现有表已带 owner 列，不需要推翻数据库模型。

## 5. 决策三：未来扩展

- 暂不实现完整多租户管理界面、计费、配额或跨租户协作。
- `memories`、`agents` 以及历史/审计/事件记录预留 `owner_id`；所有查询带 owner 过滤。
- Agent/Token 管理按 owner 范围查询；未来多用户可增加用户档案、订阅和租户配置，不改变记忆与权限的核心模型。
- 策略引擎是接口化的，单用户只是当前唯一的 owner 配置，而不是写死在 store/hub 中的分支。

## 6. 数据模型（目标 schema v3）

`memories` 在 v2 基础上：

- 重命名/迁移 `access_level` → `visibility`；取值 `global|private|restricted`。
- 增加 `owner_id TEXT NOT NULL DEFAULT 'local-user'`。
- 增加 `owner_agent_id TEXT`（默认回填源 Agent）。
- 增加 `allowed_agents TEXT NOT NULL DEFAULT '[]'`（JSON 数组）。
- 保留 `source_agent`（实际存储列 `agent`）、`category`、`version`、`related_memory_ids`、`confirmed`、`access_level` 旧值只用于迁移映射：shared→global、private→private、admin→restricted（并仅 owner 可读）。

新增：

- `embedding_models(id TEXT PRIMARY KEY, provider TEXT, model TEXT, model_version TEXT, dimensions INTEGER, created_at TEXT, metadata TEXT)`
- `memory_embeddings(memory_uid TEXT NOT NULL, model_id TEXT NOT NULL, content_hash TEXT NOT NULL, vector BLOB NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(memory_uid, model_id))`

`agents` 增加 `owner_id`。`memory_history`、`audit_log`、`events` 增加 `owner_id` 以支持未来按 owner 分区查询（当前默认 `local-user`）。

版本、历史、审计、事件：

- 每次 create/update/append/archive/restore 生成不可变历史快照和 `events` 序号；update/append/archive/restore 必须提供 `expectedVersion`。
- `VERSION_CONFLICT` 返回当前版本与当前记录；不允许无提示覆盖。
- 硬删除需 `delete` 能力且通过可见性检查；历史保留删除快照。
- 读操作记录审计（不记录完整查询文本以降低敏感信息扩散）。

## 7. 接口与部署

- **MCP（本地 Codex 使用）**：认证工具面 `search_memory/get_memory/list_memories/get_recent_memories/get_related_memories/create_memory/update_memory/append_memory/archive_memory/delete_memory/restore_memory/get_memory_history/get_memory_stats/get_agent_info/health_check`。旧 `memory_*` 工具只保留给兼容迁移，不能访问私有/受限内容。
- **HTTP 管理 API**：仅绑定 `127.0.0.1`，`Authorization: Bearer <token>`；管理操作需 admin，普通读取按 token 的能力与可见性过滤；当前无 TLS/OAuth，不暴露公网。
- **管理面板**：`/admin`，使用管理员 token 登录，显示 Agent、权限、在线状态、Codex 连接、记忆统计、最近读写、错误、同步事件；显示“ChatGPT Web 未配置”而不是假装已连接。
- **检索工具行为**：当前 `search_memory` 明确返回 `fts5_bm25_lexical`；不会把词法结果标成语义结果。

## 8. 迁移与实施顺序

1. 备份数据库与源码（已完成：`agent-memory/.backups/hub-v2-20261226-170200`）。
2. 更新本架构文档（本文）。
3. 实现 schema v3（visibility/owner/allowed_agents/embedding 表）；在备份副本验证后升级生产库。
4. 实现 `MemoryPolicy` 与认证上下文 owner_id；Hub/store/MCP/HTTP 全部改用策略接口；补私有/受限隔离测试。
5. 实现 Embedding Provider 接口与模型元数据/向量表（不启用检索依赖）；更新 API 返回的检索方式说明。
6. 为所有仍使用旧工具的本地 Agent 分配独立 token 并切换 MCP 配置；旧通道只保留只读/共享兼容并最终停用。
7. 完成真实 Codex 读写验收、管理面板实测、文档与记忆回写；诚实标注 ChatGPT Web、语义检索等未实现项。

## 9. 当前实现状态（2026-12-29 v0.6 / schema v6 更新）

已按本决策实现并在测试库及生产库验证：

- **schema v6（2026-12-29 无损升级）**：在 schema v5 基础上新增 `task_transitions`（不可变状态转换审计表）、`dispatcher_state`（持久化事件游标与 Leader Lease）、`dispatcher_processed_events`（事件级幂等去重表）、`task_runs`（执行/审查运行记录表），并为 `tasks` 增加 `goal`、`acceptance_criteria`、`repo_path`、`base_branch`、`reviewer_agent_id`、`source_event_seq`、`dedupe_key`、`attempt_count`、`max_attempts`、`last_error`、`worktree_path`、`worktree_branch`、`base_commit`、`head_commit`、`execution_result`、`review_result` 列。已在备份副本（`.backups/hub-v5-pre-v6-20261229/memory.db`）验证 v5 → v6 无损迁移后再升级生产库。
- **Phase 3A（任务队列与持久化游标派单器，`src/dispatcher.js`）**：
  - 严格区分普通 Hub 事件与派单事件：仅消费 `task.queued` / `task.retry_requested`，跳过 `memory.*` / `message.*` / `lock.*` 等非任务事件并正常推进游标。
  - 持久化 `last_event_seq` + `dispatcher_processed_events` 去重 + `dedupeKey` 任务去重 + Leader Lease 并发派单防护 + 崩溃租约超时自动回收与重试上限保护。
  - 显式状态机（`queued → claimed → running → reviewing → succeeded | failed | cancelled`，并兼容 Phase 1/2 状态），终态不可逆；每次状态变更写入 `task_transitions`；错误信息和子进程日志自动脱敏 `amem_` / `sk-` / `gho_` / `Bearer`。
  - 强制服务端鉴权（不信任自报 `agent`）、私有任务隔离及 `SELF_REVIEW_FORBIDDEN` 禁止自审。
- **Phase 3B（Git Worktree 隔离 + 无头 CLI & 独立 Reviewer Adapter，`src/worktree.js` / `src/adapters.js` / `bin/dispatcher.js`）**：
  - `GitWorktreeManager`：校验真实 Git 根目录与 `baseBranch`，在独立 sibling worktree 与 `agent-task/<id>` 分支执行，**绝不修改主工作区、绝不自动 push/merge 或删除分支**；重试可复用已有 worktree，清理目录时保留分支给人工审核。
  - `runSubprocess` 强制 `shell: false`、超时终止、AbortSignal 取消、输出字节上限和环境变量 token 剥离。
  - 首版无头 CLI Adapter 对接 Claude Code（`createClaudeExecutorAdapter` / `createClaudeReviewerAdapter`，通过 `stdin` 传 prompt，`--strict-mcp-config --disable-slash-commands --no-session-persistence` 隔离运行；Reviewer 附加 `--tools ""` + `--disallowedTools "Edit,Write,Bash,NotebookEdit"` 约束物理只读审查）。
- **多 Agent 协作底座（Phase 1 + Phase 2，`src/collab.js`）**：共享任务板、单调递增 `fencing_token` 软资源锁、Agent 能力名录与状态、异步信箱与自动召回 Hook。
- `src/policy.js` 的 `MemoryPolicy`：能力权限 + 可见性策略统一检查；`readFilter(principal, alias)` 同时保护 `memories` 与 `tasks`。**admin 能力不自动绕过 private/restricted 可见性与点对点私信。**
- **4×4 全互联双模受控直派、防递归护栏与实时进度可观测（Phase 4A–4D，v0.7.0，`src/direct-dispatch.js`、`src/run-progress.js`、`src/adapters.js`、`src/recall.js`、`src/dispatcher.js`、`src/admin.html`）**：
  - 保留全部手动交互窗口工作流（`open` 任务绝不被后台直派抢走；已手动 `claim_task` 的任务不被重复派发），同时开放任意客户端通过统一中心配置 `AGENT_MEMORY_DISPATCH_CONFIG_FILE`（每次 `dispatch_task` 热加载，支持 `defaultRepoPath: null` 防空仓库误派，不存明文 token）调用单任务直派：MCP `dispatch_task`（支持 `background: true` 非阻塞后台执行）、HTTP `POST /api/tasks/:id/dispatch`、CLI `bin/dispatcher.js --task <id> [--config <file>] [--dry-run] [--token-file <path>]`。
  - **实时进度流 + 跨进程中途取消**：`src/run-progress.js` 将子进程流式输出（Claude `stream-json --verbose`、Codex `--json`、Agy `stream-json`、DSH stdout/stderr）实时脱敏汇总并写入 `<dbDir>/run-logs/<taskId>.{state.json,log}`；MCP `get_task_progress`、HTTP `GET /api/dispatches` / `GET /api/tasks/:id/progress` / `GET /api/tasks/:id/stream`（Bearer 鉴权 SSE）与 `/admin`「实时派单监视器」均按 `MemoryPolicy` 严格过滤可见性（private 任务对其他 Agent 与 admin 均不可见）；任意客户端或 `/admin` 调用 `cancel_task` / `POST /api/tasks/:id/cancel` 均可跨进程立即终止运行中的无头子进程并释放并发槽位。
  - 内置 4 套无头执行与物理只读审查适配器并按目标 Agent 自动路由：`claude-code → claude`（`claude.exe -p --output-format stream-json --verbose`）、`codex → codex`（`codex.exe exec --sandbox workspace-write|read-only --json`）、`deepseek-harness → dsh`（`DeepSeek Harness.exe --profile headless --permission-mode workspace-write|read-only`，`shell: false`）、`antigravity → agy`（`agy --output-format stream-json --mode auto|plan -p`，stdin 传正文）；`defaultReviewerAgentId: "auto"` 优先挑选不同于调用方与执行方的第三方异构只读审查器。
  - **双层防死循环/防套娃护栏**：1) 环境变量透传 `AGENT_MEMORY_DISPATCH_DEPTH` / `AGENT_MEMORY_DISPATCH_MAX_DEPTH`（默认 `1`）与 `AGENT_MEMORY_DISPATCH_CALL_CHAIN`，拦截嵌套套娃（`DISPATCH_DEPTH_EXCEEDED`）与闭环回跳（`DISPATCH_CYCLE_DETECTED`）；2) SQLite 租约槽位（`direct-dispatch-slot-0..N-1`，默认 `maxConcurrentDispatches = 1`），即使子进程 CLI 裁剪环境变量，服务端仍阻断嵌套并发派单（`DISPATCH_CONCURRENCY_LIMIT`）。
  - 强制 fail-closed 仓库白名单（`allowedRepos`）、无身份伪造的跨 Agent 执行器 token 文件映射（`executorTokensFile`，仅服务端本地文件读取），以及后台执行完成/阻塞自动发送 Inbox Handoff 通知 + `src/recall.js` 注入 `goal`/分支/worktree/评审错误与近 24 小时刚完成未合并的派单任务。
- **回归测试与真实 CLI 验收**：MCP 共 **39 个认证工具**（15 记忆 + 24 协作/派单/实时进度）；模拟与单元/集成测试 `node --test` **45/45 通过**（CI 覆盖 Ubuntu + Windows Node 24）；2026-12-29 已在独立 `%TEMP%` 与 D 盘可丢弃 Git 仓库完成**真实 `claude.exe 2.1.357` 隔离闭环验收与 3 场景试运行**（2 次 + 7 次真实调用，主工作区零修改、任务分支保留）；Codex / DSH / `agy` 适配器已通过完整自动化模拟测试与 12/12 全 4×4 边真实路径零费用 `dryRun` 验证（真实付费执行待另行批准试运行）。
- MCP stdio 已强制要求 Agent token；无 token 启动会拒绝。Codex、Claude Code、Antigravity、DeepSeek Harness 与 admin 都已有独立 agent_id、scoped permissions 和 token；各自配置已更新；自动召回按调用 Agent 的身份进行可见性过滤并改用 Hub 工具措辞。
- 管理 HTTP API 和 `/admin` 面板已切到新 schema/visibility；面板明确显示当前只配置本地 Codex，不宣称 ChatGPT Web 已连接。
- `src/embeddings.js` 已提供 `EmbeddingProvider`/`EmbeddingRegistry`/`OpenAIEmbeddingProvider`/`LocalEmbeddingProvider` 适配层与向量/Hybrid 工具；`src/store.js` 与 `src/hub.js` 已接入 `embedding_models`/`memory_embeddings` 持久化、原子模型切换、按 `content_hash` 增量/强制 reindex 和不可用自动降级回 FTS5。生产环境默认保持 `fts5_bm25_lexical`（未启用真实语义检索）。
- 运维、API、安全、凭据、限流、备份恢复、Token 轮换/撤销与完整文件清单已补齐至 [OPERATIONS.md](OPERATIONS.md)。

仍待完成 / 明确限制：

- **真实 Codex Agent 验收已完成（2026-12-26 19:20 左右）**：在 Codex 桌面 App 的 **Codex 模式**（不是 ChatGPT 模式）新会话中，真实 Codex 通过认证的 `agent_memory` MCP 工具完成了 `get_agent_info`（返回 `agent id: codex`、权限 read/search/create/update/archive、`CODEX_MCP_OK`）、`create_memory`（memory `60d08d13-3b82-4350-be48-e64d91d03c08`，version 1，sourceAgent codex，`CODEX_WRITE_OK`）、`update_memory`（expectedVersion=1 → version 2、title 更新、importance 5，`CODEX_EDIT_OK`）和 `search_memory`（count 3，首条为验收记忆 version 2，`CODEX_SEARCH_OK`）。审计中 actor=codex 有 create/update 记录，权限与返回值由 Hub 记录交叉核对。此前 CLI 验证的网络超时/免费账号默认模型不支持记录见验收报告。
- **旧进程的过渡限制**：升级后已验证新启动的 DSH（agent deepseek-harness）和真实 Codex Codex 模式加载了强制 token 的新 server 并连接到 Hub；仍运行的旧 Claude/Antigravity MCP 子进程需重启对应 App/会话才会加载新 token/工具。旧进程在重启前可能不执行新可见性策略；当前生产库 37 条记忆中尚无 private/restricted 数据。DSH 当前会自动接入新工具，无需手动重启。
- **本地 Embedding 服务已完成部署与实测（2026-12-26 晚）**：放弃 2.0 GB 的 Windows Ollama 安装包，改为复用本机 Python 3.12（已装 `onnxruntime`）+ `fastembed 0.10.0` + `BAAI/bge-small-zh-v1.5`（512 维，约 90 MB，缓存于 `D:\fastembed-cache`）。本地服务 `scripts/local-embed-server.py` 仅监听 `127.0.0.1:11435`，已完成生产库备份（`.backups/hub-v3-pre-embed-20261226`）并为 37 条活跃记忆生成向量（`fastembed::BAAI/bge-small-zh-v1.5::1::512`）；已实测 `lexical` / `semantic` / `hybrid` 三种检索均正常返回（`fallback: false`）。默认检索仍保持 `fts5_bm25_lexical`；未配置 `AGENT_MEMORY_EMBEDDING_PROVIDER=fastembed` 或本地服务未启动时自动安全降级回 FTS5。
- **Antigravity 实时验证已完成（2026-12-26 19:37）**：新会话已加载 v3 认证 MCP，`get_agent_info` 返回 `id: "antigravity"`、`ownerId: "local-user"`、`permissions: ["read","search","create","update","archive"]`，`health_check` 返回 `schemaVersion: 3`、`total: 37`。
- **Phase 3 明确限制**：首版无头 CLI Adapter 仅对接 Claude Code（本机 `claude.exe 2.1.357`，经 `~/.claude/settings.json` 走 DeepSeek 兼容端点），Codex CLI 未安装且不在首版范围；CLI 非零退出、超时、取消与 review 阻塞重试路径由模拟无头 CLI 自动化测试（36/36）验证，真实 `claude.exe` 仅在隔离临时仓库验证了 1 轮低风险成功闭环（未对生产仓库启动 agent）。Phase 3 刻意**不自动 push、merge 或删除用户分支**，合并与推送保留为人工步骤。
- ChatGPT Web 远程 MCP/OAuth/HTTPS、完整多用户/租户业务逻辑不在本期范围。
- 唯一新增的真实 Codex 验收记忆 `60d08d13-3b82-4350-be48-e64d91d03c08` 为 global；尚无 private/restricted 生产数据。私有/受限隔离由自动化测试验证。
- 真实 Codex 的 `delete_memory` 尝试被 Codex 客户端的工具审批提示拦截并拒绝，因此没有执行到服务端；服务端 `FORBIDDEN` 删除拒绝由自动化测试验证。交付报告见 [ACCEPTANCE_REPORT.md](ACCEPTANCE_REPORT.md)。
