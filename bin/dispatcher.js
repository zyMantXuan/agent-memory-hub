#!/usr/bin/env node
// Lightweight Phase 3 task dispatcher runner with git worktree isolation and
// headless CLI execution + independent read-only review.
// Requires an authenticated AGENT_MEMORY_TOKEN (never prints tokens).
import process from 'node:process';
import { createClaudeExecutorAdapter, createClaudeReviewerAdapter, detectClaudeBinary } from '../src/adapters.js';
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
  const token = flag('--token', process.env.AGENT_MEMORY_TOKEN ?? '').trim();
  if (!token) {
    console.error('Error: AGENT_MEMORY_TOKEN (or --token) is required; unauthenticated dispatcher is disabled.');
    process.exitCode = 1;
    return;
  }

  const dbPath = resolveDbPath(flag('--db', process.env.AGENT_MEMORY_DB));
  const dispatcherId = flag('--id', process.env.AGENT_MEMORY_DISPATCHER_ID ?? 'default');
  const repoPath = flag('--repo', process.env.AGENT_MEMORY_DISPATCH_REPO ?? '');
  const baseBranch = flag('--base-branch', process.env.AGENT_MEMORY_DISPATCH_BASE_BRANCH ?? 'main');
  const worktreesRoot = flag('--worktrees-root', process.env.AGENT_MEMORY_WORKTREES_ROOT ?? '');
  const adapterKind = String(flag('--adapter', process.env.AGENT_MEMORY_DISPATCH_ADAPTER ?? 'claude')).toLowerCase();
  const claudeBin = flag('--claude-bin', process.env.AGENT_MEMORY_CLAUDE_BIN ?? '') || detectClaudeBinary();
  const reviewerAgentId = flag('--reviewer-agent', process.env.AGENT_MEMORY_REVIEWER_AGENT ?? '');
  const timeoutMs = Number(flag('--timeout-ms', process.env.AGENT_MEMORY_DISPATCH_TIMEOUT_MS ?? 300_000));
  const maxConcurrency = Number(flag('--concurrency', process.env.AGENT_MEMORY_DISPATCH_CONCURRENCY ?? 1));
  const pollIntervalMs = Number(flag('--poll-ms', process.env.AGENT_MEMORY_DISPATCH_POLL_MS ?? 3000));
  const once = hasFlag('--once');
  const noReview = hasFlag('--no-review');

  let worktreeManager = null;
  let validatedRepo = null;
  if (repoPath) {
    worktreeManager = new GitWorktreeManager({ worktreesRoot: worktreesRoot || undefined });
    const inspected = await worktreeManager.inspectRepo(repoPath, baseBranch);
    validatedRepo = inspected.repoRoot;
  }

  const hub = new SharedMemoryHub({ dbPath, token });

  let executor = null;
  if (adapterKind === 'claude') {
    if (!claudeBin) {
      hub.close();
      console.error('Error: Claude Code binary not found. Pass --claude-bin or set --adapter=none.');
      process.exitCode = 1;
      return;
    }
    executor = createClaudeExecutorAdapter({
      binaryPath: claudeBin,
      timeoutMs,
      worktreeManager,
    });
  } else if (adapterKind !== 'none') {
    hub.close();
    console.error(`Error: Unsupported --adapter "${adapterKind}". Supported: claude, none.`);
    process.exitCode = 1;
    return;
  }

  let reviewer = null;
  if (!noReview && reviewerAgentId) {
    if (reviewerAgentId.toLowerCase() === hub.auth.agentId) {
      hub.close();
      console.error(`Error: --reviewer-agent (${reviewerAgentId}) must differ from authenticated executor (${hub.auth.agentId}).`);
      process.exitCode = 1;
      return;
    }
    reviewer = createClaudeReviewerAdapter({
      reviewerAgentId,
      binaryPath: claudeBin,
      timeoutMs,
    });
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
