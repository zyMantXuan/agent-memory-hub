import crypto from 'node:crypto';
import { MEMORY_VISIBILITIES } from './store.js';

export const TASK_STATUSES = Object.freeze([
  'queued',
  'open',
  'claimed',
  'running',
  'in_progress',
  'blocked',
  'reviewing',
  'review',
  'succeeded',
  'done',
  'failed',
  'cancelled',
]);

export const ACTIVE_TASK_STATUSES = Object.freeze([
  'queued',
  'open',
  'claimed',
  'running',
  'in_progress',
  'blocked',
  'reviewing',
  'review',
]);

export const TERMINAL_TASK_STATUSES = Object.freeze([
  'succeeded',
  'done',
  'cancelled',
]);

export const DISPATCH_TASK_EVENTS = Object.freeze([
  'task.queued',
  'task.retry_requested',
]);

export const TASK_TRANSITIONS = Object.freeze({
  queued: Object.freeze(['claimed', 'cancelled', 'failed']),
  open: Object.freeze(['queued', 'claimed', 'in_progress', 'running', 'blocked', 'cancelled']),
  claimed: Object.freeze(['running', 'in_progress', 'queued', 'open', 'blocked', 'reviewing', 'review', 'succeeded', 'done', 'failed', 'cancelled']),
  running: Object.freeze(['reviewing', 'review', 'succeeded', 'done', 'failed', 'blocked', 'queued', 'cancelled']),
  in_progress: Object.freeze(['running', 'reviewing', 'review', 'succeeded', 'done', 'failed', 'blocked', 'open', 'queued', 'cancelled']),
  blocked: Object.freeze(['queued', 'open', 'claimed', 'running', 'in_progress', 'failed', 'cancelled']),
  reviewing: Object.freeze(['succeeded', 'done', 'failed', 'queued', 'cancelled']),
  review: Object.freeze(['reviewing', 'succeeded', 'done', 'failed', 'open', 'queued', 'cancelled']),
  failed: Object.freeze(['queued', 'open', 'cancelled']),
  succeeded: Object.freeze([]),
  done: Object.freeze([]),
  cancelled: Object.freeze([]),
});

export function assertValidTaskTransition(fromStatus, toStatus) {
  if (fromStatus === toStatus) return;
  const allowed = TASK_TRANSITIONS[fromStatus] ?? [];
  if (!allowed.includes(toStatus)) {
    const error = new Error(`Invalid task state transition: "${fromStatus}" -> "${toStatus}"`);
    error.code = 'INVALID_STATE_TRANSITION';
    error.fromStatus = fromStatus;
    error.toStatus = toStatus;
    throw error;
  }
}

