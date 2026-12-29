import crypto from 'node:crypto';
import { MEMORY_VISIBILITIES } from './store.js';

export const TASK_STATUSES = Object.freeze([
  'open',
  'claimed',
  'in_progress',
  'blocked',
  'review',
  'done',
  'cancelled',
]);

export const ACTIVE_TASK_STATUSES = Object.freeze([
  'open',
  'claimed',
  'in_progress',
  'blocked',
  'review',
]);

export const MESSAGE_KINDS = Object.freeze([
  'handoff',
  'question',
  'blocker',
  'review',
  'info',
]);

export const AGENT_PRESENCES = Object.freeze([
  'idle',
  'busy',
  'blocked',
  'offline',
]);

export const HANDOFF_TEST_STATUSES = Object.freeze([
  'passed',
  'failed',
  'not_run',
  'partial',
]);

const TASK_STATUS_SET = new Set(TASK_STATUSES);
const MESSAGE_KIND_SET = new Set(MESSAGE_KINDS);
const VISIBILITY_SET = new Set(MEMORY_VISIBILITIES);
const PRESENCE_SET = new Set(AGENT_PRESENCES);
const TEST_STATUS_SET = new Set(HANDOFF_TEST_STATUSES);
const TITLE_MAX = 200;
const DESCRIPTION_MAX = 20_000;
const SCOPE_MAX = 120;
const SUBJECT_MAX = 200;
const BODY_MAX = 20_000;
const RESULT_MAX = 20_000;
const RESOURCE_KEY_MAX = 300;
const DEFAULT_LEASE_SECONDS = 1800;
const DEFAULT_LOCK_TTL_SECONDS = 900;
const MIN_LEASE_SECONDS = 10;
const MAX_LEASE_SECONDS = 86_400;

function nowIso() {
  return new Date().toISOString();
}

function badRequest(message) {
  const error = new Error(message);
  error.code = 'BAD_REQUEST';
  return error;
}

function notFound(message) {
  const error = new Error(message);
  error.code = 'NOT_FOUND';
  return error;
}

function parseJsonArray(value) {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function parseJsonObject(value, fallback = null) {
  if (!value) return fallback;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function normalizeCapabilities(value, field = 'capabilities') {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw badRequest(`${field} must be an array of capability tags`);
  const list = [];
  for (const raw of value) {
    if (raw === undefined || raw === null) continue;
    const cap = String(raw).trim().toLowerCase().replace(/\s+/g, '-');
    if (!cap) continue;
    if (!/^[a-z0-9][a-z0-9._-]{0,39}$/.test(cap)) {
      throw badRequest(`Invalid capability tag "${raw}" in ${field}`);
    }
    if (!list.includes(cap)) list.push(cap);
  }
  if (list.length > 20) throw badRequest(`${field} supports at most 20 tags`);
  return list;
}

export function normalizePresence(value, fallback = 'idle') {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const presence = String(value).trim().toLowerCase();
  if (!PRESENCE_SET.has(presence)) {
    throw badRequest(`Invalid presence "${value}". Expected one of: ${AGENT_PRESENCES.join(', ')}`);
  }
  return presence;
}

export function normalizeResourceKey(value) {
  const raw = String(value ?? '').trim();
  if (!raw) throw badRequest('resourceKey is required and must not be empty');
  const cleaned = raw
    .replaceAll('\\', '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '');
  if (!cleaned) throw badRequest('resourceKey must not be empty');
  if (cleaned.length > RESOURCE_KEY_MAX) {
    throw badRequest(`resourceKey is too long (max ${RESOURCE_KEY_MAX})`);
  }
  return cleaned;
}

function normalizeTaskStatus(value, fallback = 'open') {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const status = String(value).trim().toLowerCase();
  if (!TASK_STATUS_SET.has(status)) {
    throw badRequest(`Invalid task status "${value}". Expected one of: ${TASK_STATUSES.join(', ')}`);
  }
  return status;
}

function normalizeMessageKind(value, fallback = 'info') {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const kind = String(value).trim().toLowerCase();
  if (!MESSAGE_KIND_SET.has(kind)) {
    throw badRequest(`Invalid message kind "${value}". Expected one of: ${MESSAGE_KINDS.join(', ')}`);
  }
  return kind;
}

function normalizeVisibility(value) {
  if (value === undefined || value === null || String(value).trim() === '') return 'global';
  const visibility = String(value).trim().toLowerCase();
  if (!VISIBILITY_SET.has(visibility)) {
    throw badRequest(`Invalid visibility "${value}". Expected one of: ${MEMORY_VISIBILITIES.join(', ')}`);
  }
  return visibility;
}

function normalizePriority(value, fallback = 3) {
  const n = Number(value ?? fallback);
  if (!Number.isInteger(n) || n < 1 || n > 5) {
    throw badRequest('priority must be an integer from 1 to 5');
  }
  return n;
}

function normalizeScope(value, fallback = 'global') {
  const scope = String(value ?? fallback).trim().replace(/\s+/g, ' ').toLowerCase();
  if (!scope) throw badRequest('scope must not be empty');
  if (scope.length > SCOPE_MAX) throw badRequest(`scope is too long (max ${SCOPE_MAX})`);
  return scope;
}

function normalizeTitle(value) {
  const title = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!title) throw badRequest('title is required and must not be empty');
  if (title.length > TITLE_MAX) throw badRequest(`title is too long (max ${TITLE_MAX})`);
  return title;
}

function normalizeText(value, field, max, required = false) {
  if (value === undefined || value === null) {
    if (required) throw badRequest(`${field} is required`);
    return '';
  }
  const text = String(value).replace(/\r\n?/g, '\n').trim();
  if (required && !text) throw badRequest(`${field} must not be empty`);
  if (text.length > max) throw badRequest(`${field} is too long (max ${max})`);
  return text;
}

function normalizeIdList(value, field, maxItems = 50) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw badRequest(`${field} must be an array of ids`);
  const ids = [];
  for (const raw of value) {
    const id = String(raw ?? '').trim();
    if (!id) continue;
    if (id.length > 200) throw badRequest(`${field} contains an id longer than 200 characters`);
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length > maxItems) throw badRequest(`${field} supports at most ${maxItems} items`);
  return ids;
}

function normalizeStringList(value, field, maxItems = 50, maxItemLength = 500) {
  if (!Array.isArray(value)) throw badRequest(`handoff.${field} must be an array of strings`);
  const list = [];
  for (const raw of value) {
    const item = String(raw ?? '').trim();
    if (!item) continue;
    if (item.length > maxItemLength) throw badRequest(`handoff.${field} item is too long (max ${maxItemLength})`);
    list.push(item);
  }
  if (list.length > maxItems) throw badRequest(`handoff.${field} supports at most ${maxItems} items`);
  return list;
}

function normalizeOptionalAgentId(value, field = 'agentId') {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const id = String(value).trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(id)) {
    throw badRequest(`Invalid ${field}: ${value}`);
  }
  return id;
}

