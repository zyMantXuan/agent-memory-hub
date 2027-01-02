import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  createAdapterRegistry,
  detectAgyBinary,
  detectClaudeBinary,
  detectCodexBinary,
  detectDshInstallation,
  resolveAdapterForAgent,
} from './adapters.js';
import { TaskDispatcher } from './dispatcher.js';
import { SharedMemoryHub } from './hub.js';
import {
  clearDispatchCancel,
  createRunProgressTracker,
  listDispatchProgress,
  readTaskProgress,
  requestDispatchCancel,
} from './run-progress.js';
import { GitWorktreeManager } from './worktree.js';

const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_MAX_DEPTH = 1;
const HARD_MAX_DEPTH = 5;
const HARD_MAX_CONCURRENT_DISPATCHES = 8;
const DEFAULT_REVIEWER_FALLBACK_ORDER = Object.freeze([
  'codex',
  'claude-code',
  'deepseek-harness',
  'antigravity',
]);

function normalizeRepoPath(p) {
  return path.resolve(String(p)).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
}

function clampTimeout(value, fallback = DEFAULT_TIMEOUT_MS) {
  const n = Number(value ?? fallback);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.round(n)));
}

function clampInt(value, min, max, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function parsePositiveNumber(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseBooleanOption(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  if (typeof value === 'boolean') return value;
  const s = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return fallback;
}

function makeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export function parseCallChain(raw) {
  if (!raw) return [];
  const items = Array.isArray(raw)
    ? raw
    : String(raw)
        .split(/(?:->|,|;)+/)
        .map((item) => item.trim());
  const out = [];
  for (const item of items) {
    const id = String(item ?? '').trim().toLowerCase();
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

function appendCallChain(baseChain, additions) {
  const out = [...parseCallChain(baseChain)];
  for (const raw of additions) {
    const id = String(raw ?? '').trim().toLowerCase();
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * Parse an explicit allowlist of repository paths. Uses `;` or newline as
 * separators (never `:` so Windows drive letters like `C:\...` stay intact).
 */
export function parseAllowedRepos(raw) {
  if (!raw) return [];
  const list = Array.isArray(raw)
    ? raw
    : String(raw)
        .split(/[;\r\n]+/)
        .map((item) => item.trim());
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (!item) continue;
    const resolved = path.resolve(String(item));
    const key = normalizeRepoPath(resolved);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(resolved);
    }
  }
  return out;
}

export function readTokenFile(tokenFilePath) {
  const resolved = path.resolve(String(tokenFilePath ?? '').trim());
  if (!resolved || !fs.existsSync(resolved)) {
    throw makeError('BAD_REQUEST', `Token file not found: ${resolved}`);
  }
  const token = fs.readFileSync(resolved, 'utf8').replace(/^\uFEFF/, '').trim();
  if (!token) {
    throw makeError('BAD_REQUEST', `Token file is empty: ${resolved}`);
  }
  return token;
}

/**
 * Load an optional server-side JSON map `{ "<agentId>": "<path-to-token-file>" }`
 * enabling cross-agent direct dispatch across all local agents while preserving
 * strict per-agent token identity (never accepts raw tokens in request payloads).
 */
export function loadExecutorTokenFiles(mapFilePath) {
  const trimmed = String(mapFilePath ?? '').trim();
  if (!trimmed) return {};
  const resolved = path.resolve(trimmed);
  if (!fs.existsSync(resolved)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8').replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    for (const [agentId, tokenPath] of Object.entries(parsed)) {
      const id = String(agentId ?? '').trim().toLowerCase();
      const fp = String(tokenPath ?? '').trim();
      if (id && fp) out[id] = path.resolve(fp);
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Load a shared centralized dispatch config JSON file (referenced by
 * `AGENT_MEMORY_DISPATCH_CONFIG_FILE`). Stores only repository allowlists,
 * adapter binary paths, recursion/concurrency guardrails, and token FILE PATHS
 * (never plaintext token strings).
 */
export function loadDirectDispatchConfigFile(configFilePath) {
  const trimmed = String(configFilePath ?? '').trim();
  if (!trimmed) return { configFile: null, data: null, error: null };
  const resolved = path.resolve(trimmed);
  if (!fs.existsSync(resolved)) {
    return {
      configFile: resolved,
      data: null,
      error: `Dispatch config file not found: ${resolved}`,
    };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8').replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        configFile: resolved,
        data: null,
        error: `Dispatch config file must contain a JSON object: ${resolved}`,
      };
    }
    return { configFile: resolved, data: parsed, error: null };
  } catch (err) {
    return {
      configFile: resolved,
      data: null,
      error: `Failed to parse dispatch config file ${resolved}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function loadDirectDispatchConfigFromEnv(env = process.env, { configFile = null } = {}) {
  const requestedConfigFile = String(configFile ?? env.AGENT_MEMORY_DISPATCH_CONFIG_FILE ?? '').trim();
  const loadedFile = requestedConfigFile
    ? loadDirectDispatchConfigFile(requestedConfigFile)
    : { configFile: null, data: null, error: null };
  const fileData = loadedFile.data ?? {};

  const fileAllowedRepos = parseAllowedRepos(fileData.allowedRepos ?? fileData.defaultRepoPath ?? []);
  const envAllowedReposRaw = env.AGENT_MEMORY_DISPATCH_ALLOWED_REPOS ?? env.AGENT_MEMORY_DISPATCH_REPO ?? '';
  const allowedRepos = envAllowedReposRaw.trim()
    ? parseAllowedRepos(envAllowedReposRaw)
    : fileAllowedRepos;

  const hasExplicitFileDefaultRepo = Object.prototype.hasOwnProperty.call(fileData, 'defaultRepoPath');
  const defaultRepoPath = env.AGENT_MEMORY_DISPATCH_REPO?.trim()
    ? path.resolve(env.AGENT_MEMORY_DISPATCH_REPO.trim())
    : hasExplicitFileDefaultRepo
      ? (fileData.defaultRepoPath && String(fileData.defaultRepoPath).trim()
          ? path.resolve(String(fileData.defaultRepoPath).trim())
          : null)
      : (allowedRepos[0] ?? null);

  const fileTokenMap = {};
  if (fileData.executorTokensFile) {
    Object.assign(fileTokenMap, loadExecutorTokenFiles(fileData.executorTokensFile));
  }
  if (fileData.executorTokenFiles && typeof fileData.executorTokenFiles === 'object' && !Array.isArray(fileData.executorTokenFiles)) {
    for (const [agentId, tokenPath] of Object.entries(fileData.executorTokenFiles)) {
      const id = String(agentId ?? '').trim().toLowerCase();
      const fp = String(tokenPath ?? '').trim();
      if (id && fp) fileTokenMap[id] = path.resolve(fp);
    }
  }
  const envTokenMap = loadExecutorTokenFiles(env.AGENT_MEMORY_EXECUTOR_TOKENS_FILE);
  const executorTokenFiles = { ...fileTokenMap, ...envTokenMap };

  const maxDepth = clampInt(
    env.AGENT_MEMORY_DISPATCH_MAX_DEPTH ?? fileData.maxDepth,
    1,
    HARD_MAX_DEPTH,
    DEFAULT_MAX_DEPTH,
  );
  const explicitMaxConcurrent = env.AGENT_MEMORY_DISPATCH_MAX_CONCURRENT ?? fileData.maxConcurrentDispatches;
  const maxConcurrentDispatches = clampInt(
    explicitMaxConcurrent,
    1,
    HARD_MAX_CONCURRENT_DISPATCHES,
    Math.max(1, maxDepth),
  );
  const currentDepth = clampInt(env.AGENT_MEMORY_DISPATCH_DEPTH, 0, HARD_MAX_DEPTH + 10, 0);
  const callChain = parseCallChain(env.AGENT_MEMORY_DISPATCH_CALL_CHAIN);
  const allowSelfDispatch = parseBooleanOption(
    env.AGENT_MEMORY_DISPATCH_ALLOW_SELF ?? fileData.allowSelfDispatch,
    true,
  );

  const rawFallbackOrder = Array.isArray(fileData.reviewerFallbackOrder) && fileData.reviewerFallbackOrder.length > 0
    ? fileData.reviewerFallbackOrder.map((a) => String(a ?? '').trim().toLowerCase()).filter(Boolean)
    : [...DEFAULT_REVIEWER_FALLBACK_ORDER];

  const defaultExecutorAgentId =
    String(
      env.AGENT_MEMORY_DISPATCH_EXECUTOR_AGENT ??
      env.AGENT_MEMORY_EXECUTOR_AGENT ??
      fileData.defaultExecutorAgentId ??
      '',
    )
      .trim()
      .toLowerCase() || null;

  const defaultReviewerAgentId =
    String(
      env.AGENT_MEMORY_DISPATCH_REVIEWER_AGENT ??
      env.AGENT_MEMORY_REVIEWER_AGENT ??
      fileData.defaultReviewerAgentId ??
      '',
    )
      .trim()
      .toLowerCase() || null;

  return {
    configFile: loadedFile.configFile,
    configLoadError: loadedFile.error,
    allowedRepos,
    defaultRepoPath,
    defaultBaseBranch:
      String(env.AGENT_MEMORY_DISPATCH_BASE_BRANCH ?? fileData.defaultBaseBranch ?? 'main').trim() || 'main',
    worktreesRoot: env.AGENT_MEMORY_WORKTREES_ROOT?.trim()
      ? path.resolve(env.AGENT_MEMORY_WORKTREES_ROOT.trim())
      : fileData.worktreesRoot && String(fileData.worktreesRoot).trim()
        ? path.resolve(String(fileData.worktreesRoot).trim())
        : null,
    defaultAdapter:
      String(env.AGENT_MEMORY_DISPATCH_ADAPTER ?? fileData.defaultAdapter ?? 'auto').trim().toLowerCase() || 'auto',
    claudeBin: env.AGENT_MEMORY_CLAUDE_BIN?.trim() || (fileData.claudeBin ? String(fileData.claudeBin).trim() : null),
    codexBin: env.AGENT_MEMORY_CODEX_BIN?.trim() || (fileData.codexBin ? String(fileData.codexBin).trim() : null),
    dshDir: env.AGENT_MEMORY_DSH_DIR?.trim() || (fileData.dshDir ? String(fileData.dshDir).trim() : null),
    agyBin: env.AGENT_MEMORY_AGY_BIN?.trim() || (fileData.agyBin ? String(fileData.agyBin).trim() : null),
    defaultExecutorAgentId,
    defaultReviewerAgentId,
    reviewerFallbackOrder: rawFallbackOrder,
    timeoutMs: clampTimeout(env.AGENT_MEMORY_DISPATCH_TIMEOUT_MS ?? fileData.timeoutMs, DEFAULT_TIMEOUT_MS),
    maxBudgetUsd: parsePositiveNumber(env.AGENT_MEMORY_DISPATCH_MAX_BUDGET_USD ?? fileData.maxBudgetUsd),
    maxDepth,
    maxConcurrentDispatches,
    currentDepth,
    callChain,
    allowSelfDispatch,
    executorTokenFiles,
    executorTokens: {},
  };
}

function adapterBinOptions(cfg, worktreeManager = null) {
  return {
    claudeBin: cfg.claudeBin || detectClaudeBinary(),
    codexBin: cfg.codexBin || detectCodexBinary(),
    dshDir: cfg.dshDir || null,
    dshInstall: detectDshInstallation(cfg.dshDir || null),
    agyBin: cfg.agyBin || detectAgyBinary(),
    worktreeManager,
  };
}

function slotDispatcherId(index) {
  return `direct-dispatch-slot-${index}`;
}

function countActiveDispatchSlots(hub, maxConcurrent) {
  let active = 0;
  for (let i = 0; i < maxConcurrent; i += 1) {
    const state = hub.collab.getDispatcherState(slotDispatcherId(i));
    if (state?.leaseActive) active += 1;
  }
  return active;
}

function acquireDispatchSlot(hub, { maxConcurrent, ttlSeconds, caller, target, taskId }) {
  const instanceId = `direct:${caller}->${target}:${String(taskId).slice(0, 8)}:${crypto.randomUUID().slice(0, 8)}`;
  const holders = [];
  for (let i = 0; i < maxConcurrent; i += 1) {
    const slotId = slotDispatcherId(i);
    const lease = hub.collab.acquireDispatcherLease(slotId, instanceId, ttlSeconds);
    if (lease.acquired) {
      return { slotId, instanceId };
    }
    if (lease.heldBy) holders.push(`${slotId}=${lease.heldBy}`);
  }
  throw makeError(
    'DISPATCH_CONCURRENCY_LIMIT',
    `All ${maxConcurrent} direct dispatch slot(s) are currently active (${holders.join(', ') || 'busy'}). Wait for the running dispatch to finish or prevent nested recursive dispatches.`,
  );
}

function pickFallbackReviewer({ fallbackOrder, executorAgentId, callerAgentId, currentDepth, callChain, registry, binOpts, hasCustomReviewerFactory }) {
  const order = Array.isArray(fallbackOrder) && fallbackOrder.length > 0
    ? fallbackOrder
    : DEFAULT_REVIEWER_FALLBACK_ORDER;
  const eligible = order.filter((candidate) => {
    const id = String(candidate ?? '').trim().toLowerCase();
    if (!id || id === executorAgentId) return false;
    if (currentDepth > 0 && callChain.includes(id)) return false;
    const candAdapter = registry.get(resolveAdapterForAgent(id, 'claude'));
    return Boolean(candAdapter && (hasCustomReviewerFactory || candAdapter.isConfigured(binOpts)));
  });
  // Prefer a true 3rd-party reviewer (different from both executor and caller) when available.
  const thirdParty = eligible.find((id) => id !== callerAgentId);
  return thirdParty ?? eligible[0] ?? null;
}

/**
 * Execute a controlled, single-task direct dispatch through the Hub.
 *
 * Supports full 4x4 mesh across all local headless agents (`claude-code` -> `claude`,
 * `codex` -> `codex`, `deepseek-harness` -> `dsh`, `antigravity` -> `agy`) with
 * automatic per-agent adapter routing and independent heterogeneous read-only
 * reviewer routing.
 *
 * Security, anti-recursion & dual-mode guarantees:
 * - Fail-closed repo allowlist: rejects any repo outside configured `allowedRepos`.
 * - Anti-recursion & cycle guard: tracks `AGENT_MEMORY_DISPATCH_DEPTH` (default maxDepth=1)
 *   and `AGENT_MEMORY_DISPATCH_CALL_CHAIN`, rejecting nested loops (`DISPATCH_DEPTH_EXCEEDED`
 *   / `DISPATCH_CYCLE_DETECTED`).
 * - SQLite global concurrency slot guard: prevents runaway fan-out or env-stripped
 *   nested dispatches (`DISPATCH_CONCURRENCY_LIMIT`).
 * - Never hijacks manual `open` tasks or tasks already `claimed`/`running` in another window.
 * - Never spoofs agent identity: cross-agent dispatch requires a real per-agent
 *   token configured server-side (never accepted from MCP/HTTP request payloads).
 * - Independent reviewer guard: forbids self-review (`SELF_REVIEW_FORBIDDEN`).
 * - Never auto-merges, pushes, or deletes task branches.
 */
export async function runDirectTaskDispatch({ hub, taskId, config = null, options = {} }) {
  if (!hub) throw makeError('BAD_REQUEST', 'Authenticated hub instance is required');
  const id = String(taskId ?? '').trim();
  if (!id) throw makeError('BAD_REQUEST', 'taskId is required');

  // Verify caller has update permission and policy access to the task.
  hub.requirePermission('update');
  const task = hub.getTask(id);
  if (!task) {
    throw makeError('NOT_FOUND', `Task not found: ${id}`);
  }

  const cfg = config ?? loadDirectDispatchConfigFromEnv();
  if (cfg.configLoadError) {
    throw makeError('BAD_REQUEST', cfg.configLoadError);
  }

  const dryRun = Boolean(options.dryRun);
  const background = Boolean(options.background) && !dryRun;
  const allowNoRepo = Boolean(cfg.allowNoRepo);
  const allowedRepos = parseAllowedRepos(cfg.allowedRepos);
  const normalizedAllowed = allowedRepos.map(normalizeRepoPath);
  const effectiveRepoPath = options.repoPath?.trim()
    ? path.resolve(options.repoPath.trim())
    : (task.repoPath ? path.resolve(task.repoPath) : (cfg.defaultRepoPath ? path.resolve(cfg.defaultRepoPath) : null));
  const baseBranch = String(options.baseBranch ?? task.baseBranch ?? cfg.defaultBaseBranch ?? 'main').trim() || 'main';
  const requestedAdapter = String(options.adapter ?? cfg.defaultAdapter ?? 'auto').trim().toLowerCase() || 'auto';
  const requestedReviewerAdapter = String(options.reviewerAdapter ?? 'auto').trim().toLowerCase() || 'auto';
  const timeoutMs = clampTimeout(options.timeoutMs ?? cfg.timeoutMs, DEFAULT_TIMEOUT_MS);
  const maxBudgetUsd = parsePositiveNumber(options.maxBudgetUsd ?? cfg.maxBudgetUsd);
  const noReview = Boolean(options.noReview);

  // Anti-recursion, cycle, and concurrency controls.
  const currentDepth = clampInt(
    options.dispatchDepth ?? cfg.currentDepth ?? process.env.AGENT_MEMORY_DISPATCH_DEPTH,
    0,
    HARD_MAX_DEPTH + 10,
    0,
  );
  const maxDepth = clampInt(
    cfg.maxDepth ?? process.env.AGENT_MEMORY_DISPATCH_MAX_DEPTH,
    1,
    HARD_MAX_DEPTH,
    DEFAULT_MAX_DEPTH,
  );
  const callChain = parseCallChain(
    options.callChain ?? cfg.callChain ?? process.env.AGENT_MEMORY_DISPATCH_CALL_CHAIN,
  );
  const maxConcurrentDispatches = clampInt(
    cfg.maxConcurrentDispatches ?? process.env.AGENT_MEMORY_DISPATCH_MAX_CONCURRENT,
    1,
    HARD_MAX_CONCURRENT_DISPATCHES,
    Math.max(1, maxDepth),
  );
  const allowSelfDispatch = parseBooleanOption(cfg.allowSelfDispatch, true);

  if (currentDepth >= maxDepth) {
    throw makeError(
      'DISPATCH_DEPTH_EXCEEDED',
      `Direct dispatch blocked: current call depth (${currentDepth}) reached maxDepth (${maxDepth}). Nested headless agents cannot recursively dispatch tasks.`,
    );
  }

  if (!allowNoRepo) {
    if (normalizedAllowed.length === 0) {
      throw makeError(
        'REPO_NOT_ALLOWED',
        'Direct dispatch is disabled: configure AGENT_MEMORY_DISPATCH_CONFIG_FILE or AGENT_MEMORY_DISPATCH_ALLOWED_REPOS with explicit repository paths.',
      );
    }
    if (!effectiveRepoPath) {
      throw makeError('REPO_NOT_ALLOWED', `Task ${task.id} has no repoPath and no defaultRepoPath is configured.`);
    }
    if (!normalizedAllowed.includes(normalizeRepoPath(effectiveRepoPath))) {
      throw makeError(
        'REPO_NOT_ALLOWED',
        `Repository "${effectiveRepoPath}" is outside the configured dispatch allowlist.`,
      );
    }
  }

  // Dual-mode status check before opening executor hubs or touching git.
  let canDispatch = true;
  let skipOutcome = null;
  let skipReason = null;
  if (task.status === 'open') {
    canDispatch = false;
    skipOutcome = 'skipped_manual_task';
    skipReason = 'Task is in manual status "open"; keep manual or enqueue/transition to "queued" before direct dispatch.';
  } else if (['claimed', 'running', 'in_progress'].includes(task.status)) {
    canDispatch = false;
    skipOutcome = 'skipped_already_claimed';
    skipReason = `Task is already active (${task.status}) under agent "${task.assigneeAgentId ?? 'unknown'}".`;
  } else if (task.status !== 'queued') {
    canDispatch = false;
    skipOutcome = `skipped_status_${task.status}`;
    skipReason = `Task status "${task.status}" is not dispatchable (expected "queued").`;
  } else if (Array.isArray(task.unmetDependencies) && task.unmetDependencies.length > 0) {
    canDispatch = false;
    skipOutcome = 'skipped_unmet_deps';
    skipReason = `Task is blocked by unmet dependencies: ${task.unmetDependencies.join(', ')}`;
  }

  if (!canDispatch && !dryRun) {
    return {
      ok: false,
      dryRun: false,
      outcome: skipOutcome,
      taskId: task.id,
      task,
      reason: skipReason,
    };
  }

  // Resolve real authenticated executor hub without spoofing identity.
  const requestedExecutor = String(options.executorAgentId ?? '').trim().toLowerCase() || null;
  if (requestedExecutor && task.assigneeAgentId && requestedExecutor !== task.assigneeAgentId) {
    throw makeError(
      'BAD_REQUEST',
      `Task ${task.id} is explicitly assigned to "${task.assigneeAgentId}"; cannot dispatch under "${requestedExecutor}".`,
    );
  }
  const targetAgentId = requestedExecutor || task.assigneeAgentId || cfg.defaultExecutorAgentId || hub.auth.agentId;

  if (!allowSelfDispatch && targetAgentId === hub.auth.agentId) {
    throw makeError(
      'SELF_DISPATCH_FORBIDDEN',
      `Self-dispatch is disabled: agent "${hub.auth.agentId}" cannot direct-dispatch to itself.`,
    );
  }
  if (callChain.includes(targetAgentId)) {
    throw makeError(
      'DISPATCH_CYCLE_DETECTED',
      `Direct dispatch cycle detected: target "${targetAgentId}" is already active in call chain [${callChain.join(' -> ')}].`,
    );
  }

  let execHub = hub;
  let ownsExecHub = false;
  if (targetAgentId !== hub.auth.agentId) {
    let execToken = cfg.executorTokens?.[targetAgentId] ?? null;
    if (!execToken && cfg.executorTokenFiles?.[targetAgentId]) {
      execToken = readTokenFile(cfg.executorTokenFiles[targetAgentId]);
    }
    if (!execToken) {
      throw makeError(
        'EXECUTOR_AUTH_NOT_CONFIGURED',
        `Task ${task.id} is assigned to "${targetAgentId}", which differs from caller "${hub.auth.agentId}". Configure a server-side token file for "${targetAgentId}" (AGENT_MEMORY_EXECUTOR_TOKENS_FILE / dispatch-config.json) or run bin/dispatcher.js --task ${task.id} using ${targetAgentId}'s token.`,
      );
    }
    execHub = new SharedMemoryHub({ dbPath: hub.store.dbPath, token: execToken });
    ownsExecHub = true;
    if (execHub.auth.agentId !== targetAgentId) {
      execHub.close();
      throw makeError(
        'FORBIDDEN',
        `Configured executor token authenticated as "${execHub.auth.agentId}", expected "${targetAgentId}".`,
      );
    }
  } else if (background) {
    // Background execution must own its own SQLite Hub handle when an HTTP request closes the caller hub.
    const selfToken =
      options.callerToken ??
      cfg.executorTokens?.[targetAgentId] ??
      (cfg.executorTokenFiles?.[targetAgentId] ? readTokenFile(cfg.executorTokenFiles[targetAgentId]) : null);
    if (selfToken) {
      execHub = new SharedMemoryHub({ dbPath: hub.store.dbPath, token: selfToken });
      ownsExecHub = true;
    }
  }

  let dispatchSlot = null;
  let handedOffToBackground = false;
  try {
    const registry = cfg.adapterRegistry ?? createAdapterRegistry();
    const worktreeManager = !allowNoRepo && effectiveRepoPath
      ? new GitWorktreeManager({ worktreesRoot: cfg.worktreesRoot || undefined })
      : null;
    let validatedRepo = effectiveRepoPath;
    if (worktreeManager) {
      const inspected = await worktreeManager.inspectRepo(effectiveRepoPath, baseBranch);
      validatedRepo = inspected.repoRoot;
    }

    const binOpts = adapterBinOptions(cfg, worktreeManager);

    // Resolve executor adapter automatically from target agent unless explicitly overridden.
    const adapterName = requestedAdapter === 'auto'
      ? resolveAdapterForAgent(execHub.auth.agentId, 'claude')
      : requestedAdapter;
    const adapterSpec = adapterName === 'none' ? null : registry.get(adapterName);
    if (adapterName !== 'none' && !adapterSpec && !cfg.executorFactory) {
      throw makeError(
        'BAD_REQUEST',
        `Unsupported dispatch adapter "${adapterName}". Available: ${registry.list().join(', ')}, auto, none.`,
      );
    }

    // Resolve independent reviewer identity.
    // Explicit reviewer === executor ALWAYS throws SELF_REVIEW_FORBIDDEN;
    // when relying purely on defaultReviewerAgentId ('auto' or colliding agent),
    // pick a configured non-executor (preferring 3rd-party) from reviewerFallbackOrder.
    const explicitReviewer = String(options.reviewerAgentId ?? task.reviewerAgentId ?? '').trim().toLowerCase() || null;
    if (!noReview && explicitReviewer && explicitReviewer === execHub.auth.agentId) {
      throw makeError(
        'SELF_REVIEW_FORBIDDEN',
        `Self-review is forbidden: reviewer "${explicitReviewer}" matches executor "${execHub.auth.agentId}".`,
      );
    }
    let rawReviewer = noReview ? null : explicitReviewer;
    if (!noReview && !rawReviewer && cfg.defaultReviewerAgentId) {
      if (
        cfg.defaultReviewerAgentId !== 'auto' &&
        cfg.defaultReviewerAgentId !== execHub.auth.agentId &&
        !(currentDepth > 0 && callChain.includes(cfg.defaultReviewerAgentId))
      ) {
        rawReviewer = cfg.defaultReviewerAgentId;
      } else {
        rawReviewer = pickFallbackReviewer({
          fallbackOrder: cfg.reviewerFallbackOrder,
          executorAgentId: execHub.auth.agentId,
          callerAgentId: hub.auth.agentId,
          currentDepth,
          callChain,
          registry,
          binOpts,
          hasCustomReviewerFactory: Boolean(cfg.reviewerFactory),
        });
      }
    }

    if (currentDepth > 0 && rawReviewer && callChain.includes(rawReviewer)) {
      throw makeError(
        'DISPATCH_CYCLE_DETECTED',
        `Direct dispatch reviewer cycle detected: reviewer "${rawReviewer}" is already active in call chain [${callChain.join(' -> ')}].`,
      );
    }

    // Resolve reviewer adapter independently from reviewerAgentId for genuine cross-model/cross-vendor review!
    let reviewerAdapterName = null;
    let reviewerAdapterSpec = null;
    if (rawReviewer) {
      if (requestedReviewerAdapter !== 'auto') {
        reviewerAdapterName = requestedReviewerAdapter;
      } else if (adapterName === 'none') {
        reviewerAdapterName = 'none';
      } else {
        const preferred = resolveAdapterForAgent(rawReviewer, adapterName);
        const preferredSpec = registry.get(preferred);
        if (preferredSpec && (cfg.reviewerFactory || preferredSpec.isConfigured(binOpts))) {
          reviewerAdapterName = preferred;
        } else {
          reviewerAdapterName = adapterName;
        }
      }
      reviewerAdapterSpec = reviewerAdapterName === 'none' ? null : registry.get(reviewerAdapterName);
      if (reviewerAdapterName !== 'none' && !reviewerAdapterSpec && !cfg.reviewerFactory) {
        throw makeError(
          'BAD_REQUEST',
          `Unsupported reviewer adapter "${reviewerAdapterName}". Available: ${registry.list().join(', ')}, auto, none.`,
        );
      }
    }

    const nextDepth = currentDepth + 1;
    const nextCallChain = appendCallChain(callChain, [hub.auth.agentId, execHub.auth.agentId]);
    const executorDispatchEnv = {
      ...(cfg.envOverlay ?? {}),
      AGENT_MEMORY_DISPATCH_DEPTH: String(nextDepth),
      AGENT_MEMORY_DISPATCH_MAX_DEPTH: String(maxDepth),
      AGENT_MEMORY_DISPATCH_CALL_CHAIN: nextCallChain.join(','),
    };
    const reviewerCallChain = rawReviewer
      ? appendCallChain(nextCallChain, [rawReviewer])
      : nextCallChain;
    const reviewerDispatchEnv = {
      ...(cfg.envOverlay ?? {}),
      AGENT_MEMORY_DISPATCH_DEPTH: String(nextDepth),
      AGENT_MEMORY_DISPATCH_MAX_DEPTH: String(maxDepth),
      AGENT_MEMORY_DISPATCH_CALL_CHAIN: reviewerCallChain.join(','),
    };

    const executor = cfg.executorFactory
      ? cfg.executorFactory({
          task,
          adapterName,
          executorAgentId: execHub.auth.agentId,
          timeoutMs,
          maxBudgetUsd,
          worktreeManager,
          envOverlay: executorDispatchEnv,
          ...binOpts,
        })
      : adapterSpec
        ? adapterSpec.createExecutor({
            ...binOpts,
            timeoutMs,
            maxBudgetUsd,
            worktreeManager,
            envOverlay: executorDispatchEnv,
          })
        : null;

    if (executor && typeof executor.isConfigured === 'function' && !executor.isConfigured()) {
      throw makeError(
        'BAD_REQUEST',
        `Adapter "${adapterName}" binary is not configured or not found on this machine.`,
      );
    }

    const reviewer = rawReviewer
      ? (cfg.reviewerFactory
          ? cfg.reviewerFactory({
              task,
              adapterName: reviewerAdapterName,
              reviewerAgentId: rawReviewer,
              timeoutMs,
              maxBudgetUsd,
              envOverlay: reviewerDispatchEnv,
              ...binOpts,
            })
          : reviewerAdapterSpec
            ? reviewerAdapterSpec.createReviewer({
                ...binOpts,
                reviewerAgentId: rawReviewer,
                timeoutMs,
                maxBudgetUsd,
                envOverlay: reviewerDispatchEnv,
              })
            : null)
      : null;

    if (reviewer && typeof reviewer.isConfigured === 'function' && !reviewer.isConfigured()) {
      throw makeError(
        'BAD_REQUEST',
        `Reviewer adapter "${reviewerAdapterName}" binary is not configured or not found on this machine.`,
      );
    }

    const activeSlots = countActiveDispatchSlots(hub, maxConcurrentDispatches);
    const meshInfo = {
      callerAgentId: hub.auth.agentId,
      depth: currentDepth,
      nextDepth,
      maxDepth,
      callChain,
      nextCallChain,
      maxConcurrentDispatches,
      activeDispatchSlots: activeSlots,
      allowSelfDispatch,
      configFile: cfg.configFile ?? null,
    };

    if (dryRun) {
      let dryCanDispatch = canDispatch;
      let dryOutcome = skipOutcome ?? 'ready_to_dispatch';
      let dryReason = skipReason;
      if (dryCanDispatch && activeSlots >= maxConcurrentDispatches) {
        dryCanDispatch = false;
        dryOutcome = 'busy_concurrency_limit';
        dryReason = `All ${maxConcurrentDispatches} direct dispatch slot(s) are currently active.`;
      }
      return {
        ok: true,
        dryRun: true,
        canDispatch: dryCanDispatch,
        reason: dryReason,
        outcome: dryOutcome,
        taskId: task.id,
        taskStatus: task.status,
        repoRoot: validatedRepo,
        baseBranch,
        executorAgentId: execHub.auth.agentId,
        reviewerAgentId: rawReviewer,
        adapter: adapterName,
        reviewerAdapter: reviewerAdapterName,
        heterogeneousReview: Boolean(reviewerAdapterName && reviewerAdapterName !== adapterName),
        timeoutMs,
        maxBudgetUsd,
        mesh: meshInfo,
        commandPreview: executor?.previewCommand?.({ task, worktree: null }) ?? null,
        reviewerCommandPreview: reviewer?.previewCommand?.({ task, worktree: null }) ?? null,
      };
    }

    // Acquire a SQLite-backed global concurrency slot (protects against nested loops
    // even if a headless CLI strips AGENT_MEMORY_DISPATCH_* environment variables).
    const slotTtlSeconds = Math.min(3600, Math.max(60, Math.ceil((timeoutMs * (reviewer ? 2 : 1)) / 1000) + 60));
    dispatchSlot = acquireDispatchSlot(execHub, {
      maxConcurrent: maxConcurrentDispatches,
      ttlSeconds: slotTtlSeconds,
      caller: hub.auth.agentId,
      target: execHub.auth.agentId,
      taskId: task.id,
    });

    const dbPath = execHub.store?.dbPath ?? hub.store?.dbPath ?? null;
    clearDispatchCancel(dbPath, task.id);
    const progressTracker = createRunProgressTracker({
      dbPath,
      taskId: task.id,
      title: task.title,
      attempt: (task.attemptCount ?? 0) + 1,
      callerAgentId: hub.auth.agentId,
      executorAgentId: execHub.auth.agentId,
      reviewerAgentId: rawReviewer,
      adapter: adapterName,
      reviewerAdapter: reviewerAdapterName,
      heterogeneousReview: Boolean(reviewerAdapterName && reviewerAdapterName !== adapterName),
      callChain: nextCallChain,
      repoRoot: validatedRepo,
      onEvent: typeof options.onProgressEvent === 'function' ? options.onProgressEvent : null,
    });

    const dispatcher = new TaskDispatcher({
      hub: execHub,
      dispatcherId: `direct-${execHub.auth.agentId}`,
      defaultRepoPath: validatedRepo,
      defaultBaseBranch: baseBranch,
      allowedRepos: validatedRepo ? [validatedRepo] : [],
      worktreeManager,
      executor,
      reviewer,
      cleanupWorktreeOnFailure: false,
      cleanupWorktreeOnSuccess: Boolean(options.cleanupWorktreeOnSuccess),
      notifyInbox: options.notifyInbox !== false,
      progressTracker,
    });

    if (background) {
      handedOffToBackground = true;
      const slotRef = dispatchSlot;
      const execHubRef = execHub;
      const ownsRef = ownsExecHub;
      Promise.resolve()
        .then(() => dispatcher.dispatchTask(task.id))
        .catch((err) => {
          progressTracker.finish({
            stage: 'failed',
            outcome: 'failed',
            error: err instanceof Error ? err.message : String(err),
          });
        })
        .finally(() => {
          try { dispatcher.stop(); } catch { /* ignore */ }
          try { execHubRef.collab.releaseDispatcherLease(slotRef.slotId, slotRef.instanceId); } catch { /* ignore */ }
          if (ownsRef) {
            try { execHubRef.close(); } catch { /* ignore */ }
          }
        });

      return {
        ok: true,
        dryRun: false,
        background: true,
        accepted: true,
        outcome: 'dispatched_background',
        taskId: task.id,
        executorAgentId: execHub.auth.agentId,
        reviewerAgentId: rawReviewer,
        adapter: adapterName,
        reviewerAdapter: reviewerAdapterName,
        heterogeneousReview: Boolean(reviewerAdapterName && reviewerAdapterName !== adapterName),
        mesh: {
          ...meshInfo,
          slotId: dispatchSlot.slotId,
        },
        progress: progressTracker.getState(),
      };
    }

    try {
      const result = await dispatcher.dispatchTask(task.id);
      return {
        ok: result.outcome === 'succeeded',
        dryRun: false,
        background: false,
        taskId: task.id,
        executorAgentId: execHub.auth.agentId,
        reviewerAgentId: rawReviewer,
        adapter: adapterName,
        reviewerAdapter: reviewerAdapterName,
        heterogeneousReview: Boolean(reviewerAdapterName && reviewerAdapterName !== adapterName),
        mesh: {
          ...meshInfo,
          slotId: dispatchSlot.slotId,
        },
        ...result,
      };
    } finally {
      dispatcher.stop();
    }
  } finally {
    if (!handedOffToBackground) {
      if (dispatchSlot) {
        try {
          execHub.collab.releaseDispatcherLease(dispatchSlot.slotId, dispatchSlot.instanceId);
        } catch {
          // Ignore cleanup errors on shutdown.
        }
      }
      if (ownsExecHub) execHub.close();
    }
  }
}

/**
 * Read live progress & sanitized log tail for a single visible task.
 * Strictly enforces MemoryPolicy via `hub.getTask(taskId)` (private/restricted
 * tasks remain hidden even from admin).
 */
export function getDirectTaskProgress(hub, taskId, { tailLines = 40, sinceSeq = 0 } = {}) {
  if (!hub) throw makeError('BAD_REQUEST', 'Authenticated hub instance is required');
  const id = String(taskId ?? '').trim();
  if (!id) throw makeError('BAD_REQUEST', 'taskId is required');
  const task = hub.getTask(id);
  if (!task) {
    throw makeError('NOT_FOUND', `Task not found: ${id}`);
  }
  const progress = readTaskProgress(hub.store?.dbPath, task.id, { tailLines, sinceSeq });
  return {
    task: {
      id: task.id,
      title: task.title,
      status: task.status,
      version: task.version,
      attemptCount: task.attemptCount,
      maxAttempts: task.maxAttempts,
      ownerAgentId: task.ownerAgentId,
      assigneeAgentId: task.assigneeAgentId,
      reviewerAgentId: task.reviewerAgentId,
      worktreeBranch: task.worktreeBranch,
      worktreePath: task.worktreePath,
      baseCommit: task.baseCommit,
      headCommit: task.headCommit,
      lastError: task.lastError,
      resultSummary: task.resultSummary,
      reviewResult: task.reviewResult,
      updatedAt: task.updatedAt,
    },
    active: Boolean(progress.state?.active),
    progress: progress.state,
    events: progress.events,
    totalLines: progress.totalLines,
    lastSeq: progress.lastSeq,
    elapsedMs: progress.elapsedMs,
    hasMore: progress.hasMore,
  };
}

/**
 * List active and recent dispatched task runs visible to the authenticated hub
 * principal (policy-filtered per task so private/restricted tasks never leak).
 */
export function listVisibleDispatchProgress(hub, { limit = 20, activeOnly = false } = {}) {
  if (!hub) throw makeError('BAD_REQUEST', 'Authenticated hub instance is required');
  const rawList = listDispatchProgress(hub.store?.dbPath, { limit: Math.max(limit * 3, 30), activeOnly });
  const visible = [];
  for (const item of rawList) {
    let task;
    try {
      task = hub.getTask(item.taskId);
    } catch {
      continue;
    }
    if (!task) continue;
    visible.push({
      ...item,
      taskStatus: task.status,
      taskVersion: task.version,
      attemptCount: task.attemptCount,
      maxAttempts: task.maxAttempts,
      branch: item.branch ?? task.worktreeBranch ?? null,
      worktreePath: item.worktreePath ?? task.worktreePath ?? null,
    });
    if (visible.length >= limit) break;
  }
  return visible;
}

export { requestDispatchCancel };
