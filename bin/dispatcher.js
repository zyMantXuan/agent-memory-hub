#!/usr/bin/env node
// Lightweight Phase 3/4A task dispatcher runner with git worktree isolation,
// single-task direct dispatch (`--task <id>` + `--dry-run`), headless CLI
// execution + independent read-only review, and automatic inbox notifications.
// Requires an authenticated AGENT_MEMORY_TOKEN or --token-file (never prints tokens).
import process from 'node:process';
import {
  createAdapterRegistry,
  detectAgyBinary,
  detectClaudeBinary,
  detectCodexBinary,
  detectDshInstallation,
  resolveAdapterForAgent,
} from '../src/adapters.js';
import {
  loadDirectDispatchConfigFromEnv,
  parseAllowedRepos,
  readTokenFile,
  runDirectTaskDispatch,
} from '../src/direct-dispatch.js';
import { TaskDispatcher } from '../src/dispatcher.js';
import { SharedMemoryHub } from '../src/hub.js';
import { resolveDbPath } from '../src/paths.js';
import { GitWorktreeManager } from '../src/worktree.js';

function flag(name, fallback = null) {
  const idx = process.argv.indexOf(name);
  if (idx >= 0 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')) {
    return process.argv[idx + 1];
  }
  const prefixed = process.argv.find((arg) => arg.startsWith(`${name}=`));
  return prefixed ? prefixed.slice(name.length + 1) : fallback;
}

const hasFlag = (name) => process.argv.includes(name);

