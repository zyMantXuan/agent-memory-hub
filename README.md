# Shared Memory & Collaboration Hub (`agent-memory-hub`)

[![CI](https://github.com/zyMantXuan/agent-memory-hub/actions/workflows/ci.yml/badge.svg)](https://github.com/zyMantXuan/agent-memory-hub/actions/workflows/ci.yml)

Local-first, policy-enforced **Multi-Agent Shared Memory & Collaboration Hub** for AI coding agents (Codex, Claude Code / Claude Desktop, Antigravity, DeepSeek Harness) backed by a single SQLite (WAL) database, authenticated MCP (stdio), atomic task coordination, fencing-token resource locks, capability routing, async handoff messaging, and optional local vector/hybrid search.

- **Single-user, multi-agent isolation** (`owner_id` + `owner_agent_id` + `visibility = global | private | restricted`)
- **Mandatory token auth** for MCP stdio & local HTTP API (only SHA-256 token hashes are stored in SQLite; `admin` does **not** bypass `private`/`restricted` visibility or direct messages)
- **Multi-agent collaboration primitives (Schema v6)**:
  - **Shared task queue & audited state machine** (`queued → claimed → running → reviewing → succeeded | failed | cancelled`) with DAG dependencies (`dependsOn`), `acceptanceCriteria`, `dedupeKey`, `expectedVersion` optimistic locks, immutable `task_transitions`, atomic `claim_task` (`BEGIN IMMEDIATE`), and **expiring leases**
  - **Lightweight task dispatcher & 4×4 mesh dual-mode direct dispatch (`bin/dispatcher.js`, `src/direct-dispatch.js`, `src/run-progress.js`, MCP `dispatch_task` / `get_task_progress`, HTTP `POST /api/tasks/:id/dispatch` / `GET /api/tasks/:id/stream`)**: supports both event-driven queue dispatch (`task.queued`, `task.retry_requested` with persisted cursor, deduplication, Leader Lease, and crash recovery) and controlled any-to-any single-task direct dispatch via a shared centralized config file (`AGENT_MEMORY_DISPATCH_CONFIG_FILE`, hot-reloaded per call, fail-closed `allowedRepos` allowlist, explicit `defaultRepoPath: null` anti-misdispatch guard, zero identity spoofing via server-side executor token files); supports **`background: true` non-blocking execution**, real-time sanitized streaming logs (`<dbDir>/run-logs/`), live progress inspection (`get_task_progress` + `/admin` SSE live monitor), and **cross-process mid-flight cancellation** (`cancel_task` / `/admin` Cancel button); protected by **double anti-recursion guardrails** (env-propagated call depth `maxDepth` + call-chain cycle detection `DISPATCH_CYCLE_DETECTED` AND SQLite-backed global concurrency slot locks `DISPATCH_CONCURRENCY_LIMIT`); **never hijacks manual `open` tasks** and automatically sends Inbox handoff notifications + surfaces Phase 3 branch/worktree/review/recent-completion context in auto-recall hooks so all desktop agent windows stay 100% in sync
  - **Isolated Git worktree execution & true 4-agent heterogeneous read-only review** (`src/worktree.js`, `src/adapters.js`): dedicated `agent-task/<id>` worktree/branch per task without touching the main workspace; pluggable `createAdapterRegistry()` with built-in headless adapters for **Claude Code** (`claude.exe -p`), **OpenAI Codex** (`codex.exe exec --sandbox workspace-write|read-only`), **DeepSeek Harness** (`DeepSeek Harness.exe --profile headless --permission-mode workspace-write|read-only`, `shell: false`), and **Antigravity CLI** (`agy --output-format json --mode auto|plan -p`, prompt via stdin); automatic per-agent adapter routing + 3rd-party-preferring heterogeneous read-only reviewer routing enforcing **no self-review** (`SELF_REVIEW_FORBIDDEN`); **never auto-pushes, auto-merges, or deletes branches**
  - **Soft resource locks with monotonic fencing tokens** (`acquire_lock`, `release_lock`, `list_locks`) with cross-platform path normalization and automatic lock release on task completion
  - **Agent capability directory & presence** (`set_agent_status`, `list_agents_directory`, `matchMyCapabilities` task routing)
  - **Async inbox & structured handoff protocol** (`send_message`, `get_inbox`, `ack_message`, validated `handoff` packets auto-rendered into recipient messages on `complete_task`)
  - **Proactive auto-recall hooks** inject relevant memories, unread handoffs, assigned tasks, and active locks held by other agents at turn start
- **Optimistic concurrency & auditability** (`expectedVersion`, `VERSION_CONFLICT` with current record, immutable version history, restore, audit log, incremental `events` cursor)
- **Honest hybrid retrieval** (default **FTS5/BM25 lexical search** with CJK + code tokenizer; pluggable `fastembed` / Ollama / OpenAI embedding adapters with automatic fallback to FTS5)
- **Verified**:
  - **Simulated CLI & unit/integration tests**: `node --test` **45/45 passing** across Ubuntu & Windows CI (covers Phase 4A–4D 4×4 mesh `claude`/`codex`/`dsh`/`agy` auto-routing & 3rd-party heterogeneous cross-agent review, central `dispatch-config.json` hot-reload & explicit `defaultRepoPath: null`, `background: true` async dispatch, streaming `stream-json`/JSONL progress logs, HTTP SSE `/api/tasks/:id/stream`, cross-process mid-flight cancellation, anti-recursion depth/cycle/SQLite concurrency slot guards, dual-mode manual `open` task preservation, fail-closed repo allowlist, cross-agent non-spoofable executor tokens, recall/inbox handoff interop, per-attempt retry context & redaction, `claimed` vs `running` crash recovery, CLI failure/timeout/cancellation, and self-review prohibition; isolated temp DBs & temp Git repos).
  - **Real headless Claude Code CLI acceptance & pilot**: Verified in isolated temp Git repos & temp DBs (`scripts/accept-phase3-claude.mjs --mode live --confirm-paid-call` 2 live calls + D-drive 3-scenario real coding pilot 7 live calls) — normal completion, review-changes-requested → retry reusing worktree → re-approval, and controlled short timeout all passed with main workspace untouched and task branches preserved.

> **Scope note**: Designed for local multi-agent workflows. Remote ChatGPT Web OAuth/HTTPS MCP connectors, full multi-tenant SaaS features, and automatic git push/merge/branch deletion are intentionally out of scope for v0.7.

---

## Architecture

```mermaid
flowchart LR
  subgraph Agents["Local AI Agents"]
    C[Codex]
    CL[Claude Code / Desktop]
    AG[Antigravity]
    DSH[DeepSeek Harness]
  end

  subgraph Hub["Shared Memory & Collaboration Hub (Node.js >= 22.5)"]
    MCP["MCP stdio Server\n(39 tools · AGENT_MEMORY_TOKEN required)"]
    SVC["SharedMemoryHub\nAuth · Policy · Tasks · Locks · Capabilities · Inbox"]
    DISP["Task Dispatcher + Worktree + CLI Adapters\n(Persisted Cursor · Leader Lease · Isolated Branch · Independent Review)"]
    HTTP["Local HTTP API + /admin\n(127.0.0.1 only · Bearer · Rate Limit)"]
    EMB["Optional Embedding Adapter\n(fastembed / Ollama / OpenAI)"]
  end

  DB[("SQLite (WAL) · Schema v6\nMemories · FTS5 · Tasks · Transitions · Runs · Dispatcher · Locks · Messages · Embeddings")]

  C & CL & AG & DSH -->|stdio + scoped token| MCP
  MCP --> SVC
  DISP --> SVC
  HTTP --> SVC
  SVC --> DB
  SVC -. optional semantic / hybrid .-> EMB
```

Read more in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/OPERATIONS.md](docs/OPERATIONS.md), and [docs/ACCEPTANCE_REPORT.md](docs/ACCEPTANCE_REPORT.md).

---

## Quick Start

### Requirements
- **Node.js >= 22.5** (uses built-in `node:sqlite` with FTS5)
- Optional for local semantic/hybrid search: Python 3.10+ with `fastembed` (`onnxruntime`)

### 1. Install & Test
```bash
npm install
npm test
```

### 2. Initialize Hub & Local Admin Panel
```bash
# Idempotently creates admin and codex identities + local tokens (raw token is never printed)
npm run hub:init

# Start local management API and /admin dashboard (binds strictly to 127.0.0.1:3847)
npm run hub
```
Open `http://127.0.0.1:3847/admin` and sign in with the token written to `~/.agent-memory/admin-token.txt`.

### 3. Connect an MCP Client
Every MCP stdio client must provide its own `AGENT_MEMORY_TOKEN` (unauthenticated startup is rejected):

```json
{
  "mcpServers": {
    "agent_memory": {
      "command": "node",
      "args": ["/path/to/agent-memory/bin/agent-memory.js", "serve-mcp"],
      "env": {
        "AGENT_MEMORY_AGENT": "claude-code",
        "AGENT_MEMORY_DB": "/path/to/.agent-memory/memory.db",
        "AGENT_MEMORY_TOKEN": "<YOUR_AGENT_TOKEN>"
      }
    }
  }
}
```

Example configs for DeepSeek Harness are provided in:
- `dsh-bundle/cordis.patch.example.yml`
- `dsh-recall-bundle/cordis.patch.example.yml`

---

## Security Model

- **Authentication**: Every MCP stdio process and HTTP request requires a Bearer token. Only SHA-256 hashes are stored in `agent_tokens`.
- **Policy Enforcement**: Centralized in `src/policy.js` (`MemoryPolicy`). Server derives `owner_id`, `owner_agent_id`, and `permissions` strictly from the token — never from client-supplied fields.
- **Visibility**:
  - `global`: readable by same-owner agents with `read`/`search`.
  - `private`: readable only by `owner_agent_id`.
  - `restricted`: readable only by `owner_agent_id` and `allowed_agents`.
  - `admin` permission manages agents/tokens and does **not** bypass `private`/`restricted` visibility.
- **Immediate Revocation**: `_refreshAuth()` re-checks revocation, expiry, and agent status on every operation.
- **Loopback Only**: HTTP admin API binds strictly to `127.0.0.1`, sets security headers (`no-store`, `nosniff`, `DENY`, `no-referrer`), limits request bodies to 1 MiB, and rate-limits to 120 req/min per token.

---

## Multi-Agent Collaboration Workflow (Schema v5)

1. **Discover & route by capability**: Agents publish `presence` (`idle/busy/blocked/offline`) and `capabilities` via `set_agent_status`, and discover peers via `list_agents_directory`. Tasks declare `requiredCapabilities` and can be filtered with `matchMyCapabilities=true`.
2. **Create & link tasks**: `create_task` with `dependsOn`, `priority`, `scope`, `visibility`, `requiredCapabilities`, and `relatedMemoryIds`.
3. **Atomic claim with lease**: `claim_task` runs inside SQLite `BEGIN IMMEDIATE` and issues a time-bounded lease (`leaseSeconds`, default 1800s). Concurrent claims return `TASK_ALREADY_CLAIMED`; unfinished prerequisites return `TASK_BLOCKED_BY_DEPS`. Expired leases can be cleanly taken over.
4. **Prevent file collisions with fencing locks**: Before editing shared files/modules, call `acquire_lock(resourceKey, taskId)` (cross-platform path normalization + monotonic `fencingToken`). Concurrent edits get `LOCK_HELD`; task completion automatically releases locks tied to that task.
5. **Structured handoff & session wake-up**: `complete_task` validates standard `handoff` fields (`summary`, `completed`, `filesChanged`, `testStatus`, `blockers`, `nextSteps`, `memoryIds`) and auto-formats a handoff/review inbox message when `handoffToAgent` is set. `bin/memory-recall-hook-*.js` injects memories, unread handoffs, assigned tasks, and active locks held by other agents on turn start.

---

## Phase 3: Task Dispatcher & Git Worktree Isolation

Run the authenticated dispatcher against an explicit local Git repository (never touches your main workspace, never auto-pushes/merges/deletes branches):

```bash
AGENT_MEMORY_TOKEN="<EXECUTOR_AGENT_TOKEN>" node bin/dispatcher.js \
  --repo /path/to/git/repo \
  --base-branch main \
  --adapter claude \
  --reviewer-agent codex \
  --timeout-ms 300000 \
  --concurrency 1 \
  --once
```

- Enqueue tasks via MCP `enqueue_task` or `POST /api/tasks/enqueue` with `goal`, `acceptanceCriteria`, `repoPath`, `baseBranch`, and optional `dedupeKey`.
- Each task runs in its own sibling worktree (`.agent-worktrees/<repo>/task-<id>`) and `agent-task/<id>` branch.
- The independent reviewer adapter reads only the diff (write/shell tools disabled) and cannot be the same agent as the executor (`SELF_REVIEW_FORBIDDEN`).
- Merging, pushing, and deleting branches remain explicit human steps.

---

## Retrieval: FTS5 Default + Optional Local Hybrid Search

`search_memory` (MCP) and `POST /api/search` (HTTP) default to `mode="lexical"` (**SQLite FTS5 + BM25** with CJK unigram/bigram and code-identifier tokenization).

To enable optional local semantic/hybrid search using `fastembed` (`BAAI/bge-small-zh-v1.5`, 512-dim, ~90 MB):

```bash
pip install fastembed
npm run embeddings:server
# In another terminal, register, activate and index active memories:
node bin/embeddings-index.js \
  --provider fastembed \
  --endpoint http://127.0.0.1:11435/v1/embeddings \
  --model BAAI/bge-small-zh-v1.5 \
  --model-version 1 \
  --dimensions 512
```

Set `AGENT_MEMORY_EMBEDDING_PROVIDER=fastembed` in the MCP/HTTP server environment to enable `mode="semantic"` and `mode="hybrid"`. If the embedding server is unavailable or unconfigured, search automatically falls back to FTS5 and reports `fallback: true` with `fallbackReason`.

---

## Project Layout

```text
agent-memory/
  bin/                  CLI, MCP stdio entry, bootstrap, hub server, dispatcher, recall hooks, embeddings indexer
  src/                  store, collab, dispatcher, direct-dispatch, run-progress, worktree, adapters, policy, hub, hub-tools, http-server, admin UI, embeddings, recall, tokenize
  scripts/              local-embed-server.py, accept-phase3-claude.mjs
  test/                 45 node:test tests (isolated temp DBs & temp git repos)
  .github/workflows/    CI (Node 24 on Ubuntu + Windows + secret safety check)
  docs/                 ARCHITECTURE.md, PROJECT_FRAMEWORK.md, OPERATIONS.md, ACCEPTANCE_REPORT.md
  dsh-bundle/           DeepSeek Harness MCP bundle + example config
  dsh-recall-bundle/    DeepSeek Harness auto-recall plugin + example config
```

## License

[MIT](LICENSE)
