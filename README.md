# Shared Memory & Collaboration Hub (`agent-memory-hub`)

Local-first, policy-enforced **Multi-Agent Shared Memory & Collaboration Hub** for AI coding agents (Codex, Claude Code / Claude Desktop, Antigravity, DeepSeek Harness) backed by a single SQLite (WAL) database, authenticated MCP (stdio), atomic task coordination, async handoff messaging, and optional local vector/hybrid search.

- **Single-user, multi-agent isolation** (`owner_id` + `owner_agent_id` + `visibility = global | private | restricted`)
- **Mandatory token auth** for MCP stdio & local HTTP API (only SHA-256 token hashes are stored in SQLite; `admin` does **not** bypass `private`/`restricted` visibility or direct messages)
- **Multi-agent collaboration primitives (Schema v4)**:
  - **Shared task board** with DAG dependencies (`dependsOn`), `expectedVersion` optimistic locks, atomic `claim_task` (`BEGIN IMMEDIATE`), and **expiring leases** so crashed agents never deadlock work
  - **Async inbox & structured handoffs** (`send_message`, `get_inbox`, `ack_message`, plus automatic handoff/review delivery on `complete_task`)
  - **Proactive auto-recall hooks** inject both relevant memories and each agent's pending unread handoffs & assigned tasks at turn start
- **Optimistic concurrency & auditability** (`expectedVersion`, `VERSION_CONFLICT` with current record, immutable version history, restore, audit log, incremental `events` cursor)
- **Honest hybrid retrieval** (default **FTS5/BM25 lexical search** with CJK + code tokenizer; pluggable `fastembed` / Ollama / OpenAI embedding adapters with automatic fallback to FTS5)
- **Verified**: `node --test` **25/25 passing** (temp DBs, zero pollution of production memories)

> **Scope note**: Designed for local multi-agent workflows. Remote ChatGPT Web OAuth/HTTPS MCP connectors and full multi-tenant SaaS features are out of scope for v0.4.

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
    MCP["MCP stdio Server\n(25 tools · AGENT_MEMORY_TOKEN required)"]
    SVC["SharedMemoryHub\nAgentAuth · MemoryPolicy · Tasks & Leases · Inbox"]
    HTTP["Local HTTP API + /admin\n(127.0.0.1 only · Bearer · Rate Limit)"]
    EMB["Optional Embedding Adapter\n(fastembed / Ollama / OpenAI)"]
  end

  DB[("SQLite (WAL) · Schema v4\nMemories · FTS5 · Tasks · Messages · Events · Embeddings")]

  C & CL & AG & DSH -->|stdio + scoped token| MCP
  MCP --> SVC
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

## Multi-Agent Collaboration Workflow (Schema v4)

1. **Create & link tasks**: `create_task` with `dependsOn`, `priority`, `scope`, `visibility`, and `relatedMemoryIds`.
2. **Atomic claim with lease**: `claim_task` runs inside SQLite `BEGIN IMMEDIATE` and issues a time-bounded lease (`leaseSeconds`, default 1800s). Concurrent claims return `TASK_ALREADY_CLAIMED`; unfinished prerequisites return `TASK_BLOCKED_BY_DEPS`. If an agent crashes and its lease expires, another agent can take over cleanly.
3. **Optimistic updates & handoff**: `update_task` / `release_task` / `complete_task` require `expectedVersion`. Passing `handoffToAgent` to `complete_task` automatically delivers a structured `handoff` or `review` message to that agent's inbox.
4. **Proactive session wake-up**: `bin/memory-recall-hook-*.js` injects relevant memories **and** that agent's unread inbox handoffs / assigned tasks on turn start while strictly enforcing `MemoryPolicy` isolation.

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
  bin/                  CLI, MCP stdio entry, bootstrap, hub server, recall hooks, embeddings indexer
  src/                  store, collab, policy, hub, hub-tools, http-server, admin UI, embeddings, recall, tokenize
  scripts/              local-embed-server.py (loopback-only fastembed HTTP server)
  test/                 25 node:test tests (isolated temp DBs)
  docs/                 ARCHITECTURE.md, OPERATIONS.md, ACCEPTANCE_REPORT.md
  dsh-bundle/           DeepSeek Harness MCP bundle + example config
  dsh-recall-bundle/    DeepSeek Harness auto-recall plugin + example config
```

## License

[MIT](LICENSE)
