import crypto from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ensureParentDir, resolveDbPath } from './paths.js';
import { decodeVector, embeddingModelId, encodeVector } from './embeddings.js';
import { tokenize } from './tokenize.js';

export const MEMORY_KINDS = Object.freeze([
  'fact',
  'preference',
  'project',
  'procedure',
  'episode',
  'summary',
]);

export const MEMORY_STATUSES = Object.freeze(['active', 'archived']);

export const MEMORY_CATEGORIES = Object.freeze([
  'User_Profile',
  'User_Preferences',
  'Project_Memory',
  'Agent_Memory',
  'Task_Memory',
  'Knowledge_Memory',
  'Decision_Memory',
  'Workflow_Memory',
]);

export const MEMORY_VISIBILITIES = Object.freeze(['global', 'private', 'restricted']);

export const AGENT_PERMISSIONS = Object.freeze([
  'read',
  'search',
  'create',
  'update',
  'archive',
  'delete',
  'admin',
]);

export const KIND_DEFAULT_CATEGORY = Object.freeze({
  fact: 'Knowledge_Memory',
  preference: 'User_Preferences',
  project: 'Project_Memory',
  procedure: 'Workflow_Memory',
  episode: 'Task_Memory',
  summary: 'Agent_Memory',
});

const KIND_SET = new Set(MEMORY_KINDS);
const STATUS_SET = new Set(MEMORY_STATUSES);
const CATEGORY_SET = new Set(MEMORY_CATEGORIES);
const VISIBILITY_SET = new Set(MEMORY_VISIBILITIES);
const PERMISSION_SET = new Set(AGENT_PERMISSIONS);
const CONTENT_MAX = 50_000;
const TITLE_MAX = 200;
const SCOPE_MAX = 120;
const TAG_MAX = 64;
const TAG_COUNT_MAX = 20;
const SEARCH_LIMIT_MAX = 100;
const LIST_LIMIT_MAX = 200;
const RECENCY_HALF_LIFE_DAYS = 45;

function nowIso() {
  return new Date().toISOString();
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function normalizeKind(value) {
  const kind = String(value ?? 'fact').trim().toLowerCase();
  if (!KIND_SET.has(kind)) {
    throw new Error(`Invalid kind "${value}". Expected one of: ${MEMORY_KINDS.join(', ')}`);
  }
  return kind;
}

function normalizeCategory(value, kind = 'fact') {
  if (value === undefined || value === null || String(value).trim() === '') {
    return KIND_DEFAULT_CATEGORY[normalizeKind(kind)] ?? 'Knowledge_Memory';
  }
  const raw = String(value).trim();
  if (CATEGORY_SET.has(raw)) return raw;
  const key = raw.toLowerCase().replace(/[\s-]+/g, '_');
  const match = MEMORY_CATEGORIES.find((category) => category.toLowerCase() === key);
  if (!match) {
    throw new Error(`Invalid category "${value}". Expected one of: ${MEMORY_CATEGORIES.join(', ')}`);
  }
  return match;
}

function normalizeVisibility(value) {
  if (value === undefined || value === null || String(value).trim() === '') return 'global';
  const level = String(value).trim().toLowerCase();
  if (!VISIBILITY_SET.has(level)) {
    throw new Error(`Invalid visibility "${value}". Expected one of: ${MEMORY_VISIBILITIES.join(', ')}`);
  }
  return level;
}

function normalizeAllowedAgents(value) {
  if (value === undefined || value === null || value === '') return [];
  let raw = value;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { raw = raw.split(','); }
  }
  if (!Array.isArray(raw)) throw new Error('allowedAgents must be an array of agent ids');
  const ids = [];
  for (const item of raw) {
    if (item === undefined || item === null) continue;
    const id = String(item).trim().toLowerCase();
    if (!id) continue;
    if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(id)) throw new Error(`Invalid agent id in allowedAgents: ${item}`);
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length > 100) throw new Error('allowedAgents supports at most 100 agents');
  return ids;
}

function normalizeOwnerId(value) {
  const owner = String(value ?? '').trim();
  if (!owner) throw new Error('ownerId must not be empty');
  if (owner.length > 80) throw new Error('ownerId is too long (max 80 characters)');
  return owner;
}

function normalizeRelatedMemoryIds(value) {
  if (value === undefined || value === null || value === '') return [];
  let raw = value;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      raw = raw.split(',');
    }
  }
  if (!Array.isArray(raw)) throw new Error('relatedMemoryIds must be an array of memory ids');
  const ids = [];
  for (const item of raw) {
    if (item === undefined || item === null) continue;
    const id = String(item).trim();
    if (!id) continue;
    if (id.length > 200) throw new Error('relatedMemoryIds contains an id longer than 200 characters');
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length > 100) throw new Error('relatedMemoryIds supports at most 100 ids');
  return ids;
}

function normalizeConfirmed(value) {
  if (value === undefined || value === null) return false;
  if (value === true || value === 1 || value === '1' || value === 'true') return true;
  if (value === false || value === 0 || value === '0' || value === 'false') return false;
  throw new Error('confirmed must be a boolean');
}

function parseStringArray(value) {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function conflictError(existing, expectedVersion) {
  const error = new Error(
    `Version conflict for memory ${existing.uid}: expected ${expectedVersion}, current ${existing.version}`,
  );
  error.code = 'VERSION_CONFLICT';
  error.memoryId = existing.uid;
  error.expectedVersion = Number(expectedVersion);
  error.currentVersion = Number(existing.version);
  error.current = rowToMemory(existing);
  return error;
}

function normalizeStatus(value) {
  const status = String(value ?? 'active').trim().toLowerCase();
  if (!STATUS_SET.has(status)) {
    throw new Error(`Invalid status "${value}". Expected one of: ${MEMORY_STATUSES.join(', ')}`);
  }
  return status;
}

function normalizeScope(value) {
  const scope = String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
  if (!scope) throw new Error('scope must not be empty');
  if (scope.length > SCOPE_MAX) throw new Error(`scope is too long (max ${SCOPE_MAX})`);
  return scope;
}

function normalizeContent(value) {
  if (value === undefined || value === null) throw new Error('content is required');
  const content = String(value).replace(/\r\n?/g, '\n').trim();
  if (!content) throw new Error('content must not be empty');
  if (content.length > CONTENT_MAX) {
    throw new Error(`content is too long (max ${CONTENT_MAX} characters)`);
  }
  return content;
}

function deriveTitle(content) {
  const line = content
    .split('\n')
    .map((part) => part.trim())
    .find(Boolean) ?? content;
  const cleaned = line.replace(/^#+\s*/, '').replace(/\s+/g, ' ').trim();
  return cleaned.length > TITLE_MAX ? `${cleaned.slice(0, TITLE_MAX - 1)}…` : cleaned;
}

function normalizeTitle(value, content) {
  if (value !== undefined && value !== null) {
    const title = String(value).replace(/\s+/g, ' ').trim();
    if (title) return title.length > TITLE_MAX ? `${title.slice(0, TITLE_MAX - 1)}…` : title;
  }
  return deriveTitle(content);
}

function normalizeOptionalText(value, field, max) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (text.length > max) throw new Error(`${field} is too long (max ${max} characters)`);
  return text;
}

function normalizeAgent(value) {
  if (value === undefined || value === null) return null;
  const agent = String(value).trim().replace(/\s+/g, ' ').toLowerCase();
  if (!agent) return null;
  if (agent.length > 200) throw new Error('agent is too long (max 200 characters)');
  return agent;
}

function normalizeImportance(value) {
  const importance = Number(value ?? 3);
  if (!Number.isInteger(importance) || importance < 1 || importance > 5) {
    throw new Error('importance must be an integer from 1 to 5');
  }
  return importance;
}

function normalizeConfidence(value) {
  const confidence = Number(value ?? 0.8);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw new Error('confidence must be a number from 0 to 1');
  }
  return confidence;
}

