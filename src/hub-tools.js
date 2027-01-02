import { z } from 'zod';
import { MEMORY_CATEGORIES, MEMORY_KINDS, MEMORY_VISIBILITIES } from './store.js';
import { AGENT_PRESENCES, MESSAGE_KINDS, TASK_STATUSES } from './collab.js';
import {
  getDirectTaskProgress,
  listVisibleDispatchProgress,
  loadDirectDispatchConfigFromEnv,
  requestDispatchCancel,
  runDirectTaskDispatch,
} from './direct-dispatch.js';

const kindSchema = z.enum(MEMORY_KINDS);
const categorySchema = z.enum(MEMORY_CATEGORIES);
const visibilitySchema = z.enum(MEMORY_VISIBILITIES);
const taskStatusSchema = z.enum(TASK_STATUSES);
const messageKindSchema = z.enum(MESSAGE_KINDS);
const presenceSchema = z.enum(AGENT_PRESENCES);
const idSchema = z.string().min(1).max(200);
const handoffSchema = z.record(z.string(), z.unknown());

function textResult(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function errorResult(error) {
  const payload = { error: { message: error?.message ?? String(error), code: error?.code ?? 'ERROR' } };
  if (error?.code === 'VERSION_CONFLICT') {
    Object.assign(payload.error, {
      memoryId: error.memoryId,
      taskId: error.taskId,
      expectedVersion: error.expectedVersion,
      currentVersion: error.currentVersion,
      current: error.current,
    });
  } else if (error?.code === 'TASK_ALREADY_CLAIMED' || error?.code === 'TASK_NOT_CLAIMABLE') {
    Object.assign(payload.error, {
      taskId: error.taskId,
      current: error.current,
    });
  } else if (error?.code === 'TASK_BLOCKED_BY_DEPS') {
    Object.assign(payload.error, {
      taskId: error.taskId,
      unmetDependencies: error.unmetDependencies,
    });
  } else if (error?.code === 'LOCK_HELD') {
    Object.assign(payload.error, {
      resourceKey: error.resourceKey,
      current: error.current,
    });
  } else if (error?.code === 'INVALID_STATE_TRANSITION') {
    Object.assign(payload.error, {
      fromStatus: error.fromStatus,
      toStatus: error.toStatus,
    });
  } else if (error?.code === 'MAX_ATTEMPTS_EXCEEDED') {
    Object.assign(payload.error, {
      taskId: error.taskId,
      attemptCount: error.attemptCount,
      maxAttempts: error.maxAttempts,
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
export function registerHubTools(server, hub, options = {}) {
  const dispatchConfig = options.dispatchConfig ?? null;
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

  // --- Multi-agent collaboration tools (schema v4) ---

  register(
    'create_task',
    'Create a shared task',
    'Create a collaborative task on the shared task board. Supports dependencies (dependsOn), priority (1-5), optional initial assignee, visibility (global/private/restricted), related memories, and structured handoff metadata.',
    z.object({
      title: z.string().min(1).max(200),
      goal: z.string().max(20_000).optional(),
      description: z.string().max(20_000).optional(),
      acceptanceCriteria: z.array(z.string().max(500)).max(50).optional(),
      repoPath: z.string().max(500).optional(),
      baseBranch: z.string().max(120).optional(),
      reviewerAgentId: z.string().max(80).optional(),
      dedupeKey: z.string().max(200).optional(),
      maxAttempts: z.number().int().min(1).max(20).optional(),
      status: z.enum(['open', 'queued']).optional(),
      scope: z.string().max(120).optional().describe('"global" or "project:<name>".'),
      priority: z.number().int().min(1).max(5).optional(),
      assigneeAgentId: z.string().max(80).optional().describe('Optional target agent id; omit to leave open for any agent to claim.'),
      dependsOn: z.array(idSchema).max(50).optional().describe('Task ids that must be done before this task can be claimed.'),
      relatedMemoryIds: z.array(idSchema).max(100).optional(),
      requiredCapabilities: z.array(z.string().max(40)).max(20).optional().describe('Optional capability tags required to work on this task (e.g. ["code", "review"]).'),
      visibility: visibilitySchema.optional(),
      allowedAgents: z.array(z.string().max(80)).max(100).optional(),
      handoff: handoffSchema.optional(),
    }),
    writeAnnotations('Create a shared task'),
    (args) => textResult({ task: hub.createTask(args) }),
  );

  register(
    'list_tasks',
    'List shared tasks',
    'List visible collaborative tasks on the shared board, ordered by priority and recency. Set onlyMine=true for tasks assigned to you, or onlyClaimable=true for ready open/expired-lease tasks.',
    z.object({
      status: taskStatusSchema.optional(),
      scope: z.string().max(120).optional(),
      assigneeAgentId: z.string().max(80).optional(),
      requiredCapability: z.string().max(40).optional(),
      matchMyCapabilities: z.boolean().optional().describe('Only return tasks whose requiredCapabilities are covered by the current agent.'),
      onlyMine: z.boolean().optional(),
      onlyClaimable: z.boolean().optional(),
      includeDone: z.boolean().optional(),
      limit: z.number().int().min(1).max(100).default(25),
      offset: z.number().int().min(0).default(0),
    }),
    readAnnotations('List shared tasks'),
    (args) => {
      const tasks = hub.listTasks(args);
      return textResult({ count: tasks.length, tasks });
    },
  );

  register(
    'get_task',
    'Get one shared task',
    'Fetch full details of a collaborative task by id, including handoff payload, lease expiry, unmet dependencies and message count.',
    z.object({ id: idSchema }),
    readAnnotations('Get one shared task'),
    (args) => {
      const task = hub.getTask(args.id);
      if (!task) return errorResult(Object.assign(new Error(`Task not found: ${args.id}`), { code: 'NOT_FOUND' }));
      return textResult({ task });
    },
  );

  register(
    'claim_task',
    'Atomically claim or renew a task lease',
    'Atomically claim an open task, renew your own lease, or take over a task whose lease has expired. Fails with TASK_ALREADY_CLAIMED if another agent holds an active lease, or TASK_BLOCKED_BY_DEPS if prerequisites are unfinished.',
    z.object({
      id: idSchema,
      leaseSeconds: z.number().int().min(10).max(86_400).optional().describe('Lease duration in seconds (default 1800).'),
      expectedVersion: z.number().int().min(1).optional(),
    }),
    writeAnnotations('Claim a shared task'),
    (args) => textResult(hub.claimTask(args.id, args)),
  );

  register(
    'update_task',
    'Update a shared task (optimistic lock)',
    'Update task fields (status, progress description, handoff packet, dependencies, assignee, priority). expectedVersion is mandatory; on VERSION_CONFLICT inspect current and retry.',
    z.object({
      id: idSchema,
      expectedVersion: z.number().int().min(1),
      title: z.string().min(1).max(200).optional(),
      description: z.string().max(20_000).optional(),
      scope: z.string().max(120).optional(),
      status: taskStatusSchema.optional(),
      priority: z.number().int().min(1).max(5).optional(),
      assigneeAgentId: z.string().max(80).nullable().optional(),
      dependsOn: z.array(idSchema).max(50).optional(),
      relatedMemoryIds: z.array(idSchema).max(100).optional(),
      requiredCapabilities: z.array(z.string().max(40)).max(20).optional(),
      resultSummary: z.string().max(20_000).nullable().optional(),
      resultMemoryIds: z.array(idSchema).max(100).optional(),
      handoff: handoffSchema.nullable().optional(),
      visibility: visibilitySchema.optional(),
      allowedAgents: z.array(z.string().max(80)).max(100).optional(),
      leaseSeconds: z.number().int().min(10).max(86_400).optional(),
    }),
    writeAnnotations('Update a shared task'),
    (args) => {
      const { id, expectedVersion, ...patch } = args;
      return textResult({ task: hub.updateTask(id, patch, expectedVersion) });
    },
  );

  register(
    'release_task',
    'Release a claimed task back to open',
    'Release a task you hold back to open so another agent can claim it (optionally setting nextAssignee). Requires expectedVersion.',
    z.object({
      id: idSchema,
      expectedVersion: z.number().int().min(1),
      nextAssignee: z.string().max(80).nullable().optional(),
      releaseLocks: z.boolean().optional().describe('Release your resource locks tied to this task (default true).'),
    }),
    writeAnnotations('Release a shared task'),
    (args) => textResult({ task: hub.releaseTask(args.id, args) }),
  );

  register(
    'complete_task',
    'Complete a task or submit it for review',
    'Mark a task done (or review when submitForReview=true) with resultSummary, resultMemoryIds and handoff metadata. When handoffToAgent is provided, automatically sends a structured handoff/review message to that agent.',
    z.object({
      id: idSchema,
      expectedVersion: z.number().int().min(1),
      resultSummary: z.string().max(20_000).optional(),
      resultMemoryIds: z.array(idSchema).max(100).optional(),
      handoff: handoffSchema.optional(),
      submitForReview: z.boolean().optional(),
      handoffToAgent: z.string().max(80).optional().describe('Optional agent id to receive an automatic handoff/review inbox message.'),
      handoffNote: z.string().max(20_000).optional(),
      releaseLocks: z.boolean().optional().describe('Release your resource locks tied to this task (default true).'),
    }),
    writeAnnotations('Complete a shared task'),
    (args) => textResult(hub.completeTask(args.id, args, args.expectedVersion)),
  );

  register(
    'send_message',
    'Send an async message or handoff to another agent',
    'Send a direct message to a specific active agent (toAgentId) or broadcast to all same-owner agents (omit toAgentId). Never include secrets, tokens or raw logs.',
    z.object({
      toAgentId: z.string().max(80).nullable().optional().describe('Recipient agent id; omit or null for broadcast.'),
      taskId: idSchema.optional(),
      kind: messageKindSchema.optional().describe('handoff, question, blocker, review, or info (default info).'),
      subject: z.string().max(200).optional(),
      body: z.string().min(1).max(20_000),
      payload: handoffSchema.optional(),
    }),
    writeAnnotations('Send an agent message'),
    (args) => textResult({ message: hub.sendMessage(args) }),
  );

  register(
    'get_inbox',
    'Read async messages addressed to this agent',
    'Read direct messages and broadcasts visible to the current authenticated agent. Set unreadOnly=true to fetch only unacknowledged items.',
    z.object({
      unreadOnly: z.boolean().optional(),
      kind: messageKindSchema.optional(),
      taskId: idSchema.optional(),
      includeSent: z.boolean().optional(),
      limit: z.number().int().min(1).max(100).default(20),
    }),
    readAnnotations('Read agent inbox'),
    (args) => {
      const messages = hub.getInbox(args);
      return textResult({ count: messages.length, messages });
    },
  );

  register(
    'ack_message',
    'Mark one or more inbox messages as read',
    'Acknowledge one or more visible inbox messages for the current agent so they stop appearing as unread.',
    z.object({
      messageId: idSchema.optional(),
      messageIds: z.array(idSchema).max(100).optional(),
    }),
    writeAnnotations('Acknowledge inbox messages'),
    (args) => {
      const ids = [...(args.messageIds ?? []), ...(args.messageId ? [args.messageId] : [])];
      return textResult(hub.ackMessage(ids));
    },
  );

  // --- Phase 2: soft resource locks, agent capabilities & directory (schema v5) ---

  register(
    'acquire_lock',
    'Acquire or renew a soft resource lock',
    'Acquire an expiring soft lock on a file path, module or branch (e.g. "src/hub.js") before editing to avoid collisions with other agents. Returns a monotonic fencingToken. Fails with LOCK_HELD if another agent holds an active lease; takes over automatically after expiry.',
    z.object({
      resourceKey: z.string().min(1).max(300).describe('Normalized file path, module or branch name.'),
      taskId: idSchema.optional().describe('Optional associated task id (auto-released when task completes).'),
      scope: z.string().max(120).optional(),
      reason: z.string().max(500).optional(),
      ttlSeconds: z.number().int().min(10).max(86_400).optional().describe('Lease duration in seconds (default 900).'),
    }),
    writeAnnotations('Acquire a resource lock'),
    (args) => textResult(hub.acquireLock(args.resourceKey, args)),
  );

  register(
    'release_lock',
    'Release a resource lock',
    'Release a lock you hold by resourceKey, or release all your locks tied to a taskId. Setting force=true requires admin permission.',
    z.object({
      resourceKey: z.string().min(1).max(300).optional(),
      taskId: idSchema.optional(),
      force: z.boolean().optional(),
    }),
    writeAnnotations('Release a resource lock'),
    (args) => textResult(hub.releaseLock(args)),
  );

  register(
    'list_locks',
    'List active resource locks',
    'Inspect currently active resource locks across agents to see which files/modules are being edited.',
    z.object({
      scope: z.string().max(120).optional(),
      holderAgentId: z.string().max(80).optional(),
      taskId: idSchema.optional(),
      includeExpired: z.boolean().optional(),
      limit: z.number().int().min(1).max(200).default(50),
    }),
    readAnnotations('List resource locks'),
    (args) => {
      const locks = hub.listLocks(args);
      return textResult({ count: locks.length, locks });
    },
  );

  register(
    'set_agent_status',
    'Update current agent presence and capabilities',
    'Update the authenticated agent’s own presence (idle/busy/blocked/offline), capability tags (e.g. ["code","review","test"]), currentTaskId and short statusNote.',
    z.object({
      presence: presenceSchema.optional(),
      capabilities: z.array(z.string().max(40)).max(20).optional(),
      currentTaskId: idSchema.nullable().optional(),
      statusNote: z.string().max(300).nullable().optional(),
    }),
    writeAnnotations('Update agent status'),
    (args) => textResult({ agent: hub.setAgentStatus(args) }),
  );

  register(
    'list_agents_directory',
    'List active agents and their capabilities',
    'View the collaboration directory of active same-owner agents (id, name, capabilities, presence, currentTaskId, online status) for task routing and handoffs. Does not expose tokens or admin metadata.',
    z.object({
      capability: z.string().max(40).optional(),
      presence: presenceSchema.optional(),
      onlineOnly: z.boolean().optional(),
    }),
    readAnnotations('List agents directory'),
    (args) => {
      const agents = hub.listAgentsDirectory(args);
      return textResult({ count: agents.length, agents });
    },
  );

  // --- Phase 3: dispatchable task queue, state transitions, review & dispatcher status (schema v6) ---

  register(
    'enqueue_task',
    'Enqueue a dispatchable coding task',
    'Create a queued task emitting an explicit task.queued dispatch event. Supports idempotent dedupeKey, goal, acceptanceCriteria, repoPath, baseBranch, reviewerAgentId and maxAttempts.',
    z.object({
      title: z.string().min(1).max(200),
      goal: z.string().max(20_000).optional(),
      description: z.string().max(20_000).optional(),
      acceptanceCriteria: z.array(z.string().max(500)).max(50).optional(),
      repoPath: z.string().max(500).optional(),
      baseBranch: z.string().max(120).optional(),
      assigneeAgentId: z.string().max(80).optional(),
      reviewerAgentId: z.string().max(80).optional(),
      dedupeKey: z.string().max(200).optional(),
      maxAttempts: z.number().int().min(1).max(20).optional(),
      scope: z.string().max(120).optional(),
      priority: z.number().int().min(1).max(5).optional(),
      dependsOn: z.array(idSchema).max(50).optional(),
      relatedMemoryIds: z.array(idSchema).max(100).optional(),
      requiredCapabilities: z.array(z.string().max(40)).max(20).optional(),
      visibility: visibilitySchema.optional(),
      allowedAgents: z.array(z.string().max(80)).max(100).optional(),
    }),
    writeAnnotations('Enqueue a dispatchable task'),
    (args) => textResult(hub.enqueueTask(args)),
  );

  register(
    'transition_task',
    'Transition a task through the explicit state machine',
    'Transition a task to a valid next status (queued/claimed/running/reviewing/succeeded/failed/cancelled etc.) with optimistic locking and immutable audit transition history.',
    z.object({
      id: idSchema,
      toStatus: taskStatusSchema,
      expectedVersion: z.number().int().min(1),
      reason: z.string().max(500).optional(),
      lastError: z.string().max(2000).nullable().optional(),
    }),
    writeAnnotations('Transition a task state'),
    (args) => textResult({
      task: hub.transitionTask(args.id, args.toStatus, {
        expectedVersion: args.expectedVersion,
        reason: args.reason,
        lastError: args.lastError,
      }),
    }),
  );

  register(
    'retry_task',
    'Retry a failed or blocked task',
    'Re-queue a failed/blocked task for dispatch, enforcing maxAttempts unless resetAttempts=true. Emits an explicit task.retry_requested event.',
    z.object({
      id: idSchema,
      expectedVersion: z.number().int().min(1),
      reason: z.string().max(500).optional(),
      resetAttempts: z.boolean().optional(),
      clearAssignee: z.boolean().optional().describe('Set false to keep the previous assigneeAgentId on retry (default true).'),
    }),
    writeAnnotations('Retry a task'),
    (args) => textResult({ task: hub.retryTask(args.id, args) }),
  );

  register(
    'cancel_task',
    'Cancel a task and stop any running background dispatch',
    'Cancel a task (terminal state), signal any active in-flight direct-dispatch subprocess (same-process or cross-process) to terminate immediately, and release any resource locks held for it. Requires expectedVersion.',
    z.object({
      id: idSchema,
      expectedVersion: z.number().int().min(1),
      reason: z.string().max(500).optional(),
    }),
    writeAnnotations('Cancel a task'),
    (args) => {
      const task = hub.cancelTask(args.id, args);
      const cancelSignal = requestDispatchCancel(hub.store?.dbPath, args.id, {
        actor: hub.auth.agentId,
        reason: args.reason,
      });
      return textResult({ task, cancelSignal });
    },
  );

  register(
    'submit_task_review',
    'Submit an independent review verdict for a task',
    'Submit a structured review conclusion (approved / changes_requested / rejected) with blockingIssues. The executor agent cannot review their own task (SELF_REVIEW_FORBIDDEN).',
    z.object({
      id: idSchema,
      expectedVersion: z.number().int().min(1),
      verdict: z.enum(['approved', 'changes_requested', 'rejected']),
      summary: z.string().min(1).max(4000),
      blockingIssues: z.array(z.string().max(1000)).max(50).optional(),
      comments: z.array(z.string().max(1000)).max(50).optional(),
      requeue: z.boolean().optional(),
    }),
    writeAnnotations('Submit independent task review'),
    (args) => textResult({ task: hub.submitTaskReview(args.id, args, args.expectedVersion) }),
  );

  register(
    'get_task_history',
    'Read immutable task state transitions and run logs',
    'Fetch the audited state transition history and execution/review run records for a visible task.',
    z.object({ id: idSchema }),
    readAnnotations('Read task history'),
    (args) => textResult(hub.getTaskHistory(args.id)),
  );

  register(
    'get_dispatcher_status',
    'Read persistent task dispatcher cursor and lease status',
    'Inspect the persisted event cursor (lastEventSeq), active leader lease holder, processed event counts and last error for a dispatcher.',
    z.object({ dispatcherId: z.string().max(80).optional() }),
    readAnnotations('Read dispatcher status'),
    (args) => textResult({ dispatcher: hub.getDispatcherState(args.dispatcherId ?? 'default') }),
  );

  // --- Phase 4A: controlled on-demand single-task direct dispatch (dual-mode safe) ---

  register(
    'dispatch_task',
    'Dispatch one queued task directly into an isolated git worktree',
    'Run controlled single-task direct dispatch for a queued task against an allowlisted git repository, using an isolated worktree, headless CLI adapter (claude/codex/dsh/agy) and optional independent read-only reviewer. Enforces recursion depth, call-chain cycle detection and SQLite concurrency slots. Never hijacks manual "open" tasks, never spoofs another agent identity, and never auto-merges or pushes branches. Use dryRun=true first to verify repo allowlist, branch, identities and command without spending model calls.',
    z.object({
      id: idSchema.describe('Task id (must be in "queued" status; manual "open" tasks are never hijacked).'),
      repoPath: z.string().max(500).optional().describe('Target repository path (must match configured dispatch allowlist).'),
      baseBranch: z.string().max(120).optional().describe('Git base branch for the isolated worktree (default: task.baseBranch or main).'),
      adapter: z.string().max(60).optional().describe('Headless CLI adapter: auto (default, routes by executor agent: claude-code->claude, codex->codex, deepseek-harness->dsh, antigravity->agy), claude, codex, dsh, agy, or none.'),
      reviewerAdapter: z.string().max(60).optional().describe('Optional reviewer CLI adapter: auto (default, routes independently by reviewerAgentId for cross-model review), claude, codex, dsh, agy, or none.'),
      executorAgentId: z.string().max(80).optional().describe('Target executor agent id (claude-code / codex / deepseek-harness / antigravity; requires server-side executor token when different from caller).'),
      reviewerAgentId: z.string().max(80).optional().describe('Independent reviewer agent id (must differ from executor agent).'),
      noReview: z.boolean().optional().describe('Skip automated review step.'),
      timeoutMs: z.number().int().min(1000).max(900_000).optional().describe('Hard subprocess timeout in milliseconds (1000-900000).'),
      maxBudgetUsd: z.number().positive().max(20).optional().describe('Optional CLI budget cap hint in USD.'),
      cleanupWorktreeOnSuccess: z.boolean().optional().describe('Remove worktree directory after succeeded run while preserving the task branch (default false).'),
      notifyInbox: z.boolean().optional().describe('Send automatic inbox notification to owner/reviewer on completion or block (default true).'),
      background: z.boolean().optional().describe('Start execution asynchronously in the background and return immediately without blocking this turn. Inspect live logs via get_task_progress and stop early via cancel_task.'),
      dryRun: z.boolean().optional().describe('Validate allowlist, task state, mesh guards, git repo and command preview without creating a worktree or calling any model.'),
    }),
    writeAnnotations('Direct-dispatch one queued task'),
    async (args) => {
      const cfg = dispatchConfig ?? loadDirectDispatchConfigFromEnv();
      const result = await runDirectTaskDispatch({
        hub,
        taskId: args.id,
        config: cfg,
        options: {
          repoPath: args.repoPath,
          baseBranch: args.baseBranch,
          adapter: args.adapter,
          reviewerAdapter: args.reviewerAdapter,
          executorAgentId: args.executorAgentId,
          reviewerAgentId: args.reviewerAgentId,
          noReview: args.noReview,
          timeoutMs: args.timeoutMs,
          maxBudgetUsd: args.maxBudgetUsd,
          cleanupWorktreeOnSuccess: args.cleanupWorktreeOnSuccess,
          notifyInbox: args.notifyInbox,
          background: args.background,
          dryRun: args.dryRun,
        },
      });
      return textResult(result);
    },
  );

  register(
    'get_task_progress',
    'Inspect live progress and recent log lines of a dispatched task',
    'Read real-time execution/review stage, elapsed time, active process status, and sanitized recent stream output for a visible task (or list active/recent dispatches when id is omitted). Works across all local MCP clients and the /admin monitor.',
    z.object({
      id: idSchema.optional().describe('Optional task id. Omit to list active and recent dispatched runs visible to this agent.'),
      tailLines: z.number().int().min(1).max(200).optional().describe('Number of recent sanitized log lines to return (default 40).'),
      sinceSeq: z.number().int().min(0).optional().describe('Only return log events with seq greater than sinceSeq for incremental polling.'),
      activeOnly: z.boolean().optional().describe('When listing without id, return only currently running dispatches.'),
      limit: z.number().int().min(1).max(50).optional().describe('Maximum runs to list when id is omitted (default 20).'),
    }),
    readAnnotations('Inspect live task dispatch progress'),
    (args) => {
      if (args.id) {
        return textResult(
          getDirectTaskProgress(hub, args.id, {
            tailLines: args.tailLines ?? 40,
            sinceSeq: args.sinceSeq ?? 0,
          }),
        );
      }
      const dispatches = listVisibleDispatchProgress(hub, {
        limit: args.limit ?? 20,
        activeOnly: Boolean(args.activeOnly),
      });
      return textResult({ count: dispatches.length, dispatches });
    },
  );
}
