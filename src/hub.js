import crypto from 'node:crypto';
import {
  AgentMemory,
  AGENT_PERMISSIONS,
  KIND_DEFAULT_CATEGORY,
  MEMORY_CATEGORIES,
  MEMORY_VISIBILITIES,
} from './store.js';
import { DEFAULT_OWNER_ID, MemoryPolicy } from './policy.js';
import { cosineSimilarity, embeddingModelId, mergeHybridResults } from './embeddings.js';
import {
  CollaborationStore,
  formatHandoffBody,
  normalizeCapabilities,
  normalizePresence,
  taskResourceForRow,
} from './collab.js';

const CATEGORY_DEFAULT_KIND = Object.freeze({
  User_Profile: 'fact',
  User_Preferences: 'preference',
  Project_Memory: 'project',
  Agent_Memory: 'summary',
  Task_Memory: 'episode',
  Knowledge_Memory: 'fact',
  Decision_Memory: 'fact',
  Workflow_Memory: 'procedure',
});

const PERMISSION_SET = new Set(AGENT_PERMISSIONS);
const ALL_PERMISSIONS = [...AGENT_PERMISSIONS];
const ONLINE_WINDOW_MS = 5 * 60 * 1000;

function normalizeAgentId(value) {
  const id = String(value ?? '').trim().toLowerCase().replace(/\s+/g, '-');
  if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(id)) {
    throw new Error('agent id must be 1-80 lowercase letters, digits, dot, underscore or hyphen');
  }
  return id;
}

function normalizePermissions(value) {
  if (value === undefined || value === null) return ['read', 'search', 'create', 'update'];
  if (!Array.isArray(value)) throw new Error('permissions must be an array');
  const set = new Set();
  for (const item of value) {
    const permission = String(item).trim().toLowerCase();
    if (!PERMISSION_SET.has(permission)) {
      throw new Error(`Invalid permission "${item}". Expected one of: ${AGENT_PERMISSIONS.join(', ')}`);
    }
    set.add(permission);
  }
  if (set.has('admin')) return ALL_PERMISSIONS;
  return AGENT_PERMISSIONS.filter((permission) => set.has(permission));
}

