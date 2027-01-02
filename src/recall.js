import path from 'node:path';
import { CollaborationStore, sanitizeSensitiveText } from './collab.js';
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
 * Retrieve task-relevant shared memories and (for Hub agents) pending unread
 * handoff messages and active tasks, formatting them as compact context.
 * Searches `global` plus the cwd-derived `project:<name>` scope.
 */
export function buildRecallContext(options = {}) {
  const query = String(options.query ?? '').trim();
  if (!query) return { text: '', memories: [], unreadMessages: [], activeTasks: [] };

  const maxResults = options.maxResults ?? 4;
  const perScopeLimit = options.perScopeLimit ?? 4;
  const maxContentLength = options.maxContentLength ?? 1000;
  const maxCollabMessages = options.maxCollabMessages ?? 3;
  const maxCollabTasks = options.maxCollabTasks ?? 4;
  const ownerId = options.ownerId ?? process.env.AGENT_MEMORY_OWNER_ID ?? DEFAULT_OWNER_ID;
  const recallAgentId = options.recallAgentId ?? 'auto-recall';
  const principal = {
    ownerId,
    agentId: recallAgentId,
    permissions: new Set(['read', 'search']),
  };
  const policy = new MemoryPolicy();
  const policyFilter = policy.readFilter(principal, 'm');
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

    let unreadMessages = [];
    let activeTasks = [];
    let recentCompletedTasks = [];
    let otherLocks = [];
    const includeCollab = options.toolset === 'hub' && recallAgentId !== 'auto-recall' && options.includeCollab !== false;
    if (includeCollab) {
      const collab = new CollaborationStore(store);
      unreadMessages = collab.getInbox(recallAgentId, {
        unreadOnly: true,
        limit: maxCollabMessages,
      });
      const taskFilter = policy.readFilter(principal, 't');
      const taskMap = new Map();
      const mine = collab.listTasks({
        assigneeAgentId: recallAgentId,
        includeDone: false,
        limit: maxCollabTasks,
        viewerAgentId: recallAgentId,
        policyFilter: taskFilter,
      });
      for (const task of mine) taskMap.set(task.id, task);
      if (projectScope && taskMap.size < maxCollabTasks) {
        const claimable = collab.listTasks({
          scope: projectScope,
          onlyClaimable: true,
          includeDone: false,
          limit: maxCollabTasks - taskMap.size,
          viewerAgentId: recallAgentId,
          policyFilter: taskFilter,
        });
        for (const task of claimable) {
          if (!taskMap.has(task.id)) taskMap.set(task.id, task);
        }
      }
      activeTasks = [...taskMap.values()].slice(0, maxCollabTasks);
      recentCompletedTasks = collab.listRecentDispatchedTasks({
        agentId: recallAgentId,
        policyFilter: taskFilter,
        limit: options.maxRecentCompleted ?? 3,
      });
      otherLocks = collab.listLocks({
        scope: projectScope ?? undefined,
        excludeHolder: recallAgentId,
        limit: 4,
      });
    }

    if (
      memories.length === 0 &&
      unreadMessages.length === 0 &&
      activeTasks.length === 0 &&
      recentCompletedTasks.length === 0 &&
      otherLocks.length === 0
    ) {
      return { text: '', memories: [], unreadMessages: [], activeTasks: [], recentCompletedTasks: [], otherLocks: [] };
    }

    const sections = [];

    if (memories.length > 0) {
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
      sections.push(lines.join('\n'));
    }

    if (unreadMessages.length > 0 || activeTasks.length > 0 || recentCompletedTasks.length > 0 || otherLocks.length > 0) {
      const lines = [
        `[Multi-agent collaboration — pending items for ${recallAgentId}]`,
      ];
      if (unreadMessages.length > 0) {
        lines.push(`Unread inbox messages (${unreadMessages.length}):`);
        unreadMessages.forEach((msg, index) => {
          const target = msg.broadcast ? 'broadcast' : `to ${msg.toAgentId}`;
          const subjectPart = msg.subject ? ` ${msg.subject}` : '';
          const taskPart = msg.taskId ? `; task: ${msg.taskId}` : '';
          lines.push(
            `${index + 1}. [${msg.kind}]${subjectPart} (id: ${msg.id}; from: ${msg.fromAgentId}; ${target}${taskPart})`,
          );
          lines.push(`   ${snippet(msg.body, 400)}`);
        });
      }
      if (activeTasks.length > 0) {
        lines.push(`Assigned / ready tasks (${activeTasks.length}):`);
        activeTasks.forEach((task, index) => {
          const assignee = task.assigneeAgentId ? `assignee: ${task.assigneeAgentId}` : 'unassigned';
          lines.push(
            `${index + 1}. [${task.status} · P${task.priority}] ${task.title} (id: ${task.id}; scope: ${task.scope}; ${assignee}; v${task.version})`,
          );
          const detail = task.description || (task.goal && task.goal !== task.title ? task.goal : '');
          if (detail) lines.push(`   ${snippet(detail, 300)}`);
          const metaParts = [];
          if (task.worktreeBranch) metaParts.push(`branch: ${task.worktreeBranch}`);
          if (task.worktreePath) metaParts.push(`worktree: ${task.worktreePath}`);
          if (task.attemptCount > 0) metaParts.push(`attempt: ${task.attemptCount}/${task.maxAttempts}`);
          if (metaParts.length > 0) lines.push(`   [dispatch] ${metaParts.join(' | ')}`);
          const rev = task.reviewResult && typeof task.reviewResult === 'object' ? task.reviewResult : null;
          const verdict = rev ? String(rev.verdict ?? '').trim().toLowerCase() : '';
          if (verdict && verdict !== 'approved') {
            const issues = Array.isArray(rev.blockingIssues) && rev.blockingIssues.length
              ? ` | blocking: ${rev.blockingIssues.join('; ')}`
              : '';
            lines.push(`   [review:${verdict}] ${snippet(sanitizeSensitiveText(`${rev.summary ?? ''}${issues}`, 300), 260)}`);
          } else if (task.lastError) {
            lines.push(`   [lastError] ${snippet(sanitizeSensitiveText(task.lastError, 300), 260)}`);
          }
        });
      }
      if (recentCompletedTasks.length > 0) {
        lines.push(`Recently completed dispatched tasks (last 24h, not auto-merged — ${recentCompletedTasks.length}):`);
        recentCompletedTasks.forEach((task, index) => {
          const branchPart = task.worktreeBranch ? `; branch: ${task.worktreeBranch}` : '';
          const reviewPart = task.reviewResult?.verdict ? `; review: ${task.reviewResult.verdict}` : '';
          lines.push(
            `${index + 1}. [${task.status}] ${task.title} (id: ${task.id}${branchPart}${reviewPart}; v${task.version})`,
          );
          if (task.resultSummary) {
            lines.push(`   ${snippet(sanitizeSensitiveText(task.resultSummary, 300), 260)}`);
          }
        });
      }
      if (otherLocks.length > 0) {
        lines.push(`Active resource locks held by other agents (${otherLocks.length} — avoid editing until released):`);
        otherLocks.forEach((lock, index) => {
          const reasonPart = lock.reason ? ` — ${snippet(lock.reason, 120)}` : '';
          lines.push(
            `${index + 1}. ${lock.resourceKey} (holder: ${lock.holderAgentId}; fencing #${lock.fencingToken}; expires: ${lock.expiresAt})${reasonPart}`,
          );
        });
      }
      lines.push(
        'Use get_inbox / ack_message to handle messages, claim_task / update_task / complete_task for tasks, get_task_history to inspect dispatched runs, and acquire_lock / release_lock before editing shared files.',
      );
      sections.push(lines.join('\n'));
    }

    return { text: sections.join('\n\n'), memories, unreadMessages, activeTasks, recentCompletedTasks, otherLocks };
  } finally {
    store.close();
  }
}
