import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createClaudeExecutorAdapter,
  createClaudeReviewerAdapter,
  extractStructuredJson,
  runSubprocess,
} from '../src/adapters.js';
import { TaskDispatcher } from '../src/dispatcher.js';
import { SharedMemoryHub } from '../src/hub.js';
import { GitWorktreeManager } from '../src/worktree.js';

const dispatcherBin = fileURLToPath(new URL('../bin/dispatcher.js', import.meta.url));

async function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-wt-'));
  try {
    return await fn(dir);
  } finally {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }
}

function initTempGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test Bot'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Temp Repo\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
}

test('runSubprocess enforces timeout, AbortSignal cancellation, output cap, no shell injection and token redaction', async () => {
  await withTempDir(async (dir) => {
    // 1) Timeout kills slow process
    const timedOut = await runSubprocess({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => console.log("late"), 5000)'],
      cwd: dir,
      timeoutMs: 180,
    });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.timedOut, true);

    // 2) AbortSignal cancels process
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 120);
    const aborted = await runSubprocess({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => console.log("never"), 5000)'],
      cwd: dir,
      timeoutMs: 5000,
      signal: controller.signal,
    });
    assert.equal(aborted.ok, false);
    assert.equal(aborted.cancelled, true);

    // 3) Output cap prevents unbounded buffering
    const capped = await runSubprocess({
      command: process.execPath,
      args: ['-e', 'process.stdout.write("A".repeat(4096))'],
      cwd: dir,
      maxOutputBytes: 256,
    });
    assert.equal(capped.ok, true);
    assert.equal(capped.stdoutTruncated, true);
    assert.ok(capped.stdout.length <= 256);

    // 4) Shell metacharacters are passed literally (shell: false), AGENT_MEMORY_TOKEN is stripped, secrets redacted
    const saved = process.env.AGENT_MEMORY_TOKEN;
    process.env.AGENT_MEMORY_TOKEN = 'amem_should_not_leak_1234567890';
    try {
      const safe = await runSubprocess({
        command: process.execPath,
        args: ['-e', 'console.log(JSON.stringify({ arg: process.argv[1], hasTok: Boolean(process.env.AGENT_MEMORY_TOKEN), leak: "sk-secretkey123456789012345" }))', '; echo INJECTED && whoami'],
        cwd: dir,
      });
      assert.equal(safe.ok, true);
      const parsed = JSON.parse(safe.stdout);
      assert.equal(parsed.arg, '; echo INJECTED && whoami');
      assert.equal(parsed.hasTok, false);
      assert.equal(parsed.leak, '[REDACTED_API_KEY]');
    } finally {
      if (saved === undefined) delete process.env.AGENT_MEMORY_TOKEN;
      else process.env.AGENT_MEMORY_TOKEN = saved;
    }
  });
});

test('extractStructuredJson parses raw JSON, Claude CLI envelope and fenced JSON blocks', () => {
  const envelope = JSON.stringify({
    type: 'result',
    result: 'Here is the review:\n```json\n{"verdict":"approved","summary":"All good","blockingIssues":[],"comments":[]}\n```',
  });
  const parsed = extractStructuredJson(envelope);
  assert.equal(parsed.verdict, 'approved');
  assert.equal(parsed.summary, 'All good');
});