function tokenHash(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function parsePermissions(value) {
  try {
    return normalizePermissions(JSON.parse(value));
  } catch {
    return [];
  }
}

function nowIso() {
  return new Date().toISOString();
}

function forbidden(message) {
  const error = new Error(message);
  error.code = 'FORBIDDEN';
  return error;
}

function resourceForRow(row, fallbackOwnerId = DEFAULT_OWNER_ID) {
  return {
    id: row.uid,
    ownerId: row.owner_id ?? fallbackOwnerId,
    ownerAgentId: row.owner_agent_id ?? row.agent ?? null,
    visibility: row.visibility ?? 'global',
    allowedAgents: parseIds(row.allowed_agents),
  };
}

function badRequest(message) {
  const error = new Error(message);
  error.code = 'BAD_REQUEST';
  return error;
}

/**
 * Shared Memory Hub service. AgentMemory remains the low-level local store;
 * this layer adds identities, permissions, version checks, history and the
 * new tool/API surface. Calls without a token are explicitly local-trusted
 * (legacy stdio clients); calls with a token are always scoped.
 */
export class SharedMemoryHub {
  constructor(options = {}) {
    this.ownerId = String(options.ownerId ?? process.env.AGENT_MEMORY_OWNER_ID ?? DEFAULT_OWNER_ID).trim();
    if (!this.ownerId) throw new Error('ownerId must not be empty');
    this.policy = options.policy ?? new MemoryPolicy();
    this.embeddingRegistry = options.embeddingRegistry ?? null;
    this.store = new AgentMemory({
      dbPath: options.dbPath,
      agent: options.agent ?? process.env.AGENT_MEMORY_AGENT ?? 'mcp-client',
      scope: options.scope ?? process.env.AGENT_MEMORY_SCOPE ?? 'global',
      ownerId: this.ownerId,
    });
    this.collab = new CollaborationStore(this.store);
    const token = options.token ?? null;
    if (token) {
      const auth = this.authenticateToken(token);
      if (!auth) {
        this.store.close();
        const error = new Error('Invalid, expired, or revoked agent token');
        error.code = 'AUTH_FAILED';
        throw error;
      }
      this.auth = auth;
    } else {
      const agentId = normalizeAgentId(options.agent ?? this.store.defaultAgent ?? 'local-agent');
      this.auth = {
        agentId,
        ownerId: this.ownerId,
        agentName: agentId,
        kind: 'local-legacy',
        permissions: new Set(ALL_PERMISSIONS),
        isAdmin: true,
        trustedLocal: true,
        tokenId: null,
        tokenLabel: null,
      };
      this.store.defaultAgent = agentId;
      this._touchSeen(agentId);
    }
    this.store.auditActor = this.auth.agentId;
  }

  _touchSeen(agentId) {
    this.store.db
      .prepare('UPDATE agents SET last_seen_at = ? WHERE id = ? AND owner_id = ? AND status = ?')
      .run(nowIso(), agentId, this.ownerId, 'active');
  }

  authenticateToken(token) {
    const hash = tokenHash(token);
    const row = this.store.db
      .prepare(
        `SELECT t.id AS token_id, t.agent_id, t.label, t.expires_at, t.revoked_at,
                a.name, a.kind, a.permissions, a.status, a.owner_id
         FROM agent_tokens t JOIN agents a ON a.id = t.agent_id
         WHERE t.token_hash = ?`,
      )
      .get(hash);
    if (!row || row.revoked_at || row.status !== 'active') return null;
    if (row.owner_id !== this.ownerId) return null;
    if (row.expires_at && row.expires_at <= nowIso()) return null;
    const now = nowIso();
    this.store.db.prepare('UPDATE agent_tokens SET last_used_at = ? WHERE id = ?').run(now, row.token_id);
    this.store.db.prepare('UPDATE agents SET last_seen_at = ? WHERE id = ?').run(now, row.agent_id);
    const permissions = parsePermissions(row.permissions);
    return {
      agentId: row.agent_id,
      ownerId: row.owner_id,
      agentName: row.name,
      kind: row.kind,
      permissions: new Set(permissions),
      isAdmin: permissions.includes('admin'),
      trustedLocal: false,
      tokenId: row.token_id,
      tokenLabel: row.label,
      expiresAt: row.expires_at ?? null,
    };
  }

  _forbid(message, permission = null, target = null) {
    try {
      this.store._audit('denied', target, { permission }, {
        actor: this.auth?.agentId ?? 'unknown',
        outcome: 'denied',
      });
    } catch {
      // The permission error is still the primary failure.
    }
    throw forbidden(message);
  }

  _refreshAuth() {
    if (!this.auth || this.auth.trustedLocal) return;
    const row = this.store.db
      .prepare(
        `SELECT t.expires_at, t.revoked_at, a.status, a.permissions, a.name, a.kind, a.owner_id
         FROM agent_tokens t JOIN agents a ON a.id = t.agent_id
         WHERE t.id = ? AND t.agent_id = ?`,
      )
      .get(this.auth.tokenId, this.auth.agentId);
    if (
      !row ||
      row.revoked_at ||
      row.status !== 'active' ||
      (row.expires_at && row.expires_at <= nowIso()) ||
      row.owner_id !== this.auth.ownerId ||
      row.owner_id !== this.ownerId
    ) {
      const error = new Error('Agent token was revoked, expired, or disabled');
      error.code = 'AUTH_FAILED';
      throw error;
    }
    const permissions = parsePermissions(row.permissions);
    this.auth.permissions = new Set(permissions);
    this.auth.isAdmin = permissions.includes('admin');
    this.auth.agentName = row.name;
    this.auth.kind = row.kind;
    this.store.db
      .prepare('UPDATE agents SET last_seen_at = ? WHERE id = ? AND owner_id = ?')
      .run(nowIso(), this.auth.agentId, this.ownerId);
  }

  requirePermission(permission) {
    this._refreshAuth();
    if (this.auth.isAdmin || this.auth.trustedLocal || this.auth.permissions.has(permission)) return;
    this._forbid(`Permission denied: "${permission}" is required`, permission);
  }

  _authorize(action, resource = null) {
    this._refreshAuth();
    const decision = this.policy.authorize(this.auth, action, resource);
    if (!decision.allowed) {
      this._forbid(decision.reason ?? 'Permission denied', action, resource?.id ?? null);
    }
    return true;
  }

  _authorizeRow(action, row) {
    return this._authorize(action, resourceForRow(row, this.ownerId));
  }

  _isVisibleRow(row) {
    return this.policy.authorize(this.auth, 'read', resourceForRow(row, this.ownerId)).allowed;
  }

  _normalizeVisibilityInput(value) {
    if (value === undefined || value === null || String(value).trim() === '') return 'global';
    const visibility = String(value).trim().toLowerCase();
    if (!MEMORY_VISIBILITIES.includes(visibility)) {
      throw badRequest(`Invalid visibility "${value}". Expected one of: ${MEMORY_VISIBILITIES.join(', ')}`);
    }
    return visibility;
  }

  _validateAllowedAgents(value) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw badRequest('allowedAgents must be an array');
    const ids = [];
    for (const raw of value) {
      const id = String(raw ?? '').trim().toLowerCase();
      if (!id) continue;
      if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(id)) throw badRequest(`Invalid agent id in allowedAgents: ${raw}`);
      if (!ids.includes(id)) ids.push(id);
    }
    for (const id of ids) {
      const row = this.store.db
        .prepare('SELECT id FROM agents WHERE id = ? AND owner_id = ? AND status = ?')
        .get(id, this.ownerId, 'active');
      if (!row) throw badRequest(`allowedAgents contains an unknown or inactive agent: ${id}`);
    }
    return ids;
  }

  _requireRaw(id) {
    const row = this.store._getByUid(id);
    if (!row) {
      const error = new Error(`Memory not found: ${id}`);
      error.code = 'NOT_FOUND';
      throw error;
    }
    return row;
  }

  _requireExpectedVersion(expectedVersion) {
    const version = Number(expectedVersion);
    if (!Number.isInteger(version) || version < 1) {
      const error = new Error('expectedVersion is required and must be a positive integer');
      error.code = 'VERSION_REQUIRED';
      throw error;
    }
    return version;
  }

  searchMemory(args = {}) {
    this._authorize('search');
    return this.store.search(args.query ?? '', {
      kind: args.kind,
      category: args.category,
      scope: args.scope,
      tags: args.tags,
      agent: args.agent,
      visibility: args.visibility,
      includeArchived: args.includeArchived,
      includeExpired: args.includeExpired,
      limit: args.limit,
      policyFilter: this.policy.readFilter(this.auth),
    });
  }

  /**
   * Search with explicit retrieval metadata. Default mode is "lexical"
   * (FTS5/BM25). "semantic" and "hybrid" use the active registered embedding
   * provider only when available and vectors exist; otherwise they safely fall
   * back to FTS5 and report fallback=true.
   */
  async searchMemoryWithMeta(args = {}) {
    this._authorize('search');
    const query = args.query ?? '';
    const requestedMode = String(args.mode ?? 'lexical').trim().toLowerCase();
    const mode = ['lexical', 'semantic', 'hybrid'].includes(requestedMode) ? requestedMode : 'lexical';
    const limit = Math.min(Math.max(Number(args.limit ?? 8), 1), 100);
    const searchOptions = {
      kind: args.kind,
      category: args.category,
      scope: args.scope,
      tags: args.tags,
      agent: args.agent,
      visibility: args.visibility,
      includeArchived: args.includeArchived,
      includeExpired: args.includeExpired,
      limit,
      policyFilter: this.policy.readFilter(this.auth),
    };

    const runLexical = (extra = {}) => {
      const results = this.store.search(query, searchOptions);
      return {
        query,
        count: results.length,
        results,
        retrieval: 'fts5_bm25_lexical',
        requestedMode: mode,
        fallback: false,
        ...extra,
      };
    };

    if (mode === 'lexical' || !String(query).trim()) {
      return runLexical();
    }

    if (!this.embeddingRegistry) {
      return runLexical({ fallback: true, fallbackReason: 'No embedding registry configured' });
    }

    const activeModel = this.store.getActiveEmbeddingModel();
    if (!activeModel) {
      return runLexical({ fallback: true, fallbackReason: 'No active embedding model configured' });
    }

    const provider = this.embeddingRegistry.get(activeModel.id);
    if (!provider || !(await provider.isAvailable())) {
      return runLexical({
        fallback: true,
        fallbackReason: `Active embedding provider is unavailable: ${activeModel.id}`,
        modelId: activeModel.id,
      });
    }

    const candidates = this.store.listMemoryEmbeddings(activeModel.id, {
      ...searchOptions,
      limit: undefined,
    });
    if (candidates.length === 0) {
      return runLexical({
        fallback: true,
        fallbackReason: `No stored embeddings found for active model: ${activeModel.id}`,
        modelId: activeModel.id,
      });
    }

    let queryVector;
    try {
      const vectors = await this.embeddingRegistry.embed(activeModel.id, [String(query)]);
      queryVector = vectors[0];
    } catch (error) {
      return runLexical({
        fallback: true,
        fallbackReason: error instanceof Error ? error.message : String(error),
        modelId: activeModel.id,
      });
    }

    const semanticRanked = candidates
      .map((entry) => ({
        memory: entry.memory,
        similarity: cosineSimilarity(queryVector, entry.vector),
      }))
      .sort((a, b) => b.similarity - a.similarity);

    if (mode === 'semantic') {
      const results = semanticRanked.slice(0, limit).map(({ memory, similarity }) => ({
        ...memory,
        score: (similarity + 1) / 2,
        similarity,
      }));
      return {
        query,
        count: results.length,
        results,
        retrieval: 'vector_cosine_semantic',
        requestedMode: mode,
        fallback: false,
        modelId: activeModel.id,
      };
    }

    const lexicalCandidates = this.store.search(query, {
      ...searchOptions,
      limit: Math.min(Math.max(limit * 3, 20), 100),
    });
    const results = mergeHybridResults(lexicalCandidates, semanticRanked, {
      limit,
      lexicalWeight: args.lexicalWeight,
      semanticWeight: args.semanticWeight,
    });
    return {
      query,
      count: results.length,
      results,
      retrieval: 'hybrid_fts5_vector',
      requestedMode: mode,
      fallback: false,
      modelId: activeModel.id,
    };
  }

  registerEmbeddingProvider(provider, options = {}) {
    this.requirePermission('admin');
    if (!this.embeddingRegistry) {
      throw badRequest('No embedding registry configured on this Hub instance');
    }
    const id = this.embeddingRegistry.get(embeddingModelId(provider))
      ? embeddingModelId(provider)
      : this.embeddingRegistry.register(provider);
    return this.store.registerEmbeddingModel({
      id,
      provider: provider.name,
      model: provider.model,
      modelVersion: provider.modelVersion,
      dimensions: provider.dimensions,
      metadata: provider.metadata,
      active: Boolean(options.activate),
    });
  }

  listEmbeddingModels() {
    this._authorize('list');
    return this.store.listEmbeddingModels();
  }

  setActiveEmbeddingModel(modelId) {
    this.requirePermission('admin');
    return this.store.setActiveEmbeddingModel(modelId);
  }

  embeddingStats(modelId) {
    this._authorize('list');
    return this.store.embeddingStats(modelId);
  }

  /**
   * Generate or refresh stored vectors for active memories under a given model.
   * Skips memories whose content_hash already matches unless force=true.
   * Never deletes old models' vectors so model switches remain reversible.
   */
  async reindexEmbeddings(options = {}) {
    this.requirePermission('admin');
    if (!this.embeddingRegistry) {
      throw badRequest('No embedding registry configured on this Hub instance');
    }
    const targetModelId = options.modelId ?? this.store.getActiveEmbeddingModel()?.id;
    if (!targetModelId) throw badRequest('modelId is required (or activate an embedding model first)');
    const model = this.store.getEmbeddingModel(targetModelId);
    if (!model) throw badRequest(`Embedding model not registered in database: ${targetModelId}`);
    const provider = this.embeddingRegistry.get(targetModelId);
    if (!provider || !(await provider.isAvailable())) {
      throw badRequest(`Embedding provider is unavailable: ${targetModelId}`);
    }

    const force = Boolean(options.force);
    const batchSize = Math.min(Math.max(Number(options.batchSize ?? 32), 1), 128);
    const rows = this.store.db
      .prepare('SELECT uid, title, content, content_hash FROM memories WHERE owner_id = ? AND status = ? ORDER BY id ASC')
      .all(this.ownerId, 'active');

    const toEmbed = [];
    let skipped = 0;
    for (const row of rows) {
      if (!force) {
        const existing = this.store.db
          .prepare('SELECT content_hash FROM memory_embeddings WHERE memory_uid = ? AND model_id = ?')
          .get(row.uid, targetModelId);
        if (existing && existing.content_hash === row.content_hash) {
          skipped += 1;
          continue;
        }
      }
      toEmbed.push(row);
    }

    let indexed = 0;
    for (let i = 0; i < toEmbed.length; i += batchSize) {
      const batch = toEmbed.slice(i, i + batchSize);
      const texts = batch.map((row) => `${row.title}\n${row.content}`);
      const vectors = await this.embeddingRegistry.embed(targetModelId, texts);
      for (let j = 0; j < batch.length; j += 1) {
        this.store.saveMemoryEmbedding(batch[j].uid, targetModelId, batch[j].content_hash, vectors[j]);
        indexed += 1;
      }
    }

    this.store._audit('embedding.reindex', targetModelId, {
      total: rows.length,
      indexed,
      skipped,
      force,
    }, { actor: this.auth.agentId });

    return { modelId: targetModelId, total: rows.length, indexed, skipped, force };
  }

  getMemory(id) {
    const raw = this.store._getByUid(id);
    if (!raw) return null;
    this._authorizeRow('read', raw);
    return this.store.get(id);
  }

  listMemories(args = {}) {
    this._authorize('list');
    return this.store.list({
      kind: args.kind,
      category: args.category,
      scope: args.scope,
      tags: args.tags,
      agent: args.agent,
      visibility: args.visibility,
      includeArchived: args.includeArchived,
      includeExpired: args.includeExpired,
      limit: args.limit,
      offset: args.offset,
      policyFilter: this.policy.readFilter(this.auth),
    });
  }

  recentMemories(args = {}) {
    this._authorize('list');
    return this.store.list({
      kind: args.kind,
      category: args.category,
      scope: args.scope,
      tags: args.tags,
      agent: args.agent,
      visibility: args.visibility,
      includeArchived: args.includeArchived,
      includeExpired: args.includeExpired,
      limit: args.limit,
      offset: 0,
      policyFilter: this.policy.readFilter(this.auth),
    });
  }

  relatedMemories(id, args = {}) {
    const raw = this.store._getByUid(id);
    if (!raw) return null;
    this._authorizeRow('related', raw);
    const limit = Math.min(Math.max(Number(args.limit ?? 8), 1), 50);
    const includeArchived = Boolean(args.includeArchived);
    const related = [];
    const seen = new Set([id]);
    for (const relatedId of parseIds(raw.related_memory_ids)) {
      if (seen.has(relatedId)) continue;
      const candidate = this.store._getByUid(relatedId);
      if (!candidate || !this._isVisibleRow(candidate)) continue;
      if (!includeArchived && candidate.status !== 'active') continue;
      seen.add(relatedId);
      related.push({ relationship: 'explicit', memory: this.store.get(candidate.uid) });
      if (related.length >= limit) break;
    }
    if (related.length < limit) {
      const query = raw.title || raw.content.slice(0, 160);
      const candidates = this.store.search(query, {
        limit: Math.min(limit + related.length + 1, 50),
        includeArchived,
        policyFilter: this.policy.readFilter(this.auth),
      });
      for (const memory of candidates) {
        if (seen.has(memory.id)) continue;
        seen.add(memory.id);
        related.push({ relationship: 'similar_title', memory });
        if (related.length >= limit) break;
      }
    }
    return { memoryId: id, related: related.slice(0, limit) };
  }

  createMemory(input = {}) {
    let kind = input.kind;
    if (kind === undefined && input.category !== undefined) {
      const category = MEMORY_CATEGORIES.find(
        (item) =>
          item === input.category ||
          item.toLowerCase() === String(input.category).trim().toLowerCase().replace(/[\s-]+/g, '_'),
      );
      if (category) kind = CATEGORY_DEFAULT_KIND[category];
    }
    const visibility = this._normalizeVisibilityInput(input.visibility);
    const allowedAgents = visibility === 'restricted' ? this._validateAllowedAgents(input.allowedAgents) : [];
    this._authorize('create', {
      ownerId: this.auth.ownerId,
      ownerAgentId: this.auth.agentId,
      visibility,
      allowedAgents,
    });
    const payload = { ...input };
    delete payload.id;
    delete payload.accessLevel;
    delete payload.ownerId;
    delete payload.ownerAgentId;
    const result = this.store.remember({
      ...payload,
      kind: kind ?? 'fact',
      agent: this.auth.agentId,
      ownerAgentId: this.auth.agentId,
      visibility,
      allowedAgents,
    });
    return { deduped: result.deduped, memory: result.memory };
  }

  updateMemory(id, patch = {}, expectedVersion) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new Error('patch must be an object');
    }
    if (Object.keys(patch).length === 0) throw new Error('patch must contain at least one field');
    const raw = this._requireRaw(id);
    this._authorizeRow('update', raw);
    const version = this._requireExpectedVersion(expectedVersion);
    if (patch.accessLevel !== undefined) throw badRequest('accessLevel was replaced by visibility');
    if (patch.agent !== undefined || patch.ownerId !== undefined || patch.ownerAgentId !== undefined) {
      throw badRequest('owner and source-agent fields cannot be changed through update_memory');
    }
    const next = { ...patch };
    if (next.visibility !== undefined || next.allowedAgents !== undefined) {
      const currentResource = resourceForRow(raw, this.ownerId);
      if (!this.policy.canChangeVisibility(this.auth, currentResource)) {
        this._forbid('Only the owning agent can change visibility or the restricted allowlist', 'change_visibility', id);
      }
      const visibility = next.visibility !== undefined
        ? this._normalizeVisibilityInput(next.visibility)
        : raw.visibility ?? 'global';
      const allowedAgents = visibility === 'restricted'
        ? (next.allowedAgents !== undefined ? this._validateAllowedAgents(next.allowedAgents) : parseIds(raw.allowed_agents))
        : [];
      next.visibility = visibility;
      next.allowedAgents = allowedAgents;
    }
    return this.store.update(id, next, { expectedVersion: version, actor: this.auth.agentId });
  }

  appendMemory(id, addition, expectedVersion) {
    const raw = this._requireRaw(id);
    this._authorizeRow('append', raw);
    const version = this._requireExpectedVersion(expectedVersion);
    const text = String(addition ?? '').replace(/\r\n?/g, '\n').trim();
    if (!text) throw new Error('content addition must not be empty');
    const updatedContent = raw.content.trim() ? `${raw.content.trimEnd()}\n${text}` : text;
    return this.store.update(id, { content: updatedContent }, {
      expectedVersion: version,
      action: 'append',
      actor: this.auth.agentId,
    });
  }

  archiveMemory(id, expectedVersion) {
    const raw = this._requireRaw(id);
    this._authorizeRow('archive', raw);
    const version = this._requireExpectedVersion(expectedVersion);
    return this.store.update(id, { status: 'archived' }, {
      expectedVersion: version,
      action: 'archive',
      actor: this.auth.agentId,
    });
  }

  deleteMemory(id, expectedVersion) {
    const raw = this._requireRaw(id);
    this._authorizeRow('delete', raw);
    const version = this._requireExpectedVersion(expectedVersion);
    return this.store.forget(id, { hard: true, expectedVersion: version, actor: this.auth.agentId });
  }

  restoreMemory(id, targetVersion, expectedVersion) {
    const raw = this._requireRaw(id);
    this._authorizeRow('update', raw);
    const version = this._requireExpectedVersion(expectedVersion);
    const target = Number(targetVersion);
    if (!Number.isInteger(target) || target < 1) throw new Error('targetVersion must be a positive integer');
    const entry = this.store.history(id, { limit: 500 }).find((item) => item.version === target);
    if (!entry || !entry.snapshot) throw new Error(`History version ${targetVersion} not found for ${id}`);
    const snapshot = entry.snapshot;
    const patch = {
      kind: snapshot.kind,
      category: snapshot.category,
      title: snapshot.title,
      content: snapshot.content,
      scope: snapshot.scope,
      tags: snapshot.tags,
      importance: snapshot.importance,
      confidence: snapshot.confidence,
      source: snapshot.source,
      sessionId: snapshot.sessionId,
      relatedMemoryIds: snapshot.relatedMemoryIds,
      confirmed: snapshot.confirmed,
      status: snapshot.status,
    };
    return this.store.update(id, patch, {
      expectedVersion: version,
      action: 'restore',
      actor: this.auth.agentId,
    });
  }

  history(id, args = {}) {
    const raw = this.store._getByUid(id);
    if (raw) {
      this._authorizeRow('read', raw);
      return this.store.history(id, { limit: args.limit });
    }
    const history = this.store.history(id, { limit: args.limit });
    if (history.length === 0) return [];
    const snapshot = history[0].snapshot;
    if (!snapshot) return [];
    this._authorize('read', {
      id,
      ownerId: snapshot.ownerId,
      ownerAgentId: snapshot.ownerAgentId,
      visibility: snapshot.visibility ?? 'global',
      allowedAgents: snapshot.allowedAgents ?? [],
    });
    return history;
  }

  stats() {
    this._authorize('list');
    return this.store.stats();
  }

  health() {
    const stats = this.store.stats();
    return {
      ok: true,
      service: 'agent-memory-hub',
      schemaVersion: stats.schemaVersion,
      total: stats.total,
      active: stats.active,
      archived: stats.archived,
      latestEventSeq: stats.latestEventSeq,
      lastUpdatedAt: stats.lastUpdatedAt,
      dbPath: stats.dbPath,
    };
  }

  getAgentInfo(agentId) {
    this._refreshAuth();
    if (agentId !== undefined && agentId !== null && String(agentId).trim() !== '' &&
        normalizeAgentId(agentId) !== this.auth.agentId) {
      this.requirePermission('admin');
    }
    const targetId = agentId ? normalizeAgentId(agentId) : this.auth.agentId;
    const row = this.store.db
      .prepare('SELECT * FROM agents WHERE id = ? AND owner_id = ?')
      .get(targetId, this.ownerId);
    if (!row) {
      if (!agentId && this.auth.trustedLocal) {
        return {
          id: targetId,
          ownerId: this.ownerId,
          name: this.auth.agentName,
          kind: 'local-legacy',
          permissions: ALL_PERMISSIONS,
          status: 'active',
          trustedLocal: true,
          token: null,
        };
      }
      return null;
    }
    return this._publicAgent(row);
  }

  _publicAgent(row) {
    const activeTokens = Number(
      this.store.db
        .prepare(
          `SELECT COUNT(*) AS count FROM agent_tokens
           WHERE agent_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)`,
        )
        .get(row.id, nowIso()).count,
    );
    return {
      id: row.id,
      ownerId: row.owner_id,
      name: row.name,
      kind: row.kind,
      permissions: parsePermissions(row.permissions),
      status: row.status,
      description: row.description,
      capabilities: parseIds(row.capabilities),
      presence: row.presence ?? 'idle',
      currentTaskId: row.current_task_id ?? null,
      statusNote: row.status_note ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastSeenAt: row.last_seen_at,
      online: Boolean(row.last_seen_at && Date.now() - Date.parse(row.last_seen_at) <= ONLINE_WINDOW_MS),
      activeTokenCount: activeTokens,
    };
  }

  _directoryAgent(row) {
    return {
      id: row.id,
      name: row.name,
      kind: row.kind,
      capabilities: parseIds(row.capabilities),
      presence: row.presence ?? 'idle',
      currentTaskId: row.current_task_id ?? null,
      statusNote: row.status_note ?? null,
      lastSeenAt: row.last_seen_at,
      online: Boolean(row.last_seen_at && Date.now() - Date.parse(row.last_seen_at) <= ONLINE_WINDOW_MS),
    };
  }

  listAgents() {
    this.requirePermission('admin');
    return this.store.db
      .prepare('SELECT * FROM agents WHERE owner_id = ? ORDER BY id')
      .all(this.ownerId)
      .map((row) => this._publicAgent(row));
  }

  createAgent(input = {}) {
    this.requirePermission('admin');
    const id = normalizeAgentId(input.id);
    const name = String(input.name ?? id).trim();
    if (!name) throw new Error('agent name must not be empty');
    const permissions = normalizePermissions(input.permissions);
    const capabilities = normalizeCapabilities(input.capabilities, 'capabilities');
    const presence = normalizePresence(input.presence, 'idle');
    const statusNote = input.statusNote !== undefined && input.statusNote !== null
      ? String(input.statusNote).trim().slice(0, 300) || null
      : null;
    const now = nowIso();
    try {
      this.store.db
        .prepare(
          `INSERT INTO agents (id, name, kind, permissions, status, description, created_at, updated_at, owner_id, capabilities, presence, status_note)
           VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id, name, input.kind ?? 'local-agent', JSON.stringify(permissions), input.description ?? null,
          now, now, this.ownerId, JSON.stringify(capabilities), presence, statusNote,
        );
    } catch (error) {
      if (String(error.message).includes('UNIQUE')) throw new Error(`Agent already exists: ${id}`);
      throw error;
    }
    this.store._audit('agent.create', id, { kind: input.kind ?? 'local-agent', permissions }, {
      actor: this.auth.agentId,
    });
    return this.getAgentInfo(id);
  }

  updateAgent(id, patch = {}) {
    this.requirePermission('admin');
    const agentId = normalizeAgentId(id);
    const row = this.store.db
      .prepare('SELECT * FROM agents WHERE id = ? AND owner_id = ?')
      .get(agentId, this.ownerId);
    if (!row) throw new Error(`Agent not found: ${agentId}`);
    const allowed = new Set(['name', 'kind', 'permissions', 'status', 'description', 'capabilities', 'presence', 'statusNote']);
    for (const key of Object.keys(patch)) {
      if (!allowed.has(key)) throw new Error(`Unsupported agent field: ${key}`);
    }
    const name = patch.name !== undefined ? String(patch.name).trim() : row.name;
    if (!name) throw new Error('agent name must not be empty');
    const status = patch.status !== undefined ? String(patch.status).trim().toLowerCase() : row.status;
    if (!['active', 'disabled'].includes(status)) throw new Error('agent status must be active or disabled');
    const permissions =
      patch.permissions !== undefined ? normalizePermissions(patch.permissions) : parsePermissions(row.permissions);
    const capabilities =
      patch.capabilities !== undefined ? normalizeCapabilities(patch.capabilities, 'capabilities') : parseIds(row.capabilities);
    const presence =
      patch.presence !== undefined ? normalizePresence(patch.presence, row.presence ?? 'idle') : (row.presence ?? 'idle');
    const statusNote =
      patch.statusNote !== undefined
        ? (patch.statusNote === null ? null : String(patch.statusNote).trim().slice(0, 300) || null)
        : row.status_note;
    this.store.db
      .prepare(
        `UPDATE agents SET name = ?, kind = ?, permissions = ?, status = ?, description = ?,
         capabilities = ?, presence = ?, status_note = ?, updated_at = ?
         WHERE id = ? AND owner_id = ?`,
      )
      .run(
        name,
        patch.kind ?? row.kind,
        JSON.stringify(permissions),
        status,
        patch.description !== undefined ? patch.description : row.description,
        JSON.stringify(capabilities),
        presence,
        statusNote,
        nowIso(),
        agentId,
        this.ownerId,
      );
    this.store._audit('agent.update', agentId, { status, permissions }, { actor: this.auth.agentId });
    return this.getAgentInfo(agentId);
  }

  createToken(agentId, options = {}) {
    this.requirePermission('admin');
    const id = normalizeAgentId(agentId);
    const agent = this.store.db
      .prepare('SELECT * FROM agents WHERE id = ? AND owner_id = ?')
      .get(id, this.ownerId);
    if (!agent) throw new Error(`Agent not found: ${id}`);
    if (agent.status !== 'active') throw new Error(`Agent is not active: ${id}`);
    const token = `amem_${crypto.randomBytes(32).toString('base64url')}`;
    const now = nowIso();
    const expiresAt = options.expiresAt ?? null;
    if (expiresAt !== null) {
      if (Number.isNaN(Date.parse(expiresAt))) throw new Error('expiresAt must be an ISO date');
      if (Date.parse(expiresAt) <= Date.now()) throw new Error('expiresAt must be in the future');
    }
    const result = this.store.db
      .prepare(
        `INSERT INTO agent_tokens (agent_id, label, token_hash, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, options.label ?? null, tokenHash(token), now, expiresAt);
    this.store._audit('token.create', id, {
      tokenId: Number(result.lastInsertRowid),
      label: options.label ?? null,
    }, { actor: this.auth.agentId });
    return {
      id: Number(result.lastInsertRowid),
      agentId: id,
      label: options.label ?? null,
      token,
      createdAt: now,
      expiresAt,
    };
  }

  revokeToken(tokenId) {
    this.requirePermission('admin');
    const id = Number(tokenId);
    const row = this.store.db
      .prepare(
        `SELECT t.*, a.owner_id FROM agent_tokens t JOIN agents a ON a.id = t.agent_id
         WHERE t.id = ?`,
      )
      .get(id);
    if (!row || row.owner_id !== this.ownerId) throw new Error(`Token not found: ${tokenId}`);
    const now = nowIso();
    if (!row.revoked_at) {
      this.store.db.prepare('UPDATE agent_tokens SET revoked_at = ? WHERE id = ?').run(now, id);
    }
    this.store._audit('token.revoke', row.agent_id, { tokenId: id }, { actor: this.auth.agentId });
    return { id, agentId: row.agent_id, revokedAt: row.revoked_at ?? now };
  }

  listTokens(agentId) {
    this.requirePermission('admin');
    const rows = agentId
      ? this.store.db
          .prepare(
            `SELECT t.* FROM agent_tokens t JOIN agents a ON a.id = t.agent_id
             WHERE t.agent_id = ? AND a.owner_id = ? ORDER BY t.id DESC`,
          )
          .all(normalizeAgentId(agentId), this.ownerId)
      : this.store.db
          .prepare(
            `SELECT t.* FROM agent_tokens t JOIN agents a ON a.id = t.agent_id
             WHERE a.owner_id = ? ORDER BY t.id DESC`,
          )
          .all(this.ownerId);
    return rows.map((row) => ({
      id: row.id,
      agentId: row.agent_id,
      label: row.label,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at,
      expiresAt: row.expires_at,
      revokedAt: row.revoked_at,
      active: !row.revoked_at && (!row.expires_at || row.expires_at > nowIso()),
    }));
  }

  _validateActiveAgentId(value, field = 'agentId') {
    if (value === undefined || value === null || String(value).trim() === '') return null;
    const id = String(value).trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(id)) {
      throw badRequest(`Invalid ${field}: ${value}`);
    }
    const row = this.store.db
      .prepare('SELECT id FROM agents WHERE id = ? AND owner_id = ? AND status = ?')
      .get(id, this.ownerId, 'active');
    if (!row) throw badRequest(`${field} references an unknown or inactive agent: ${id}`);
    return id;
  }

  _requireTaskRaw(id) {
    const raw = this.collab.getTaskRaw(id);
    if (!raw) {
      const error = new Error(`Task not found: ${id}`);
      error.code = 'NOT_FOUND';
      throw error;
    }
    return raw;
  }

  createTask(input = {}) {
    const visibility = this._normalizeVisibilityInput(input.visibility);
    const allowedAgents = visibility === 'restricted' ? this._validateAllowedAgents(input.allowedAgents) : [];
    const assigneeAgentId = this._validateActiveAgentId(input.assigneeAgentId, 'assigneeAgentId');
    const reviewerAgentId = this._validateActiveAgentId(input.reviewerAgentId, 'reviewerAgentId');
    this._authorize('create', {
      ownerId: this.auth.ownerId,
      ownerAgentId: this.auth.agentId,
      visibility,
      allowedAgents,
    });
    const payload = { ...input };
    delete payload.agent;
    delete payload.ownerId;
    delete payload.ownerAgentId;
    return this.collab.createTask(
      {
        ...payload,
        assigneeAgentId,
        reviewerAgentId,
        visibility,
        allowedAgents,
      },
      { actor: this.auth.agentId },
    );
  }

  enqueueTask(input = {}) {
    const visibility = this._normalizeVisibilityInput(input.visibility);
    const allowedAgents = visibility === 'restricted' ? this._validateAllowedAgents(input.allowedAgents) : [];
    const assigneeAgentId = this._validateActiveAgentId(input.assigneeAgentId, 'assigneeAgentId');
    const reviewerAgentId = this._validateActiveAgentId(input.reviewerAgentId, 'reviewerAgentId');
    this._authorize('create', {
      ownerId: this.auth.ownerId,
      ownerAgentId: this.auth.agentId,
      visibility,
      allowedAgents,
    });
    const payload = { ...input };
    delete payload.agent;
    delete payload.ownerId;
    delete payload.ownerAgentId;
    return this.collab.enqueueTask(
      {
        ...payload,
        assigneeAgentId,
        reviewerAgentId,
        visibility,
        allowedAgents,
      },
      { actor: this.auth.agentId },
    );
  }

  transitionTask(id, toStatus, options = {}) {
    const raw = this._requireTaskRaw(id);
    this._authorize('update', taskResourceForRow(raw, this.ownerId));
    const patch = { ...(options.patch ?? {}) };
    if (patch.assigneeAgentId !== undefined && patch.assigneeAgentId !== null && String(patch.assigneeAgentId).trim() !== '') {
      patch.assigneeAgentId = this._validateActiveAgentId(patch.assigneeAgentId, 'assigneeAgentId');
    }
    if (patch.reviewerAgentId !== undefined && patch.reviewerAgentId !== null && String(patch.reviewerAgentId).trim() !== '') {
      patch.reviewerAgentId = this._validateActiveAgentId(patch.reviewerAgentId, 'reviewerAgentId');
    }
    return this.collab.transitionTask(id, toStatus, {
      ...options,
      patch,
      actor: this.auth.agentId,
    });
  }

  retryTask(id, options = {}) {
    const raw = this._requireTaskRaw(id);
    this._authorize('update', taskResourceForRow(raw, this.ownerId));
    return this.collab.retryTask(id, {
      ...options,
      actor: this.auth.agentId,
    });
  }

  cancelTask(id, options = {}) {
    const raw = this._requireTaskRaw(id);
    this._authorize('update', taskResourceForRow(raw, this.ownerId));
    return this.collab.cancelTask(id, {
      ...options,
      actor: this.auth.agentId,
    });
  }

  submitTaskReview(id, reviewInput = {}, expectedVersion) {
    const raw = this._requireTaskRaw(id);
    this._authorize('update', taskResourceForRow(raw, this.ownerId));
    if (raw.assignee_agent_id && raw.assignee_agent_id === this.auth.agentId) {
      const error = new Error(`Self-review is forbidden: executor "${this.auth.agentId}" cannot review their own task`);
      error.code = 'SELF_REVIEW_FORBIDDEN';
      throw error;
    }
    const verdict = String(reviewInput.verdict ?? '').trim().toLowerCase();
    if (!['approved', 'changes_requested', 'rejected'].includes(verdict)) {
      throw badRequest('verdict must be one of: approved, changes_requested, rejected');
    }
    const summary = String(reviewInput.summary ?? '').trim();
    if (!summary) throw badRequest('review summary is required');
    const blockingIssues = Array.isArray(reviewInput.blockingIssues)
      ? reviewInput.blockingIssues.map((s) => String(s).trim()).filter(Boolean)
      : [];
    const comments = Array.isArray(reviewInput.comments)
      ? reviewInput.comments.map((s) => String(s).trim()).filter(Boolean)
      : [];

    const approved = verdict === 'approved' && blockingIssues.length === 0;
    const nextStatus = approved ? 'succeeded' : (reviewInput.requeue ? 'queued' : 'failed');
    const reviewRecord = {
      attempt: Math.max(0, Number(raw.attempt_count ?? 0)),
      verdict,
      summary,
      blockingIssues,
      comments,
      reviewerAgentId: this.auth.agentId,
      reviewedAt: nowIso(),
    };
    return this.collab.transitionTask(id, nextStatus, {
      expectedVersion,
      actor: this.auth.agentId,
      action: 'task.review',
      reason: `review ${verdict}`,
      lastError: approved ? null : `Review ${verdict}: ${blockingIssues.join('; ') || summary}`,
      patch: {
        reviewerAgentId: this.auth.agentId,
        reviewResult: reviewRecord,
      },
    });
  }

  getTaskHistory(id) {
    const raw = this._requireTaskRaw(id);
    this._authorize('read', taskResourceForRow(raw, this.ownerId));
    return this.collab.getTaskHistory(id);
  }

  getDispatcherState(dispatcherId = 'default') {
    this._authorize('list');
    return this.collab.getDispatcherState(dispatcherId);
  }

  getTask(id) {
    const raw = this.collab.getTaskRaw(id);
    if (!raw) return null;
    this._authorize('read', taskResourceForRow(raw, this.ownerId));
    return this.collab.getTask(id);
  }

  listTasks(args = {}) {
    this._authorize('list');
    const assigneeAgentId = args.onlyMine ? this.auth.agentId : args.assigneeAgentId;
    let matchCapabilities;
    if (args.matchMyCapabilities) {
      const me = this.store.db
        .prepare('SELECT capabilities FROM agents WHERE id = ? AND owner_id = ?')
        .get(this.auth.agentId, this.ownerId);
      matchCapabilities = me ? parseIds(me.capabilities) : [];
    }
    return this.collab.listTasks({
      status: args.status,
      scope: args.scope,
      assigneeAgentId,
      requiredCapability: args.requiredCapability,
      matchCapabilities,
      onlyClaimable: Boolean(args.onlyClaimable),
      includeDone: Boolean(args.includeDone),
      limit: args.limit,
      offset: args.offset,
      viewerAgentId: this.auth.agentId,
      policyFilter: this.policy.readFilter(this.auth, 't'),
    });
  }

  claimTask(id, options = {}) {
    const raw = this._requireTaskRaw(id);
    this._authorize('update', taskResourceForRow(raw, this.ownerId));
    return this.collab.claimTask(id, {
      actor: this.auth.agentId,
      leaseSeconds: options.leaseSeconds,
      expectedVersion: options.expectedVersion,
    });
  }

  updateTask(id, patch = {}, expectedVersion) {
    const raw = this._requireTaskRaw(id);
    const resource = taskResourceForRow(raw, this.ownerId);
    this._authorize('update', resource);
    const next = { ...patch };
    if (next.assigneeAgentId !== undefined && next.assigneeAgentId !== null && String(next.assigneeAgentId).trim() !== '') {
      next.assigneeAgentId = this._validateActiveAgentId(next.assigneeAgentId, 'assigneeAgentId');
    }
    if (next.visibility !== undefined || next.allowedAgents !== undefined) {
      if (!this.policy.canChangeVisibility(this.auth, resource)) {
        this._forbid('Only the owning agent can change visibility or the restricted allowlist', 'change_visibility', id);
      }
      const visibility = next.visibility !== undefined
        ? this._normalizeVisibilityInput(next.visibility)
        : raw.visibility ?? 'global';
      const allowedAgents = visibility === 'restricted'
        ? (next.allowedAgents !== undefined ? this._validateAllowedAgents(next.allowedAgents) : parseIds(raw.allowed_agents))
        : [];
      next.visibility = visibility;
      next.allowedAgents = allowedAgents;
    }
    return this.collab.updateTask(id, next, {
      expectedVersion,
      actor: this.auth.agentId,
    });
  }

  releaseTask(id, options = {}) {
    const raw = this._requireTaskRaw(id);
    this._authorize('update', taskResourceForRow(raw, this.ownerId));
    const nextAssignee = options.nextAssignee !== undefined && options.nextAssignee !== null && String(options.nextAssignee).trim() !== ''
      ? this._validateActiveAgentId(options.nextAssignee, 'nextAssignee')
      : null;
    return this.collab.releaseTask(id, {
      actor: this.auth.agentId,
      expectedVersion: options.expectedVersion,
      nextAssignee,
      releaseLocks: options.releaseLocks,
    });
  }

  completeTask(id, input = {}, expectedVersion) {
    const raw = this._requireTaskRaw(id);
    this._authorize('update', taskResourceForRow(raw, this.ownerId));
    const handoffToAgent = this._validateActiveAgentId(input.handoffToAgent, 'handoffToAgent');
    const task = this.collab.completeTask(
      id,
      {
        resultSummary: input.resultSummary,
        resultMemoryIds: input.resultMemoryIds,
        handoff: input.handoff,
        submitForReview: Boolean(input.submitForReview),
        handoffToAgent,
        releaseLocks: input.releaseLocks,
      },
      { expectedVersion, actor: this.auth.agentId },
    );

    let handoffMessage = null;
    if (handoffToAgent) {
      const kind = input.submitForReview ? 'review' : 'handoff';
      const subject = `${input.submitForReview ? '[Review]' : '[Handoff]'} ${task.title}`;
      const fallbackBody = input.handoffNote?.trim() || input.resultSummary?.trim() || `Task "${task.title}" updated to ${task.status}.`;
      const body = task.handoff ? formatHandoffBody(task.handoff, fallbackBody) : fallbackBody;
      handoffMessage = this.collab.sendMessage(
        {
          toAgentId: handoffToAgent,
          taskId: task.id,
          kind,
          subject,
          body,
          payload: {
            taskStatus: task.status,
            taskVersion: task.version,
            resultMemoryIds: task.resultMemoryIds,
            handoff: task.handoff,
          },
        },
        { actor: this.auth.agentId },
      );
    }
    return { task, handoffMessage };
  }

  setAgentStatus(patch = {}) {
    this._refreshAuth();
    const row = this.store.db
      .prepare('SELECT * FROM agents WHERE id = ? AND owner_id = ?')
      .get(this.auth.agentId, this.ownerId);
    if (!row) throw badRequest(`Agent record not found for current principal: ${this.auth.agentId}`);

    const capabilities = patch.capabilities !== undefined
      ? normalizeCapabilities(patch.capabilities, 'capabilities')
      : parseIds(row.capabilities);
    const presence = patch.presence !== undefined
      ? normalizePresence(patch.presence, row.presence ?? 'idle')
      : (row.presence ?? 'idle');
    let currentTaskId = row.current_task_id ?? null;
    if (patch.currentTaskId !== undefined) {
      if (patch.currentTaskId === null || String(patch.currentTaskId).trim() === '') {
        currentTaskId = null;
      } else {
        const taskRaw = this.collab.getTaskRaw(patch.currentTaskId);
        if (!taskRaw) throw badRequest(`currentTaskId references unknown task: ${patch.currentTaskId}`);
        this._authorize('read', taskResourceForRow(taskRaw, this.ownerId));
        currentTaskId = taskRaw.id;
      }
    }
    const statusNote = patch.statusNote !== undefined
      ? (patch.statusNote === null ? null : String(patch.statusNote).trim().slice(0, 300) || null)
      : row.status_note;
    const now = nowIso();
    this.store.db
      .prepare(
        `UPDATE agents
         SET capabilities = ?, presence = ?, current_task_id = ?, status_note = ?, updated_at = ?, last_seen_at = ?
         WHERE id = ? AND owner_id = ?`,
      )
      .run(JSON.stringify(capabilities), presence, currentTaskId, statusNote, now, now, this.auth.agentId, this.ownerId);
    this.store._event('agent.status', this.auth.agentId, 1, this.auth.agentId, {
      presence,
      capabilities,
      currentTaskId,
    });
    this.store._audit('agent.status', this.auth.agentId, { presence, capabilities, currentTaskId }, { actor: this.auth.agentId });
    return this.getAgentInfo();
  }

  listAgentsDirectory(args = {}) {
    this._authorize('list');
    const rows = this.store.db
      .prepare("SELECT * FROM agents WHERE owner_id = ? AND status = 'active' ORDER BY id")
      .all(this.ownerId);
    let agents = rows.map((row) => this._directoryAgent(row));
    if (args.capability !== undefined && args.capability !== null && String(args.capability).trim() !== '') {
      const cap = normalizeCapabilities([args.capability], 'capability')[0];
      agents = agents.filter((a) => a.capabilities.includes(cap));
    }
    if (args.presence !== undefined && args.presence !== null && String(args.presence).trim() !== '') {
      const p = normalizePresence(args.presence);
      agents = agents.filter((a) => a.presence === p);
    }
    if (args.onlineOnly) {
      agents = agents.filter((a) => a.online);
    }
    return agents;
  }

  acquireLock(resourceKey, options = {}) {
    this._authorize('update', {
      ownerId: this.auth.ownerId,
      ownerAgentId: this.auth.agentId,
      visibility: 'global',
      allowedAgents: [],
    });
    if (options.taskId) {
      const taskRaw = this.collab.getTaskRaw(options.taskId);
      if (!taskRaw) throw badRequest(`taskId references unknown task: ${options.taskId}`);
      this._authorize('read', taskResourceForRow(taskRaw, this.ownerId));
    }
    return this.collab.acquireLock(resourceKey, {
      actor: this.auth.agentId,
      taskId: options.taskId,
      scope: options.scope,
      reason: options.reason,
      ttlSeconds: options.ttlSeconds,
    });
  }

  releaseLock(options = {}) {
    this._authorize('update', {
      ownerId: this.auth.ownerId,
      ownerAgentId: this.auth.agentId,
      visibility: 'global',
      allowedAgents: [],
    });
    const force = Boolean(options.force);
    if (force && !this.auth.isAdmin && !this.auth.trustedLocal) {
      this._forbid('Only admin may force-release another agent lock', 'lock.force_release', options.resourceKey ?? options.taskId ?? null);
    }
    return this.collab.releaseLock({
      actor: this.auth.agentId,
      resourceKey: options.resourceKey,
      taskId: options.taskId,
      force,
    });
  }

  listLocks(args = {}) {
    this._authorize('list');
    return this.collab.listLocks({
      scope: args.scope,
      holderAgentId: args.holderAgentId,
      taskId: args.taskId,
      includeExpired: Boolean(args.includeExpired),
      limit: args.limit,
    });
  }

  sendMessage(input = {}) {
    this._authorize('create', {
      ownerId: this.auth.ownerId,
      ownerAgentId: this.auth.agentId,
      visibility: 'global',
      allowedAgents: [],
    });
    const toAgentId = this._validateActiveAgentId(input.toAgentId, 'toAgentId');
    if (input.taskId) {
      const taskRaw = this.collab.getTaskRaw(input.taskId);
      if (!taskRaw) throw badRequest(`taskId references unknown task: ${input.taskId}`);
      this._authorize('read', taskResourceForRow(taskRaw, this.ownerId));
    }
    return this.collab.sendMessage(
      { ...input, toAgentId },
      { actor: this.auth.agentId },
    );
  }

  getInbox(args = {}) {
    this._authorize('list');
    return this.collab.getInbox(this.auth.agentId, {
      unreadOnly: Boolean(args.unreadOnly),
      kind: args.kind,
      taskId: args.taskId,
      includeSent: Boolean(args.includeSent),
      limit: args.limit,
    });
  }

  ackMessage(messageIds) {
    this._authorize('list');
    const list = Array.isArray(messageIds) ? messageIds : [messageIds];
    return this.collab.ackMessages(this.auth.agentId, list);
  }

  collabSummary() {
    this._authorize('list');
    return this.collab.summary({
      policyFilter: this.policy.readFilter(this.auth, 't'),
      viewerAgentId: this.auth.agentId,
    });
  }

  close() {
    this.store.close();
  }
}

function parseIds(value) {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

export { CATEGORY_DEFAULT_KIND, KIND_DEFAULT_CATEGORY, normalizePermissions };