export function sanitizeSensitiveText(value, maxLength = 4000) {
  if (value === undefined || value === null) return null;
  let text = String(value);
  text = text
    .replace(/(?<![A-Za-z0-9_])amem_[A-Za-z0-9_-]{8,}/g, '[REDACTED_AGENT_TOKEN]')
    .replace(/(?<![A-Za-z0-9_])sk-[A-Za-z0-9_-]{12,}/g, '[REDACTED_API_KEY]')
    .replace(/(?<![A-Za-z0-9_])gh[opusr]_[A-Za-z0-9_]{12,}/g, '[REDACTED_GH_TOKEN]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{12,}/gi, '$1[REDACTED_TOKEN]');
  if (text.length > maxLength) {
    text = `${text.slice(0, Math.max(0, maxLength - 15))}...[truncated]`;
  }
  return text;
}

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
    (row.status === 'claimed' || row.status === 'in_progress' || row.status === 'running') &&
    row.lease_expires_at <= now,
  );
  return {
    id: row.id,
    ownerId: row.owner_id,
    ownerAgentId: row.owner_agent_id,
    title: row.title,
    goal: row.goal || row.description || row.title,
    description: row.description ?? '',
    acceptanceCriteria: parseJsonArray(row.acceptance_criteria),
    repoPath: row.repo_path ?? null,
    baseBranch: row.base_branch ?? null,
    reviewerAgentId: row.reviewer_agent_id ?? null,
    sourceEventSeq: row.source_event_seq === null || row.source_event_seq === undefined ? null : Number(row.source_event_seq),
    dedupeKey: row.dedupe_key ?? null,
    attemptCount: Number(row.attempt_count ?? 0),
    maxAttempts: Number(row.max_attempts ?? 3),
    lastError: row.last_error ?? null,
    worktreePath: row.worktree_path ?? null,
    worktreeBranch: row.worktree_branch ?? null,
    baseCommit: row.base_commit ?? null,
    headCommit: row.head_commit ?? null,
    executionResult: parseJsonObject(row.execution_result, null),
    reviewResult: parseJsonObject(row.review_result, null),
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
      } else if (dep.status !== 'done' && dep.status !== 'succeeded') {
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

  _recordTransition(taskId, fromStatus, toStatus, actor, version, reason = null, eventSeq = null) {
    this.db
      .prepare(
        `INSERT INTO task_transitions
         (owner_id, task_id, from_status, to_status, actor, reason, event_seq, version, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        this.ownerId,
        taskId,
        fromStatus ?? null,
        toStatus,
        actor,
        reason ? sanitizeSensitiveText(reason, 500) : null,
        eventSeq ?? null,
        Number(version ?? 1),
        nowIso(),
      );
  }

  _lastEventSeq() {
    const row = this.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE owner_id = ?')
      .get(this.ownerId);
    return Number(row?.seq ?? 0);
  }

  createTask(input = {}, options = {}) {
    const ownerAgentId = options.actor;
    if (!ownerAgentId) throw badRequest('actor is required');
    const title = normalizeTitle(input.title);
    const description = normalizeText(input.description, 'description', DESCRIPTION_MAX, false);
    const goal = normalizeText(input.goal ?? description ?? title, 'goal', DESCRIPTION_MAX, false) || title;
    const acceptanceCriteria = input.acceptanceCriteria !== undefined && input.acceptanceCriteria !== null
      ? normalizeStringList(input.acceptanceCriteria, 'acceptanceCriteria', 50, 500)
      : [];
    const repoPath = input.repoPath !== undefined && input.repoPath !== null && String(input.repoPath).trim() !== ''
      ? String(input.repoPath).trim()
      : null;
    if (repoPath && repoPath.length > 500) throw badRequest('repoPath is too long (max 500)');
    const baseBranch = input.baseBranch !== undefined && input.baseBranch !== null && String(input.baseBranch).trim() !== ''
      ? String(input.baseBranch).trim()
      : null;
    if (baseBranch && !/^[A-Za-z0-9._/-]{1,120}$/.test(baseBranch)) {
      throw badRequest(`Invalid baseBranch: ${baseBranch}`);
    }
    const scope = normalizeScope(input.scope, 'global');
    const priority = normalizePriority(input.priority, 3);
    const assigneeAgentId = normalizeOptionalAgentId(input.assigneeAgentId, 'assigneeAgentId');
    const reviewerAgentId = normalizeOptionalAgentId(input.reviewerAgentId, 'reviewerAgentId');
    if (assigneeAgentId && reviewerAgentId && assigneeAgentId === reviewerAgentId) {
      const error = new Error('reviewerAgentId cannot be the same as assigneeAgentId');
      error.code = 'SELF_REVIEW_FORBIDDEN';
      throw error;
    }
    const visibility = normalizeVisibility(input.visibility);
    const allowedAgents = visibility === 'restricted' ? (input.allowedAgents ?? []) : [];
    const dependsOn = normalizeIdList(input.dependsOn, 'dependsOn', 50);
    const relatedMemoryIds = normalizeIdList(input.relatedMemoryIds, 'relatedMemoryIds', 100);
    const requiredCapabilities = normalizeCapabilities(input.requiredCapabilities, 'requiredCapabilities');
    const handoff = normalizeHandoff(input.handoff);
    const initialStatus = normalizeTaskStatus(input.status ?? options.initialStatus ?? 'open', 'open');
    if (initialStatus !== 'open' && initialStatus !== 'queued') {
      throw badRequest('New task status must be "open" or "queued"');
    }
    const dedupeKey = input.dedupeKey !== undefined && input.dedupeKey !== null && String(input.dedupeKey).trim() !== ''
      ? String(input.dedupeKey).trim().slice(0, 200)
      : null;
    const maxAttempts = input.maxAttempts !== undefined && input.maxAttempts !== null
      ? Number(input.maxAttempts)
      : 3;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) {
      throw badRequest('maxAttempts must be an integer from 1 to 20');
    }
    const now = nowIso();
    const id = crypto.randomUUID();

    return this.store._tx(() => {
      if (dedupeKey) {
        const existing = this.db
          .prepare("SELECT * FROM tasks WHERE owner_id = ? AND dedupe_key = ? AND status <> 'cancelled' LIMIT 1")
          .get(this.ownerId, dedupeKey);
        if (existing) {
          return this._formatTaskWithDeps(existing);
        }
      }
      for (const depId of dependsOn) {
        const dep = this.db.prepare('SELECT id FROM tasks WHERE id = ? AND owner_id = ?').get(depId, this.ownerId);
        if (!dep) throw badRequest(`dependsOn references unknown task: ${depId}`);
      }
      this.db
        .prepare(
          `INSERT INTO tasks
           (id, owner_id, owner_agent_id, title, goal, description, acceptance_criteria,
            repo_path, base_branch, reviewer_agent_id, dedupe_key, max_attempts,
            scope, status, priority, assignee_agent_id, visibility, allowed_agents,
            depends_on, related_memory_ids, required_capabilities, handoff, version,
            created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
        )
        .run(
          id,
          this.ownerId,
          ownerAgentId,
          title,
          goal,
          description,
          JSON.stringify(acceptanceCriteria),
          repoPath,
          baseBranch,
          reviewerAgentId,
          dedupeKey,
          maxAttempts,
          scope,
          initialStatus,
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
      const eventType = initialStatus === 'queued' ? 'task.queued' : 'task.created';
      this.store._event(eventType, id, 1, ownerAgentId, {
        title,
        goal,
        scope,
        priority,
        repoPath,
        baseBranch,
        assigneeAgentId,
        reviewerAgentId,
        visibility,
        requiredCapabilities,
      });
      const eventSeq = this._lastEventSeq();
      this.db.prepare('UPDATE tasks SET source_event_seq = ? WHERE id = ? AND owner_id = ?').run(eventSeq, id, this.ownerId);
      this._recordTransition(id, null, initialStatus, ownerAgentId, 1, options.reason ?? 'created', eventSeq);
      this.store._audit('task.create', id, {
        status: initialStatus,
        scope,
        priority,
        assigneeAgentId,
        reviewerAgentId,
        visibility,
      }, { actor: ownerAgentId });
      return this._formatTaskWithDeps(this.getTaskRaw(id));
    });
  }

  enqueueTask(input = {}, options = {}) {
    const dedupeKey = input.dedupeKey !== undefined && input.dedupeKey !== null && String(input.dedupeKey).trim() !== ''
      ? String(input.dedupeKey).trim().slice(0, 200)
      : null;
    const existedBefore = dedupeKey
      ? Boolean(
          this.db
            .prepare("SELECT 1 FROM tasks WHERE owner_id = ? AND dedupe_key = ? AND status <> 'cancelled' LIMIT 1")
            .get(this.ownerId, dedupeKey),
        )
      : false;
    const task = this.createTask({ ...input, status: 'queued' }, { ...options, initialStatus: 'queued' });
    return { task, deduped: existedBefore, eventSeq: task.sourceEventSeq };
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
      conditions.push("t.status NOT IN ('done', 'succeeded', 'cancelled')");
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
        "((t.status IN ('open','queued') AND (t.assignee_agent_id IS NULL OR t.assignee_agent_id = ?)) " +
        "OR (t.status IN ('claimed','in_progress','running') AND t.lease_expires_at IS NOT NULL AND t.lease_expires_at <= ?))",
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

      if (existing.status === 'open' || existing.status === 'queued') {
        if (existing.assignee_agent_id && !sameAssignee) {
          const error = new Error(`Task ${existing.id} is explicitly assigned to ${existing.assignee_agent_id}`);
          error.code = 'TASK_ALREADY_CLAIMED';
          error.taskId = existing.id;
          error.current = rowToTask(existing);
          throw error;
        }
        nextStatus = 'claimed';
      } else if (existing.status === 'claimed' || existing.status === 'in_progress' || existing.status === 'running') {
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
      } else if ((existing.status === 'review' || existing.status === 'reviewing') && (!existing.assignee_agent_id || sameAssignee)) {
        nextStatus = existing.status;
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
      const eventSeq = this._lastEventSeq();
      if (existing.status !== nextStatus || takeover) {
        this._recordTransition(
          existing.id,
          existing.status,
          nextStatus,
          actor,
          nextVersion,
          takeover ? `lease takeover from ${previousAssignee ?? 'unknown'}` : 'claimed',
          eventSeq,
        );
      }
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
      'title', 'goal', 'description', 'acceptanceCriteria', 'repoPath', 'baseBranch',
      'reviewerAgentId', 'scope', 'status', 'priority', 'assigneeAgentId',
      'dependsOn', 'relatedMemoryIds', 'requiredCapabilities', 'resultSummary',
      'resultMemoryIds', 'handoff', 'visibility', 'allowedAgents', 'leaseSeconds',
      'attemptCount', 'maxAttempts', 'lastError', 'worktreePath', 'worktreeBranch',
      'baseCommit', 'headCommit', 'executionResult', 'reviewResult',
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
      const goal = patch.goal !== undefined
        ? normalizeText(patch.goal, 'goal', DESCRIPTION_MAX, false)
        : (existing.goal || description || title);
      const acceptanceCriteria = patch.acceptanceCriteria !== undefined
        ? normalizeStringList(patch.acceptanceCriteria, 'acceptanceCriteria', 50, 500)
        : parseJsonArray(existing.acceptance_criteria);
      const repoPath = patch.repoPath !== undefined
        ? (patch.repoPath === null ? null : String(patch.repoPath).trim() || null)
        : existing.repo_path;
      const baseBranch = patch.baseBranch !== undefined
        ? (patch.baseBranch === null ? null : String(patch.baseBranch).trim() || null)
        : existing.base_branch;
      if (baseBranch && !/^[A-Za-z0-9._/-]{1,120}$/.test(baseBranch)) {
        throw badRequest(`Invalid baseBranch: ${baseBranch}`);
      }
      const scope = patch.scope !== undefined ? normalizeScope(patch.scope) : existing.scope;
      const status = patch.status !== undefined ? normalizeTaskStatus(patch.status) : existing.status;
      assertValidTaskTransition(existing.status, status);

      const priority = patch.priority !== undefined ? normalizePriority(patch.priority) : Number(existing.priority);
      const assigneeAgentId = patch.assigneeAgentId !== undefined
        ? normalizeOptionalAgentId(patch.assigneeAgentId, 'assigneeAgentId')
        : existing.assignee_agent_id;
      const reviewerAgentId = patch.reviewerAgentId !== undefined
        ? normalizeOptionalAgentId(patch.reviewerAgentId, 'reviewerAgentId')
        : existing.reviewer_agent_id;
      if (assigneeAgentId && reviewerAgentId && assigneeAgentId === reviewerAgentId) {
        const error = new Error('reviewerAgentId cannot be the same as assigneeAgentId');
        error.code = 'SELF_REVIEW_FORBIDDEN';
        throw error;
      }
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
      const attemptCount = patch.attemptCount !== undefined
        ? Number(patch.attemptCount)
        : Number(existing.attempt_count ?? 0);
      const maxAttempts = patch.maxAttempts !== undefined
        ? Number(patch.maxAttempts)
        : Number(existing.max_attempts ?? 3);
      const lastError = patch.lastError !== undefined
        ? (patch.lastError === null ? null : sanitizeSensitiveText(patch.lastError, 2000))
        : existing.last_error;
      const worktreePath = patch.worktreePath !== undefined ? (patch.worktreePath ?? null) : existing.worktree_path;
      const worktreeBranch = patch.worktreeBranch !== undefined ? (patch.worktreeBranch ?? null) : existing.worktree_branch;
      const baseCommit = patch.baseCommit !== undefined ? (patch.baseCommit ?? null) : existing.base_commit;
      const headCommit = patch.headCommit !== undefined ? (patch.headCommit ?? null) : existing.head_commit;
      const executionResult = patch.executionResult !== undefined
        ? (patch.executionResult === null ? null : JSON.stringify(patch.executionResult))
        : existing.execution_result;
      const reviewResult = patch.reviewResult !== undefined
        ? (patch.reviewResult === null ? null : JSON.stringify(patch.reviewResult))
        : existing.review_result;

      const now = nowIso();
      let leaseExpiresAt = existing.lease_expires_at;
      if (['done', 'succeeded', 'cancelled', 'open', 'queued', 'failed'].includes(status)) {
        leaseExpiresAt = null;
      } else if (patch.leaseSeconds !== undefined) {
        leaseExpiresAt = new Date(Date.now() + normalizeLeaseSeconds(patch.leaseSeconds) * 1000).toISOString();
      }
      const completedAt = (status === 'done' || status === 'succeeded')
        ? (existing.completed_at ?? now)
        : (status === 'cancelled' ? existing.completed_at : null);
      const nextVersion = Number(existing.version) + 1;

      this.db
        .prepare(
          `UPDATE tasks
           SET title = ?, goal = ?, description = ?, acceptance_criteria = ?,
               repo_path = ?, base_branch = ?, reviewer_agent_id = ?,
               scope = ?, status = ?, priority = ?,
               assignee_agent_id = ?, visibility = ?, allowed_agents = ?,
               depends_on = ?, related_memory_ids = ?, required_capabilities = ?,
               result_summary = ?, result_memory_ids = ?, handoff = ?,
               lease_expires_at = ?, attempt_count = ?, max_attempts = ?, last_error = ?,
               worktree_path = ?, worktree_branch = ?, base_commit = ?, head_commit = ?,
               execution_result = ?, review_result = ?,
               version = ?, updated_at = ?, completed_at = ?
           WHERE id = ? AND owner_id = ?`,
        )
        .run(
          title,
          goal,
          description,
          JSON.stringify(acceptanceCriteria),
          repoPath,
          baseBranch,
          reviewerAgentId,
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
          attemptCount,
          maxAttempts,
          lastError,
          worktreePath,
          worktreeBranch,
          baseCommit,
          headCommit,
          executionResult,
          reviewResult,
          nextVersion,
          now,
          completedAt,
          existing.id,
          this.ownerId,
        );

      const updated = this.getTaskRaw(existing.id);
      const action = options.action ?? 'task.update';
      const eventType = options.eventType ?? (
        status === 'done' || status === 'succeeded' ? 'task.completed' :
        status === 'failed' ? 'task.failed' :
        status === 'cancelled' ? 'task.cancelled' :
        status === 'queued' && existing.status !== 'queued' ? 'task.queued' :
        action === 'task.release' ? 'task.released' : 'task.updated'
      );
      this.store._event(eventType, existing.id, nextVersion, actor, {
        status,
        assigneeAgentId,
        previousStatus: existing.status,
        reason: options.reason ? sanitizeSensitiveText(options.reason, 300) : undefined,
      });
      const eventSeq = this._lastEventSeq();
      if (existing.status !== status) {
        this._recordTransition(existing.id, existing.status, status, actor, nextVersion, options.reason ?? action, eventSeq);
      }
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

  transitionTask(id, toStatus, options = {}) {
    const actor = options.actor;
    const status = normalizeTaskStatus(toStatus);
    const patch = {
      status,
      ...(options.patch ?? {}),
    };
    if (options.lastError !== undefined) patch.lastError = options.lastError;
    if (options.incrementAttempt) {
      const raw = this.getTaskRaw(id);
      if (!raw) throw notFound(`Task not found: ${id}`);
      patch.attemptCount = Number(raw.attempt_count ?? 0) + 1;
    }
    const task = this.updateTask(id, patch, {
      expectedVersion: options.expectedVersion,
      actor,
      action: options.action ?? `task.transition.${status}`,
      reason: options.reason,
      eventType: options.eventType,
    });
    if (['succeeded', 'done', 'cancelled', 'failed', 'queued'].includes(status) && options.releaseLocks !== false) {
      this.releaseLocksForTask(id, actor, Boolean(options.forceReleaseLocks));
    }
    return task;
  }

  retryTask(id, options = {}) {
    const actor = options.actor;
    const raw = this.getTaskRaw(id);
    if (!raw) throw notFound(`Task not found: ${id}`);
    const attempts = Number(raw.attempt_count ?? 0);
    const maxAttempts = Number(raw.max_attempts ?? 3);
    if (!options.resetAttempts && attempts >= maxAttempts) {
      const error = new Error(`Task ${id} reached maxAttempts (${attempts}/${maxAttempts})`);
      error.code = 'MAX_ATTEMPTS_EXCEEDED';
      error.taskId = id;
      error.attemptCount = attempts;
      error.maxAttempts = maxAttempts;
      throw error;
    }
    const existingReview = parseJsonObject(raw.review_result, null);
    const existingExec = parseJsonObject(raw.execution_result, null);
    const patch = {
      status: 'queued',
      assigneeAgentId: options.clearAssignee === false ? raw.assignee_agent_id : null,
    };

    if (options.resetAttempts) {
      patch.attemptCount = 0;
      patch.lastError = null;
      patch.reviewResult = null;
      patch.executionResult = null;
      patch.resultSummary = null;
    } else {
      const reviewAttempt = existingReview && existingReview.attempt !== undefined && existingReview.attempt !== null && existingReview.attempt !== ''
        ? Number(existingReview.attempt)
        : null;
      const reviewMatchesAttempt = Boolean(
        existingReview &&
        (reviewAttempt === null || !Number.isInteger(reviewAttempt) || reviewAttempt === attempts),
      );
      const execAttempt = existingExec && existingExec.attempt !== undefined && existingExec.attempt !== null && existingExec.attempt !== ''
        ? Number(existingExec.attempt)
        : null;
      const hasCurrentExecAttempt = Boolean(
        existingExec && execAttempt !== null && Number.isInteger(execAttempt) && execAttempt > 0 && execAttempt === attempts,
      );
      const canPreserveExistingExec = Boolean(
        existingExec && (execAttempt === null || !Number.isInteger(execAttempt) || execAttempt === attempts),
      );
      // Only running/in_progress represents an interrupted execution attempt; claimed lease expiry never started a new attempt.
      const staleInFlightRetry = ['running', 'in_progress'].includes(raw.status);
      const staleReviewMismatch = Boolean(existingReview && !reviewMatchesAttempt);

      let nextLastError = (staleInFlightRetry || staleReviewMismatch) ? null : (raw.last_error ?? null);
      if (options.clearLastError) {
        nextLastError = null;
      } else if (options.lastError !== undefined) {
        nextLastError = options.lastError === null ? null : sanitizeSensitiveText(options.lastError, 2000);
      }
      patch.lastError = nextLastError;

      if (options.clearReviewResult || staleReviewMismatch || staleInFlightRetry) {
        patch.reviewResult = null;
      }

      if (options.lastError !== undefined && options.lastError !== null && attempts > 0) {
        // Explicit retry error (e.g. crash recovery during running): bind failure directly to the interrupted attempt.
        patch.executionResult = {
          ...(canPreserveExistingExec ? existingExec : {}),
          attempt: attempts,
          ok: false,
          error: sanitizeSensitiveText(options.lastError, 1500),
        };
      } else if (
        nextLastError &&
        attempts > 0 &&
        !hasCurrentExecAttempt &&
        !(existingReview && reviewMatchesAttempt && !options.clearReviewResult && !staleInFlightRetry)
      ) {
        // Manual failed -> retryTask or legacy executionResult without attempt: preserve compatible fields and bind error.
        patch.executionResult = {
          ...(canPreserveExistingExec ? existingExec : {}),
          attempt: attempts,
          ok: false,
          error: sanitizeSensitiveText(nextLastError, 1500),
        };
      }
    }

    const task = this.updateTask(id, patch, {
      expectedVersion: options.expectedVersion ?? Number(raw.version),
      actor,
      action: 'task.retry',
      reason: options.reason ?? 'retry requested',
      eventType: 'task.retry_requested',
    });
    this.releaseLocksForTask(id, actor, Boolean(options.forceReleaseLocks));
    return task;
  }

  cancelTask(id, options = {}) {
    const actor = options.actor;
    const task = this.updateTask(
      id,
      { status: 'cancelled' },
      {
        expectedVersion: options.expectedVersion,
        actor,
        action: 'task.cancel',
        reason: options.reason ?? 'cancelled',
        eventType: 'task.cancelled',
      },
    );
    this.releaseLocksForTask(id, actor, Boolean(options.forceReleaseLocks));
    return task;
  }

  getTaskHistory(id) {
    const taskId = String(id ?? '').trim();
    const transitions = this.db
      .prepare('SELECT * FROM task_transitions WHERE owner_id = ? AND task_id = ? ORDER BY id ASC')
      .all(this.ownerId, taskId)
      .map((row) => ({
        id: Number(row.id),
        taskId: row.task_id,
        fromStatus: row.from_status ?? null,
        toStatus: row.to_status,
        actor: row.actor,
        reason: row.reason ?? null,
        eventSeq: row.event_seq === null || row.event_seq === undefined ? null : Number(row.event_seq),
        version: Number(row.version),
        createdAt: row.created_at,
      }));
    const runs = this.listTaskRuns(taskId);
    return { taskId, transitions, runs };
  }

  recordTaskRun(input = {}) {
    const id = crypto.randomUUID();
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO task_runs
         (id, owner_id, task_id, role, agent_id, adapter, attempt, status,
          worktree_path, worktree_branch, base_commit, head_commit, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        this.ownerId,
        input.taskId,
        input.role ?? 'executor',
        input.agentId,
        input.adapter ?? 'custom',
        Number(input.attempt ?? 1),
        input.worktreePath ?? null,
        input.worktreeBranch ?? null,
        input.baseCommit ?? null,
        input.headCommit ?? null,
        now,
      );
    return this.getTaskRun(id);
  }

  finishTaskRun(runId, patch = {}) {
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE task_runs
         SET status = ?, head_commit = COALESCE(?, head_commit), exit_code = ?,
             stdout_excerpt = ?, stderr_excerpt = ?, structured_output = ?,
             error = ?, finished_at = ?
         WHERE id = ? AND owner_id = ?`,
      )
      .run(
        patch.status ?? 'succeeded',
        patch.headCommit ?? null,
        patch.exitCode === undefined ? null : Number(patch.exitCode),
        sanitizeSensitiveText(patch.stdoutExcerpt, 4000),
        sanitizeSensitiveText(patch.stderrExcerpt, 4000),
        patch.structuredOutput ? sanitizeSensitiveText(JSON.stringify(patch.structuredOutput), 20_000) : null,
        sanitizeSensitiveText(patch.error, 2000),
        now,
        runId,
        this.ownerId,
      );
    return this.getTaskRun(runId);
  }

  getTaskRun(runId) {
    const row = this.db.prepare('SELECT * FROM task_runs WHERE id = ? AND owner_id = ?').get(runId, this.ownerId);
    if (!row) return null;
    return {
      id: row.id,
      taskId: row.task_id,
      role: row.role,
      agentId: row.agent_id,
      adapter: row.adapter,
      attempt: Number(row.attempt),
      status: row.status,
      worktreePath: row.worktree_path ?? null,
      worktreeBranch: row.worktree_branch ?? null,
      baseCommit: row.base_commit ?? null,
      headCommit: row.head_commit ?? null,
      exitCode: row.exit_code === null || row.exit_code === undefined ? null : Number(row.exit_code),
      stdoutExcerpt: row.stdout_excerpt ?? null,
      stderrExcerpt: row.stderr_excerpt ?? null,
      structuredOutput: parseJsonObject(row.structured_output, null),
      error: row.error ?? null,
      startedAt: row.started_at,
      finishedAt: row.finished_at ?? null,
    };
  }

  listTaskRuns(taskId) {
    return this.db
      .prepare('SELECT * FROM task_runs WHERE owner_id = ? AND task_id = ? ORDER BY started_at DESC')
      .all(this.ownerId, String(taskId ?? '').trim())
      .map((row) => this.getTaskRun(row.id));
  }

  // --- Persistent Dispatcher State, Leader Lease & Idempotent Event Tracking ---

  acquireDispatcherLease(dispatcherId, instanceId, leaseSeconds = 30) {
    const id = String(dispatcherId ?? 'default').trim();
    const holder = String(instanceId ?? '').trim();
    if (!id || !holder) throw badRequest('dispatcherId and instanceId are required');
    const ttl = normalizeLeaseSeconds(leaseSeconds, 30);

    return this.store._tx(() => {
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      const expiresAt = new Date(nowMs + ttl * 1000).toISOString();
      const existing = this.db
        .prepare('SELECT * FROM dispatcher_state WHERE owner_id = ? AND dispatcher_id = ?')
        .get(this.ownerId, id);

      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO dispatcher_state
             (dispatcher_id, owner_id, last_event_seq, holder_instance_id, lease_expires_at, status, updated_at)
             VALUES (?, ?, 0, ?, ?, 'running', ?)`,
          )
          .run(id, this.ownerId, holder, expiresAt, now);
        return { acquired: true, takeover: false, state: this.getDispatcherState(id) };
      }

      const activeOther = existing.holder_instance_id &&
        existing.holder_instance_id !== holder &&
        existing.lease_expires_at &&
        existing.lease_expires_at > now;
      if (activeOther) {
        return { acquired: false, heldBy: existing.holder_instance_id, state: this.getDispatcherState(id) };
      }

      const takeover = Boolean(existing.holder_instance_id && existing.holder_instance_id !== holder);
      this.db
        .prepare(
          `UPDATE dispatcher_state
           SET holder_instance_id = ?, lease_expires_at = ?, status = 'running', updated_at = ?
           WHERE owner_id = ? AND dispatcher_id = ?`,
        )
        .run(holder, expiresAt, now, this.ownerId, id);
      return { acquired: true, takeover, state: this.getDispatcherState(id) };
    });
  }

  releaseDispatcherLease(dispatcherId, instanceId) {
    const id = String(dispatcherId ?? 'default').trim();
    const holder = String(instanceId ?? '').trim();
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE dispatcher_state
         SET holder_instance_id = NULL, lease_expires_at = NULL, status = 'idle', updated_at = ?
         WHERE owner_id = ? AND dispatcher_id = ? AND holder_instance_id = ?`,
      )
      .run(now, this.ownerId, id, holder);
    return this.getDispatcherState(id);
  }

  getDispatcherState(dispatcherId = 'default') {
    const id = String(dispatcherId ?? 'default').trim();
    const row = this.db
      .prepare('SELECT * FROM dispatcher_state WHERE owner_id = ? AND dispatcher_id = ?')
      .get(this.ownerId, id);
    if (!row) {
      return {
        dispatcherId: id,
        ownerId: this.ownerId,
        lastEventSeq: 0,
        holderInstanceId: null,
        leaseExpiresAt: null,
        leaseActive: false,
        status: 'uninitialized',
        lastError: null,
        processedEvents: 0,
        dispatchedTasks: 0,
        updatedAt: null,
      };
    }
    const now = nowIso();
    return {
      dispatcherId: row.dispatcher_id,
      ownerId: row.owner_id,
      lastEventSeq: Number(row.last_event_seq ?? 0),
      holderInstanceId: row.holder_instance_id ?? null,
      leaseExpiresAt: row.lease_expires_at ?? null,
      leaseActive: Boolean(row.holder_instance_id && row.lease_expires_at && row.lease_expires_at > now),
      status: row.status,
      lastError: row.last_error ?? null,
      processedEvents: Number(row.processed_events ?? 0),
      dispatchedTasks: Number(row.dispatched_tasks ?? 0),
      updatedAt: row.updated_at,
    };
  }

  isEventProcessed(dispatcherId, eventSeq) {
    const row = this.db
      .prepare(
        `SELECT outcome FROM dispatcher_processed_events
         WHERE owner_id = ? AND dispatcher_id = ? AND event_seq = ?`,
      )
      .get(this.ownerId, String(dispatcherId), Number(eventSeq));
    return row ? row.outcome : null;
  }

  recordDispatcherEvent({ dispatcherId, eventSeq, taskId = null, outcome = 'processed', dispatched = false, error = null }) {
    const id = String(dispatcherId ?? 'default').trim();
    const seq = Number(eventSeq);
    const now = nowIso();
    return this.store._tx(() => {
      const inserted = this.db
        .prepare(
          `INSERT OR IGNORE INTO dispatcher_processed_events
           (owner_id, dispatcher_id, event_seq, task_id, outcome, processed_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(this.ownerId, id, seq, taskId, outcome, now);
      const wasNew = Number(inserted.changes ?? 0) > 0;
      this.db
        .prepare(
          `UPDATE dispatcher_state
           SET last_event_seq = CASE WHEN last_event_seq < ? THEN ? ELSE last_event_seq END,
               processed_events = processed_events + ?,
               dispatched_tasks = dispatched_tasks + ?,
               last_error = COALESCE(?, last_error),
               updated_at = ?
           WHERE owner_id = ? AND dispatcher_id = ?`,
        )
        .run(
          seq,
          seq,
          wasNew ? 1 : 0,
          wasNew && dispatched ? 1 : 0,
          error ? sanitizeSensitiveText(error, 1000) : null,
          now,
          this.ownerId,
          id,
        );
      return { recorded: wasNew, lastEventSeq: this.getDispatcherState(id).lastEventSeq };
    });
  }

  listStaleActiveTasks(limit = 50) {
    const now = nowIso();
    return this.db
      .prepare(
        `SELECT * FROM tasks
         WHERE owner_id = ?
           AND status IN ('claimed', 'running', 'in_progress')
           AND lease_expires_at IS NOT NULL
           AND lease_expires_at <= ?
         ORDER BY updated_at ASC LIMIT ?`,
      )
      .all(this.ownerId, now, limit)
      .map((row) => this._formatTaskWithDeps(row));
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

  listRecentDispatchedTasks(options = {}) {
    const limit = normalizeLimit(options.limit ?? 3, 3, 20);
    const hours = Number(options.hours ?? 24);
    const sinceIso = options.sinceIso ?? new Date(Date.now() - Math.max(1, hours) * 3600_000).toISOString();
    const conditions = [
      't.owner_id = ?',
      "t.status = 'succeeded'",
      '(t.worktree_branch IS NOT NULL OR t.execution_result IS NOT NULL)',
      't.updated_at >= ?',
    ];
    const params = [this.ownerId, sinceIso];
    if (options.policyFilter?.sql) {
      conditions.push(`(${options.policyFilter.sql})`);
      params.push(...(options.policyFilter.params ?? []));
    }
    if (options.agentId) {
      const id = normalizeOptionalAgentId(options.agentId, 'agentId');
      conditions.push('(t.assignee_agent_id = ? OR t.owner_agent_id = ? OR t.reviewer_agent_id = ?)');
      params.push(id, id, id);
    }
    const rows = this.db
      .prepare(
        `SELECT t.* FROM tasks t
         WHERE ${conditions.join(' AND ')}
         ORDER BY t.updated_at DESC
         LIMIT ?`,
      )
      .all(...params, limit);
    return rows.map((row) => this._formatTaskWithDeps(row));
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
    const recentCompleted = this.db
      .prepare(
        `SELECT t.* FROM tasks t
         WHERE ${conditions.join(' AND ')} AND t.status IN ('done', 'succeeded')
         ORDER BY t.updated_at DESC
         LIMIT 10`,
      )
      .all(...params)
      .map((row) => this._formatTaskWithDeps(row));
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
      doneTaskCount: (counts.done ?? 0) + (counts.succeeded ?? 0),
      activeTasks,
      recentCompleted,
      messageTotal,
      broadcastMessages,
      activeLocks,
      activeLockCount: activeLocks.length,
    };
  }
}