function normalizeTags(value) {
  if (value === undefined || value === null) return [];
  let rawTags = value;
  if (typeof rawTags === 'string') rawTags = rawTags.split(',');
  if (!Array.isArray(rawTags)) throw new Error('tags must be an array of strings');

  const tags = [];
  for (const raw of rawTags) {
    if (raw === undefined || raw === null) continue;
    const tag = String(raw).trim().replace(/\s+/g, ' ').toLowerCase();
    if (!tag) continue;
    if (tag.length > TAG_MAX) throw new Error(`tag "${tag}" is too long (max ${TAG_MAX})`);
    if (!tags.includes(tag)) tags.push(tag);
  }
  if (tags.length > TAG_COUNT_MAX) throw new Error(`too many tags (max ${TAG_COUNT_MAX})`);
  return tags;
}

function expiryFromDays(value, allowZero) {
  if (value === undefined || value === null) return null;
  const days = Number(value);
  if (!Number.isFinite(days)) throw new Error('expiresInDays must be a number');
  if (days === 0) {
    if (allowZero) return null;
    throw new Error('expiresInDays must be greater than 0');
  }
  if (days < 0) throw new Error('expiresInDays must not be negative');
  return new Date(Date.now() + days * 86_400_000).toISOString();
}

function normalizeLimit(value, fallback, max) {
  const limit = Number(value ?? fallback);
  if (!Number.isInteger(limit) || limit < 1 || limit > max) {
    throw new Error(`limit must be an integer from 1 to ${max}`);
  }
  return limit;
}

function normalizeOffset(value) {
  const offset = Number(value ?? 0);
  if (!Number.isInteger(offset) || offset < 0) throw new Error('offset must be a non-negative integer');
  return offset;
}

function contentHashFor(content) {
  const normalized = content
    .normalize('NFKC')
    .replace(/\r\n?/g, '\n')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  return crypto.createHash('sha256').update(normalized).digest('hex');
}

function dedupeKeyFor(ownerId, scope, kind, contentHash) {
  return JSON.stringify([ownerId, scope, kind, contentHash]);
}

function parseTags(value) {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((tag) => typeof tag === 'string') : [];
  } catch {
    return [];
  }
}

function rowToMemory(row, score) {
  if (!row) return null;
  const memory = {
    id: row.uid,
    kind: row.kind,
    title: row.title,
    content: row.content,
    scope: row.scope,
    agent: row.agent ?? null,
    sessionId: row.session_id ?? null,
    tags: parseTags(row.tags),
    importance: Number(row.importance),
    confidence: Number(row.confidence),
    source: row.source ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastAccessedAt: row.last_accessed_at ?? null,
    accessCount: Number(row.access_count ?? 0),
    expiresAt: row.expires_at ?? null,
    status: row.status,
    category: row.category ?? KIND_DEFAULT_CATEGORY[row.kind] ?? 'Knowledge_Memory',
    sourceAgent: row.agent ?? null,
    ownerId: row.owner_id ?? 'local-user',
    ownerAgentId: row.owner_agent_id ?? row.agent ?? null,
    visibility: row.visibility ?? 'global',
    allowedAgents: parseStringArray(row.allowed_agents),
    version: Number(row.version ?? 1),
    relatedMemoryIds: parseStringArray(row.related_memory_ids),
    confirmed: Boolean(row.confirmed),
  };
  if (typeof score === 'number' && Number.isFinite(score)) memory.score = Number(score.toFixed(4));
  return memory;
}

function escapeLike(value) {
  return value.replace(/[\\%_]/g, '\\$&');
}

/**
 * Local-first shared memory store. It uses one SQLite file so separate agent
 * processes on the same user account all read and write the same records.
 */
export class AgentMemory {
  constructor(options = {}) {
    this.dbPath = resolveDbPath(options.dbPath);
    ensureParentDir(this.dbPath);
    this.defaultAgent = normalizeAgent(
      options.agent ?? process.env.AGENT_MEMORY_AGENT ?? 'unknown',
    ) ?? 'unknown';
    this.defaultScope = normalizeScope(
      options.scope ?? process.env.AGENT_MEMORY_SCOPE ?? 'global',
    );
    this.ownerId = normalizeOwnerId(options.ownerId ?? process.env.AGENT_MEMORY_OWNER_ID ?? 'local-user');
    this.auditActor = this.defaultAgent;
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this._migrate();
  }

