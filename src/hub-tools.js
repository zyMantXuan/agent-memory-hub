import { z } from 'zod';
import { MEMORY_CATEGORIES, MEMORY_KINDS, MEMORY_VISIBILITIES } from './store.js';

const kindSchema = z.enum(MEMORY_KINDS);
const categorySchema = z.enum(MEMORY_CATEGORIES);
const visibilitySchema = z.enum(MEMORY_VISIBILITIES);
const idSchema = z.string().min(1).max(200);

function textResult(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function errorResult(error) {
  const payload = { error: { message: error?.message ?? String(error), code: error?.code ?? 'ERROR' } };
  if (error?.code === 'VERSION_CONFLICT') {
    Object.assign(payload.error, {
      memoryId: error.memoryId,
      expectedVersion: error.expectedVersion,
      currentVersion: error.currentVersion,
      current: error.current,
    });
  }
  return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }] };
}

function memorySummary(memory) {
  return {
    id: memory.id,
    kind: memory.kind,
    category: memory.category,
    title: memory.title,
    scope: memory.scope,
    tags: memory.tags,
    importance: memory.importance,
    confidence: memory.confidence,
    source: memory.source,
    sourceAgent: memory.sourceAgent,
    agent: memory.agent,
    ownerId: memory.ownerId,
    ownerAgentId: memory.ownerAgentId,
    status: memory.status,
    version: memory.version,
    visibility: memory.visibility,
    allowedAgents: memory.allowedAgents,
    relatedMemoryIds: memory.relatedMemoryIds,
    confirmed: memory.confirmed,
    createdAt: memory.createdAt,
    updatedAt: memory.updatedAt,
    expiresAt: memory.expiresAt,
  };
}

function filterShape(extra = {}) {
  return {
    kind: kindSchema.optional().describe('Legacy memory kind.'),
    category: categorySchema.optional().describe('Unified category, e.g. User_Preferences or Workflow_Memory.'),
    scope: z.string().max(120).optional().describe('Exact scope such as "global" or "project:ccdpv4".'),
    visibility: visibilitySchema.optional().describe('Optional visibility filter: global, private or restricted.'),
    tags: z.array(z.string().max(64)).max(20).optional(),
    agent: z.string().max(200).optional().describe('Only records whose original writer is this agent.'),
    includeArchived: z.boolean().optional(),
    includeExpired: z.boolean().optional(),
    ...extra,
  };
}

const createFields = {
  kind: kindSchema.optional().describe('Legacy kind. Optional when category is supplied.'),
  category: categorySchema.optional(),
  title: z.string().max(200).optional(),
  content: z.string().min(1).max(50_000),
  scope: z.string().max(120).optional(),
  tags: z.array(z.string().max(64)).max(20).optional(),
  importance: z.number().int().min(1).max(5).optional(),
  confidence: z.number().min(0).max(1).optional(),
  source: z.string().max(1000).optional(),
  sessionId: z.string().max(200).optional(),
  expiresInDays: z.number().positive().optional(),
  visibility: visibilitySchema.optional().describe('global (default, all same-owner agents), private (owning agent only), or restricted (owning agent + allowedAgents).'),
  allowedAgents: z.array(z.string().max(80)).max(100).optional().describe('For restricted visibility: additional same-owner agent ids explicitly allowed to read.'),
  relatedMemoryIds: z.array(idSchema).max(100).optional(),
  confirmed: z.boolean().optional().describe('True only for explicitly user-confirmed facts/preferences.'),
};

const patchFields = {
  kind: kindSchema.optional(),
  category: categorySchema.optional(),
  title: z.string().max(200).optional(),
  content: z.string().min(1).max(50_000).optional(),
  scope: z.string().max(120).optional(),
  tags: z.array(z.string().max(64)).max(20).optional(),
  importance: z.number().int().min(1).max(5).optional(),
  confidence: z.number().min(0).max(1).optional(),
  source: z.string().max(1000).optional(),
  sessionId: z.string().max(200).optional(),
  expiresInDays: z.number().min(0).optional(),
  status: z.enum(['active', 'archived']).optional(),
  visibility: visibilitySchema.optional().describe('Only the owning agent may change this.'),
  allowedAgents: z.array(z.string().max(80)).max(100).optional().describe('Only the owning agent may change the restricted allowlist.'),
  relatedMemoryIds: z.array(idSchema).max(100).optional(),
  confirmed: z.boolean().optional(),
};