async function main() {
  const tokenFile = flag('--token-file', process.env.AGENT_MEMORY_TOKEN_FILE ?? '');
  let token = flag('--token', process.env.AGENT_MEMORY_TOKEN ?? '').trim();
  if (!token && tokenFile) {
    token = readTokenFile(tokenFile);
  }
  if (!token) {
    console.error('Error: AGENT_MEMORY_TOKEN (or --token / --token-file) is required; unauthenticated dispatcher is disabled.');
    process.exitCode = 1;
    return;
  }

  const dbPath = resolveDbPath(flag('--db', process.env.AGENT_MEMORY_DB));
  const configFile = flag('--config', process.env.AGENT_MEMORY_DISPATCH_CONFIG_FILE ?? '');
  const dispatcherId = flag('--id', process.env.AGENT_MEMORY_DISPATCHER_ID ?? 'default');
  const taskId = flag('--task', '').trim();
  const repoPath = flag('--repo', process.env.AGENT_MEMORY_DISPATCH_REPO ?? '');
  const allowedReposRaw = flag('--allowed-repos', process.env.AGENT_MEMORY_DISPATCH_ALLOWED_REPOS ?? '');
  const baseBranch = flag('--base-branch', process.env.AGENT_MEMORY_DISPATCH_BASE_BRANCH ?? 'main');
  const worktreesRoot = flag('--worktrees-root', process.env.AGENT_MEMORY_WORKTREES_ROOT ?? '');
  const adapterKind = String(flag('--adapter', process.env.AGENT_MEMORY_DISPATCH_ADAPTER ?? 'auto')).toLowerCase();
  const reviewerAdapterKind = String(flag('--reviewer-adapter', 'auto')).toLowerCase();
  const claudeBin = flag('--claude-bin', process.env.AGENT_MEMORY_CLAUDE_BIN ?? '') || detectClaudeBinary();
  const codexBin = flag('--codex-bin', process.env.AGENT_MEMORY_CODEX_BIN ?? '') || detectCodexBinary();
  const dshDir = flag('--dsh-dir', process.env.AGENT_MEMORY_DSH_DIR ?? '') || detectDshInstallation()?.baseDir || null;
  const agyBin = flag('--agy-bin', process.env.AGENT_MEMORY_AGY_BIN ?? '') || detectAgyBinary();
  const executorAgentId = flag('--executor-agent', process.env.AGENT_MEMORY_DISPATCH_EXECUTOR_AGENT ?? '');
  const reviewerAgentId = flag('--reviewer-agent', process.env.AGENT_MEMORY_REVIEWER_AGENT ?? '');
  const timeoutMs = Number(flag('--timeout-ms', process.env.AGENT_MEMORY_DISPATCH_TIMEOUT_MS ?? 300_000));
  const maxBudgetRaw = flag('--max-budget-usd', process.env.AGENT_MEMORY_DISPATCH_MAX_BUDGET_USD ?? '');
  const maxBudgetUsd = maxBudgetRaw ? Number(maxBudgetRaw) : null;
  const maxDepthRaw = flag('--max-depth', process.env.AGENT_MEMORY_DISPATCH_MAX_DEPTH ?? '');
  const maxConcurrentRaw = flag('--max-concurrent', process.env.AGENT_MEMORY_DISPATCH_MAX_CONCURRENT ?? '');
  const maxConcurrency = Number(flag('--concurrency', process.env.AGENT_MEMORY_DISPATCH_CONCURRENCY ?? 1));
  const pollIntervalMs = Number(flag('--poll-ms', process.env.AGENT_MEMORY_DISPATCH_POLL_MS ?? 3000));
  const once = hasFlag('--once');
  const dryRun = hasFlag('--dry-run');
  const noReview = hasFlag('--no-review');
  const cleanupOnSuccess = hasFlag('--cleanup-on-success');
  const noNotify = hasFlag('--no-notify');

  const hub = new SharedMemoryHub({ dbPath, token });

  // Phase 4A/4C: targeted single-task direct dispatch (--task <id>)
  if (taskId) {
    try {
      const envCfg = loadDirectDispatchConfigFromEnv(process.env, { configFile: configFile || null });
      const allowedRepos = parseAllowedRepos(allowedReposRaw || repoPath || envCfg.allowedRepos);
      const result = await runDirectTaskDispatch({
        hub,
        taskId,
        config: {
          ...envCfg,
          allowedRepos,
          defaultRepoPath: repoPath || envCfg.defaultRepoPath,
          defaultBaseBranch: baseBranch,
          worktreesRoot: worktreesRoot || envCfg.worktreesRoot,
          defaultAdapter: adapterKind,
          claudeBin: claudeBin || envCfg.claudeBin,
          codexBin: codexBin || envCfg.codexBin,
          dshDir: dshDir || envCfg.dshDir,
          agyBin: agyBin || envCfg.agyBin,
          defaultReviewerAgentId: reviewerAgentId || envCfg.defaultReviewerAgentId,
          timeoutMs,
          maxBudgetUsd: maxBudgetUsd ?? envCfg.maxBudgetUsd,
          ...(maxDepthRaw ? { maxDepth: Number(maxDepthRaw) } : {}),
          ...(maxConcurrentRaw ? { maxConcurrentDispatches: Number(maxConcurrentRaw) } : {}),
        },
        options: {
          repoPath: repoPath || undefined,
          baseBranch,
          adapter: adapterKind,
          reviewerAdapter: reviewerAdapterKind,
          executorAgentId: executorAgentId || undefined,
          reviewerAgentId: reviewerAgentId || undefined,
          noReview,
          timeoutMs,
          maxBudgetUsd,
          cleanupWorktreeOnSuccess: cleanupOnSuccess,
          notifyInbox: !noNotify,
          dryRun,
          onProgressEvent: dryRun
            ? null
            : (ev) => {
                process.stderr.write(`[${ev.stage}] ${ev.text}\n`);
              },
        },
      });
      console.log(JSON.stringify({ mode: dryRun ? 'direct-dry-run' : 'direct-task', ...result }, null, 2));
      if (!result.ok && !dryRun) process.exitCode = 1;
    } finally {
      hub.close();
    }
    return;
  }

  let worktreeManager = null;
  let validatedRepo = null;
  if (repoPath) {
    worktreeManager = new GitWorktreeManager({ worktreesRoot: worktreesRoot || undefined });
    const inspected = await worktreeManager.inspectRepo(repoPath, baseBranch);
    validatedRepo = inspected.repoRoot;
  }

  const registry = createAdapterRegistry();
  const resolvedAdapterKind = adapterKind === 'auto'
    ? resolveAdapterForAgent(hub.auth.agentId, 'claude')
    : adapterKind;
  const adapterSpec = resolvedAdapterKind === 'none' ? null : registry.get(resolvedAdapterKind);
  if (resolvedAdapterKind !== 'none' && !adapterSpec) {
    hub.close();
    console.error(`Error: Unsupported --adapter "${resolvedAdapterKind}". Supported: ${registry.list().join(', ')}, auto, none.`);
    process.exitCode = 1;
    return;
  }

  const binOpts = { claudeBin, codexBin, dshDir, agyBin, worktreeManager };

  let executor = null;
  if (adapterSpec) {
    if (!adapterSpec.isConfigured(binOpts)) {
      hub.close();
      console.error(`Error: Adapter "${resolvedAdapterKind}" binary not found. Pass --claude-bin / --codex-bin / --dsh-dir / --agy-bin or set --adapter=none.`);
      process.exitCode = 1;
      return;
    }
    executor = adapterSpec.createExecutor({
      ...binOpts,
      timeoutMs,
      maxBudgetUsd,
      worktreeManager,
    });
  }

  let reviewer = null;
  if (!noReview && reviewerAgentId) {
    if (reviewerAgentId.toLowerCase() === hub.auth.agentId) {
      hub.close();
      console.error(`Error: --reviewer-agent (${reviewerAgentId}) must differ from authenticated executor (${hub.auth.agentId}).`);
      process.exitCode = 1;
      return;
    }
    const revAdapterName = reviewerAdapterKind === 'auto'
      ? resolveAdapterForAgent(reviewerAgentId, resolvedAdapterKind)
      : reviewerAdapterKind;
    const preferredRevSpec = revAdapterName === 'none' ? null : registry.get(revAdapterName);
    const activeRevSpec = preferredRevSpec && preferredRevSpec.isConfigured(binOpts) ? preferredRevSpec : adapterSpec;
    reviewer = activeRevSpec
      ? activeRevSpec.createReviewer({
          ...binOpts,
          reviewerAgentId,
          timeoutMs,
          maxBudgetUsd,
        })
      : null;
  }

  const dispatcher = new TaskDispatcher({
    hub,
    dispatcherId,
    pollIntervalMs,
    maxConcurrency,
    defaultRepoPath: validatedRepo,
    defaultBaseBranch: baseBranch,
    allowedRepos: validatedRepo ? [validatedRepo] : [],
    worktreeManager,
    executor,
    reviewer,
    cleanupWorktreeOnSuccess: cleanupOnSuccess,
    notifyInbox: !noNotify,
    onLog: (entry) => console.log(JSON.stringify(entry)),
  });

  if (once) {
    try {
      const result = await dispatcher.pollOnce();
      console.log(JSON.stringify({ ok: true, mode: 'once', agent: hub.auth.agentId, repo: validatedRepo, ...result }, null, 2));
    } finally {
      dispatcher.stop();
      hub.close();
    }
    return;
  }

  console.log(JSON.stringify({
    ok: true,
    mode: 'daemon',
    dispatcherId,
    agent: hub.auth.agentId,
    repo: validatedRepo,
    baseBranch,
    adapter: adapterKind,
    reviewerAgentId: reviewer?.reviewerAgentId ?? null,
    maxConcurrency,
    pollIntervalMs,
  }));

  const shutdown = () => {
    dispatcher.stop();
    hub.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  dispatcher.start();
}

main().catch((error) => {
  console.error('Dispatcher failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
