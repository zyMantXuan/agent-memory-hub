import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { buildEmbeddingRegistryFromEnv } from './embeddings.js';
import {
  getDirectTaskProgress,
  listVisibleDispatchProgress,
  loadDirectDispatchConfigFromEnv,
  requestDispatchCancel,
  runDirectTaskDispatch,
} from './direct-dispatch.js';
import { SharedMemoryHub } from './hub.js';
import { resolveDbPath } from './paths.js';
import { readTaskProgress } from './run-progress.js';

const ADMIN_HTML = fs.readFileSync(fileURLToPath(new URL('./admin.html', import.meta.url)), 'utf8');
const MAX_BODY_BYTES = 1024 * 1024;
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = Number(process.env.AGENT_MEMORY_RATE_LIMIT ?? 120);
const READ_ACTIONS = new Set(['search', 'get', 'list', 'history', 'related', 'stats']);
const WRITE_ACTIONS = new Set([
  'create', 'update', 'append', 'archive', 'delete', 'restore',
  'task.create', 'task.claim', 'task.update', 'task.release', 'task.complete', 'task.submit_review',
  'task.retry', 'task.cancel', 'task.review',
  'message.send', 'message.ack', 'lock.acquire', 'lock.release', 'agent.status',
]);

function nowIso() {
  return new Date().toISOString();
}

function baseHeaders(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  baseHeaders(res);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function sendError(res, error) {
  const code = error?.code ?? 'ERROR';
  const status =
    code === 'AUTH_FAILED' ? 401 :
    code === 'FORBIDDEN' ? 403 :
    code === 'SELF_REVIEW_FORBIDDEN' ? 403 :
    code === 'SELF_DISPATCH_FORBIDDEN' ? 403 :
    code === 'REPO_NOT_ALLOWED' ? 403 :
    code === 'EXECUTOR_AUTH_NOT_CONFIGURED' ? 400 :
    code === 'NOT_FOUND' ? 404 :
    code === 'VERSION_CONFLICT' ? 409 :
    code === 'TASK_ALREADY_CLAIMED' ? 409 :
    code === 'TASK_BLOCKED_BY_DEPS' ? 409 :
    code === 'TASK_NOT_CLAIMABLE' ? 409 :
    code === 'LOCK_HELD' ? 409 :
    code === 'INVALID_STATE_TRANSITION' ? 409 :
    code === 'MAX_ATTEMPTS_EXCEEDED' ? 409 :
    code === 'DISPATCHER_LEASE_HELD' ? 409 :
    code === 'DISPATCH_DEPTH_EXCEEDED' ? 409 :
    code === 'DISPATCH_CYCLE_DETECTED' ? 409 :
    code === 'DISPATCH_CONCURRENCY_LIMIT' ? 429 :
    code === 'VERSION_REQUIRED' ? 400 :
    code === 'RATE_LIMITED' ? 429 :
    code === 'AUTH_REQUIRED' ? 401 :
    code === 'BAD_REQUEST' ? 400 : 500;
  const payload = { error: { code, message: error?.message ?? String(error) } };
  if (code === 'VERSION_CONFLICT') {
    Object.assign(payload.error, {
      memoryId: error.memoryId,
      taskId: error.taskId,
      expectedVersion: error.expectedVersion,
      currentVersion: error.currentVersion,
      current: error.current,
    });
  } else if (code === 'TASK_ALREADY_CLAIMED' || code === 'TASK_NOT_CLAIMABLE') {
    Object.assign(payload.error, {
      taskId: error.taskId,
      current: error.current,
    });
  } else if (code === 'TASK_BLOCKED_BY_DEPS') {
    Object.assign(payload.error, {
      taskId: error.taskId,
      unmetDependencies: error.unmetDependencies,
    });
  } else if (code === 'LOCK_HELD') {
    Object.assign(payload.error, {
      resourceKey: error.resourceKey,
      current: error.current,
    });
  }
  sendJson(res, status, payload);
}

function badRequest(message) {
  const error = new Error(message);
  error.code = 'BAD_REQUEST';
  return error;
}

async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw badRequest('Request body is too large (max 1 MiB)');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('body must be a JSON object');
    return value;
  } catch {
    throw badRequest('Request body must be a valid JSON object');
  }
}

function parseBool(value) {
  if (value === null || value === undefined || value === '') return undefined;
  return ['1', 'true', 'yes'].includes(String(value).toLowerCase());
}