function readOnly(description) {
  return { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: description };
}

function summaryResult(memory, extra = {}) {
  return textResult({ ...extra, memory: memorySummary(memory) });
}

/**
 * Register the unified Hub tool surface. Used only for authenticated clients;
 * the legacy tool names stay available on local stdio channels.
 */
export function registerHubTools(server, hub) {
  const register = (name, title, description, inputSchema, annotations, handler) => {
    server.registerTool(name, { title, description, inputSchema, annotations }, async (args) => {
      try {
        return await handler(args);
      } catch (error) {
        return errorResult(error);
      }
    });
  };
  const readAnnotations = (title) => ({
    title,
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  const writeAnnotations = (title, destructive = false) => ({
    title,
    readOnlyHint: false,
    destructiveHint: destructive,
    idempotentHint: false,
    openWorldHint: false,
  });

  register(
    'search_memory',
    'Search shared memories',
    'Search the shared memory store by task keywords or an error message. Default retrieval is FTS5/BM25 lexical ranking ("lexical"). "semantic" and "hybrid" automatically fall back to FTS5 if no embedding provider/model is active and available. Leave query empty to list recent important memories.',
    z.object({
      query: z.string().max(2000).optional(),
      mode: z.enum(['lexical', 'semantic', 'hybrid']).optional().describe('Retrieval mode. Default "lexical" (FTS5/BM25).'),
      ...filterShape(),
      limit: z.number().int().min(1).max(50).default(8),
    }),
    readAnnotations('Search shared memories'),
    async (args) => {
      const result = await hub.searchMemoryWithMeta(args);
      return textResult(result);
    },
  );

  register(
    'get_memory',
    'Read a shared memory',
    'Fetch one full memory by id, including category, confidence, source agent, access level, version and related ids.',
    z.object({ id: idSchema }),
    readAnnotations('Read a shared memory'),
    (args) => {
      const memory = hub.getMemory(args.id);
      if (!memory) return errorResult(Object.assign(new Error(`Memory not found: ${args.id}`), { code: 'NOT_FOUND' }));
      return textResult({ memory });
    },
  );

  register(
    'list_memories',
    'List shared memories',
    'Browse active memories with category, kind, scope, tag and writer filters, ordered by most recently updated.',
    z.object({
      ...filterShape(),
      limit: z.number().int().min(1).max(100).default(20),
      offset: z.number().int().min(0).default(0),
    }),
    readAnnotations('List shared memories'),
    (args) => {
      const memories = hub.listMemories(args);
      return textResult({ count: memories.length, memories });
    },
  );

  register(
    'get_recent_memories',
    'Read recent shared memories',
    'Read the most recently updated shared memories, optionally filtered by category, kind, scope, tag or writer.',
    z.object({
      ...filterShape(),
      limit: z.number().int().min(1).max(50).default(10),
    }),
    readAnnotations('Read recent shared memories'),
    (args) => {
      const memories = hub.recentMemories(args);
      return textResult({ count: memories.length, memories });
    },
  );

  register(
    'get_related_memories',
    'Read related shared memories',
    'Read memories explicitly linked through relatedMemoryIds, then fill remaining slots with title-similar memories.',
    z.object({
      id: idSchema,
      limit: z.number().int().min(1).max(50).default(8),
      includeArchived: z.boolean().optional(),
    }),
    readAnnotations('Read related shared memories'),
    (args) => {
      const result = hub.relatedMemories(args.id, args);
      if (!result) return errorResult(Object.assign(new Error(`Memory not found: ${args.id}`), { code: 'NOT_FOUND' }));
      return textResult(result);
    },
  );

  register(
    'create_memory',
    'Create a shared memory',
    'Store a durable memory. Exact duplicates are merged by the store. The writer identity comes from the authenticated token. Do not store API keys, passwords, tokens, private keys or large raw logs.',
    z.object(createFields),
    writeAnnotations('Create a shared memory'),
    (args) => {
      const result = hub.createMemory(args);
      return summaryResult(result.memory, { deduped: result.deduped });
    },
  );

  register(
    'update_memory',
    'Update a shared memory (optimistic lock)',
    'Revise an existing memory. expectedVersion is mandatory: read the memory first, send its current version, and on VERSION_CONFLICT inspect the returned current record before retrying. Do not overwrite a concurrent editor blindly.',
    z.object({ id: idSchema, expectedVersion: z.number().int().min(1), ...patchFields }),
    writeAnnotations('Update a shared memory'),
    (args) => {
      const { id, expectedVersion, ...patch } = args;
      const memory = hub.updateMemory(id, patch, expectedVersion);
      return summaryResult(memory);
    },
  );

  register(
    'append_memory',
    'Append to a shared memory',
    'Append new information to the end of an existing memory with an optimistic lock. Use this instead of rewriting the whole content for incremental updates.',
    z.object({
      id: idSchema,
      expectedVersion: z.number().int().min(1),
      content: z.string().min(1).max(50_000).describe('Text to append (the hub inserts a newline when needed).'),
    }),
    writeAnnotations('Append to a shared memory'),
    (args) => {
      const memory = hub.appendMemory(args.id, args.content, args.expectedVersion);
      return summaryResult(memory);
    },
  );

  register(
    'archive_memory',
    'Archive a shared memory',
    'Archive a memory so it no longer appears in ordinary searches. Requires archive permission and expectedVersion.',
    z.object({ id: idSchema, expectedVersion: z.number().int().min(1) }),
    writeAnnotations('Archive a shared memory'),
    (args) => summaryResult(hub.archiveMemory(args.id, args.expectedVersion)),
  );

  register(
    'delete_memory',
    'Permanently delete a shared memory',
    'Permanently delete one memory. Requires the delete permission (not granted to the default Codex identity) and expectedVersion. History preserves the deleted snapshot for administrators.',
    z.object({
      id: idSchema,
      expectedVersion: z.number().int().min(1),
      reason: z.string().max(500).optional(),
    }),
    writeAnnotations('Permanently delete a shared memory', true),
    (args) => {
      const result = hub.deleteMemory(args.id, args.expectedVersion);
      return textResult({ ...result, reason: args.reason ?? null });
    },
  );

  register(
    'restore_memory',
    'Restore a memory to a previous version',
    'Restore the editable fields of an existing memory from a historical version, creating a new version. Requires expectedVersion for the current record. This does not resurrect a permanently deleted record.',
    z.object({
      id: idSchema,
      targetVersion: z.number().int().min(1),
      expectedVersion: z.number().int().min(1),
    }),
    writeAnnotations('Restore a memory version'),
    (args) => summaryResult(hub.restoreMemory(args.id, args.targetVersion, args.expectedVersion)),
  );

  register(
    'get_memory_history',
    'Read memory version history',
    'Read immutable snapshots of a memory, newest first, including actor, action, version and timestamp.',
    z.object({ id: idSchema, limit: z.number().int().min(1).max(500).default(50) }),
    readAnnotations('Read memory history'),
    (args) => {
      const history = hub.history(args.id, args);
      return textResult({ memoryId: args.id, count: history.length, history });
    },
  );

  register(
    'get_memory_stats',
    'Read shared memory statistics',
    'Show memory counts by status, kind, category, scope and access level, plus schema version and event sequence.',
    z.object({}),
    readAnnotations('Read memory statistics'),
    () => textResult(hub.stats()),
  );

  register(
    'get_agent_info',
    'Read agent identity and permissions',
    'Show the current authenticated agent, its permissions and last-seen status. Admins may pass another agentId.',
    z.object({ agentId: z.string().max(80).optional() }),
    readAnnotations('Read agent information'),
    (args) => {
      const agent = hub.getAgentInfo(args.agentId);
      if (!agent) return errorResult(Object.assign(new Error(`Agent not found: ${args.agentId}`), { code: 'NOT_FOUND' }));
      return textResult({ agent });
    },
  );

  register(
    'health_check',
    'Check shared memory hub health',
    'Check database availability, schema version, counts and latest event sequence. Safe for monitoring.',
    z.object({}),
    readAnnotations('Check shared memory hub health'),
    () => textResult(hub.health()),
  );
}