test('Phase 3B end-to-end: isolated git worktree execution, independent read-only review, retry recovery and branch preservation', async () => {
  await withTempDir(async (dir) => {
    const repoDir = path.join(dir, 'repo');
    const worktreesRoot = path.join(dir, 'worktrees');
    const dbPath = path.join(dir, 'memory.db');
    const baseCommit = initTempGitRepo(repoDir);

    // Mock headless CLI executor script (simulates claude -p --output-format json)
    const mockExecScript = path.join(dir, 'mock-executor.mjs');
    fs.writeFileSync(
      mockExecScript,
      `
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const stdin = fs.readFileSync(0, 'utf8');
const cwd = process.cwd();
const marker = process.env.MOCK_FIX === '1' ? 'export const ok = true; // fixed\\n' : 'export const ok = true;\\n';
fs.writeFileSync('feature.js', marker, 'utf8');
execFileSync('git', ['add', 'feature.js'], { cwd });
execFileSync('git', ['commit', '-m', process.env.MOCK_FIX === '1' ? 'fix review issue' : 'add feature'], { cwd });
const output = {
  summary: process.env.MOCK_FIX === '1' ? 'Addressed reviewer feedback in feature.js' : 'Implemented feature.js',
  filesChanged: ['feature.js'],
  testResults: ['unit: passed'],
  remainingIssues: [],
};
console.log(JSON.stringify({ type: 'result', result: JSON.stringify(output) }));
`,
      'utf8',
    );

    // Mock independent read-only reviewer script
    const mockReviewScript = path.join(dir, 'mock-reviewer.mjs');
    fs.writeFileSync(
      mockReviewScript,
      `
import fs from 'node:fs';
const prompt = fs.readFileSync(0, 'utf8');
const hasFixed = prompt.includes('// fixed');
const verdict = hasFixed
  ? { verdict: 'approved', summary: 'Clean diff, criteria met', blockingIssues: [], comments: ['LGTM'] }
  : { verdict: 'changes_requested', summary: 'Missing comment marker', blockingIssues: ['Add // fixed marker'], comments: ['Please document'] };
console.log(JSON.stringify({ type: 'result', result: JSON.stringify(verdict) }));
`,
      'utf8',
    );

    const seed = new SharedMemoryHub({ dbPath, agent: 'admin' });
    let execHub;
    try {
      seed.createAgent({ id: 'claude-code', name: 'Claude Executor', permissions: ['read', 'search', 'create', 'update'] });
      seed.createAgent({ id: 'codex', name: 'Codex Reviewer', permissions: ['read', 'search', 'create', 'update'] });
      const execTok = seed.createToken('claude-code').token;
      execHub = new SharedMemoryHub({ dbPath, token: execTok });

      const worktreeManager = new GitWorktreeManager({ worktreesRoot });
      const executor = createClaudeExecutorAdapter({
        command: process.execPath,
        args: [mockExecScript],
        timeoutMs: 15_000,
        worktreeManager,
      });
      const reviewer = createClaudeReviewerAdapter({
        reviewerAgentId: 'codex',
        command: process.execPath,
        args: [mockReviewScript],
        timeoutMs: 15_000,
      });

      const dispatcher = new TaskDispatcher({
        hub: execHub,
        dispatcherId: 'phase3b-test',
        defaultRepoPath: repoDir,
        defaultBaseBranch: 'main',
        allowedRepos: [repoDir],
        worktreeManager,
        executor,
        reviewer,
      });

      // 1) Task with disallowed repo is rejected without creating any worktree
      const badRepoTask = execHub.enqueueTask({
        title: 'Disallowed repo task',
        repoPath: path.join(dir, 'other-repo'),
        baseBranch: 'main',
      }).task;
      await dispatcher.pollOnce();
      assert.equal(execHub.getTask(badRepoTask.id).status, 'failed');
      assert.equal(execHub.getTask(badRepoTask.id).worktreePath, null);

      // 2) Enqueue real coding task -> Attempt 1 executes in worktree, reviewer blocks with changes_requested
      const { task } = execHub.enqueueTask({
        title: 'Implement feature module',
        goal: 'Create feature.js with fixed marker',
        acceptanceCriteria: ['feature.js exists', 'diff passes independent review'],
        repoPath: repoDir,
        baseBranch: 'main',
        maxAttempts: 3,
      });

      const poll1 = await dispatcher.pollOnce();
      assert.equal(poll1.acquired, true);
      const afterAttempt1 = execHub.getTask(task.id);
      assert.equal(afterAttempt1.status, 'failed');
      assert.equal(afterAttempt1.attemptCount, 1);
      assert.equal(afterAttempt1.baseCommit, baseCommit);
      assert.notEqual(afterAttempt1.headCommit, baseCommit);
      assert.ok(afterAttempt1.worktreePath && fs.existsSync(afterAttempt1.worktreePath));
      assert.match(afterAttempt1.worktreeBranch, /^agent-task\//);
      assert.equal(afterAttempt1.reviewResult.verdict, 'changes_requested');
      assert.equal(afterAttempt1.reviewResult.reviewerAgentId, 'codex');
      assert.deepEqual(afterAttempt1.reviewResult.blockingIssues, ['Add // fixed marker']);

      // Main workspace MUST remain completely untouched!
      assert.equal(fs.existsSync(path.join(repoDir, 'feature.js')), false);
      assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim(), baseCommit);
      assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' }).trim(), '');

      // 3) Retry task -> reuses SAME worktree directory and branch, Attempt 2 passes independent review -> succeeded!
      const retried = execHub.retryTask(task.id, { expectedVersion: afterAttempt1.version, reason: 'Address review comment' });
      assert.equal(retried.status, 'queued');

      process.env.MOCK_FIX = '1';
      try {
        await dispatcher.pollOnce();
      } finally {
        delete process.env.MOCK_FIX;
      }

      const finalTask = execHub.getTask(task.id);
      assert.equal(finalTask.status, 'succeeded');
      assert.equal(finalTask.attemptCount, 2);
      assert.equal(finalTask.worktreePath, afterAttempt1.worktreePath);
      assert.equal(finalTask.worktreeBranch, afterAttempt1.worktreeBranch);
      assert.equal(finalTask.reviewResult.verdict, 'approved');
      assert.deepEqual(finalTask.executionResult.filesChanged, ['feature.js']);

      // Run logs contain both executor and reviewer runs across 2 attempts
      const history = execHub.getTaskHistory(task.id);
      assert.equal(history.runs.filter((r) => r.role === 'executor').length, 2);
      assert.equal(history.runs.filter((r) => r.role === 'reviewer').length, 2);

      // Cleanup worktree directory preserves the branch for human merge/review (never deletes branch!)
      const cleaned = await worktreeManager.cleanupTaskWorktree({
        repoPath: repoDir,
        worktreePath: finalTask.worktreePath,
      });
      assert.equal(cleaned.removed, true);
      assert.equal(cleaned.branchDeleted, false);
      assert.equal(fs.existsSync(finalTask.worktreePath), false);
      const branches = execFileSync('git', ['branch', '--list', finalTask.worktreeBranch], { cwd: repoDir, encoding: 'utf8' });
      assert.match(branches, new RegExp(finalTask.worktreeBranch.replace('/', '\\/')));

      // Main branch still untouched (no auto-merge/push)
      assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim(), baseCommit);

      // 4) Self-review guard inside dispatcher rejects reviewer === executor
      const selfReviewer = createClaudeReviewerAdapter({
        reviewerAgentId: 'claude-code',
        command: process.execPath,
        args: [mockReviewScript],
      });
      const selfDisp = new TaskDispatcher({
        hub: execHub,
        dispatcherId: 'self-review-check',
        defaultRepoPath: repoDir,
        defaultBaseBranch: 'main',
        allowedRepos: [repoDir],
        worktreeManager,
        executor,
        reviewer: selfReviewer,
      });
      const selfTask = execHub.enqueueTask({ title: 'Self review must fail', repoPath: repoDir, baseBranch: 'main' }).task;
      await selfDisp.pollOnce();
      const afterSelf = execHub.getTask(selfTask.id);
      assert.equal(afterSelf.status, 'failed');
      assert.match(afterSelf.lastError, /Self-review forbidden/i);
      selfDisp.stop();
      dispatcher.stop();
    } finally {
      execHub?.close();
      seed.close();
    }
  });
});