function parseInteger(value) {
  if (value === null || value === undefined || value === '') return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : undefined;
}

function queryFilters(query) {
  const filters = {};
  for (const key of ['query', 'kind', 'category', 'scope', 'agent', 'action', 'actor', 'outcome']) {
    const value = query.get(key);
    if (value !== null && value !== '') filters[key] = value;
  }
  const tags = query.get('tags');
  if (tags) filters.tags = tags.split(',').map((tag) => tag.trim()).filter(Boolean);
  const limit = parseInteger(query.get('limit'));
  if (limit !== undefined) filters.limit = limit;
  const offset = parseInteger(query.get('offset'));
  if (offset !== undefined) filters.offset = offset;
  const since = parseInteger(query.get('since'));
  if (since !== undefined) filters.since = since;
  for (const key of ['includeArchived', 'includeExpired']) {
    const value = parseBool(query.get(key));
    if (value !== undefined) filters[key] = value;
  }
  return filters;
}

function dashboard(hub) {
  hub.requirePermission('admin');
  const stats = hub.store.stats();
  const agents = hub.listAgents();
  const audit = hub.store.auditLog({ limit: 200 });
  const recentEvents = hub.store.eventsSince(Math.max(0, stats.latestEventSeq - 30), { limit: 50 });
  const codex = agents.find((agent) => agent.id === 'codex') ?? null;
  const collab = hub.collabSummary();
  return {
    generatedAt: nowIso(),
    service: {
      name: 'agent-memory-hub',
      schemaVersion: stats.schemaVersion,
      dbSizeBytes: stats.dbSizeBytes,
      lastUpdatedAt: stats.lastUpdatedAt,
      latestEventSeq: stats.latestEventSeq,
    },
    stats,
    agents,
    codex,
    collab,
    dispatches: listVisibleDispatchProgress(hub, { limit: 20 }),
    openaiClient: {
      localClient: 'codex',
      connected: Boolean(codex?.online),
      note: 'This Hub is for local Codex; ChatGPT web connectors are not configured in this deployment.',
    },
    recentReads: audit.filter((entry) => READ_ACTIONS.has(entry.action)).slice(0, 25),
    recentWrites: audit.filter((entry) => WRITE_ACTIONS.has(entry.action)).slice(0, 25),
    recentErrors: audit.filter((entry) => entry.outcome !== 'ok').slice(0, 25),
    recentAudit: audit.slice(0, 60),
    sync: {
      latestEventSeq: stats.latestEventSeq,
      events: recentEvents,
      mode: 'local SQLite WAL + events cursor (since)',
    },
  };
}