/**
 * Validate and normalize a structured handoff packet while remaining backward
 * compatible with custom extra properties.
 */
export function normalizeHandoff(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw badRequest('handoff must be a JSON object');
  }
  const normalized = { ...value };
  if (normalized.summary !== undefined && normalized.summary !== null) {
    normalized.summary = normalizeText(normalized.summary, 'handoff.summary', 4000, false);
  }
  if (normalized.completed !== undefined && normalized.completed !== null) {
    normalized.completed = normalizeStringList(normalized.completed, 'completed', 50);
  }
  if (normalized.filesChanged !== undefined && normalized.filesChanged !== null) {
    normalized.filesChanged = normalizeStringList(normalized.filesChanged, 'filesChanged', 200, 300)
      .map((f) => f.replaceAll('\\', '/'));
  }
  if (normalized.testStatus !== undefined && normalized.testStatus !== null) {
    const st = String(normalized.testStatus).trim().toLowerCase();
    if (!TEST_STATUS_SET.has(st)) {
      throw badRequest(`Invalid handoff.testStatus "${normalized.testStatus}". Expected one of: ${HANDOFF_TEST_STATUSES.join(', ')}`);
    }
    normalized.testStatus = st;
  }
  if (normalized.blockers !== undefined && normalized.blockers !== null) {
    normalized.blockers = normalizeStringList(normalized.blockers, 'blockers', 50);
  }
  if (normalized.nextSteps !== undefined && normalized.nextSteps !== null) {
    normalized.nextSteps = normalizeStringList(normalized.nextSteps, 'nextSteps', 50);
  }
  if (normalized.memoryIds !== undefined && normalized.memoryIds !== null) {
    normalized.memoryIds = normalizeIdList(normalized.memoryIds, 'handoff.memoryIds', 100);
  }
  const serialized = JSON.stringify(normalized);
  if (serialized.length > 20_000) throw badRequest('handoff payload is too large (max 20 KB)');
  return normalized;
}

export function formatHandoffBody(handoff, fallbackText) {
  if (!handoff || typeof handoff !== 'object') return fallbackText;
  const parts = [];
  if (handoff.summary) parts.push(`Summary: ${handoff.summary}`);
  else if (fallbackText) parts.push(fallbackText);
  if (Array.isArray(handoff.completed) && handoff.completed.length) {
    parts.push(`Completed: ${handoff.completed.join('; ')}`);
  }
  if (Array.isArray(handoff.filesChanged) && handoff.filesChanged.length) {
    parts.push(`Files changed: ${handoff.filesChanged.join(', ')}`);
  }
  if (handoff.testStatus) {
    parts.push(`Test status: ${handoff.testStatus}`);
  }
  if (Array.isArray(handoff.blockers) && handoff.blockers.length) {
    parts.push(`Blockers: ${handoff.blockers.join('; ')}`);
  }
  if (Array.isArray(handoff.nextSteps) && handoff.nextSteps.length) {
    parts.push(`Next steps: ${handoff.nextSteps.join('; ')}`);
  }
  return parts.length ? parts.join('\n') : fallbackText;
}

function normalizeLeaseSeconds(value, fallback = DEFAULT_LEASE_SECONDS) {
  if (value === undefined || value === null) return fallback;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds < MIN_LEASE_SECONDS || seconds > MAX_LEASE_SECONDS) {
    throw badRequest(`duration must be between ${MIN_LEASE_SECONDS} and ${MAX_LEASE_SECONDS} seconds`);
  }
  return Math.floor(seconds);
}

function normalizeLimit(value, fallback, max) {
  const n = Number(value ?? fallback);
  if (!Number.isInteger(n) || n < 1 || n > max) {
    throw badRequest(`limit must be an integer from 1 to ${max}`);
  }
  return n;
}

export function taskResourceForRow(row, fallbackOwnerId = 'local-user') {
  return {
    id: row.id,
    ownerId: row.owner_id ?? fallbackOwnerId,
    ownerAgentId: row.owner_agent_id,
    visibility: row.visibility ?? 'global',
    allowedAgents: parseJsonArray(row.allowed_agents),
  };
}

function taskConflictError(existing, expectedVersion) {
  const error = new Error(
    `Version conflict for task ${existing.id}: expected ${expectedVersion}, current ${existing.version}`,
  );
  error.code = 'VERSION_CONFLICT';
  error.taskId = existing.id;
  error.expectedVersion = Number(expectedVersion);
  error.currentVersion = Number(existing.version);
  error.current = rowToTask(existing);
  return error;
}