test('Phase 3B failure paths: CLI non-zero exit, timeout and in-flight cancellation preserve main workspace and audit runs', async () => {
  await withTempDir(async (dir) => {
    const repoDir = path.join(dir, 'repo');
    const worktreesRoot = path.join(dir, 'worktrees');
    const dbPath = path.join(dir, 'memory.db');
    const baseCommit = initTempGitRepo(repoDir);

    const seed = new SharedMemoryHub({ dbPath, agent: 'admin' });
    let execHub;
    try {
      seed.createAgent({ id: 'claude-code', name: 'Claude', permissions: ['read', 'search', 'create', 'update'] });
      execHub = new SharedMemoryHub({ dbPath, token: seed.createToken('claude-code').token });
      const worktreeManager = new GitWorktreeManager({ worktreesRoot });

      // 1) Non-zero exit code -> task fails, run logs exitCode=2 & redacted stderr, worktree preserved for debugging/retry
      const failExec = createClaudeExecutorAdapter({
        command: process.execPath,
        args: ['-e', 'console.error("fatal: bearer sk-secret123456789012345"); process.exit(2);'],
        timeoutMs: 10_000,
        worktreeManager,
      });
      const dispFail = new TaskDispatcher({
        hub: execHub,
        dispatcherId: 'fail-path',
        defaultRepoPath: repoDir,
        defaultBaseBranch: 'main',
        allowedRepos: [repoDir],
        worktreeManager,
        executor: failExec,
      });
      const tFail = execHub.enqueueTask({ title: 'CLI exit 2 task', repoPath: repoDir, baseBranch: 'main' }).task;
      await dispFail.pollOnce();
      const afterFail = execHub.getTask(tFail.id);
      assert.equal(afterFail.status, 'failed');
      assert.ok(afterFail.worktreePath && fs.existsSync(afterFail.worktreePath));
      const failHist = execHub.getTaskHistory(tFail.id);
      assert.equal(failHist.runs[0].exitCode, 2);
      assert.equal(failHist.runs[0].status, 'failed');
      assert.ok(!String(failHist.runs[0].stderrExcerpt).includes('sk-secret123456789012345'));
      dispFail.stop();

      // 2) Timeout -> task fails, run status is timed_out
      const slowExec = createClaudeExecutorAdapter({
        command: process.execPath,
        args: ['-e', 'setTimeout(() => console.log("too slow"), 5000)'],
        timeoutMs: 180,
        worktreeManager,
      });
      const dispTimeout = new TaskDispatcher({
        hub: execHub,
        dispatcherId: 'timeout-path',
        defaultRepoPath: repoDir,
        defaultBaseBranch: 'main',
        allowedRepos: [repoDir],
        worktreeManager,
        executor: slowExec,
      });
      const tTimeout = execHub.enqueueTask({ title: 'CLI timeout task', repoPath: repoDir, baseBranch: 'main' }).task;
      await dispTimeout.pollOnce();
      const afterTimeout = execHub.getTask(tTimeout.id);
      assert.equal(afterTimeout.status, 'failed');
      assert.match(afterTimeout.lastError, /timed out/i);
      const timeoutHist = execHub.getTaskHistory(tTimeout.id);
      assert.equal(timeoutHist.runs[0].status, 'timed_out');
      dispTimeout.stop();

      // 3) Cancellation mid-execution via cancelTask + cancelInFlight -> terminal cancelled preserved
      const cancelExec = createClaudeExecutorAdapter({
        command: process.execPath,
        args: ['-e', 'setTimeout(() => console.log("should be aborted"), 5000)'],
        timeoutMs: 10_000,
        worktreeManager,
      });
      const dispCancel = new TaskDispatcher({
        hub: execHub,
        dispatcherId: 'cancel-path',
        defaultRepoPath: repoDir,
        defaultBaseBranch: 'main',
        allowedRepos: [repoDir],
        worktreeManager,
        executor: cancelExec,
      });
      const tCancel = execHub.enqueueTask({ title: 'CLI cancel task', repoPath: repoDir, baseBranch: 'main' }).task;
      const pollPromise = dispCancel.pollOnce();
      // Wait briefly until task enters running, then cancel both task state and subprocess
      for (let i = 0; i < 40; i += 1) {
        const cur = execHub.getTask(tCancel.id);
        if (cur.status === 'running') {
          execHub.cancelTask(tCancel.id, { expectedVersion: cur.version, reason: 'User cancelled test' });
          dispCancel.cancelInFlight(tCancel.id);
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      await pollPromise;
      assert.equal(execHub.getTask(tCancel.id).status, 'cancelled');
      dispCancel.stop();

      // Main workspace untouched throughout all failure/timeout/cancel paths
      assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim(), baseCommit);
      assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' }).trim(), '');
    } finally {
      execHub?.close();
      seed.close();
    }
  });
});

test('bin/dispatcher.js refuses unauthenticated startup without AGENT_MEMORY_TOKEN', () => {
  const env = { ...process.env };
  delete env.AGENT_MEMORY_TOKEN;
  const res = spawnSync(process.execPath, [dispatcherBin, '--once'], {
    encoding: 'utf8',
    env,
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /AGENT_MEMORY_TOKEN/);
});