export function createHubHttpServer({ dbPath, host = '127.0.0.1', port = 3847, rateLimitMax = RATE_LIMIT_MAX, embeddingRegistry, dispatchConfig } = {}) {
  const resolvedDbPath = resolveDbPath(dbPath);
  const resolvedEmbeddingRegistry = embeddingRegistry !== undefined
    ? embeddingRegistry
    : (buildEmbeddingRegistryFromEnv()?.registry ?? null);
  const resolvedDispatchConfig = dispatchConfig !== undefined
    ? dispatchConfig
    : null;
  const buckets = new Map();

  function allow(tokenId) {
    const now = Date.now();
    const bucket = buckets.get(tokenId);
    if (!bucket || now - bucket.startedAt >= RATE_WINDOW_MS) {
      buckets.set(tokenId, { startedAt: now, count: 1 });
      return true;
    }
    if (bucket.count >= rateLimitMax) return false;
    bucket.count += 1;
    return true;
  }

  async function withAuth(req, res, handler) {
    const header = req.headers.authorization ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) {
      sendError(res, Object.assign(new Error('Bearer token required'), { code: 'AUTH_REQUIRED' }));
      return;
    }
    let hub;
    try {
      const rawToken = match[1].trim();
      hub = new SharedMemoryHub({
        dbPath: resolvedDbPath,
        token: rawToken,
        embeddingRegistry: resolvedEmbeddingRegistry,
      });
      if (!allow(hub.auth.tokenId)) {
        sendError(res, Object.assign(new Error('Rate limit exceeded; retry later'), { code: 'RATE_LIMITED' }));
        return;
      }
      const payload = await handler(hub, rawToken);
      sendJson(res, 200, payload);
    } catch (error) {
      sendError(res, error);
    } finally {
      hub?.close();
    }
  }

  async function handleDispatchStream(req, res, taskId, sinceSeq = 0) {
    const header = req.headers.authorization ?? '';
    const authMatch = /^Bearer\s+(.+)$/i.exec(header);
    if (!authMatch) {
      sendError(res, Object.assign(new Error('Bearer token required'), { code: 'AUTH_REQUIRED' }));
      return;
    }
    const rawToken = authMatch[1].trim();
    let initialSnapshot;
    let hub;
    try {
      hub = new SharedMemoryHub({
        dbPath: resolvedDbPath,
        token: rawToken,
        embeddingRegistry: resolvedEmbeddingRegistry,
      });
      if (!allow(hub.auth.tokenId)) {
        sendError(res, Object.assign(new Error('Rate limit exceeded; retry later'), { code: 'RATE_LIMITED' }));
        return;
      }
      initialSnapshot = getDirectTaskProgress(hub, taskId, { tailLines: 120, sinceSeq });
    } catch (error) {
      sendError(res, error);
      return;
    } finally {
      hub?.close();
    }

    baseHeaders(res);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-store',
      Connection: 'keep-alive',
    });

    const writeSse = (eventName, data) => {
      if (res.writableEnded) return;
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    let lastSeq = initialSnapshot.lastSeq ?? 0;
    let lastUpdatedAt = initialSnapshot.progress?.updatedAt ?? null;
    let lastTaskStatus = initialSnapshot.task?.status ?? null;
    let closed = false;

    writeSse('snapshot', initialSnapshot);
    if (initialSnapshot.progress && !initialSnapshot.progress.active) {
      writeSse('done', { taskId, outcome: initialSnapshot.progress.outcome, stage: initialSnapshot.progress.stage });
      res.end();
      return;
    }

    let ticks = 0;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(pollTimer);
      clearTimeout(maxLifetimeTimer);
      if (!res.writableEnded) res.end();
    };

    req.on('close', cleanup);
    const maxLifetimeTimer = setTimeout(cleanup, 30 * 60 * 1000);
    maxLifetimeTimer.unref?.();

    const pollTimer = setInterval(() => {
      if (closed || res.writableEnded) {
        cleanup();
        return;
      }
      ticks += 1;
      // Re-verify token and read updated task state every ~2s (5 ticks * 400ms) or when events change.
      const prog = readTaskProgress(resolvedDbPath, taskId, { tailLines: 120, sinceSeq: lastSeq });
      const hasNewEvents = prog.events.length > 0;
      const stateChanged = (prog.state?.updatedAt ?? null) !== lastUpdatedAt;

      if (hasNewEvents || stateChanged || ticks % 5 === 0) {
        let taskSummary = null;
        let checkHub;
        try {
          checkHub = new SharedMemoryHub({
            dbPath: resolvedDbPath,
            token: rawToken,
            embeddingRegistry: resolvedEmbeddingRegistry,
          });
          const task = checkHub.getTask(taskId);
          if (!task) {
            writeSse('error', { code: 'NOT_FOUND', message: 'Task no longer accessible' });
            cleanup();
            return;
          }
          taskSummary = {
            id: task.id,
            status: task.status,
            version: task.version,
            attemptCount: task.attemptCount,
            maxAttempts: task.maxAttempts,
            worktreeBranch: task.worktreeBranch,
            lastError: task.lastError,
            resultSummary: task.resultSummary,
          };
        } catch (err) {
          writeSse('error', { code: err?.code ?? 'AUTH_FAILED', message: err?.message ?? 'Auth check failed' });
          cleanup();
          return;
        } finally {
          checkHub?.close();
        }

        if (hasNewEvents || stateChanged || (taskSummary && taskSummary.status !== lastTaskStatus)) {
          lastSeq = Math.max(lastSeq, prog.lastSeq ?? lastSeq);
          lastUpdatedAt = prog.state?.updatedAt ?? lastUpdatedAt;
          if (taskSummary) lastTaskStatus = taskSummary.status;
          writeSse('update', {
            task: taskSummary,
            active: Boolean(prog.state?.active),
            progress: prog.state,
            events: prog.events,
            lastSeq,
            elapsedMs: prog.elapsedMs,
          });
        } else if (ticks % 35 === 0) {
          res.write(': keepalive\n\n');
        }

        if (prog.state && !prog.state.active) {
          writeSse('done', { taskId, outcome: prog.state.outcome, stage: prog.state.stage });
          cleanup();
        }
      }
    }, 400);
    pollTimer.unref?.();
  }

  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method ?? 'GET';
      const url = new URL(req.url ?? '/', `http://${host}:${port}`);
      const pathname = url.pathname;
      const query = url.searchParams;

      if (method === 'GET' && (pathname === '/' || pathname === '/admin' || pathname === '/admin/')) {
        baseHeaders(res);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(ADMIN_HTML);
        return;
      }
      if (method === 'GET' && pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      if (method === 'GET' && pathname === '/api/health') {
        const hub = new SharedMemoryHub({ dbPath: resolvedDbPath, agent: 'health-probe' });
        try {
          const health = hub.health();
          delete health.dbPath;
          sendJson(res, 200, health);
        } finally {
          hub.close();
        }
        return;
      }
      if (pathname === '/api/dashboard' && method === 'GET') {
        await withAuth(req, res, (hub) => dashboard(hub));
        return;
      }
      if (pathname === '/api/agent' && method === 'GET') {
        await withAuth(req, res, (hub) => ({ agent: hub.getAgentInfo() }));
        return;
      }
      if (pathname === '/api/agent/status' && method === 'PATCH') {
        const body = await readJson(req);
        await withAuth(req, res, (hub) => ({ agent: hub.setAgentStatus(body) }));
        return;
      }
      if (pathname === '/api/directory' && method === 'GET') {
        await withAuth(req, res, (hub) => ({
          agents: hub.listAgentsDirectory({
            capability: query.get('capability') ?? undefined,
            presence: query.get('presence') ?? undefined,
            onlineOnly: parseBool(query.get('onlineOnly')),
          }),
        }));
        return;
      }
      if (pathname === '/api/agents' && method === 'GET') {
        await withAuth(req, res, (hub) => ({ agents: hub.listAgents() }));
        return;
      }
      if (pathname === '/api/agents' && method === 'POST') {
        const body = await readJson(req);
        await withAuth(req, res, (hub) => ({ agent: hub.createAgent(body) }));
        return;
      }
      let match = /^\/api\/agents\/([^/]+)\/tokens$/.exec(pathname);
      if (match && method === 'POST') {
        const agentId = decodeURIComponent(match[1]);
        const body = await readJson(req);
        await withAuth(req, res, (hub) => ({ token: hub.createToken(agentId, body) }));
        return;
      }
      match = /^\/api\/agents\/([^/]+)$/.exec(pathname);
      if (match && method === 'GET') {
        await withAuth(req, res, (hub) => ({ agent: hub.getAgentInfo(decodeURIComponent(match[1])) }));
        return;
      }
      if (match && method === 'PATCH') {
        const body = await readJson(req);
        await withAuth(req, res, (hub) => ({ agent: hub.updateAgent(decodeURIComponent(match[1]), body) }));
        return;
      }
      if (pathname === '/api/tokens' && method === 'GET') {
        await withAuth(req, res, (hub) => ({ tokens: hub.listTokens(query.get('agentId') ?? undefined) }));
        return;
      }
      match = /^\/api\/tokens\/([^/]+)\/revoke$/.exec(pathname);
      if (match && method === 'POST') {
        await withAuth(req, res, (hub) => hub.revokeToken(decodeURIComponent(match[1])));
        return;
      }
      if (pathname === '/api/audit' && method === 'GET') {
        await withAuth(req, res, (hub) => {
          hub.requirePermission('admin');
          const filters = queryFilters(query);
          return { audit: hub.store.auditLog(filters) };
        });
        return;
      }
      if (pathname === '/api/stats' && method === 'GET') {
        await withAuth(req, res, (hub) => hub.stats());
        return;
      }
      if (pathname === '/api/events' && method === 'GET') {
        await withAuth(req, res, (hub) => {
          hub.requirePermission('read');
          const since = parseInteger(query.get('since')) ?? 0;
          const limit = parseInteger(query.get('limit')) ?? 100;
          const events = hub.store.eventsSince(since, { limit });
          return { latestEventSeq: hub.store.stats().latestEventSeq, since, events };
        });
        return;
      }
      if (pathname === '/api/search' && method === 'POST') {
        const body = await readJson(req);
        await withAuth(req, res, (hub) => hub.searchMemoryWithMeta(body));
        return;
      }
      if (pathname === '/api/memories' && method === 'GET') {
        await withAuth(req, res, (hub) => ({ memories: hub.listMemories(queryFilters(query)) }));
        return;
      }
      if (pathname === '/api/memories' && method === 'POST') {
        const body = await readJson(req);
        await withAuth(req, res, (hub) => hub.createMemory(body));
        return;
      }
      if (pathname === '/api/recent' && method === 'GET') {
        await withAuth(req, res, (hub) => ({ memories: hub.recentMemories(queryFilters(query)) }));
        return;
      }
      match = /^\/api\/memories\/([^/]+)\/history$/.exec(pathname);
      if (match && method === 'GET') {
        await withAuth(req, res, (hub) => {
          const history = hub.history(decodeURIComponent(match[1]), { limit: parseInteger(query.get('limit')) });
          return { memoryId: decodeURIComponent(match[1]), count: history.length, history };
        });
        return;
      }
      match = /^\/api\/memories\/([^/]+)\/related$/.exec(pathname);
      if (match && method === 'GET') {
        await withAuth(req, res, (hub) => {
          const result = hub.relatedMemories(decodeURIComponent(match[1]), { limit: parseInteger(query.get('limit')) });
          if (!result) throw Object.assign(new Error(`Memory not found: ${match[1]}`), { code: 'NOT_FOUND' });
          return result;
        });
        return;
      }
      match = /^\/api\/memories\/([^/]+)\/append$/.exec(pathname);
      if (match && method === 'POST') {
        const body = await readJson(req);
        await withAuth(req, res, (hub) => ({
          memory: hub.appendMemory(decodeURIComponent(match[1]), body.content, body.expectedVersion),
        }));
        return;
      }
      match = /^\/api\/memories\/([^/]+)\/archive$/.exec(pathname);
      if (match && method === 'POST') {
        const body = await readJson(req);
        await withAuth(req, res, (hub) => ({
          memory: hub.archiveMemory(decodeURIComponent(match[1]), body.expectedVersion),
        }));
        return;
      }
      match = /^\/api\/memories\/([^/]+)\/restore$/.exec(pathname);
      if (match && method === 'POST') {
        const body = await readJson(req);
        await withAuth(req, res, (hub) => ({
          memory: hub.restoreMemory(decodeURIComponent(match[1]), body.targetVersion, body.expectedVersion),
        }));
        return;
      }
      match = /^\/api\/memories\/([^/]+)$/.exec(pathname);
      if (match && method === 'GET') {
        await withAuth(req, res, (hub) => {
          const memory = hub.getMemory(decodeURIComponent(match[1]));
          if (!memory) throw Object.assign(new Error(`Memory not found: ${match[1]}`), { code: 'NOT_FOUND' });
          return { memory };
        });
        return;
      }
      if (match && method === 'PATCH') {
        const body = await readJson(req);
        const { expectedVersion, ...patch } = body;
        await withAuth(req, res, (hub) => ({
          memory: hub.updateMemory(decodeURIComponent(match[1]), patch, expectedVersion),
        }));
        return;
      }
      if (match && method === 'DELETE') {
        await withAuth(req, res, (hub) => hub.deleteMemory(
          decodeURIComponent(match[1]),
          parseInteger(query.get('expectedVersion')),
        ));
        return;
      }

      // --- Multi-agent collaboration endpoints (schema v4) ---
      if (pathname === '/api/tasks' && method === 'GET') {
        await withAuth(req, res, (hub) => ({
          tasks: hub.listTasks({
            status: query.get('status') ?? undefined,
            scope: query.get('scope') ?? undefined,
            assigneeAgentId: query.get('assigneeAgentId') ?? undefined,
            requiredCapability: query.get('requiredCapability') ?? undefined,
            matchMyCapabilities: parseBool(query.get('matchMyCapabilities')),
            onlyMine: parseBool(query.get('onlyMine')),
            onlyClaimable: parseBool(query.get('onlyClaimable')),
            includeDone: parseBool(query.get('includeDone')),
            limit: parseInteger(query.get('limit')),
            offset: parseInteger(query.get('offset')),
          }),
        }));
        return;
      }
      if (pathname === '/api/tasks' && method === 'POST') {
        const body = await readJson(req);
        await withAuth(req, res, (hub) => ({ task: hub.createTask(body) }));
        return;
      }
      if (pathname === '/api/tasks/enqueue' && method === 'POST') {
        const body = await readJson(req);
        await withAuth(req, res, (hub) => hub.enqueueTask(body));
        return;
      }
      if (pathname === '/api/dispatcher' && method === 'GET') {
        await withAuth(req, res, (hub) => ({
          dispatcher: hub.getDispatcherState(query.get('dispatcherId') ?? 'default'),
        }));
        return;
      }
      if (pathname === '/api/dispatches' && method === 'GET') {
        await withAuth(req, res, (hub) => {
          const dispatches = listVisibleDispatchProgress(hub, {
            limit: parseInteger(query.get('limit')) ?? 20,
            activeOnly: Boolean(parseBool(query.get('activeOnly'))),
          });
          return { count: dispatches.length, dispatches };
        });
        return;
      }
      match = /^\/api\/tasks\/([^/]+)\/progress$/.exec(pathname);
      if (match && method === 'GET') {
        await withAuth(req, res, (hub) =>
          getDirectTaskProgress(hub, decodeURIComponent(match[1]), {
            tailLines: parseInteger(query.get('tail')) ?? parseInteger(query.get('tailLines')) ?? 60,
            sinceSeq: parseInteger(query.get('since')) ?? parseInteger(query.get('sinceSeq')) ?? 0,
          }),
        );
        return;
      }
      match = /^\/api\/tasks\/([^/]+)\/stream$/.exec(pathname);
      if (match && method === 'GET') {
        await handleDispatchStream(
          req,
          res,
          decodeURIComponent(match[1]),
          parseInteger(query.get('since')) ?? parseInteger(query.get('sinceSeq')) ?? 0,
        );
        return;
      }
      match = /^\/api\/tasks\/([^/]+)\/dispatch$/.exec(pathname);
      if (match && method === 'POST') {
        const body = await readJson(req);
        await withAuth(req, res, (hub, rawToken) =>
          runDirectTaskDispatch({
            hub,
            taskId: decodeURIComponent(match[1]),
            config: resolvedDispatchConfig ?? loadDirectDispatchConfigFromEnv(),
            options: {
              repoPath: body.repoPath,
              baseBranch: body.baseBranch,
              adapter: body.adapter,
              reviewerAdapter: body.reviewerAdapter,
              executorAgentId: body.executorAgentId,
              reviewerAgentId: body.reviewerAgentId,
              noReview: body.noReview,
              timeoutMs: body.timeoutMs,
              maxBudgetUsd: body.maxBudgetUsd,
              cleanupWorktreeOnSuccess: body.cleanupWorktreeOnSuccess,
              notifyInbox: body.notifyInbox,
              background: body.background,
              dryRun: body.dryRun,
              callerToken: rawToken,
            },
          }),
        );
        return;
      }
      match = /^\/api\/tasks\/([^/]+)\/transition$/.exec(pathname);
      if (match && method === 'POST') {
        const body = await readJson(req);
        await withAuth(req, res, (hub) => ({
          task: hub.transitionTask(decodeURIComponent(match[1]), body.toStatus, {
            expectedVersion: body.expectedVersion,
            reason: body.reason,
            lastError: body.lastError,
          }),
        }));
        return;
      }
      match = /^\/api\/tasks\/([^/]+)\/retry$/.exec(pathname);
      if (match && method === 'POST') {
        const body = await readJson(req);
        await withAuth(req, res, (hub) => ({
          task: hub.retryTask(decodeURIComponent(match[1]), {
            expectedVersion: body.expectedVersion,
            reason: body.reason,
            resetAttempts: body.resetAttempts,
            clearAssignee: body.clearAssignee,
            clearLastError: body.clearLastError,
            clearReviewResult: body.clearReviewResult,
          }),
        }));
        return;
      }
      match = /^\/api\/tasks\/([^/]+)\/cancel$/.exec(pathname);
      if (match && method === 'POST') {
        const body = await readJson(req);
        await withAuth(req, res, (hub) => {
          const taskId = decodeURIComponent(match[1]);
          const task = hub.cancelTask(taskId, body);
          const cancelSignal = requestDispatchCancel(hub.store?.dbPath, taskId, {
            actor: hub.auth.agentId,
            reason: body.reason,
          });
          return { task, cancelSignal };
        });
        return;
      }
      match = /^\/api\/tasks\/([^/]+)\/review$/.exec(pathname);
      if (match && method === 'POST') {
        const body = await readJson(req);
        await withAuth(req, res, (hub) => ({
          task: hub.submitTaskReview(decodeURIComponent(match[1]), body, body.expectedVersion),
        }));
        return;
      }
      match = /^\/api\/tasks\/([^/]+)\/history$/.exec(pathname);
      if (match && method === 'GET') {
        await withAuth(req, res, (hub) => hub.getTaskHistory(decodeURIComponent(match[1])));
        return;
      }
      match = /^\/api\/tasks\/([^/]+)\/claim$/.exec(pathname);
      if (match && method === 'POST') {
        const body = await readJson(req);
        await withAuth(req, res, (hub) => hub.claimTask(decodeURIComponent(match[1]), body));
        return;
      }
      match = /^\/api\/tasks\/([^/]+)\/release$/.exec(pathname);
      if (match && method === 'POST') {
        const body = await readJson(req);
        await withAuth(req, res, (hub) => ({ task: hub.releaseTask(decodeURIComponent(match[1]), body) }));
        return;
      }
      match = /^\/api\/tasks\/([^/]+)\/complete$/.exec(pathname);
      if (match && method === 'POST') {
        const body = await readJson(req);
        await withAuth(req, res, (hub) => hub.completeTask(decodeURIComponent(match[1]), body, body.expectedVersion));
        return;
      }
      match = /^\/api\/tasks\/([^/]+)$/.exec(pathname);
      if (match && method === 'GET') {
        await withAuth(req, res, (hub) => {
          const task = hub.getTask(decodeURIComponent(match[1]));
          if (!task) throw Object.assign(new Error(`Task not found: ${match[1]}`), { code: 'NOT_FOUND' });
          return { task };
        });
        return;
      }
      if (match && method === 'PATCH') {
        const body = await readJson(req);
        const { expectedVersion, ...patch } = body;
        await withAuth(req, res, (hub) => ({
          task: hub.updateTask(decodeURIComponent(match[1]), patch, expectedVersion),
        }));
        return;
      }
      if (pathname === '/api/inbox' && method === 'GET') {
        await withAuth(req, res, (hub) => ({
          messages: hub.getInbox({
            unreadOnly: parseBool(query.get('unreadOnly')),
            kind: query.get('kind') ?? undefined,
            taskId: query.get('taskId') ?? undefined,
            includeSent: parseBool(query.get('includeSent')),
            limit: parseInteger(query.get('limit')),
          }),
        }));
        return;
      }
      if (pathname === '/api/messages' && method === 'POST') {
        const body = await readJson(req);
        await withAuth(req, res, (hub) => ({ message: hub.sendMessage(body) }));
        return;
      }
      if (pathname === '/api/messages/ack' && method === 'POST') {
        const body = await readJson(req);
        const ids = [...(Array.isArray(body.messageIds) ? body.messageIds : []), ...(body.messageId ? [body.messageId] : [])];
        await withAuth(req, res, (hub) => hub.ackMessage(ids));
        return;
      }
      if (pathname === '/api/locks' && method === 'GET') {
        await withAuth(req, res, (hub) => ({
          locks: hub.listLocks({
            scope: query.get('scope') ?? undefined,
            holderAgentId: query.get('holderAgentId') ?? undefined,
            taskId: query.get('taskId') ?? undefined,
            includeExpired: parseBool(query.get('includeExpired')),
            limit: parseInteger(query.get('limit')),
          }),
        }));
        return;
      }
      if (pathname === '/api/locks/acquire' && method === 'POST') {
        const body = await readJson(req);
        await withAuth(req, res, (hub) => hub.acquireLock(body.resourceKey, body));
        return;
      }
      if (pathname === '/api/locks/release' && method === 'POST') {
        const body = await readJson(req);
        await withAuth(req, res, (hub) => hub.releaseLock(body));
        return;
      }

      sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'No such Hub API route' } });
    } catch (error) {
      sendError(res, error);
    }
  });

  return { server, host, port, dbPath: resolvedDbPath };
}

export function startHubHttpServer(options = {}) {
  const created = createHubHttpServer(options);
  return new Promise((resolve, reject) => {
    created.server.once('error', reject);
    created.server.listen(created.port, created.host, () => {
      const address = created.server.address();
      resolve({
        ...created,
        port: typeof address === 'object' && address ? address.port : created.port,
        url: `http://${created.host}:${typeof address === 'object' && address ? address.port : created.port}`,
      });
    });
  });
}