function rowToTask(row, extra = {}) {
  if (!row) return null;
  const now = nowIso();
  const leaseExpired = Boolean(
    row.lease_expires_at &&
    (row.status === 'claimed' || row.status === 'in_progress') &&
    row.lease_expires_at <= now,
  );
  return {
    id: row.id,
    ownerId: row.owner_id,
    ownerAgentId: row.owner_agent_id,
    title: row.title,
    description: row.description ?? '',
    scope: row.scope,
    status: row.status,
    priority: Number(row.priority),
    assigneeAgentId: row.assignee_agent_id ?? null,
    visibility: row.visibility ?? 'global',
    allowedAgents: parseJsonArray(row.allowed_agents),
    dependsOn: parseJsonArray(row.depends_on),
    relatedMemoryIds: parseJsonArray(row.related_memory_ids),
    requiredCapabilities: parseJsonArray(row.required_capabilities),
    resultSummary: row.result_summary ?? null,
    resultMemoryIds: parseJsonArray(row.result_memory_ids),
    handoff: parseJsonObject(row.handoff, null),
    leaseExpiresAt: row.lease_expires_at ?? null,
    leaseExpired,
    version: Number(row.version ?? 1),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at ?? null,
    ...extra,
  };
}

function rowToMessage(row, viewerAgentId = null) {
  if (!row) return null;
  const readBy = parseJsonObject(row.read_by, {});
  const readAt = viewerAgentId ? (readBy[viewerAgentId] ?? null) : null;
  return {
    id: row.id,
    ownerId: row.owner_id,
    fromAgentId: row.from_agent_id,
    toAgentId: row.to_agent_id ?? null,
    broadcast: row.to_agent_id === null || row.to_agent_id === undefined,
    taskId: row.task_id ?? null,
    kind: row.kind,
    subject: row.subject ?? '',
    body: row.body,
    payload: parseJsonObject(row.payload, null),
    readBy,
    read: viewerAgentId ? Boolean(readAt) : Object.keys(readBy).length > 0,
    readAt,
    createdAt: row.created_at,
  };
}

function rowToLock(row) {
  if (!row) return null;
  const now = nowIso();
  return {
    resourceKey: row.resource_key,
    ownerId: row.owner_id,
    holderAgentId: row.holder_agent_id,
    taskId: row.task_id ?? null,
    scope: row.scope ?? 'global',
    reason: row.reason ?? null,
    fencingToken: Number(row.fencing_token ?? 1),
    acquiredAt: row.acquired_at,
    expiresAt: row.expires_at,
    expired: row.expires_at <= now,
    updatedAt: row.updated_at,
  };
}

/**
 * Multi-agent collaboration storage operating on the same SQLite database
 * (schema v5) as AgentMemory. Provides shared task board with atomic claim +
 * lease semantics, async inbox for cross-agent handoffs, and fencing-token
 * soft resource locks to prevent concurrent file/module collisions.
 */
export class CollaborationStore {
  constructor(store) {
    this.store = store;
  }

  get db() {
    return this.store.db;
  }

  get ownerId() {
    return this.store.ownerId;
  }

  getTaskRaw(id) {
    const taskId = String(id ?? '').trim();
    if (!taskId) throw badRequest('task id is required');
    return this.db.prepare('SELECT * FROM tasks WHERE id = ? AND owner_id = ?').get(taskId, this.ownerId);
  }

  _unmetDependencies(dependsOn) {
    if (!Array.isArray(dependsOn) || dependsOn.length === 0) return [];
    const unmet = [];
    const stmt = this.db.prepare('SELECT id, title, status FROM tasks WHERE id = ? AND owner_id = ?');
    for (const depId of dependsOn) {
      const dep = stmt.get(depId, this.ownerId);
      if (!dep) {
        unmet.push({ id: depId, status: 'missing' });
      } else if (dep.status !== 'done') {
        unmet.push({ id: dep.id, title: dep.title, status: dep.status });
      }
    }
    return unmet;
  }

  _formatTaskWithDeps(row) {
    const dependsOn = parseJsonArray(row.depends_on);
    const unmetDependencies = this._unmetDependencies(dependsOn);
    return rowToTask(row, { unmetDependencies });
  }

