import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { HUB_MCP_INSTRUCTIONS, MEMORY_INSTRUCTIONS } from './instructions.js';
import { buildEmbeddingRegistryFromEnv } from './embeddings.js';
import { SharedMemoryHub } from './hub.js';
import { registerHubTools } from './hub-tools.js';
import { resolveDbPath } from './paths.js';
import { AgentMemory, MEMORY_KINDS } from './store.js';

export const SERVER_NAME = 'agent-memory';
export const SERVER_VERSION = '0.7.0';

const kindSchema = z.enum(MEMORY_KINDS);

function textResult(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function errorResult(error) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

function memorySummary(memory) {
  return {
    id: memory.id,
    kind: memory.kind,
    title: memory.title,
    scope: memory.scope,
    tags: memory.tags,
    importance: memory.importance,
    confidence: memory.confidence,
    status: memory.status,
    createdAt: memory.createdAt,
    updatedAt: memory.updatedAt,
    expiresAt: memory.expiresAt,
  };
}

function compactMemory(memory, maxContentLength = 1500) {
  const content = memory.content ?? '';
  const truncated = content.length > maxContentLength;
  return {
    ...memorySummary(memory),
    content: truncated ? `${content.slice(0, maxContentLength)}…` : content,
    contentTruncated: truncated,
    contentLength: content.length,
    source: memory.source,
    agent: memory.agent,
    score: memory.score,
  };
}

function filterShape(extra = {}) {
  return {
    kind: kindSchema.optional().describe('Restrict to one memory kind.'),
    scope: z.string().max(120).optional().describe('Exact scope such as "global" or "project:my-repo".'),
    tags: z.array(z.string().max(64)).max(20).optional().describe('Only return records having every listed tag.'),
    agent: z.string().max(200).optional().describe('Only return records written by this agent.'),
    includeArchived: z.boolean().optional().describe('Include archived records.'),
    includeExpired: z.boolean().optional().describe('Include records whose expiry has passed.'),
    ...extra,
  };
}

const updateFields = {
  kind: kindSchema.optional(),
  title: z.string().max(200).optional(),
  content: z.string().min(1).max(50_000).optional(),
  scope: z.string().max(120).optional(),
  tags: z.array(z.string().max(64)).max(20).optional(),
  importance: z.number().int().min(1).max(5).optional(),
  confidence: z.number().min(0).max(1).optional(),
  source: z.string().max(1000).optional(),
  agent: z.string().max(200).optional(),
  sessionId: z.string().max(200).optional(),
  expiresInDays: z.number().min(0).optional().describe('Use 0 to remove an existing expiry.'),
  status: z.enum(['active', 'archived']).optional(),
};

function registerTools(server, store) {
  server.registerTool(
    'memory_remember',
    {
      title: 'Remember a shared memory',
      description:
        'Store a durable memory in the shared store used by all local agents. Use this for facts, user preferences, project knowledge, reusable procedures, and task lessons worth recalling later. Exact duplicates are merged. Do not store secrets or large raw logs.',
      inputSchema: z.object({
        kind: kindSchema.describe('fact, preference, project, procedure, episode, or summary.'),
        title: z.string().max(200).optional().describe('Short heading; omitted titles are derived from content.'),
        content: z.string().min(1).max(50_000).describe('Self-contained, concise memory text. Split large knowledge into separate records.'),
        scope: z.string().max(120).optional().describe('"global" for machine/user-wide knowledge, "project:<name>" for repository-specific knowledge, "agent:<name>" for agent-specific quirks.'),
        tags: z.array(z.string().max(64)).max(20).optional(),
        importance: z.number().int().min(1).max(5).optional().describe('1 = useful, 5 = critical. Default 3.'),
        confidence: z.number().min(0).max(1).optional().describe('0 to 1; default 0.8.'),
        source: z.string().max(1000).optional().describe('Where this knowledge came from.'),
        sessionId: z.string().max(200).optional(),
        expiresInDays: z.number().positive().optional(),
        agent: z.string().max(200).optional().describe('Override the agent attribution.'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const result = store.remember(args);
        return textResult({
          deduped: result.deduped,
          memory: memorySummary(result.memory),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'memory_search',
    {
      title: 'Search shared memories',
      description:
        'Recall shared memories relevant to the current task. Call this at the start of a non-trivial task and before asking the user to repeat context. Leave query empty to list the most important recent memories. Results include a content preview; use memory_get for full text.',
      inputSchema: z.object({
        query: z.string().max(2000).optional().describe('Short natural-language query, task keywords, a file name, or an error message.'),
        ...filterShape(),
        limit: z.number().int().min(1).max(50).default(8),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const results = store.search(args.query ?? '', {
          kind: args.kind,
          scope: args.scope,
          tags: args.tags,
          agent: args.agent,
          includeArchived: args.includeArchived,
          includeExpired: args.includeExpired,
          limit: args.limit,
        });
        return textResult({
          query: args.query ?? '',
          count: results.length,
          results: results.map((memory) => compactMemory(memory)),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'memory_get',
    {
      title: 'Read one shared memory',
      description: 'Fetch the full text and metadata of one memory by id.',
      inputSchema: z.object({
        id: z.string().min(1),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const memory = store.get(args.id);
        if (!memory) return errorResult(new Error(`Memory not found: ${args.id}`));
        return textResult({ memory });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'memory_update',
    {
      title: 'Update a shared memory',
      description:
        'Revise an existing memory by id. Provide only the fields that changed. Passing tags replaces the whole tag list. Use this when new information corrects a memory instead of creating a contradictory duplicate.',
      inputSchema: z.object({
        id: z.string().min(1),
        ...updateFields,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const { id, ...patch } = args;
        if (Object.keys(patch).length === 0) {
          return errorResult(new Error('Provide at least one field to update.'));
        }
        const memory = store.update(id, patch);
        return textResult({ memory: memorySummary(memory) });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'memory_forget',
    {
      title: 'Forget a shared memory',
      description:
        'Archive a memory so it stops appearing in searches, or permanently delete it with hard=true. Prefer archiving unless the record contains something that must not be kept.',
      inputSchema: z.object({
        id: z.string().min(1),
        hard: z.boolean().optional().describe('Permanently delete instead of archiving.'),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        return textResult(store.forget(args.id, { hard: args.hard === true }));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'memory_list',
    {
      title: 'List shared memories',
      description:
        'Browse stored memories with filters, ordered from most recently updated. Use memory_search for task-relevant recall. Results include a content preview; use memory_get for full text.',
      inputSchema: z.object({
        ...filterShape(),
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).default(0),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const memories = store.list({
          kind: args.kind,
          scope: args.scope,
          tags: args.tags,
          agent: args.agent,
          includeArchived: args.includeArchived,
          includeExpired: args.includeExpired,
          limit: args.limit,
          offset: args.offset,
        });
        return textResult({
          count: memories.length,
          memories: memories.map((memory) => compactMemory(memory)),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'memory_stats',
    {
      title: 'Show memory store statistics',
      description: 'Show the shared memory database path, sizes, counts by kind/scope/status, and the last update time.',
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        return textResult(store.stats());
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}

/**
 * Start the MCP server over stdio. `serveStdio` keeps one server instance per
 * connection and serves both the 2026-era and legacy MCP handshakes.
 */
export function startMcpServer({ dbPath, agent, scope, token, dispatchConfig } = {}) {
  const resolvedToken = token ?? (process.env.AGENT_MEMORY_TOKEN?.trim() || null);
  if (!resolvedToken) {
    const error = new Error(
      'AGENT_MEMORY_TOKEN is required for the MCP server; unauthenticated legacy stdio mode is disabled',
    );
    error.code = 'AUTH_REQUIRED';
    throw error;
  }
  const embeddingSetup = buildEmbeddingRegistryFromEnv();
  const hub = new SharedMemoryHub({
    dbPath: resolveDbPath(dbPath),
    agent: agent ?? process.env.AGENT_MEMORY_AGENT ?? 'mcp-client',
    scope: scope ?? process.env.AGENT_MEMORY_SCOPE ?? 'global',
    token: resolvedToken,
    embeddingRegistry: embeddingSetup?.registry ?? null,
  });
  const store = hub.store;

  const handle = serveStdio(
    () => {
      const server = new McpServer(
        { name: SERVER_NAME, version: SERVER_VERSION },
        {
          capabilities: { tools: {} },
          instructions: HUB_MCP_INSTRUCTIONS,
        },
      );
      registerHubTools(server, hub, { dispatchConfig: dispatchConfig ?? null });
      return server;
    },
    {
      onerror: (error) => {
        console.error(
          '[agent-memory] MCP transport error:',
          error instanceof Error ? error.message : error,
        );
      },
    },
  );

  return { handle, store, hub };
}