  _migrate() {
    this._tx(() => {
      const priorVersion = Number(this.db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS memories (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          uid TEXT NOT NULL UNIQUE,
          kind TEXT NOT NULL,
          title TEXT NOT NULL,
          content TEXT NOT NULL,
          scope TEXT NOT NULL,
          agent TEXT,
          session_id TEXT,
          tags TEXT NOT NULL DEFAULT '[]',
          importance INTEGER NOT NULL DEFAULT 3,
          confidence REAL NOT NULL DEFAULT 0.8,
          source TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          last_accessed_at TEXT,
          access_count INTEGER NOT NULL DEFAULT 0,
          expires_at TEXT,
          status TEXT NOT NULL DEFAULT 'active',
          content_hash TEXT NOT NULL,
          dedupe_key TEXT NOT NULL UNIQUE,
          category TEXT NOT NULL DEFAULT 'Knowledge_Memory',
          visibility TEXT NOT NULL DEFAULT 'global',
          owner_id TEXT NOT NULL DEFAULT 'local-user',
          owner_agent_id TEXT,
          allowed_agents TEXT NOT NULL DEFAULT '[]',
          version INTEGER NOT NULL DEFAULT 1,
          related_memory_ids TEXT NOT NULL DEFAULT '[]',
          confirmed INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_memories_status ON memories(status);
        CREATE INDEX IF NOT EXISTS idx_memories_kind ON memories(kind);
        CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope);
        CREATE INDEX IF NOT EXISTS idx_memories_updated ON memories(updated_at);
        CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
          title_tokens,
          content_tokens,
          tags_tokens,
          tokenize = 'unicode61 tokenchars ''._-/:'''
        );
        CREATE TABLE IF NOT EXISTS memory_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          memory_id INTEGER,
          memory_uid TEXT NOT NULL,
          version INTEGER NOT NULL,
          action TEXT NOT NULL,
          snapshot TEXT NOT NULL,
          actor TEXT,
          owner_id TEXT NOT NULL DEFAULT 'local-user',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_memory_history_uid ON memory_history(memory_uid, version);
        CREATE TABLE IF NOT EXISTS audit_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          actor TEXT,
          action TEXT NOT NULL,
          target TEXT,
          outcome TEXT NOT NULL DEFAULT 'ok',
          detail TEXT,
          owner_id TEXT NOT NULL DEFAULT 'local-user',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_audit_log_created ON audit_log(created_at);
        CREATE INDEX IF NOT EXISTS idx_audit_log_actor ON audit_log(actor);
        CREATE TABLE IF NOT EXISTS events (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          type TEXT NOT NULL,
          memory_uid TEXT,
          version INTEGER,
          actor TEXT,
          payload TEXT,
          owner_id TEXT NOT NULL DEFAULT 'local-user',
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS agents (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          kind TEXT,
          permissions TEXT NOT NULL DEFAULT '[]',
          status TEXT NOT NULL DEFAULT 'active',
          description TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          last_seen_at TEXT,
          owner_id TEXT NOT NULL DEFAULT 'local-user',
          capabilities TEXT NOT NULL DEFAULT '[]',
          presence TEXT NOT NULL DEFAULT 'idle',
          current_task_id TEXT,
          status_note TEXT
        );
        CREATE TABLE IF NOT EXISTS agent_tokens (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          agent_id TEXT NOT NULL,
          label TEXT,
          token_hash TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL,
          last_used_at TEXT,
          expires_at TEXT,
          revoked_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_agent_tokens_agent ON agent_tokens(agent_id);
        CREATE TABLE IF NOT EXISTS embedding_models (
          id TEXT PRIMARY KEY,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          model_version TEXT NOT NULL,
          dimensions INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          metadata TEXT
        );
        CREATE TABLE IF NOT EXISTS memory_embeddings (
          memory_uid TEXT NOT NULL,
          model_id TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          vector BLOB NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (memory_uid, model_id)
        );
        CREATE TABLE IF NOT EXISTS tasks (
          id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL DEFAULT 'local-user',
          owner_agent_id TEXT NOT NULL,
          title TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          scope TEXT NOT NULL DEFAULT 'global',
          status TEXT NOT NULL DEFAULT 'open',
          priority INTEGER NOT NULL DEFAULT 3,
          assignee_agent_id TEXT,
          visibility TEXT NOT NULL DEFAULT 'global',
          allowed_agents TEXT NOT NULL DEFAULT '[]',
          depends_on TEXT NOT NULL DEFAULT '[]',
          related_memory_ids TEXT NOT NULL DEFAULT '[]',
          result_summary TEXT,
          result_memory_ids TEXT NOT NULL DEFAULT '[]',
          required_capabilities TEXT NOT NULL DEFAULT '[]',
          handoff TEXT,
          lease_expires_at TEXT,
          version INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          completed_at TEXT,
          goal TEXT NOT NULL DEFAULT '',
          acceptance_criteria TEXT NOT NULL DEFAULT '[]',
          repo_path TEXT,
          base_branch TEXT,
          reviewer_agent_id TEXT,
          source_event_seq INTEGER,
          dedupe_key TEXT,
          attempt_count INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 3,
          last_error TEXT,
          worktree_path TEXT,
          worktree_branch TEXT,
          base_commit TEXT,
          head_commit TEXT,
          execution_result TEXT,
          review_result TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_tasks_owner_status ON tasks(owner_id, status, priority DESC, updated_at DESC);
        CREATE INDEX IF NOT EXISTS idx_tasks_assignee ON tasks(owner_id, assignee_agent_id, status);
        CREATE INDEX IF NOT EXISTS idx_tasks_scope ON tasks(owner_id, scope);
        CREATE TABLE IF NOT EXISTS agent_messages (
          id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL DEFAULT 'local-user',
          from_agent_id TEXT NOT NULL,
          to_agent_id TEXT,
          task_id TEXT,
          kind TEXT NOT NULL DEFAULT 'info',
          subject TEXT NOT NULL DEFAULT '',
          body TEXT NOT NULL,
          payload TEXT,
          read_by TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_messages_owner_to ON agent_messages(owner_id, to_agent_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_messages_task ON agent_messages(owner_id, task_id, created_at DESC);
        CREATE TABLE IF NOT EXISTS resource_locks (
          resource_key TEXT NOT NULL,
          owner_id TEXT NOT NULL DEFAULT 'local-user',
          holder_agent_id TEXT NOT NULL,
          task_id TEXT,
          scope TEXT NOT NULL DEFAULT 'global',
          reason TEXT,
          fencing_token INTEGER NOT NULL DEFAULT 1,
          acquired_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (owner_id, resource_key)
        );
        CREATE INDEX IF NOT EXISTS idx_locks_holder ON resource_locks(owner_id, holder_agent_id);
        CREATE INDEX IF NOT EXISTS idx_locks_expires ON resource_locks(owner_id, expires_at);
        CREATE INDEX IF NOT EXISTS idx_locks_task ON resource_locks(owner_id, task_id);
        CREATE TABLE IF NOT EXISTS task_transitions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          owner_id TEXT NOT NULL DEFAULT 'local-user',
          task_id TEXT NOT NULL,
          from_status TEXT,
          to_status TEXT NOT NULL,
          actor TEXT NOT NULL,
          reason TEXT,
          event_seq INTEGER,
          version INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_task_transitions_task ON task_transitions(owner_id, task_id, id);
        CREATE TABLE IF NOT EXISTS dispatcher_state (
          dispatcher_id TEXT NOT NULL,
          owner_id TEXT NOT NULL DEFAULT 'local-user',
          last_event_seq INTEGER NOT NULL DEFAULT 0,
          holder_instance_id TEXT,
          lease_expires_at TEXT,
          status TEXT NOT NULL DEFAULT 'idle',
          last_error TEXT,
          processed_events INTEGER NOT NULL DEFAULT 0,
          dispatched_tasks INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (owner_id, dispatcher_id)
        );
        CREATE TABLE IF NOT EXISTS dispatcher_processed_events (
          owner_id TEXT NOT NULL DEFAULT 'local-user',
          dispatcher_id TEXT NOT NULL,
          event_seq INTEGER NOT NULL,
          task_id TEXT,
          outcome TEXT NOT NULL,
          processed_at TEXT NOT NULL,
          PRIMARY KEY (owner_id, dispatcher_id, event_seq)
        );
        CREATE TABLE IF NOT EXISTS task_runs (
          id TEXT PRIMARY KEY,
          owner_id TEXT NOT NULL DEFAULT 'local-user',
          task_id TEXT NOT NULL,
          role TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          adapter TEXT NOT NULL,
          attempt INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL DEFAULT 'running',
          worktree_path TEXT,
          worktree_branch TEXT,
          base_commit TEXT,
          head_commit TEXT,
          exit_code INTEGER,
          stdout_excerpt TEXT,
          stderr_excerpt TEXT,
          structured_output TEXT,
          error TEXT,
          started_at TEXT NOT NULL,
          finished_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_task_runs_task ON task_runs(owner_id, task_id, started_at DESC);
      `);

      const columns = new Set(
        this.db.prepare('PRAGMA table_info(memories)').all().map((column) => column.name),
      );
      if (columns.has('access_level') && !columns.has('visibility')) {
        this.db.exec('ALTER TABLE memories RENAME COLUMN access_level TO visibility');
        columns.delete('access_level');
        columns.add('visibility');
      }
      const additions = [
        ['category', "TEXT NOT NULL DEFAULT 'Knowledge_Memory'"],
        ['visibility', "TEXT NOT NULL DEFAULT 'global'"],
        ['version', 'INTEGER NOT NULL DEFAULT 1'],
        ['related_memory_ids', "TEXT NOT NULL DEFAULT '[]'"],
        ['confirmed', 'INTEGER NOT NULL DEFAULT 0'],
        ['owner_id', "TEXT NOT NULL DEFAULT 'local-user'"],
        ['owner_agent_id', 'TEXT'],
        ['allowed_agents', "TEXT NOT NULL DEFAULT '[]'"],
      ];
      for (const [name, ddl] of additions) {
        if (!columns.has(name)) this.db.exec(`ALTER TABLE memories ADD COLUMN ${name} ${ddl}`);
      }
      const tableColumns = (table) =>
        new Set(this.db.prepare(`PRAGMA table_info(${table})`).all().map((column) => column.name));
      for (const table of ['memory_history', 'audit_log', 'events', 'agents']) {
        if (!tableColumns(table).has('owner_id')) {
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN owner_id TEXT NOT NULL DEFAULT 'local-user'`);
        }
      }
      const agentCols = tableColumns('agents');
      for (const [name, ddl] of [
        ['capabilities', "TEXT NOT NULL DEFAULT '[]'"],
        ['presence', "TEXT NOT NULL DEFAULT 'idle'"],
        ['current_task_id', 'TEXT'],
        ['status_note', 'TEXT'],
      ]) {
        if (!agentCols.has(name)) this.db.exec(`ALTER TABLE agents ADD COLUMN ${name} ${ddl}`);
      }
      const taskCols = tableColumns('tasks');
      for (const [name, ddl] of [
        ['required_capabilities', "TEXT NOT NULL DEFAULT '[]'"],
        ['goal', "TEXT NOT NULL DEFAULT ''"],
        ['acceptance_criteria', "TEXT NOT NULL DEFAULT '[]'"],
        ['repo_path', 'TEXT'],
        ['base_branch', 'TEXT'],
        ['reviewer_agent_id', 'TEXT'],
        ['source_event_seq', 'INTEGER'],
        ['dedupe_key', 'TEXT'],
        ['attempt_count', 'INTEGER NOT NULL DEFAULT 0'],
        ['max_attempts', 'INTEGER NOT NULL DEFAULT 3'],
        ['last_error', 'TEXT'],
        ['worktree_path', 'TEXT'],
        ['worktree_branch', 'TEXT'],
        ['base_commit', 'TEXT'],
        ['head_commit', 'TEXT'],
        ['execution_result', 'TEXT'],
        ['review_result', 'TEXT'],
      ]) {
        if (!taskCols.has(name)) this.db.exec(`ALTER TABLE tasks ADD COLUMN ${name} ${ddl}`);
      }
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_tasks_dedupe ON tasks(owner_id, dedupe_key);');
      this.db.exec(
        'CREATE INDEX IF NOT EXISTS idx_memories_category ON memories(category); ' +
          'CREATE INDEX IF NOT EXISTS idx_memories_visibility ON memories(visibility); ' +
          'CREATE INDEX IF NOT EXISTS idx_memories_owner ON memories(owner_id); ' +
          'CREATE INDEX IF NOT EXISTS idx_history_owner ON memory_history(owner_id); ' +
          'CREATE INDEX IF NOT EXISTS idx_audit_owner ON audit_log(owner_id); ' +
          'CREATE INDEX IF NOT EXISTS idx_events_owner ON events(owner_id);',
      );

      if (priorVersion < 2) {
        this.db.exec(`
          UPDATE memories SET category = CASE kind
            WHEN 'preference' THEN 'User_Preferences'
            WHEN 'project' THEN 'Project_Memory'
            WHEN 'procedure' THEN 'Workflow_Memory'
            WHEN 'episode' THEN 'Task_Memory'
            WHEN 'summary' THEN 'Agent_Memory'
            ELSE 'Knowledge_Memory'
          END;
        `);
        const existingRows = this.db.prepare('SELECT * FROM memories').all();
        const insertHistory = this.db.prepare(
          `INSERT INTO memory_history (memory_id, memory_uid, version, action, snapshot, actor, owner_id, created_at)
           VALUES (?, ?, ?, 'v1_baseline', ?, ?, ?, ?)`,
        );
        const createdAt = nowIso();
        for (const row of existingRows) {
          insertHistory.run(
            row.id,
            row.uid,
            Number(row.version ?? 1),
            JSON.stringify(rowToMemory(row)),
            row.agent ?? 'migration',
            row.owner_id ?? 'local-user',
            row.updated_at ?? createdAt,
          );
        }
        this.db.exec('PRAGMA user_version = 2');
      }
      if (priorVersion < 3) {
        this.db.exec(`
          UPDATE memories SET visibility = CASE visibility
            WHEN 'shared' THEN 'global'
            WHEN 'admin' THEN 'restricted'
            ELSE COALESCE(visibility, 'global')
          END;
          UPDATE memories SET owner_id = 'local-user' WHERE owner_id IS NULL OR owner_id = '';
          UPDATE memories SET owner_agent_id = COALESCE(agent, 'unknown')
            WHERE owner_agent_id IS NULL OR owner_agent_id = '';
          UPDATE memories SET allowed_agents = '[]' WHERE allowed_agents IS NULL OR allowed_agents = '';
          UPDATE memory_history SET owner_id = 'local-user' WHERE owner_id IS NULL OR owner_id = '';
          UPDATE audit_log SET owner_id = 'local-user' WHERE owner_id IS NULL OR owner_id = '';
          UPDATE events SET owner_id = 'local-user' WHERE owner_id IS NULL OR owner_id = '';
          UPDATE agents SET owner_id = 'local-user' WHERE owner_id IS NULL OR owner_id = '';
        `);
        const rows = this.db.prepare('SELECT id, owner_id, scope, kind, content_hash, dedupe_key FROM memories').all();
        const updateKey = this.db.prepare('UPDATE memories SET dedupe_key = ? WHERE id = ?');
        for (const row of rows) {
          const nextKey = dedupeKeyFor(row.owner_id, row.scope, row.kind, row.content_hash);
          if (nextKey !== row.dedupe_key) updateKey.run(nextKey, row.id);
        }
        const historyRows = this.db.prepare('SELECT id, snapshot FROM memory_history').all();
        const updateSnapshot = this.db.prepare('UPDATE memory_history SET snapshot = ? WHERE id = ?');
        for (const row of historyRows) {
          let snapshot;
          try {
            snapshot = JSON.parse(row.snapshot);
          } catch {
            continue;
          }
          if (snapshot.accessLevel !== undefined && snapshot.visibility === undefined) {
            snapshot.visibility =
              snapshot.accessLevel === 'shared' ? 'global' :
              snapshot.accessLevel === 'admin' ? 'restricted' : snapshot.accessLevel;
          }
          delete snapshot.accessLevel;
          if (!snapshot.visibility) snapshot.visibility = 'global';
          if (!snapshot.ownerId) snapshot.ownerId = 'local-user';
          if (!snapshot.ownerAgentId) snapshot.ownerAgentId = snapshot.sourceAgent ?? snapshot.agent ?? 'unknown';
          if (!Array.isArray(snapshot.allowedAgents)) snapshot.allowedAgents = [];
          const nextSnapshot = JSON.stringify(snapshot);
          if (nextSnapshot !== row.snapshot) updateSnapshot.run(nextSnapshot, row.id);
        }
        this.db.exec('PRAGMA user_version = 3');
      }
      if (priorVersion < 4) {
        this.db.exec('PRAGMA user_version = 4');
      }
      if (priorVersion < 5) {
        this.db.exec('PRAGMA user_version = 5');
      }
      if (priorVersion < 6) {
        this.db.exec('PRAGMA user_version = 6');
      }
    });
  }

  _tx(callback) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = callback();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Keep the original failure.
      }
      throw error;
    }
  }