  createTask(input = {}, options = {}) {
    const ownerAgentId = options.actor;
    if (!ownerAgentId) throw badRequest('actor is required');
    const title = normalizeTitle(input.title);
    const description = normalizeText(input.description, 'description', DESCRIPTION_MAX, false);
    const scope = normalizeScope(input.scope, 'global');
    const priority = normalizePriority(input.priority, 3);
    const assigneeAgentId = normalizeOptionalAgentId(input.assigneeAgentId, 'assigneeAgentId');
    const visibility = normalizeVisibility(input.visibility);
    const allowedAgents = visibility === 'restricted' ? (input.allowedAgents ?? []) : [];
    const dependsOn = normalizeIdList(input.dependsOn, 'dependsOn', 50);
    const relatedMemoryIds = normalizeIdList(input.relatedMemoryIds, 'relatedMemoryIds', 100);
    const requiredCapabilities = normalizeCapabilities(input.requiredCapabilities, 'requiredCapabilities');
    const handoff = normalizeHandoff(input.handoff);
    const now = nowIso();
    const id = crypto.randomUUID();

    return this.store._tx(() => {
      for (const depId of dependsOn) {
        const dep = this.db.prepare('SELECT id FROM tasks WHERE id = ? AND owner_id = ?').get(depId, this.ownerId);
        if (!dep) throw badRequest(`dependsOn references unknown task: ${depId}`);
      }
      this.db
        .prepare(
          `INSERT INTO tasks
           (id, owner_id, owner_agent_id, title, description, scope, status, priority,
            assignee_agent_id, visibility, allowed_agents, depends_on, related_memory_ids,
            required_capabilities, handoff, version, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          id,
          this.ownerId,
          ownerAgentId,
          title,
          description,
          scope,
          priority,
          assigneeAgentId,
          visibility,
          JSON.stringify(allowedAgents),
          JSON.stringify(dependsOn),
          JSON.stringify(relatedMemoryIds),
          JSON.stringify(requiredCapabilities),
          handoff ? JSON.stringify(handoff) : null,
          now,
          now,
        );
      const created = this.getTaskRaw(id);
      this.store._event('task.created', id, 1, ownerAgentId, {
        title,
        scope,
        priority,
        assigneeAgentId,
        visibility,
        requiredCapabilities,
      });
      this.store._audit('task.create', id, { scope, priority, assigneeAgentId, visibility }, { actor: ownerAgentId });
      return this._formatTaskWithDeps(created);
    });
  }

  getTask(id) {
    const row = this.getTaskRaw(id);
    if (!row) return null;
    const msgCount = Number(
      this.db
        .prepare('SELECT COUNT(*) AS count FROM agent_messages WHERE owner_id = ? AND task_id = ?')
        .get(this.ownerId, row.id).count,
    );
    const locks = this.listLocks({ taskId: row.id });
    return { ...this._formatTaskWithDeps(row), messageCount: msgCount, activeLocks: locks };
  }

  listTasks(options = {}) {
    const limit = normalizeLimit(options.limit ?? 30, 30, 100);
    const offset = Number(options.offset ?? 0);
    if (!Number.isInteger(offset) || offset < 0) throw badRequest('offset must be a non-negative integer');
    const conditions = ['t.owner_id = ?'];
    const params = [this.ownerId];

    if (options.policyFilter?.sql) {
      conditions.push(`(${options.policyFilter.sql})`);
      params.push(...(options.policyFilter.params ?? []));
    }
    if (options.status !== undefined && options.status !== null && String(options.status).trim() !== '') {
      conditions.push('t.status = ?');
      params.push(normalizeTaskStatus(options.status));
    } else if (!options.includeDone) {
      conditions.push("t.status NOT IN ('done', 'cancelled')");
    }
    if (options.scope !== undefined && options.scope !== null && String(options.scope).trim() !== '') {
      conditions.push('t.scope = ?');
      params.push(normalizeScope(options.scope));
    }
    if (options.assigneeAgentId !== undefined && options.assigneeAgentId !== null && String(options.assigneeAgentId).trim() !== '') {
      conditions.push('t.assignee_agent_id = ?');
      params.push(normalizeOptionalAgentId(options.assigneeAgentId, 'assigneeAgentId'));
    }
    if (options.requiredCapability !== undefined && options.requiredCapability !== null && String(options.requiredCapability).trim() !== '') {
      const cap = normalizeCapabilities([options.requiredCapability], 'requiredCapability')[0];
      conditions.push('EXISTS (SELECT 1 FROM json_each(t.required_capabilities) WHERE value = ?)');
      params.push(cap);
    }
    if (options.onlyClaimable && options.viewerAgentId) {
      const now = nowIso();
      conditions.push(
        "((t.status = 'open' AND (t.assignee_agent_id IS NULL OR t.assignee_agent_id = ?)) " +
        "OR (t.status IN ('claimed','in_progress') AND t.lease_expires_at IS NOT NULL AND t.lease_expires_at <= ?))",
      );
      params.push(options.viewerAgentId, now);
    }

    const sql = `SELECT t.* FROM tasks t
      WHERE ${conditions.join(' AND ')}
      ORDER BY t.priority DESC, t.updated_at DESC
      LIMIT ? OFFSET ?`;
    const rows = this.db.prepare(sql).all(...params, limit, offset);
    let tasks = rows.map((row) => this._formatTaskWithDeps(row));
    if (options.onlyClaimable) {
      tasks = tasks.filter((task) => task.unmetDependencies.length === 0);
    }
    if (Array.isArray(options.matchCapabilities)) {
      const capSet = new Set(options.matchCapabilities);
      tasks = tasks.filter((task) =>
        task.requiredCapabilities.length === 0 ||
        task.requiredCapabilities.every((req) => capSet.has(req)),
      );
    }
    return tasks;
  }

  /**
   * Atomically claim an open task, renew one already claimed by the same agent,
   * or take over a task whose lease has expired. Runs inside BEGIN IMMEDIATE.
   */
  claimTask(id, options = {}) {
    const actor = options.actor;
    if (!actor) throw badRequest('actor is required');
    const leaseSeconds = normalizeLeaseSeconds(options.leaseSeconds, DEFAULT_LEASE_SECONDS);

    return this.store._tx(() => {
      const existing = this.getTaskRaw(id);
      if (!existing) throw notFound(`Task not found: ${id}`);

      if (options.expectedVersion !== undefined && options.expectedVersion !== null) {
        const expected = Number(options.expectedVersion);
        if (!Number.isInteger(expected) || expected < 1) {
          throw badRequest('expectedVersion must be a positive integer');
        }
        if (Number(existing.version) !== expected) {
          throw taskConflictError(existing, expected);
        }
      }

      const dependsOn = parseJsonArray(existing.depends_on);
      const unmet = this._unmetDependencies(dependsOn);
      if (unmet.length > 0) {
        const error = new Error(`Task ${existing.id} is blocked by unmet dependencies`);
        error.code = 'TASK_BLOCKED_BY_DEPS';
        error.taskId = existing.id;
        error.unmetDependencies = unmet;
        throw error;
      }

      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const leaseExpired = Boolean(existing.lease_expires_at && existing.lease_expires_at <= now);
      const sameAssignee = existing.assignee_agent_id === actor;

      let nextStatus = 'claimed';
      let takeover = false;
      let renewed = false;

      if (existing.status === 'open') {
        if (existing.assignee_agent_id && !sameAssignee) {
          const error = new Error(`Task ${existing.id} is explicitly assigned to ${existing.assignee_agent_id}`);
          error.code = 'TASK_ALREADY_CLAIMED';
          error.taskId = existing.id;
          error.current = rowToTask(existing);
          throw error;
        }
        nextStatus = 'claimed';
      } else if (existing.status === 'claimed' || existing.status === 'in_progress') {
        if (sameAssignee) {
          nextStatus = existing.status;
          renewed = true;
        } else if (leaseExpired) {
          nextStatus = 'claimed';
          takeover = true;
        } else {
          const error = new Error(
            `Task ${existing.id} is already claimed by ${existing.assignee_agent_id} until ${existing.lease_expires_at ?? 'indefinitely'}`,
          );
          error.code = 'TASK_ALREADY_CLAIMED';
          error.taskId = existing.id;
          error.current = rowToTask(existing);
          throw error;
        }
      } else if (existing.status === 'review' && (!existing.assignee_agent_id || sameAssignee)) {
        nextStatus = 'review';
        renewed = sameAssignee;
      } else {
        const error = new Error(`Task ${existing.id} cannot be claimed in status "${existing.status}"`);
        error.code = 'TASK_NOT_CLAIMABLE';
        error.taskId = existing.id;
        error.current = rowToTask(existing);
        throw error;
      }

      const leaseExpiresAt = new Date(nowMs + leaseSeconds * 1000).toISOString();
      const nextVersion = Number(existing.version) + 1;
      const previousAssignee = existing.assignee_agent_id ?? null;

      this.db
        .prepare(
          `UPDATE tasks
           SET status = ?, assignee_agent_id = ?, lease_expires_at = ?, version = ?, updated_at = ?
           WHERE id = ? AND owner_id = ?`,
        )
        .run(nextStatus, actor, leaseExpiresAt, nextVersion, now, existing.id, this.ownerId);

      const updated = this.getTaskRaw(existing.id);
      this.store._event('task.claimed', existing.id, nextVersion, actor, {
        status: nextStatus,
        leaseExpiresAt,
        takeover,
        renewed,
        previousAssignee,
      });
      this.store._audit('task.claim', existing.id, {
        version: nextVersion,
        takeover,
        renewed,
        leaseSeconds,
      }, { actor });
      return { task: this._formatTaskWithDeps(updated), takeover, renewed };
    });
  }

  updateTask(id, patch = {}, options = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw badRequest('patch must be an object');
    }
    const allowed = new Set([
      'title', 'description', 'scope', 'status', 'priority', 'assigneeAgentId',
      'dependsOn', 'relatedMemoryIds', 'requiredCapabilities', 'resultSummary',
      'resultMemoryIds', 'handoff', 'visibility', 'allowedAgents', 'leaseSeconds',
    ]);
    for (const key of Object.keys(patch)) {
      if (!allowed.has(key)) throw badRequest(`Unsupported task field: ${key}`);
    }
    if (Object.keys(patch).length === 0) throw badRequest('patch must contain at least one field');

    const actor = options.actor;
    const expectedVersion = Number(options.expectedVersion);
    if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
      const error = new Error('expectedVersion is required and must be a positive integer');
      error.code = 'VERSION_REQUIRED';
      throw error;
    }

    return this.store._tx(() => {
      const existing = this.getTaskRaw(id);
      if (!existing) throw notFound(`Task not found: ${id}`);
      if (Number(existing.version) !== expectedVersion) {
        throw taskConflictError(existing, expectedVersion);
      }

      const title = patch.title !== undefined ? normalizeTitle(patch.title) : existing.title;
      const description = patch.description !== undefined
        ? normalizeText(patch.description, 'description', DESCRIPTION_MAX, false)
        : existing.description;
      const scope = patch.scope !== undefined ? normalizeScope(patch.scope) : existing.scope;
      const status = patch.status !== undefined ? normalizeTaskStatus(patch.status) : existing.status;
      const priority = patch.priority !== undefined ? normalizePriority(patch.priority) : Number(existing.priority);
      const assigneeAgentId = patch.assigneeAgentId !== undefined
        ? normalizeOptionalAgentId(patch.assigneeAgentId, 'assigneeAgentId')
        : existing.assignee_agent_id;
      const dependsOn = patch.dependsOn !== undefined
        ? normalizeIdList(patch.dependsOn, 'dependsOn', 50)
        : parseJsonArray(existing.depends_on);
      if (dependsOn.includes(existing.id)) throw badRequest('A task cannot depend on itself');
      for (const depId of dependsOn) {
        const dep = this.db.prepare('SELECT id FROM tasks WHERE id = ? AND owner_id = ?').get(depId, this.ownerId);
        if (!dep) throw badRequest(`dependsOn references unknown task: ${depId}`);
      }
      const relatedMemoryIds = patch.relatedMemoryIds !== undefined
        ? normalizeIdList(patch.relatedMemoryIds, 'relatedMemoryIds', 100)
        : parseJsonArray(existing.related_memory_ids);
      const requiredCapabilities = patch.requiredCapabilities !== undefined
        ? normalizeCapabilities(patch.requiredCapabilities, 'requiredCapabilities')
        : parseJsonArray(existing.required_capabilities);
      const resultSummary = patch.resultSummary !== undefined
        ? (patch.resultSummary === null ? null : normalizeText(patch.resultSummary, 'resultSummary', RESULT_MAX, false))
        : existing.result_summary;
      const resultMemoryIds = patch.resultMemoryIds !== undefined
        ? normalizeIdList(patch.resultMemoryIds, 'resultMemoryIds', 100)
        : parseJsonArray(existing.result_memory_ids);
      const handoff = patch.handoff !== undefined
        ? normalizeHandoff(patch.handoff)
        : parseJsonObject(existing.handoff, null);
      const visibility = patch.visibility !== undefined
        ? normalizeVisibility(patch.visibility)
        : existing.visibility;
      const allowedAgents = visibility === 'restricted'
        ? (patch.allowedAgents !== undefined ? patch.allowedAgents : parseJsonArray(existing.allowed_agents))
        : [];

      const now = nowIso();
      let leaseExpiresAt = existing.lease_expires_at;
      if (status === 'done' || status === 'cancelled' || status === 'open') {
        leaseExpiresAt = null;
      } else if (patch.leaseSeconds !== undefined) {
        leaseExpiresAt = new Date(Date.now() + normalizeLeaseSeconds(patch.leaseSeconds) * 1000).toISOString();
      }
      const completedAt = status === 'done'
        ? (existing.completed_at ?? now)
        : (status === 'cancelled' ? existing.completed_at : null);
      const nextVersion = Number(existing.version) + 1;

      this.db
        .prepare(
          `UPDATE tasks
           SET title = ?, description = ?, scope = ?, status = ?, priority = ?,
               assignee_agent_id = ?, visibility = ?, allowed_agents = ?,
               depends_on = ?, related_memory_ids = ?, required_capabilities = ?,
               result_summary = ?, result_memory_ids = ?, handoff = ?,
               lease_expires_at = ?, version = ?, updated_at = ?, completed_at = ?
           WHERE id = ? AND owner_id = ?`,
        )
        .run(
          title,
          description,
          scope,
          status,
          priority,
          assigneeAgentId,
          visibility,
          JSON.stringify(allowedAgents),
          JSON.stringify(dependsOn),
          JSON.stringify(relatedMemoryIds),
          JSON.stringify(requiredCapabilities),
          resultSummary,
          JSON.stringify(resultMemoryIds),
          handoff ? JSON.stringify(handoff) : null,
          leaseExpiresAt,
          nextVersion,
          now,
          completedAt,
          existing.id,
          this.ownerId,
        );

      const updated = this.getTaskRaw(existing.id);
      const action = options.action ?? 'task.update';
      const eventType = status === 'done' ? 'task.completed' : action === 'task.release' ? 'task.released' : 'task.updated';
      this.store._event(eventType, existing.id, nextVersion, actor, {
        status,
        assigneeAgentId,
        previousStatus: existing.status,
      });
      this.store._audit(action, existing.id, {
        version: nextVersion,
        status,
        previousStatus: existing.status,
      }, { actor });
      return this._formatTaskWithDeps(updated);
    });
  }

  releaseTask(id, options = {}) {
    const actor = options.actor;
    const nextAssignee = options.nextAssignee !== undefined
      ? normalizeOptionalAgentId(options.nextAssignee, 'nextAssignee')
      : null;
    const raw = this.getTaskRaw(id);
    if (!raw) throw notFound(`Task not found: ${id}`);
    if (raw.assignee_agent_id && raw.assignee_agent_id !== actor && raw.owner_agent_id !== actor) {
      const error = new Error('Only the current assignee or owning agent can release this task');
      error.code = 'FORBIDDEN';
      throw error;
    }
    const task = this.updateTask(
      id,
      { status: 'open', assigneeAgentId: nextAssignee },
      { expectedVersion: options.expectedVersion, actor, action: 'task.release' },
    );
    if (options.releaseLocks !== false) {
      this.releaseLocksForTask(id, actor);
    }
    return task;
  }

  completeTask(id, input = {}, options = {}) {
    const actor = options.actor;
    const submitForReview = Boolean(input.submitForReview);
    const nextStatus = submitForReview ? 'review' : 'done';
    const patch = {
      status: nextStatus,
      ...(input.resultSummary !== undefined ? { resultSummary: input.resultSummary } : {}),
      ...(input.resultMemoryIds !== undefined ? { resultMemoryIds: input.resultMemoryIds } : {}),
      ...(input.handoff !== undefined ? { handoff: input.handoff } : {}),
    };
    if (submitForReview && input.handoffToAgent) {
      patch.assigneeAgentId = input.handoffToAgent;
    }
    const task = this.updateTask(id, patch, {
      expectedVersion: options.expectedVersion,
      actor,
      action: submitForReview ? 'task.submit_review' : 'task.complete',
    });
    if (input.releaseLocks !== false) {
      this.releaseLocksForTask(id, actor);
    }
    return task;
  }

  // --- Soft Resource Locks with Monotonic Fencing Tokens ---

  acquireLock(resourceKey, options = {}) {
    const actor = options.actor;
    if (!actor) throw badRequest('actor is required');
    const key = normalizeResourceKey(resourceKey);
    const ttlSeconds = normalizeLeaseSeconds(options.ttlSeconds, DEFAULT_LOCK_TTL_SECONDS);
    const scope = normalizeScope(options.scope, 'global');
    const reason = options.reason !== undefined && options.reason !== null
      ? normalizeText(options.reason, 'reason', 500, false) || null
      : null;
    const taskId = options.taskId !== undefined && options.taskId !== null && String(options.taskId).trim() !== ''
      ? String(options.taskId).trim()
      : null;

    return this.store._tx(() => {
      if (taskId) {
        const task = this.getTaskRaw(taskId);
        if (!task) throw badRequest(`taskId references unknown task: ${taskId}`);
      }
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const expiresAt = new Date(nowMs + ttlSeconds * 1000).toISOString();
      const existing = this.db
        .prepare('SELECT * FROM resource_locks WHERE owner_id = ? AND resource_key = ?')
        .get(this.ownerId, key);

      let renewed = false;
      let takeover = false;
      let fencingToken = 1;

      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO resource_locks
             (resource_key, owner_id, holder_agent_id, task_id, scope, reason, fencing_token, acquired_at, expires_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
          )
          .run(key, this.ownerId, actor, taskId, scope, reason, now, expiresAt, now);
      } else if (existing.holder_agent_id === actor) {
        renewed = true;
        fencingToken = Number(existing.fencing_token ?? 1);
        this.db
          .prepare(
            `UPDATE resource_locks
             SET task_id = COALESCE(?, task_id), scope = ?, reason = COALESCE(?, reason),
                 expires_at = ?, updated_at = ?
             WHERE owner_id = ? AND resource_key = ?`,
          )
          .run(taskId, scope, reason, expiresAt, now, this.ownerId, key);
      } else if (existing.expires_at <= now) {
        takeover = true;
        fencingToken = Number(existing.fencing_token ?? 1) + 1;
        this.db
          .prepare(
            `UPDATE resource_locks
             SET holder_agent_id = ?, task_id = ?, scope = ?, reason = ?,
                 fencing_token = ?, acquired_at = ?, expires_at = ?, updated_at = ?
             WHERE owner_id = ? AND resource_key = ?`,
          )
          .run(actor, taskId, scope, reason, fencingToken, now, expiresAt, now, this.ownerId, key);
      } else {
        const error = new Error(
          `Resource "${key}" is locked by ${existing.holder_agent_id} until ${existing.expires_at}`,
        );
        error.code = 'LOCK_HELD';
        error.resourceKey = key;
        error.current = rowToLock(existing);
        throw error;
      }

      const row = this.db
        .prepare('SELECT * FROM resource_locks WHERE owner_id = ? AND resource_key = ?')
        .get(this.ownerId, key);
      const lock = rowToLock(row);
      this.store._event('lock.acquired', key, fencingToken, actor, {
        taskId: lock.taskId,
        scope: lock.scope,
        expiresAt: lock.expiresAt,
        renewed,
        takeover,
      });
      this.store._audit('lock.acquire', key, {
        fencingToken,
        ttlSeconds,
        renewed,
        takeover,
        taskId: lock.taskId,
      }, { actor });
      return { lock, fencingToken, renewed, takeover };
    });
  }

  releaseLock(options = {}) {
    const actor = options.actor;
    if (!actor) throw badRequest('actor is required');
    const force = Boolean(options.force);

    if (options.taskId && !options.resourceKey) {
      return this.releaseLocksForTask(String(options.taskId).trim(), actor, force);
    }

    const key = normalizeResourceKey(options.resourceKey);
    return this.store._tx(() => {
      const existing = this.db
        .prepare('SELECT * FROM resource_locks WHERE owner_id = ? AND resource_key = ?')
        .get(this.ownerId, key);
      if (!existing) return { released: 0, resourceKeys: [] };
      const now = nowIso();
      const expired = existing.expires_at <= now;
      if (existing.holder_agent_id !== actor && !force && !expired) {
        const error = new Error(`Lock "${key}" is held by ${existing.holder_agent_id}; only holder or admin (force) may release`);
        error.code = 'FORBIDDEN';
        throw error;
      }
      this.db
        .prepare('DELETE FROM resource_locks WHERE owner_id = ? AND resource_key = ?')
        .run(this.ownerId, key);
      this.store._event('lock.released', key, Number(existing.fencing_token ?? 1), actor, {
        previousHolder: existing.holder_agent_id,
        force,
      });
      this.store._audit('lock.release', key, { previousHolder: existing.holder_agent_id, force }, { actor });
      return { released: 1, resourceKeys: [key] };
    });
  }

  releaseLocksForTask(taskId, actor, force = false) {
    const tid = String(taskId ?? '').trim();
    if (!tid) return { released: 0, resourceKeys: [] };
    return this.store._tx(() => {
      const rows = force
        ? this.db
            .prepare('SELECT * FROM resource_locks WHERE owner_id = ? AND task_id = ?')
            .all(this.ownerId, tid)
        : this.db
            .prepare('SELECT * FROM resource_locks WHERE owner_id = ? AND task_id = ? AND holder_agent_id = ?')
            .all(this.ownerId, tid, actor);
      if (rows.length === 0) return { released: 0, resourceKeys: [] };
      const del = this.db.prepare('DELETE FROM resource_locks WHERE owner_id = ? AND resource_key = ?');
      const keys = [];
      for (const row of rows) {
        del.run(this.ownerId, row.resource_key);
        keys.push(row.resource_key);
        this.store._event('lock.released', row.resource_key, Number(row.fencing_token ?? 1), actor, {
          taskId: tid,
          previousHolder: row.holder_agent_id,
          force,
        });
      }
      this.store._audit('lock.release', tid, { count: keys.length, force }, { actor });
      return { released: keys.length, resourceKeys: keys };
    });
  }

  listLocks(options = {}) {
    const limit = normalizeLimit(options.limit ?? 50, 50, 200);
    const conditions = ['owner_id = ?'];
    const params = [this.ownerId];
    if (!options.includeExpired) {
      conditions.push('expires_at > ?');
      params.push(nowIso());
    }
    if (options.scope !== undefined && options.scope !== null && String(options.scope).trim() !== '') {
      conditions.push('scope = ?');
      params.push(normalizeScope(options.scope));
    }
    if (options.holderAgentId !== undefined && options.holderAgentId !== null && String(options.holderAgentId).trim() !== '') {
      conditions.push('holder_agent_id = ?');
      params.push(normalizeOptionalAgentId(options.holderAgentId, 'holderAgentId'));
    }
    if (options.excludeHolder) {
      conditions.push('holder_agent_id <> ?');
      params.push(normalizeOptionalAgentId(options.excludeHolder, 'excludeHolder'));
    }
    if (options.taskId !== undefined && options.taskId !== null && String(options.taskId).trim() !== '') {
      conditions.push('task_id = ?');
      params.push(String(options.taskId).trim());
    }
    return this.db
      .prepare(`SELECT * FROM resource_locks WHERE ${conditions.join(' AND ')} ORDER BY updated_at DESC LIMIT ?`)
      .all(...params, limit)
      .map(rowToLock);
  }

  // --- Async Agent Inbox ---

  sendMessage(input = {}, options = {}) {
    const fromAgentId = options.actor;
    if (!fromAgentId) throw badRequest('actor is required');
    const toAgentId = normalizeOptionalAgentId(input.toAgentId, 'toAgentId');
    const taskId = input.taskId !== undefined && input.taskId !== null && String(input.taskId).trim() !== ''
      ? String(input.taskId).trim()
      : null;
    const kind = normalizeMessageKind(input.kind, 'info');
    const subject = normalizeText(input.subject, 'subject', SUBJECT_MAX, false);
    const body = normalizeText(input.body, 'body', BODY_MAX, true);
    const payload = normalizeHandoff(input.payload);
    const id = crypto.randomUUID();
    const now = nowIso();

    return this.store._tx(() => {
      if (taskId) {
        const task = this.getTaskRaw(taskId);
        if (!task) throw badRequest(`taskId references unknown task: ${taskId}`);
      }
      this.db
        .prepare(
          `INSERT INTO agent_messages
           (id, owner_id, from_agent_id, to_agent_id, task_id, kind, subject, body, payload, read_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?)`,
        )
        .run(
          id,
          this.ownerId,
          fromAgentId,
          toAgentId,
          taskId,
          kind,
          subject,
          body,
          payload ? JSON.stringify(payload) : null,
          now,
        );
      const row = this.db.prepare('SELECT * FROM agent_messages WHERE id = ?').get(id);
      this.store._event('message.sent', id, 1, fromAgentId, {
        toAgentId,
        broadcast: toAgentId === null,
        taskId,
        kind,
      });
      this.store._audit('message.send', id, { toAgentId, taskId, kind }, { actor: fromAgentId });
      return rowToMessage(row, fromAgentId);
    });
  }

  getInbox(viewerAgentId, options = {}) {
    if (!viewerAgentId) throw badRequest('viewerAgentId is required');
    const limit = normalizeLimit(options.limit ?? 20, 20, 100);
    const includeSent = Boolean(options.includeSent);
    const unreadOnly = Boolean(options.unreadOnly);

    const conditions = ['owner_id = ?'];
    const params = [this.ownerId];

    if (includeSent) {
      conditions.push('(to_agent_id = ? OR to_agent_id IS NULL OR from_agent_id = ?)');
      params.push(viewerAgentId, viewerAgentId);
    } else {
      conditions.push('(to_agent_id = ? OR (to_agent_id IS NULL AND from_agent_id <> ?))');
      params.push(viewerAgentId, viewerAgentId);
    }

    if (options.kind !== undefined && options.kind !== null && String(options.kind).trim() !== '') {
      conditions.push('kind = ?');
      params.push(normalizeMessageKind(options.kind));
    }
    if (options.taskId !== undefined && options.taskId !== null && String(options.taskId).trim() !== '') {
      conditions.push('task_id = ?');
      params.push(String(options.taskId).trim());
    }

    const rows = this.db
      .prepare(`SELECT * FROM agent_messages WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, Math.min(limit * 4, 200));

    let messages = rows.map((row) => rowToMessage(row, viewerAgentId));
    if (unreadOnly) {
      messages = messages.filter((msg) => !msg.read && msg.fromAgentId !== viewerAgentId);
    }
    return messages.slice(0, limit);
  }

  ackMessages(viewerAgentId, messageIds = []) {
    if (!viewerAgentId) throw badRequest('viewerAgentId is required');
    const ids = normalizeIdList(messageIds, 'messageIds', 100);
    if (ids.length === 0) throw badRequest('At least one message id is required');
    const now = nowIso();

    return this.store._tx(() => {
      const acked = [];
      for (const id of ids) {
        const row = this.db
          .prepare('SELECT * FROM agent_messages WHERE id = ? AND owner_id = ?')
          .get(id, this.ownerId);
        if (!row) throw notFound(`Message not found: ${id}`);
        const visible = row.to_agent_id === viewerAgentId || row.to_agent_id === null || row.from_agent_id === viewerAgentId;
        if (!visible) {
          const error = new Error('Message is not visible to the current agent');
          error.code = 'FORBIDDEN';
          throw error;
        }
        const readBy = parseJsonObject(row.read_by, {});
        if (!readBy[viewerAgentId]) {
          readBy[viewerAgentId] = now;
          this.db
            .prepare('UPDATE agent_messages SET read_by = ? WHERE id = ?')
            .run(JSON.stringify(readBy), id);
        }
        acked.push(id);
      }
      this.store._audit('message.ack', acked[0], { count: acked.length }, { actor: viewerAgentId });
      return { acked, count: acked.length, readAt: now };
    });
  }

  summary(options = {}) {
    const policyFilter = options.policyFilter;
    const conditions = ['t.owner_id = ?'];
    const params = [this.ownerId];
    if (policyFilter?.sql) {
      conditions.push(`(${policyFilter.sql})`);
      params.push(...(policyFilter.params ?? []));
    }
    const counts = Object.fromEntries(TASK_STATUSES.map((s) => [s, 0]));
    const rows = this.db
      .prepare(`SELECT t.status, COUNT(*) AS count FROM tasks t WHERE ${conditions.join(' AND ')} GROUP BY t.status`)
      .all(...params);
    for (const row of rows) counts[row.status] = Number(row.count);

    const activeTasks = this.listTasks({
      policyFilter,
      includeDone: false,
      limit: 25,
    });
    const recentCompleted = this.listTasks({
      policyFilter,
      status: 'done',
      limit: 10,
    });
    const messageTotal = Number(
      this.db.prepare('SELECT COUNT(*) AS count FROM agent_messages WHERE owner_id = ?').get(this.ownerId).count,
    );
    const broadcastMessages = this.db
      .prepare('SELECT * FROM agent_messages WHERE owner_id = ? AND to_agent_id IS NULL ORDER BY created_at DESC LIMIT 15')
      .all(this.ownerId)
      .map((row) => rowToMessage(row, options.viewerAgentId ?? null));
    const activeLocks = this.listLocks({ limit: 30 });

    return {
      taskCounts: counts,
      activeTaskCount: ACTIVE_TASK_STATUSES.reduce((sum, s) => sum + (counts[s] ?? 0), 0),
      doneTaskCount: counts.done ?? 0,
      activeTasks,
      recentCompleted,
      messageTotal,
      broadcastMessages,
      activeLocks,
      activeLockCount: activeLocks.length,
    };
  }
}
