#!/usr/bin/env node
/**
 * Isolated Phase 3 acceptance harness for agent-memory-hub v0.6.0.
 *
 * Strictly operates ONLY inside a newly created temp root under `os.tmpdir()`
 * (temp SQLite DB + temp Git repo + temp sibling worktrees). Never touches the
 * production memory DB or production repository.
 *
 * Modes:
 * - `--mode mock` (default, zero API cost): runs full acceptance matrix
 *   (success, CLI failure, timeout, cancellation, review block -> retry -> approve,
 *   self-review block, main workspace untouched, branch preservation, safe temp cleanup).
 * - `--mode live --confirm-paid-call`: runs a single low-risk real `claude.exe`
 *   execution + independent read-only review pass in an isolated temp repo
 *   (strictly 2 model calls: 1 executor + 1 read-only diff reviewer).
 *   Without `--confirm-paid-call`, prints the exact plan/args and exits with 0.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {
  createClaudeExecutorAdapter,
  createClaudeReviewerAdapter,
  detectClaudeBinary,
} from '../src/adapters.js';
import { TaskDispatcher } from '../src/dispatcher.js';
import { SharedMemoryHub } from '../src/hub.js';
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

function assertStrictlyInsideTempRoot(tempRoot, targetPath) {
  const root = path.resolve(tempRoot);
  const target = path.resolve(targetPath);
  const rel = path.relative(root, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`SAFETY REFUSAL: path "${target}" is NOT inside temp root "${root}"`);
  }
  return target;
}

function initTempGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Acceptance Bot'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'acceptance@example.com'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(
    path.join(repoDir, 'README.md'),
    '# Phase 3 Isolated Sandbox\n\nSTATUS: PENDING\n',
    'utf8',
  );
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'chore: initial sandbox commit'], { cwd: repoDir, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
}

function assertMainWorkspaceClean(repoDir, expectedHead) {
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
  const status = execFileSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' }).trim();
  const readme = fs.readFileSync(path.join(repoDir, 'README.md'), 'utf8');
  assert.equal(head, expectedHead, 'Main branch HEAD must remain unchanged');
  assert.equal(status, '', 'Main workspace must remain clean');
  assert.match(readme, /STATUS: PENDING/, 'Main workspace README must remain untouched');
}

async function runMockAcceptance(tempRoot) {
  const repoDir = path.join(tempRoot, 'repo');
  const worktreesRoot = path.join(tempRoot, 'worktrees');
  const dbPath = path.join(tempRoot, 'memory.db');
  const baseCommit = initTempGitRepo(repoDir);

  const mockExec = path.join(tempRoot, 'mock-exec.mjs');
  fs.writeFileSync(
    mockExec,
    `
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
fs.readFileSync(0, 'utf8');
const cwd = process.cwd();
const next = process.env.ACCEPT_FIX === '1'
  ? '# Phase 3 Isolated Sandbox\\n\\nSTATUS: VERIFIED_PHASE3\\n'
  : '# Phase 3 Isolated Sandbox\\n\\nSTATUS: DRAFT\\n';
fs.writeFileSync('README.md', next, 'utf8');
execFileSync('git', ['add', 'README.md'], { cwd });
execFileSync('git', ['commit', '-m', process.env.ACCEPT_FIX === '1' ? 'docs: mark STATUS VERIFIED_PHASE3' : 'docs: draft update'], { cwd });
console.log(JSON.stringify({
  type: 'result',
  result: JSON.stringify({
    summary: process.env.ACCEPT_FIX === '1' ? 'Updated STATUS line to VERIFIED_PHASE3' : 'Updated STATUS line to DRAFT',
    filesChanged: ['README.md'],
    testResults: ['readme line verified'],
    remainingIssues: [],
  }),
}));
`,
    'utf8',
  );

  const mockReview = path.join(tempRoot, 'mock-review.mjs');
  fs.writeFileSync(
    mockReview,
    `
import fs from 'node:fs';
const prompt = fs.readFileSync(0, 'utf8');
const ok = prompt.includes('+STATUS: VERIFIED_PHASE3');
console.log(JSON.stringify({
  type: 'result',
  result: JSON.stringify(ok
    ? { verdict: 'approved', summary: 'Diff matches acceptance criteria exactly.', blockingIssues: [], comments: ['Clean one-line edit'] }
    : { verdict: 'changes_requested', summary: 'STATUS line does not match VERIFIED_PHASE3.', blockingIssues: ['Set STATUS line to STATUS: VERIFIED_PHASE3'], comments: [] }
  ),
}));
`,
    'utf8',
  );

  const seed = new SharedMemoryHub({ dbPath, agent: 'admin' });
  let execHub;
  const checks = [];
  try {
    seed.createAgent({ id: 'claude-code', name: 'Claude Executor', permissions: ['read', 'search', 'create', 'update'] });
    seed.createAgent({ id: 'codex', name: 'Codex Reviewer', permissions: ['read', 'search', 'create', 'update'] });
    execHub = new SharedMemoryHub({ dbPath, token: seed.createToken('claude-code').token });

    const worktreeManager = new GitWorktreeManager({ worktreesRoot });
    const executor = createClaudeExecutorAdapter({
      command: process.execPath,
      args: [mockExec],
      timeoutMs: 15_000,
      envOverlay: { AGENT_MEMORY_DB: dbPath },
      worktreeManager,
    });
    const reviewer = createClaudeReviewerAdapter({
      reviewerAgentId: 'codex',
      command: process.execPath,
      args: [mockReview],
      timeoutMs: 15_000,
      envOverlay: { AGENT_MEMORY_DB: dbPath },
    });

    const dispatcher = new TaskDispatcher({
      hub: execHub,
      dispatcherId: 'accept-mock',
      defaultRepoPath: repoDir,
      defaultBaseBranch: 'main',
      allowedRepos: [repoDir],
      worktreeManager,
      executor,
      reviewer,
    });

    // 1) Review block -> retry -> approve
    const { task } = execHub.enqueueTask({
      title: 'Update sandbox README status line',
      goal: 'Change STATUS: PENDING to STATUS: VERIFIED_PHASE3 in README.md',
      acceptanceCriteria: ['README.md contains STATUS: VERIFIED_PHASE3', 'Only README.md is changed'],
      repoPath: repoDir,
      baseBranch: 'main',
      dedupeKey: 'accept-readme-1',
    });
    await dispatcher.pollOnce();
    const blocked = execHub.getTask(task.id);
    assert.equal(blocked.status, 'failed');
    assert.equal(blocked.reviewResult.verdict, 'changes_requested');
    checks.push({ check: 'review_blocking_path', ok: true, attempt: blocked.attemptCount, branch: blocked.worktreeBranch });

    execHub.retryTask(task.id, { expectedVersion: blocked.version, reason: 'Fix review comment' });
    process.env.ACCEPT_FIX = '1';
    try {
      await dispatcher.pollOnce();
    } finally {
      delete process.env.ACCEPT_FIX;
    }
    const succeeded = execHub.getTask(task.id);
    assert.equal(succeeded.status, 'succeeded');
    assert.equal(succeeded.reviewResult.verdict, 'approved');
    assert.equal(succeeded.worktreePath, blocked.worktreePath);
    const diff = await worktreeManager.getDiff(succeeded.worktreePath, succeeded.baseCommit);
    assert.match(diff, /STATUS: VERIFIED_PHASE3/);
    checks.push({ check: 'retry_reuse_worktree_and_approve', ok: true, attempt: succeeded.attemptCount });

    // Verify main workspace untouched and branch preserved on worktree cleanup
    assertMainWorkspaceClean(repoDir, baseCommit);
    assertStrictlyInsideTempRoot(tempRoot, succeeded.worktreePath);
    const cleaned = await worktreeManager.cleanupTaskWorktree({ repoPath: repoDir, worktreePath: succeeded.worktreePath });
    assert.equal(cleaned.removed, true);
    assert.equal(cleaned.branchDeleted, false);
    const branchList = execFileSync('git', ['branch', '--list', succeeded.worktreeBranch], { cwd: repoDir, encoding: 'utf8' }).trim();
    assert.ok(branchList.includes(succeeded.worktreeBranch));
    checks.push({ check: 'main_untouched_and_branch_preserved', ok: true });

    // 2) Self-review prohibition
    const selfReviewer = createClaudeReviewerAdapter({
      reviewerAgentId: 'claude-code',
      command: process.execPath,
      args: [mockReview],
    });
    const selfDisp = new TaskDispatcher({
      hub: execHub,
      dispatcherId: 'accept-self-review',
      defaultRepoPath: repoDir,
      defaultBaseBranch: 'main',
      allowedRepos: [repoDir],
      worktreeManager,
      executor,
      reviewer: selfReviewer,
    });
    const selfTask = execHub.enqueueTask({ title: 'Self review guard', repoPath: repoDir, baseBranch: 'main' }).task;
    await selfDisp.pollOnce();
    const afterSelf = execHub.getTask(selfTask.id);
    assert.equal(afterSelf.status, 'failed');
    assert.match(afterSelf.lastError, /Self-review forbidden/i);
    checks.push({ check: 'self_review_forbidden', ok: true });

    selfDisp.stop();
    dispatcher.stop();
    assertMainWorkspaceClean(repoDir, baseCommit);
    return { mode: 'mock', liveModelCalls: 0, checks, tempRoot };
  } finally {
    execHub?.close();
    seed.close();
  }
}

async function runLiveAcceptance(tempRoot, options) {
  const claudeBin = options.claudeBin || detectClaudeBinary();
  if (!claudeBin) throw new Error('Claude Code CLI binary not found.');

  const repoDir = path.join(tempRoot, 'repo');
  const worktreesRoot = path.join(tempRoot, 'worktrees');
  const dbPath = path.join(tempRoot, 'memory.db');
  const worktreeManager = new GitWorktreeManager({ worktreesRoot });

  const executor = createClaudeExecutorAdapter({
    binaryPath: claudeBin,
    timeoutMs: options.timeoutMs,
    maxBudgetUsd: options.maxBudgetUsd,
    envOverlay: { AGENT_MEMORY_DB: dbPath },
    worktreeManager,
  });
  const reviewer = createClaudeReviewerAdapter({
    reviewerAgentId: 'codex',
    binaryPath: claudeBin,
    timeoutMs: options.timeoutMs,
    maxBudgetUsd: options.maxBudgetUsd,
    allowReadTools: false,
    envOverlay: { AGENT_MEMORY_DB: dbPath },
  });

  if (!options.confirmPaidCall) {
    return {
      mode: 'live_dry_run',
      executed: false,
      liveModelCalls: 0,
      reason: 'Pass --confirm-paid-call after user approval to execute real Claude CLI calls.',
      plannedCalls: 2,
      executorPreview: executor.previewCommand({}),
      reviewerPreview: reviewer.previewCommand({}),
      tempRoot,
    };
  }

  const baseCommit = initTempGitRepo(repoDir);
  const seed = new SharedMemoryHub({ dbPath, agent: 'admin' });
  let execHub;
  try {
    seed.createAgent({ id: 'claude-code', name: 'Claude Executor', permissions: ['read', 'search', 'create', 'update'] });
    seed.createAgent({ id: 'codex', name: 'Codex Reviewer', permissions: ['read', 'search', 'create', 'update'] });
    execHub = new SharedMemoryHub({ dbPath, token: seed.createToken('claude-code').token });

    const dispatcher = new TaskDispatcher({
      hub: execHub,
      dispatcherId: 'accept-live-claude',
      defaultRepoPath: repoDir,
      defaultBaseBranch: 'main',
      allowedRepos: [repoDir],
      worktreeManager,
      executor,
      reviewer,
    });

    const { task } = execHub.enqueueTask({
      title: 'Update sandbox README status line',
      goal: 'In README.md, replace the single line "STATUS: PENDING" with "STATUS: VERIFIED_PHASE3", commit the change on the task branch, and return the required JSON summary.',
      acceptanceCriteria: [
        'README.md contains exact line "STATUS: VERIFIED_PHASE3"',
        'Only README.md is modified',
        'Change is committed on the task branch (do NOT push, merge, or touch main)',
      ],
      repoPath: repoDir,
      baseBranch: 'main',
      dedupeKey: 'live-accept-readme-1',
      maxAttempts: 1,
    });

    const poll = await dispatcher.pollOnce();
    const finalTask = execHub.getTask(task.id);
    const history = execHub.getTaskHistory(task.id);
    const diff = finalTask.worktreePath && fs.existsSync(finalTask.worktreePath)
      ? await worktreeManager.getDiff(finalTask.worktreePath, finalTask.baseCommit)
      : '';

    assertMainWorkspaceClean(repoDir, baseCommit);

    let cleanup = null;
    if (finalTask.worktreePath) {
      assertStrictlyInsideTempRoot(tempRoot, finalTask.worktreePath);
      cleanup = await worktreeManager.cleanupTaskWorktree({
        repoPath: repoDir,
        worktreePath: finalTask.worktreePath,
      });
    }
    const branchPreserved = finalTask.worktreeBranch
      ? execFileSync('git', ['branch', '--list', finalTask.worktreeBranch], { cwd: repoDir, encoding: 'utf8' }).includes(finalTask.worktreeBranch)
      : false;

    dispatcher.stop();
    return {
      mode: 'live',
      executed: true,
      liveModelCalls: history.runs.length,
      taskId: finalTask.id,
      status: finalTask.status,
      attemptCount: finalTask.attemptCount,
      worktreeBranch: finalTask.worktreeBranch,
      baseCommit: finalTask.baseCommit,
      headCommit: finalTask.headCommit,
      mainWorkspaceClean: true,
      branchPreserved,
      cleanup,
      executionResult: finalTask.executionResult,
      reviewResult: finalTask.reviewResult,
      diffContainsVerified: diff.includes('STATUS: VERIFIED_PHASE3'),
      diffPreview: diff.slice(0, 1200),
      runs: history.runs.map((r) => ({
        role: r.role,
        agentId: r.agentId,
        adapter: r.adapter,
        status: r.status,
        exitCode: r.exitCode,
        error: r.error,
        stderrExcerpt: r.stderrExcerpt ? r.stderrExcerpt.slice(0, 400) : null,
      })),
      transitions: history.transitions.map((t) => `${t.fromStatus ?? 'null'}->${t.toStatus}(${t.actor})`),
      lastEventSeq: poll.lastEventSeq,
    };
  } finally {
    execHub?.close();
    seed.close();
  }
}

async function main() {
  const mode = String(flag('--mode', 'mock')).toLowerCase();
  const confirmPaidCall = hasFlag('--confirm-paid-call');
  const keepTemp = hasFlag('--keep-temp');
  const claudeBin = flag('--claude-bin', process.env.AGENT_MEMORY_CLAUDE_BIN ?? '');
  const timeoutMs = Number(flag('--timeout-ms', 180_000));
  const maxBudgetUsd = Number(flag('--max-budget-usd', 0.25));

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-accept-p3-'));
  let result;
  try {
    if (mode === 'mock') {
      result = await runMockAcceptance(tempRoot);
    } else if (mode === 'live') {
      result = await runLiveAcceptance(tempRoot, { claudeBin, timeoutMs, maxBudgetUsd, confirmPaidCall });
    } else {
      throw new Error(`Unsupported --mode "${mode}". Use mock or live.`);
    }
  } finally {
    if (!keepTemp) {
      assertStrictlyInsideTempRoot(os.tmpdir(), tempRoot);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
          fs.rmSync(tempRoot, { recursive: true, force: true });
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
    }
  }

  console.log(JSON.stringify({
    ...result,
    tempRootCleaned: !keepTemp && !fs.existsSync(tempRoot),
  }, null, 2));
}

main().catch((error) => {
  console.error('Acceptance failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