  _actor(actor) {
    return actor ?? this.auditActor ?? this.defaultAgent;
  }

  _audit(action, target = null, detail = null, options = {}) {
    const actor = this._actor(options.actor);
    const outcome = options.outcome ?? 'ok';
    const serialized =
      detail === undefined || detail === null
        ? null
        : typeof detail === 'string'
          ? detail
          : JSON.stringify(detail);
    this.db
      .prepare(
        `INSERT INTO audit_log (actor, action, target, outcome, detail, owner_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(actor, action, target, outcome, serialized, options.ownerId ?? this.ownerId, nowIso());
  }

  _event(type, memoryUid, version, actor, payload = null) {
    this.db
      .prepare(
        `INSERT INTO events (type, memory_uid, version, actor, payload, owner_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        type,
        memoryUid ?? null,
        version ?? null,
        actor ?? null,
        payload === null ? null : JSON.stringify(payload),
        this.ownerId,
        nowIso(),
      );
  }

  _recordHistory(row, action, actor) {
    if (!row) return;
    this.db
      .prepare(
        `INSERT INTO memory_history (memory_id, memory_uid, version, action, snapshot, actor, owner_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.uid,
        Number(row.version ?? 1),
        action,
        JSON.stringify(rowToMemory(row)),
        actor ?? row.agent ?? null,
        this.ownerId,
        nowIso(),
      );
  }

  _getByUid(uid) {
    return this.db.prepare('SELECT * FROM memories WHERE uid = ?').get(uid);
  }

  _indexMemory(rowId, title, content, tags) {
    this.db.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(rowId);
    this.db
      .prepare(
        'INSERT INTO memories_fts(rowid, title_tokens, content_tokens, tags_tokens) VALUES (?, ?, ?, ?)',
      )
      .run(
        rowId,
        tokenize(title).join(' '),
        tokenize(content).join(' '),
        tokenize(tags.join(' ')).join(' '),
      );
  }

  _touch(uids, at = nowIso()) {
    if (uids.length === 0) return;
    this._tx(() => {
      const statement = this.db.prepare(
        'UPDATE memories SET last_accessed_at = ?, access_count = access_count + 1 WHERE uid = ?',
      );
      for (const uid of uids) statement.run(at, uid);
    });
  }

  _buildFilters(options = {}) {
    const conditions = [];
    const params = [];

    if (!options.includeArchived) conditions.push("m.status = 'active'");
    if (!options.includeExpired) {
      conditions.push('(m.expires_at IS NULL OR m.expires_at > ?)');
      params.push(nowIso());
    }
    if (options.kind !== undefined && options.kind !== null) {
      conditions.push('m.kind = ?');
      params.push(normalizeKind(options.kind));
    }
    if (options.category !== undefined && options.category !== null) {
      conditions.push('m.category = ?');
      params.push(normalizeCategory(options.category));
    }
    if (options.visibility !== undefined && options.visibility !== null) {
      conditions.push('m.visibility = ?');
      params.push(normalizeVisibility(options.visibility));
    }
    if (options.policyFilter && typeof options.policyFilter.sql === 'string' && options.policyFilter.sql.trim()) {
      conditions.push(`(${options.policyFilter.sql})`);
      params.push(...(options.policyFilter.params ?? []));
    }
    if (options.scope !== undefined && options.scope !== null && String(options.scope).trim() !== '') {
      conditions.push('m.scope = ?');
      params.push(normalizeScope(options.scope));
    }
    if (options.agent !== undefined && options.agent !== null && String(options.agent).trim() !== '') {
      conditions.push('m.agent = ?');
      params.push(normalizeAgent(options.agent));
    }

    const tags = normalizeTags(options.tags);
    for (const tag of tags) {
      conditions.push('EXISTS (SELECT 1 FROM json_each(m.tags) WHERE value = ?)');
      params.push(tag);
    }
    return { conditions, params };
  }

  /**
   * Insert a memory. An exact duplicate (same scope, kind, and normalized
   * content) re-activates and merges into the existing record.
   */
  remember(input = {}) {
    const kind = normalizeKind(input.kind ?? 'fact');
    const content = normalizeContent(input.content);
    const explicitTitle = input.title !== undefined && input.title !== null && String(input.title).trim() !== '';
    const title = normalizeTitle(input.title, content);
    const scope = normalizeScope(input.scope ?? this.defaultScope);
    const tags = normalizeTags(input.tags);
    const importance = normalizeImportance(input.importance ?? 3);
    const confidence = normalizeConfidence(input.confidence ?? 0.8);
    const agent = normalizeAgent(input.agent ?? this.defaultAgent) ?? this.defaultAgent;
    const sessionId = normalizeOptionalText(input.sessionId, 'sessionId', 200);
    const source = normalizeOptionalText(input.source, 'source', 1000);
    const expiresAt = expiryFromDays(input.expiresInDays, false);
    const categoryProvided =
      input.category !== undefined && input.category !== null && String(input.category).trim() !== '';
    const category = normalizeCategory(input.category, kind);
    const ownerId = this.ownerId;
    const ownerAgentId = normalizeAgent(input.ownerAgentId ?? agent) ?? agent;
    const visibilityProvided =
      input.visibility !== undefined && input.visibility !== null && String(input.visibility).trim() !== '';
    const visibility = visibilityProvided ? normalizeVisibility(input.visibility) : 'global';
    const allowedProvided = input.allowedAgents !== undefined && input.allowedAgents !== null;
    const requestedAllowed = allowedProvided ? normalizeAllowedAgents(input.allowedAgents) : [];
    const allowedAgents = visibility === 'restricted' ? requestedAllowed : [];
    const relatedProvided = input.relatedMemoryIds !== undefined && input.relatedMemoryIds !== null;
    const relatedIds = relatedProvided ? normalizeRelatedMemoryIds(input.relatedMemoryIds) : [];
    const confirmedProvided = input.confirmed !== undefined && input.confirmed !== null;
    const confirmed = confirmedProvided ? normalizeConfirmed(input.confirmed) : false;
    const now = nowIso();
    const contentHash = contentHashFor(content);
    const dedupeKey = dedupeKeyFor(ownerId, scope, kind, contentHash);
    const actor = this._actor(agent);

    return this._tx(() => {
      const existing = this.db
        .prepare('SELECT * FROM memories WHERE dedupe_key = ?')
        .get(dedupeKey);

      if (existing) {
        const existingTags = parseTags(existing.tags);
        const mergedTags = normalizeTags([...existingTags, ...tags]);
        const wasExpired =
          existing.expires_at !== null && existing.expires_at !== undefined && existing.expires_at <= now;
        const nextExpiresAt = expiresAt ?? (wasExpired ? null : existing.expires_at);
        const nextTitle = explicitTitle ? title : existing.title;
        const nextCategory = categoryProvided
          ? category
          : existing.category ?? KIND_DEFAULT_CATEGORY[existing.kind] ?? 'Knowledge_Memory';
        const nextVisibility = visibilityProvided ? visibility : existing.visibility ?? 'global';
        const nextAllowed = allowedProvided
          ? requestedAllowed
          : parseStringArray(existing.allowed_agents);
        const nextAllowedEffective = nextVisibility === 'restricted' ? nextAllowed : [];
        const nextRelatedIds = relatedProvided
          ? relatedIds
          : parseStringArray(existing.related_memory_ids);
        const nextConfirmed = confirmedProvided ? confirmed : Boolean(existing.confirmed);
        const nextVersion = Number(existing.version ?? 1) + 1;

        this.db
          .prepare(
            `UPDATE memories
             SET title = ?, tags = ?, importance = ?, confidence = ?,
                 source = COALESCE(?, source), session_id = COALESCE(?, session_id),
                 agent = COALESCE(agent, ?), expires_at = ?, status = 'active',
                 category = ?, visibility = ?, version = ?, related_memory_ids = ?,
                 confirmed = ?, allowed_agents = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            nextTitle,
            JSON.stringify(mergedTags),
            Math.max(Number(existing.importance), importance),
            Math.max(Number(existing.confidence), confidence),
            source,
            sessionId,
            agent,
            nextExpiresAt,
            nextCategory,
            nextVisibility,
            nextVersion,
            JSON.stringify(nextRelatedIds),
            nextConfirmed ? 1 : 0,
            JSON.stringify(nextAllowedEffective),
            now,
            existing.id,
          );
        this._indexMemory(existing.id, nextTitle, existing.content, mergedTags);
        const updatedRow = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(existing.id);
        this._recordHistory(updatedRow, 'merge', actor);
        this._event('memory.updated', updatedRow.uid, nextVersion, actor, {
          action: 'merge',
          category: nextCategory,
          status: updatedRow.status,
        });
        this._audit('create', updatedRow.uid, { deduped: true, kind, category: nextCategory }, { actor });
        return {
          memory: rowToMemory(updatedRow),
          deduped: true,
        };
      }

      const uid = crypto.randomUUID();
      const result = this.db
        .prepare(
          `INSERT INTO memories
           (uid, kind, category, title, content, scope, agent, session_id, tags, importance, confidence,
            source, created_at, updated_at, expires_at, status, content_hash, dedupe_key,
            owner_id, owner_agent_id, visibility, allowed_agents, version, related_memory_ids, confirmed)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          uid,
          kind,
          category,
          title,
          content,
          scope,
          agent,
          sessionId,
          JSON.stringify(tags),
          importance,
          confidence,
          source,
          now,
          now,
          expiresAt,
          contentHash,
          dedupeKey,
          ownerId,
          ownerAgentId,
          visibility,
          JSON.stringify(allowedAgents),
          1,
          JSON.stringify(relatedIds),
          confirmed ? 1 : 0,
        );
      const rowId = Number(result.lastInsertRowid);
      this._indexMemory(rowId, title, content, tags);
      const newRow = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(rowId);
      this._recordHistory(newRow, 'create', actor);
      this._event('memory.created', uid, 1, actor, { category, status: 'active' });
      this._audit('create', uid, { deduped: false, kind, category }, { actor });
      return {
        memory: rowToMemory(newRow),
        deduped: false,
      };
    });
  }

  /**
   * Search active memories. A non-empty query uses BM25 plus importance,
   * recency, and confidence re-ranking. An empty query lists the most
   * important/recent memories.
   */
  search(query, options = {}) {
    const text = query === undefined || query === null ? '' : String(query).trim();
    const limit = normalizeLimit(options.limit ?? 8, 8, SEARCH_LIMIT_MAX);
    const { conditions, params } = this._buildFilters(options);
    const queryTokens = tokenize(text).slice(0, 48);
    const now = nowIso();
    let rows = [];
    let scoredByFts = false;

    if (queryTokens.length > 0) {
      const match = queryTokens
        .map((token) => `"${token.replaceAll('"', '""')}"`)
        .join(' OR ');
      const candidateLimit = Math.min(Math.max(limit * 5, 20), 250);
      try {
        const sql = `SELECT m.*, bm25(memories_fts, 8.0, 1.0, 2.0) AS fts_score
          FROM memories_fts
          JOIN memories m ON m.id = memories_fts.rowid
          WHERE memories_fts MATCH ?${conditions.length ? ` AND ${conditions.join(' AND ')}` : ''}
          ORDER BY fts_score
          LIMIT ?`;
        rows = this.db.prepare(sql).all(match, ...params, candidateLimit);
        scoredByFts = rows.length > 0;
      } catch {
        rows = [];
      }
    }

    if (rows.length === 0 && text) {
      const likeValue = `%${escapeLike(text.slice(0, 200))}%`;
      const fallbackConditions = [
        ...conditions,
        "(m.title LIKE ? ESCAPE '\\' OR m.content LIKE ? ESCAPE '\\' OR m.tags LIKE ? ESCAPE '\\')",
      ];
      const sql = `SELECT m.* FROM memories m
        ${fallbackConditions.length ? `WHERE ${fallbackConditions.join(' AND ')}` : ''}
        ORDER BY m.importance DESC, m.updated_at DESC
        LIMIT ?`;
      rows = this.db.prepare(sql).all(...params, likeValue, likeValue, likeValue, limit);
    } else if (rows.length === 0 && !text) {
      const sql = `SELECT m.* FROM memories m
        ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
        ORDER BY m.importance DESC, m.updated_at DESC
        LIMIT ?`;
      rows = this.db.prepare(sql).all(...params, limit);
    }

    let ranked = rows;
    if (scoredByFts) {
      const maxRelevance = Math.max(
        ...rows.map((row) => Math.max(0, -Number(row.fts_score ?? 0))),
        1e-9,
      );
      const current = Date.now();
      ranked = rows
        .map((row) => {
          const relevance = Math.max(0, -Number(row.fts_score ?? 0)) / maxRelevance;
          const importance = clamp(Number(row.importance) / 5, 0, 1);
          const ageDays = Math.max(0, (current - Date.parse(row.updated_at)) / 86_400_000);
          const recency = Math.exp(-ageDays / RECENCY_HALF_LIFE_DAYS);
          const confidence = clamp(Number(row.confidence), 0, 1);
          const score = 0.60 * relevance + 0.20 * importance + 0.12 * recency + 0.08 * confidence;
          return { row, score };
        })
        .sort((a, b) => b.score - a.score)
        .slice(0, limit);
    } else {
      ranked = rows.slice(0, limit).map((row) => ({ row, score: undefined }));
    }

    const uids = ranked.map(({ row }) => row.uid);
    this._touch(uids, now);
    const results = ranked.map(({ row, score }) => {
      const memory = rowToMemory(row, score);
      memory.lastAccessedAt = now;
      memory.accessCount += 1;
      return memory;
    });
    this._audit('search', null, {
      queryLength: text.length,
      resultCount: results.length,
      limit,
      scope: options.scope ?? null,
    });
    return results;
  }

