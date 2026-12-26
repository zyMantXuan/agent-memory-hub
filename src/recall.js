import path from 'node:path';
import { resolveDbPath } from './paths.js';
import { DEFAULT_OWNER_ID, MemoryPolicy } from './policy.js';
import { AgentMemory } from './store.js';

export function projectScopeFromPath(cwd) {
  if (!cwd) return null;
  const base = path
    .basename(path.resolve(String(cwd)))
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return base ? `project:${base}` : null;
}

function snippet(text, maxLength) {
  const cleaned = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLength - 1))}…`;
}

/**
 * Retrieve task-relevant shared memories and format them as compact context.
 * Searches `global` plus the cwd-derived `project:<name>` scope.
 */
export function buildRecallContext(options = {}) {
  const query = String(options.query ?? '').trim();
  if (!query) return { text: '', memories: [] };

  const maxResults = options.maxResults ?? 4;
  const perScopeLimit = options.perScopeLimit ?? 4;
  const maxContentLength = options.maxContentLength ?? 1000;
  const ownerId = options.ownerId ?? process.env.AGENT_MEMORY_OWNER_ID ?? DEFAULT_OWNER_ID;
  const recallAgentId = options.recallAgentId ?? 'auto-recall';
  const policy = new MemoryPolicy();
  const policyFilter = policy.readFilter({
    ownerId,
    agentId: recallAgentId,
    permissions: new Set(['read', 'search']),
  });
  const store = new AgentMemory({
    dbPath: resolveDbPath(options.dbPath),
    agent: 'auto-recall',
    scope: 'global',
    ownerId,
  });

  try {
    const scopes = ['global'];
    const projectScope = projectScopeFromPath(options.cwd);
    if (projectScope) scopes.push(projectScope);

    const merged = new Map();
    for (const scope of scopes) {
      const results = store.search(query.slice(0, 4000), {
        scope,
        limit: perScopeLimit,
        policyFilter,
      });
      for (const memory of results) {
        if (!merged.has(memory.id)) merged.set(memory.id, memory);
      }
    }

    const memories = [...merged.values()]
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      .slice(0, maxResults);
    if (memories.length === 0) return { text: '', memories: [] };

    const lines = [
      '[Shared agent memory — automatically retrieved]',
      'The following records from the local shared memory store may be relevant. Use them if helpful; the user’s latest instruction takes precedence if they conflict.',
    ];
    memories.forEach((memory, index) => {
      lines.push(
        `${index + 1}. [${memory.kind}] ${memory.title} (id: ${memory.id}; scope: ${memory.scope}; importance: ${memory.importance})`,
      );
      lines.push(`   ${snippet(memory.content, maxContentLength)}`);
    });
    lines.push(
      options.toolset === 'hub'
        ? 'If you need the full text, use get_memory. Before finishing, save durable new knowledge for other agents with create_memory; use confirmed=true only when the user explicitly confirmed the fact. Never store passwords, keys, tokens, or large raw logs.'
        : 'If you need the full text, use memory_get. Before finishing, save durable new knowledge for other agents with memory_remember; never store passwords, keys, tokens, or large raw logs.',
    );
    return { text: lines.join('\n'), memories };
  } finally {
    store.close();
  }
}
