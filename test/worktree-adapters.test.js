import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildExecutionPrompt,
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

test('buildExecutionPrompt binds review feedback and lastError to the previous attempt with redaction and truncation', () => {
  // 1) Attempt 1 must never inject prior review feedback or prior errors, even if stale fields are passed
  const firstPrompt = buildExecutionPrompt(
    {
      id: 't-1',
      title: 'Initial run',
      goal: 'Implement feature',
      attemptCount: 1,
      reviewResult: {
        attempt: 1,
        verdict: 'changes_requested',
        summary: 'Should not appear on attempt 1',
        blockingIssues: ['Hidden issue'],
      },
      lastError: 'Should not appear on attempt 1',
    },
    { branch: 'agent-task/t-1' },
  );
  assert.doesNotMatch(firstPrompt, /Previous Review Feedback/);
  assert.doesNotMatch(firstPrompt, /Previous Attempt Error/);
  assert.match(firstPrompt, /Attempt: 1/);

  // 2) Attempt 2 with valid non-approved reviewResult bound to Attempt 1 injects redacted & truncated feedback
  const longSummary = `Summary with secret amem_secretToken1234567890 and ${'x'.repeat(1200)}`;
  const manyIssues = Array.from({ length: 12 }, (_, idx) => `Issue ${idx + 1} sk-secretKey123456789012`);
  const reviewRetryPrompt = buildExecutionPrompt(
    {
      id: 't-2',
      title: 'Retry after review',
      goal: 'Fix validator',
      attemptCount: 2,
      acceptanceCriteria: ['Reject negative input'],
      reviewResult: {
        attempt: 1,
        verdict: 'changes_requested',
        reviewerAgentId: 'codex',
        summary: longSummary,
        blockingIssues: manyIssues,
        comments: ['Add negative test case Bearer secretBearerToken99999'],
      },
    },
    { branch: 'agent-task/t-2' },
  );
  assert.match(reviewRetryPrompt, /Previous Review Feedback \(from Attempt 1/);
  assert.match(reviewRetryPrompt, /Verdict: changes_requested \(by codex\)/);
  assert.match(reviewRetryPrompt, /\[REDACTED_AGENT_TOKEN\]/);
  assert.match(reviewRetryPrompt, /\[REDACTED_API_KEY\]/);
  assert.match(reviewRetryPrompt, /\.\.\.\[truncated\]/);
  assert.ok(!reviewRetryPrompt.includes('amem_secretToken1234567890'));
  assert.ok(!reviewRetryPrompt.includes('sk-secretKey123456789012'));
  assert.ok(!reviewRetryPrompt.includes('secretBearerToken99999'));
  assert.match(reviewRetryPrompt, /Attempt: 2/);

  // 2b) Dedicated non-truncated redaction check across summary, blockingIssues and comments (amem_/sk-/ghp_/Bearer)
  const shortRedactedPrompt = buildExecutionPrompt(
    {
      id: 't-2b',
      title: 'Redaction without truncation',
      attemptCount: 2,
      reviewResult: {
        attempt: 1,
        verdict: 'rejected',
        reviewerAgentId: 'antigravity',
        summary: 'Leaked amem_tokenAlpha12345678 and ghp_githubToken1234567890',
        blockingIssues: ['Remove sk-apiSecret123456789012 from logs'],
        comments: ['Strip header Bearer eyJhbGciOiJIUzI1NiJ9.payload'],
      },
    },
    { branch: 'agent-task/t-2b' },
  );
  assert.match(shortRedactedPrompt, /\[REDACTED_AGENT_TOKEN\]/);
  assert.match(shortRedactedPrompt, /\[REDACTED_GH_TOKEN\]/);
  assert.match(shortRedactedPrompt, /\[REDACTED_API_KEY\]/);
  assert.match(shortRedactedPrompt, /Bearer \[REDACTED_TOKEN\]/);
  assert.doesNotMatch(shortRedactedPrompt, /\.\.\.\[truncated\]/);
  assert.ok(!shortRedactedPrompt.includes('amem_tokenAlpha12345678'));
  assert.ok(!shortRedactedPrompt.includes('ghp_githubToken1234567890'));
  assert.ok(!shortRedactedPrompt.includes('sk-apiSecret123456789012'));
  assert.ok(!shortRedactedPrompt.includes('eyJhbGciOiJIUzI1NiJ9'));

  // 2c) Legacy or non-positive executionResult.attempt ("", 0, undefined, "abc") still falls back cleanly to task.lastError
  for (const legacyAttempt of [undefined, null, '', 0, 'abc']) {
    const legacyPrompt = buildExecutionPrompt(
      {
        id: 't-2c',
        title: 'Legacy executionResult attempt',
        attemptCount: 2,
        executionResult: { attempt: legacyAttempt, summary: 'Old run', exitCode: 1 },
        lastError: 'Legacy CLI failure code 1',
      },
      { branch: 'agent-task/t-2c' },
    );
    assert.match(legacyPrompt, /Previous Attempt Error \(from Attempt 1\)/);
    assert.match(legacyPrompt, /Legacy CLI failure code 1/);
  }

  // 3) Invalid verdict, empty reviewResult {}, or verdict === 'approved' must NOT inject review feedback
  for (const ignoredReview of [
    {},
    { attempt: 1, verdict: 'approved', summary: 'All good', blockingIssues: [] },
    { attempt: 1, verdict: 'maybe', summary: 'Unknown verdict', blockingIssues: ['Noise'] },
  ]) {
    const prompt = buildExecutionPrompt(
      { id: 't-3', title: 'Ignore review', attemptCount: 2, reviewResult: ignoredReview },
      { branch: 'agent-task/t-3' },
    );
    assert.doesNotMatch(prompt, /Previous Review Feedback/);
  }

  // 4) Attempt 3 ignores stale Attempt 1 reviewResult and injects Attempt 2 execution error (redacted & truncated)
  const round3Prompt = buildExecutionPrompt(
    {
      id: 't-4',
      title: 'Round 3 after round 2 failure',
      attemptCount: 3,
      reviewResult: {
        attempt: 1,
        verdict: 'changes_requested',
        summary: 'Stale round 1 review',
        blockingIssues: ['Stale blocking issue'],
      },
      executionResult: {
        attempt: 2,
        ok: false,
        error: `Process timed out after 2500ms amem_leakToken987654321 ${'e'.repeat(1600)}`,
      },
      lastError: 'Process timed out after 2500ms',
    },
    { branch: 'agent-task/t-4' },
  );
  assert.doesNotMatch(round3Prompt, /Previous Review Feedback/);
  assert.doesNotMatch(round3Prompt, /Stale round 1 review/);
  assert.match(round3Prompt, /Previous Attempt Error \(from Attempt 2\)/);
  assert.match(round3Prompt, /Process timed out after 2500ms/);
  assert.match(round3Prompt, /\[REDACTED_AGENT_TOKEN\]/);
  assert.match(round3Prompt, /\.\.\.\[truncated\]/);
  assert.ok(!round3Prompt.includes('amem_leakToken987654321'));

  // 5) Attempt 3 with ONLY stale Attempt 1 context injects neither feedback nor error
  const allStalePrompt = buildExecutionPrompt(
    {
      id: 't-5',
      title: 'All stale context',
      attemptCount: 3,
      reviewResult: { attempt: 1, verdict: 'changes_requested', summary: 'Old review' },
      executionResult: { attempt: 1, ok: false, error: 'Old error' },
      lastError: 'Old error',
    },
    { branch: 'agent-task/t-5' },
  );
  assert.doesNotMatch(allStalePrompt, /Previous Review Feedback/);
  assert.doesNotMatch(allStalePrompt, /Previous Attempt Error/);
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

test('Phase 3B retry context lifecycle: review feedback -> execution failure clears stale review -> round 3 sees round 2 error', async () => {
  await withTempDir(async (dir) => {
    const repoDir = path.join(dir, 'repo');
    const worktreesRoot = path.join(dir, 'worktrees');
    const dbPath = path.join(dir, 'memory.db');
    const baseCommit = initTempGitRepo(repoDir);

    const promptLogFile = path.join(dir, 'prompts.jsonl');
    const mockExecScript = path.join(dir, 'round-executor.mjs');
    fs.writeFileSync(
      mockExecScript,
      `
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const prompt = fs.readFileSync(0, 'utf8');
const mode = process.env.ROUND_MODE || '1';
fs.appendFileSync(${JSON.stringify(promptLogFile)}, JSON.stringify({ mode, prompt }) + '\\n', 'utf8');
if (mode === '2') {
  console.error('build failed with token sk-secretRound2Key123456');
  process.exit(2);
}
const cwd = process.cwd();
const content = mode === '3' ? 'export const value = 3; // fixed\\n' : 'export const value = 1;\\n';
fs.writeFileSync('round.js', content, 'utf8');
execFileSync('git', ['add', 'round.js'], { cwd });
execFileSync('git', ['commit', '-m', 'round ' + mode], { cwd });
console.log(JSON.stringify({
  type: 'result',
  result: JSON.stringify({
    summary: 'Completed round ' + mode,
    filesChanged: ['round.js'],
    testResults: ['ok'],
    remainingIssues: [],
  }),
}));
`,
      'utf8',
    );

    const mockReviewScript = path.join(dir, 'round-reviewer.mjs');
    fs.writeFileSync(
      mockReviewScript,
      `
import fs from 'node:fs';
const prompt = fs.readFileSync(0, 'utf8');
const verdict = prompt.includes('// fixed')
  ? { verdict: 'approved', summary: 'Round 3 approved', blockingIssues: [], comments: [] }
  : { verdict: 'changes_requested', summary: 'Round 1 review rejected', blockingIssues: ['Add // fixed in round.js'], comments: [] };
console.log(JSON.stringify({ type: 'result', result: JSON.stringify(verdict) }));
`,
      'utf8',
    );

    const seed = new SharedMemoryHub({ dbPath, agent: 'admin' });
    let execHub;
    try {
      seed.createAgent({ id: 'claude-code', name: 'Claude', permissions: ['read', 'search', 'create', 'update'] });
      seed.createAgent({ id: 'codex', name: 'Codex', permissions: ['read', 'search', 'create', 'update'] });
      execHub = new SharedMemoryHub({ dbPath, token: seed.createToken('claude-code').token });

      const worktreeManager = new GitWorktreeManager({ worktreesRoot });
      const dispatcher = new TaskDispatcher({
        hub: execHub,
        dispatcherId: 'retry-lifecycle-test',
        defaultRepoPath: repoDir,
        defaultBaseBranch: 'main',
        allowedRepos: [repoDir],
        worktreeManager,
        executor: createClaudeExecutorAdapter({
          command: process.execPath,
          args: [mockExecScript],
          timeoutMs: 15_000,
          worktreeManager,
        }),
        reviewer: createClaudeReviewerAdapter({
          reviewerAgentId: 'codex',
          command: process.execPath,
          args: [mockReviewScript],
          timeoutMs: 15_000,
        }),
      });

      const { task } = execHub.enqueueTask({
        title: 'Three-round retry context check',
        repoPath: repoDir,
        baseBranch: 'main',
        maxAttempts: 3,
      });

      // Round 1: executor succeeds, reviewer requests changes (bound to attempt 1)
      process.env.ROUND_MODE = '1';
      try {
        await dispatcher.pollOnce();
      } finally {
        delete process.env.ROUND_MODE;
      }
      const afterR1 = execHub.getTask(task.id);
      assert.equal(afterR1.status, 'failed');
      assert.equal(afterR1.attemptCount, 1);
      assert.equal(afterR1.reviewResult.attempt, 1);
      assert.equal(afterR1.reviewResult.verdict, 'changes_requested');

      // Retry -> Round 2: executor receives Round 1 review feedback, then exits with code 2
      const retry1 = execHub.retryTask(task.id, { expectedVersion: afterR1.version, reason: 'Retry after review' });
      assert.equal(retry1.reviewResult.attempt, 1);
      process.env.ROUND_MODE = '2';
      try {
        await dispatcher.pollOnce();
      } finally {
        delete process.env.ROUND_MODE;
      }
      const afterR2 = execHub.getTask(task.id);
      assert.equal(afterR2.status, 'failed');
      assert.equal(afterR2.attemptCount, 2);
      assert.equal(afterR2.reviewResult, null);
      assert.equal(afterR2.executionResult.attempt, 2);
      assert.equal(afterR2.executionResult.ok, false);
      assert.match(afterR2.lastError, /exited with code 2/i);

      // Retry -> Round 3: retryTask preserves Round 2 lastError; executor sees Attempt 2 error, NOT stale Round 1 review
      const retry2 = execHub.retryTask(task.id, { expectedVersion: afterR2.version, reason: 'Retry after exit 2' });
      assert.match(retry2.lastError, /exited with code 2/i);
      assert.equal(retry2.reviewResult, null);

      process.env.ROUND_MODE = '3';
      try {
        await dispatcher.pollOnce();
      } finally {
        delete process.env.ROUND_MODE;
      }
      const afterR3 = execHub.getTask(task.id);
      assert.equal(afterR3.status, 'succeeded');
      assert.equal(afterR3.attemptCount, 3);
      assert.equal(afterR3.lastError, null);
      assert.equal(afterR3.reviewResult.attempt, 3);
      assert.equal(afterR3.reviewResult.verdict, 'approved');

      // Inspect exact stdin prompts received by executor across all 3 rounds
      const logged = fs
        .readFileSync(promptLogFile, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.equal(logged.length, 3);
      // Round 1: clean prompt
      assert.doesNotMatch(logged[0].prompt, /Previous Review Feedback/);
      assert.doesNotMatch(logged[0].prompt, /Previous Attempt Error/);
      // Round 2: received Attempt 1 review feedback
      assert.match(logged[1].prompt, /Previous Review Feedback \(from Attempt 1/);
      assert.match(logged[1].prompt, /Add \/\/ fixed in round\.js/);
      // Round 3: received Attempt 2 execution error, and ZERO stale Attempt 1 review feedback
      assert.doesNotMatch(logged[2].prompt, /Previous Review Feedback/);
      assert.doesNotMatch(logged[2].prompt, /Add \/\/ fixed in round\.js/);
      assert.match(logged[2].prompt, /Previous Attempt Error \(from Attempt 2\)/);
      assert.match(logged[2].prompt, /exited with code 2/i);

      // Main branch remains untouched
      assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim(), baseCommit);
      dispatcher.stop();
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