  get(uid) {
    if (!uid) throw new Error('id is required');
    const row = this._getByUid(uid);
    if (!row) return null;
    const now = nowIso();
    this._touch([uid], now);
    row.last_accessed_at = now;
    row.access_count = Number(row.access_count) + 1;
    const memory = rowToMemory(row);
    this._audit('get', uid);
    return memory;
  }

  update(uid, patch = {}, options = {}) {
    if (!uid) throw new Error('id is required');
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('update patch must be an object');
    }
    const allowedKeys = new Set([
      'kind', 'title', 'content', 'scope', 'tags', 'importance', 'confidence',
      'source', 'agent', 'sessionId', 'expiresInDays', 'status',
      'category', 'visibility', 'allowedAgents', 'relatedMemoryIds', 'confirmed',
    ]);
    for (const key of Object.keys(patch)) {
      if (!allowedKeys.has(key)) throw new Error(`Unsupported update field: ${key}`);
    }
    if (Object.keys(patch).length === 0) return this.get(uid);

    return this._tx(() => {
      const existing = this._getByUid(uid);
      if (!existing) throw new Error(`Memory not found: ${uid}`);
      if (options.expectedVersion !== undefined && options.expectedVersion !== null) {
        const expectedVersion = Number(options.expectedVersion);
        if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
          throw new Error('expectedVersion must be a positive integer');
        }
        if (Number(existing.version ?? 1) !== expectedVersion) {
          throw conflictError(existing, expectedVersion);
        }
      }

      const kind = patch.kind !== undefined ? normalizeKind(patch.kind) : existing.kind;
      const content = patch.content !== undefined ? normalizeContent(patch.content) : existing.content;
      const title = patch.title !== undefined ? normalizeTitle(patch.title, content) : existing.title;
      const scope = patch.scope !== undefined ? normalizeScope(patch.scope) : existing.scope;
      const tags = patch.tags !== undefined ? normalizeTags(patch.tags) : parseTags(existing.tags);
      const importance =
        patch.importance !== undefined ? normalizeImportance(patch.importance) : Number(existing.importance);
      const confidence =
        patch.confidence !== undefined ? normalizeConfidence(patch.confidence) : Number(existing.confidence);
      const source =
        patch.source !== undefined ? normalizeOptionalText(patch.source, 'source', 1000) : existing.source;
      const agent = patch.agent !== undefined ? normalizeAgent(patch.agent) : existing.agent;
      const sessionId =
        patch.sessionId !== undefined
          ? normalizeOptionalText(patch.sessionId, 'sessionId', 200)
          : existing.session_id;
      const status = patch.status !== undefined ? normalizeStatus(patch.status) : existing.status;
      const expiresAt =
        patch.expiresInDays !== undefined
          ? expiryFromDays(patch.expiresInDays, true)
          : existing.expires_at;
      const category =
        patch.category !== undefined
          ? normalizeCategory(patch.category, kind)
          : existing.category ?? KIND_DEFAULT_CATEGORY[existing.kind] ?? 'Knowledge_Memory';
      const visibility =
        patch.visibility !== undefined
          ? normalizeVisibility(patch.visibility)
          : existing.visibility ?? 'global';
      const allowedAgentsRaw =
        patch.allowedAgents !== undefined
          ? normalizeAllowedAgents(patch.allowedAgents)
          : parseStringArray(existing.allowed_agents);
      const allowedAgents = visibility === 'restricted' ? allowedAgentsRaw : [];
      const relatedMemoryIds =
        patch.relatedMemoryIds !== undefined
          ? normalizeRelatedMemoryIds(patch.relatedMemoryIds)
          : parseStringArray(existing.related_memory_ids);
      const confirmed =
        patch.confirmed !== undefined ? normalizeConfirmed(patch.confirmed) : Boolean(existing.confirmed);
      const version = Number(existing.version ?? 1) + 1;
      const contentHash = contentHashFor(content);
      const ownerId = existing.owner_id ?? this.ownerId;
      const dedupeKey = dedupeKeyFor(ownerId, scope, kind, contentHash);

      if (dedupeKey !== existing.dedupe_key) {
        const conflict = this.db
          .prepare('SELECT uid FROM memories WHERE dedupe_key = ? AND id <> ?')
          .get(dedupeKey, existing.id);
        if (conflict) {
          throw new Error(
            `Another memory with the same content already exists in this scope/kind: ${conflict.uid}`,
          );
        }
      }

      const now = nowIso();
      this.db
        .prepare(
          `UPDATE memories SET
             kind = ?, title = ?, content = ?, scope = ?, agent = ?, session_id = ?,
             tags = ?, importance = ?, confidence = ?, source = ?, expires_at = ?,
             status = ?, content_hash = ?, dedupe_key = ?, category = ?, visibility = ?,
             allowed_agents = ?, version = ?, related_memory_ids = ?, confirmed = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          kind,
          title,
          content,
          scope,
          agent,
          sessionId,
          JSON.stringify(tags),
          importance,
          confidence,
          source,
          expiresAt,
          status,
          contentHash,
          dedupeKey,
          category,
          visibility,
          JSON.stringify(allowedAgents),
          version,
          JSON.stringify(relatedMemoryIds),
          confirmed ? 1 : 0,
          now,
          existing.id,
        );
      if (title !== existing.title || content !== existing.content || JSON.stringify(tags) !== existing.tags) {
        this._indexMemory(existing.id, title, content, tags);
      }
      const updatedRow = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(existing.id);
      const action = options.action ?? 'update';
      const actor = this._actor(options.actor);
      const eventType =
        action === 'archive' ? 'memory.archived' : action === 'restore' ? 'memory.restored' : 'memory.updated';
      this._recordHistory(updatedRow, action, actor);
      this._event(eventType, updatedRow.uid, version, actor, { action, category, status });
      this._audit(action, updatedRow.uid, { version, previousVersion: Number(existing.version ?? 1) }, { actor });
      return rowToMemory(updatedRow);
    });
  }

  forget(uid, options = {}) {
    if (!uid) throw new Error('id is required');
    return this._tx(() => {
      const existing = this._getByUid(uid);
      if (!existing) throw new Error(`Memory not found: ${uid}`);
      if (options.expectedVersion !== undefined && options.expectedVersion !== null) {
        const expectedVersion = Number(options.expectedVersion);
        if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
          throw new Error('expectedVersion must be a positive integer');
        }
        if (Number(existing.version ?? 1) !== expectedVersion) {
          throw conflictError(existing, expectedVersion);
        }
      }
      const actor = this._actor(options.actor);
      if (options.hard) {
        this._recordHistory(existing, 'delete', actor);
        this._event('memory.deleted', existing.uid, Number(existing.version ?? 1), actor, {
          action: 'delete',
        });
        this.db.prepare('DELETE FROM memories_fts WHERE rowid = ?').run(existing.id);
        this.db.prepare('DELETE FROM memory_embeddings WHERE memory_uid = ?').run(existing.uid);
        this.db.prepare('DELETE FROM memories WHERE id = ?').run(existing.id);
        this._audit('delete', uid, { hard: true, version: Number(existing.version ?? 1) }, { actor });
        return { id: uid, action: 'deleted' };
      }
      const version = Number(existing.version ?? 1) + 1;
      this.db
        .prepare("UPDATE memories SET status = 'archived', version = ?, updated_at = ? WHERE id = ?")
        .run(version, nowIso(), existing.id);
      const archivedRow = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(existing.id);
      this._recordHistory(archivedRow, 'archive', actor);
      this._event('memory.archived', uid, version, actor, { action: 'archive' });
      this._audit('archive', uid, { version }, { actor });
      return { id: uid, action: 'archived' };
    });
  }

  list(options = {}) {
    const limit = normalizeLimit(options.limit ?? 20, 20, LIST_LIMIT_MAX);
    const offset = normalizeOffset(options.offset ?? 0);
    const { conditions, params } = this._buildFilters(options);
    const sql = `SELECT m.* FROM memories m
      ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
      ORDER BY m.updated_at DESC
      LIMIT ? OFFSET ?`;
    const memories = this.db.prepare(sql).all(...params, limit, offset).map((row) => rowToMemory(row));
    this._audit('list', null, { count: memories.length, limit, offset });
    return memories;
  }

  stats(options = {}) {
    const now = nowIso();
    const ownerId = options.ownerId ?? this.ownerId;
    const count = (sql, ...params) => Number(this.db.prepare(sql).get(...params).count);
    const total = count('SELECT COUNT(*) AS count FROM memories WHERE owner_id = ?', ownerId);
    const active = count("SELECT COUNT(*) AS count FROM memories WHERE owner_id = ? AND status = 'active'", ownerId);
    const archived = count("SELECT COUNT(*) AS count FROM memories WHERE owner_id = ? AND status = 'archived'", ownerId);
    const expired = count(
      "SELECT COUNT(*) AS count FROM memories WHERE owner_id = ? AND status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?",
      ownerId,
      now,
    );
    const kinds = Object.fromEntries(MEMORY_KINDS.map((kind) => [kind, 0]));
    for (const row of this.db.prepare('SELECT kind, COUNT(*) AS count FROM memories WHERE owner_id = ? GROUP BY kind').all(ownerId)) {
      kinds[row.kind] = Number(row.count);
    }
    const categories = Object.fromEntries(MEMORY_CATEGORIES.map((category) => [category, 0]));
    for (const row of this.db.prepare('SELECT category, COUNT(*) AS count FROM memories WHERE owner_id = ? GROUP BY category').all(ownerId)) {
      categories[row.category] = Number(row.count);
    }
    const visibilities = Object.fromEntries(MEMORY_VISIBILITIES.map((visibility) => [visibility, 0]));
    for (const row of this.db.prepare('SELECT visibility, COUNT(*) AS count FROM memories WHERE owner_id = ? GROUP BY visibility').all(ownerId)) {
      visibilities[row.visibility] = Number(row.count);
    }
    const scopes = {};
    for (const row of this.db
      .prepare('SELECT scope, COUNT(*) AS count FROM memories WHERE owner_id = ? GROUP BY scope ORDER BY count DESC LIMIT 50')
      .all(ownerId)) {
      scopes[row.scope] = Number(row.count);
    }
    let dbSizeBytes = 0;
    for (const suffix of ['', '-wal', '-shm']) {
      try {
        dbSizeBytes += fs.statSync(this.dbPath + suffix).size;
      } catch {
        // A sidecar may not exist.
      }
    }
    const last = this.db.prepare('SELECT MAX(updated_at) AS lastUpdatedAt FROM memories WHERE owner_id = ?').get(ownerId);
    const historyEntries = count('SELECT COUNT(*) AS count FROM memory_history WHERE owner_id = ?', ownerId);
    const auditEntries = count('SELECT COUNT(*) AS count FROM audit_log WHERE owner_id = ?', ownerId);
    const agents = count('SELECT COUNT(*) AS count FROM agents WHERE owner_id = ?', ownerId);
    const latestEventSeq = Number(this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE owner_id = ?').get(ownerId).seq);
    const totalTasks = count('SELECT COUNT(*) AS count FROM tasks WHERE owner_id = ?', ownerId);
    const openTasks = count(
      "SELECT COUNT(*) AS count FROM tasks WHERE owner_id = ? AND status IN ('open','queued','claimed','running','in_progress','blocked','review','reviewing')",
      ownerId,
    );
    const totalMessages = count('SELECT COUNT(*) AS count FROM agent_messages WHERE owner_id = ?', ownerId);
    const activeLocks = count(
      'SELECT COUNT(*) AS count FROM resource_locks WHERE owner_id = ? AND expires_at > ?',
      ownerId,
      now,
    );
    return {
      dbPath: this.dbPath,
      dbSizeBytes,
      total,
      active,
      archived,
      expired,
      kinds,
      categories,
      visibilities,
      scopes,
      lastUpdatedAt: last?.lastUpdatedAt ?? null,
      schemaVersion: 6,
      ownerId,
      historyEntries,
      auditEntries,
      agents,
      latestEventSeq,
      tasks: { total: totalTasks, active: openTasks },
      messages: { total: totalMessages },
      locks: { active: activeLocks },
    };
  }

  history(uid, options = {}) {
    const memoryUid = String(uid ?? '').trim();
    if (!memoryUid) throw new Error('id is required');
    const limit = normalizeLimit(options.limit ?? 50, 50, 500);
    const ownerId = options.ownerId ?? this.ownerId;
    const rows = this.db
      .prepare(
        `SELECT id, memory_uid, version, action, snapshot, actor, created_at
         FROM memory_history WHERE memory_uid = ? AND owner_id = ?
         ORDER BY version DESC, id DESC LIMIT ?`,
      )
      .all(memoryUid, ownerId, limit);
    const history = rows.map((row) => {
      let snapshot = null;
      try {
        snapshot = JSON.parse(row.snapshot);
      } catch {
        snapshot = null;
      }
      return {
        id: row.id,
        memoryId: row.memory_uid,
        version: Number(row.version),
        action: row.action,
        actor: row.actor,
        createdAt: row.created_at,
        snapshot,
      };
    });
    this._audit('history', memoryUid, { count: history.length });
    return history;
  }

  auditLog(options = {}) {
    const limit = normalizeLimit(options.limit ?? 100, 100, 1000);
    const offset = normalizeOffset(options.offset ?? 0);
    const conditions = [];
    const params = [];
    for (const field of ['actor', 'action', 'outcome']) {
      if (options[field] !== undefined && options[field] !== null && String(options[field]).trim() !== '') {
        conditions.push(`${field} = ?`);
        params.push(String(options[field]).trim());
      }
    }
    conditions.push('owner_id = ?');
    params.push(options.ownerId ?? this.ownerId);
    const sql = `SELECT id, actor, action, target, outcome, detail, created_at
      FROM audit_log ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
      ORDER BY id DESC LIMIT ? OFFSET ?`;
    return this.db
      .prepare(sql)
      .all(...params, limit, offset)
      .map((row) => {
        let detail = null;
        if (row.detail) {
          try {
            detail = JSON.parse(row.detail);
          } catch {
            detail = row.detail;
          }
        }
        return {
          id: row.id,
          actor: row.actor,
          action: row.action,
          target: row.target,
          outcome: row.outcome,
          detail,
          createdAt: row.created_at,
        };
      });
  }

  eventsSince(since = 0, options = {}) {
    const seq = Number(since ?? 0);
    if (!Number.isInteger(seq) || seq < 0) throw new Error('since must be a non-negative integer');
    const limit = normalizeLimit(options.limit ?? 100, 100, 1000);
    const ownerId = options.ownerId ?? this.ownerId;
    return this.db
      .prepare(
        `SELECT seq, type, memory_uid, version, actor, payload, created_at
         FROM events WHERE seq > ? AND owner_id = ? ORDER BY seq ASC LIMIT ?`,
      )
      .all(seq, ownerId, limit)
      .map((row) => {
        let payload = null;
        if (row.payload) {
          try {
            payload = JSON.parse(row.payload);
          } catch {
            payload = row.payload;
          }
        }
        return {
          seq: Number(row.seq),
          type: row.type,
          memoryId: row.memory_uid ?? null,
          version: row.version === null ? null : Number(row.version),
          actor: row.actor,
          payload,
          createdAt: row.created_at,
        };
      });
  }

  registerEmbeddingModel(descriptor = {}) {
    const provider = String(descriptor.provider ?? descriptor.name ?? '').trim();
    const model = String(descriptor.model ?? '').trim();
    const modelVersion = String(descriptor.modelVersion ?? '').trim();
    const dimensions = Number(descriptor.dimensions);
    if (!provider || !model || !modelVersion || !Number.isInteger(dimensions) || dimensions < 1) {
      throw new Error('embedding model requires provider/name, model, modelVersion and positive integer dimensions');
    }
    const id = String(descriptor.id ?? embeddingModelId({ name: provider, model, modelVersion, dimensions }));
    const existing = this.db.prepare('SELECT * FROM embedding_models WHERE id = ?').get(id);
    if (existing) return this._formatEmbeddingModel(existing);
    const now = nowIso();
    const metadata = descriptor.metadata && typeof descriptor.metadata === 'object'
      ? { ...descriptor.metadata }
      : {};
    if (descriptor.active === true) metadata.isActive = true;
    this._tx(() => {
      if (metadata.isActive) {
        this._clearActiveEmbeddingModels();
      }
      this.db
        .prepare(
          `INSERT INTO embedding_models (id, provider, model, model_version, dimensions, created_at, metadata)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, provider, model, modelVersion, dimensions, now, JSON.stringify(metadata));
    });
    return this.getEmbeddingModel(id);
  }

  _clearActiveEmbeddingModels() {
    const rows = this.db.prepare('SELECT id, metadata FROM embedding_models').all();
    const update = this.db.prepare('UPDATE embedding_models SET metadata = ? WHERE id = ?');
    for (const row of rows) {
      let metadata = {};
      try { metadata = row.metadata ? JSON.parse(row.metadata) : {}; } catch { metadata = {}; }
      if (metadata.isActive) {
        delete metadata.isActive;
        update.run(JSON.stringify(metadata), row.id);
      }
    }
  }

  _formatEmbeddingModel(row) {
    let metadata = {};
    try { metadata = row.metadata ? JSON.parse(row.metadata) : {}; } catch { metadata = {}; }
    return {
      id: row.id,
      provider: row.provider,
      model: row.model,
      modelVersion: row.model_version,
      dimensions: Number(row.dimensions),
      active: Boolean(metadata.isActive),
      metadata,
      createdAt: row.created_at,
    };
  }

  getEmbeddingModel(id) {
    if (!id) return null;
    const row = this.db.prepare('SELECT * FROM embedding_models WHERE id = ?').get(String(id));
    return row ? this._formatEmbeddingModel(row) : null;
  }

  listEmbeddingModels() {
    return this.db
      .prepare('SELECT * FROM embedding_models ORDER BY created_at DESC, id ASC')
      .all()
      .map((row) => this._formatEmbeddingModel(row));
  }

  getActiveEmbeddingModel() {
    return this.listEmbeddingModels().find((model) => model.active) ?? null;
  }

  setActiveEmbeddingModel(id) {
    const modelId = String(id ?? '').trim();
    if (!modelId) throw new Error('modelId is required');
    return this._tx(() => {
      const existing = this.db.prepare('SELECT * FROM embedding_models WHERE id = ?').get(modelId);
      if (!existing) throw new Error(`Embedding model not found: ${modelId}`);
      this._clearActiveEmbeddingModels();
      let metadata = {};
      try { metadata = existing.metadata ? JSON.parse(existing.metadata) : {}; } catch { metadata = {}; }
      metadata.isActive = true;
      metadata.activatedAt = nowIso();
      this.db
        .prepare('UPDATE embedding_models SET metadata = ? WHERE id = ?')
        .run(JSON.stringify(metadata), modelId);
      return this.getEmbeddingModel(modelId);
    });
  }

  saveMemoryEmbedding(memoryUid, modelId, contentHash, vector) {
    const uid = String(memoryUid ?? '').trim();
    const id = String(modelId ?? '').trim();
    const model = this.getEmbeddingModel(id);
    if (!model) throw new Error(`Embedding model not registered: ${id}`);
    const blob = encodeVector(vector, model.dimensions);
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO memory_embeddings (memory_uid, model_id, content_hash, vector, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(memory_uid, model_id) DO UPDATE SET
           content_hash = excluded.content_hash,
           vector = excluded.vector,
           updated_at = excluded.updated_at`,
      )
      .run(uid, id, String(contentHash ?? ''), blob, now, now);
    return { memoryId: uid, modelId: id, contentHash: String(contentHash ?? ''), dimensions: model.dimensions, updatedAt: now };
  }

  getMemoryEmbedding(memoryUid, modelId) {
    const row = this.db
      .prepare('SELECT * FROM memory_embeddings WHERE memory_uid = ? AND model_id = ?')
      .get(String(memoryUid ?? ''), String(modelId ?? ''));
    if (!row) return null;
    const model = this.getEmbeddingModel(row.model_id);
    return {
      memoryId: row.memory_uid,
      modelId: row.model_id,
      contentHash: row.content_hash,
      vector: decodeVector(row.vector, model?.dimensions),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  deleteEmbeddingsForModel(modelId) {
    const result = this.db.prepare('DELETE FROM memory_embeddings WHERE model_id = ?').run(String(modelId ?? ''));
    return { modelId: String(modelId ?? ''), deleted: Number(result.changes ?? 0) };
  }

  embeddingStats(modelId) {
    const models = this.listEmbeddingModels();
    const active = models.find((model) => model.active) ?? null;
    const targetId = modelId ? String(modelId) : null;
    const counts = targetId
      ? this.db
          .prepare('SELECT model_id, COUNT(*) AS count FROM memory_embeddings WHERE model_id = ? GROUP BY model_id')
          .all(targetId)
      : this.db
          .prepare('SELECT model_id, COUNT(*) AS count FROM memory_embeddings GROUP BY model_id')
          .all();
    const byModel = Object.fromEntries(counts.map((row) => [row.model_id, Number(row.count)]));
    const totalVectors = Object.values(byModel).reduce((sum, n) => sum + n, 0);
    return {
      models,
      activeModelId: active?.id ?? null,
      vectorCountByModel: byModel,
      totalVectors,
    };
  }

  listMemoryEmbeddings(modelId, options = {}) {
    const id = String(modelId ?? '').trim();
    const model = this.getEmbeddingModel(id);
    if (!model) return [];
    const { conditions, params } = this._buildFilters(options);
    const where = ['e.model_id = ?', ...conditions].join(' AND ');
    const sql = `SELECT m.*, e.content_hash AS emb_content_hash, e.vector AS emb_vector, e.updated_at AS emb_updated_at
      FROM memory_embeddings e
      JOIN memories m ON m.uid = e.memory_uid
      WHERE ${where}`;
    return this.db.prepare(sql).all(id, ...params).map((row) => ({
      memory: rowToMemory(row),
      contentHash: row.emb_content_hash,
      vector: decodeVector(row.emb_vector, model.dimensions),
      updatedAt: row.emb_updated_at,
    }));
  }

  close() {
    this.db.close();
  }
}

export default AgentMemory;
