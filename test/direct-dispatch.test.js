import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createAdapterRegistry,
  createAgyExecutorAdapter,
  createAgyReviewerAdapter,
  createClaudeExecutorAdapter,
  createClaudeReviewerAdapter,
  createCodexExecutorAdapter,
  createCodexReviewerAdapter,
  createDshExecutorAdapter,
  createDshReviewerAdapter,
  extractTextFromJsonl,
  resolveAdapterForAgent,
} from '../src/adapters.js';
import {
  getDirectTaskProgress,
  listVisibleDispatchProgress,
  loadDirectDispatchConfigFromEnv,
  parseAllowedRepos,
  parseCallChain,
  requestDispatchCancel,
  runDirectTaskDispatch,
} from '../src/direct-dispatch.js';
import { startHubHttpServer } from '../src/http-server.js';
import { SharedMemoryHub } from '../src/hub.js';
import { buildRecallContext } from '../src/recall.js';
import { summarizeStreamLine } from '../src/run-progress.js';

const dispatcherBin = fileURLToPath(new URL('../bin/dispatcher.js', import.meta.url));
const agentMemoryBin = fileURLToPath(new URL('../bin/agent-memory.js', import.meta.url));

async function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-p4a-'));
  try {
    return await fn(dir);
  } finally {
    for (let attempt = 0; attempt < 6; attempt += 1) {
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
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Pilot Repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'initial commit'], { cwd: repoDir, stdio: 'pipe' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
}

function sendJsonRpcMcp(dbPath, token, envExtra, messages) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [agentMemoryBin, 'serve-mcp', '--db', dbPath], {
      env: { ...process.env, AGENT_MEMORY_TOKEN: token, ...(envExtra ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const responses = [];
    let buffer = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          responses.push(JSON.parse(trimmed));
        } catch {
          // Ignore non-JSON lines.
        }
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', reject);
    child.on('close', () => resolve({ responses, stderr }));

    for (const msg of messages) {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    }
    setTimeout(() => {
      try { child.stdin.end(); } catch { /* ignore */ }
    }, 600);
    setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
    }, 4000).unref?.();
  });
}

test('Phase 4A dual-mode guards: manual open tasks, already-claimed tasks, allowlist fail-closed, RBAC, self-review and non-spoofable identity', async () => {
  await withTempDir(async (dir) => {
    const repoDir = path.join(dir, 'repo');
    const otherRepo = path.join(dir, 'other-repo');
    const dbPath = path.join(dir, 'memory.db');
    initTempGitRepo(repoDir);
    initTempGitRepo(otherRepo);

    // parseAllowedRepos preserves Windows drive letters while splitting on `;`
    const parsed = parseAllowedRepos(`${repoDir};${otherRepo}`);
    assert.equal(parsed.length, 2);

    const seed = new SharedMemoryHub({ dbPath, agent: 'admin' });
    let antigravity;
    let claude;
    let reader;
    try {
      seed.createAgent({ id: 'admin', name: 'Admin', permissions: ['read', 'search', 'create', 'update', 'archive', 'delete', 'admin'] });
      seed.createAgent({ id: 'antigravity', name: 'Antigravity', permissions: ['read', 'search', 'create', 'update'] });
      seed.createAgent({ id: 'claude-code', name: 'Claude Code', permissions: ['read', 'search', 'create', 'update'] });
      seed.createAgent({ id: 'codex', name: 'Codex', permissions: ['read', 'search', 'create', 'update'] });
      seed.createAgent({ id: 'reader', name: 'Reader', permissions: ['read', 'search'] });

      antigravity = new SharedMemoryHub({ dbPath, token: seed.createToken('antigravity').token });
      claude = new SharedMemoryHub({ dbPath, token: seed.createToken('claude-code').token });
      reader = new SharedMemoryHub({ dbPath, token: seed.createToken('reader').token });

      // 1) Fail-closed when allowedRepos is empty
      const { task: qTask } = antigravity.enqueueTask({
        title: 'Needs allowlist',
        repoPath: repoDir,
        baseBranch: 'main',
      });
      await assert.rejects(
        () => runDirectTaskDispatch({ hub: antigravity, taskId: qTask.id, config: { allowedRepos: [] } }),
        (err) => err.code === 'REPO_NOT_ALLOWED',
      );

      // 2) Repo outside allowlist is rejected without mutating task
      await assert.rejects(
        () => runDirectTaskDispatch({
          hub: antigravity,
          taskId: qTask.id,
          config: { allowedRepos: [otherRepo] },
        }),
        (err) => err.code === 'REPO_NOT_ALLOWED',
      );
      assert.equal(antigravity.getTask(qTask.id).status, 'queued');

      // 3) Read-only agent cannot direct-dispatch
      await assert.rejects(
        () => runDirectTaskDispatch({
          hub: reader,
          taskId: qTask.id,
          config: { allowedRepos: [repoDir] },
        }),
        (err) => err.code === 'FORBIDDEN',
      );

      // 4) Manual `open` task (createTask) is NEVER hijacked by direct dispatch
      const manualTask = antigravity.createTask({
        title: 'Manual GUI task',
        description: 'User will open Codex manually',
        repoPath: repoDir,
        baseBranch: 'main',
      });
      const manualRes = await runDirectTaskDispatch({
        hub: antigravity,
        taskId: manualTask.id,
        config: { allowedRepos: [repoDir] },
      });
      assert.equal(manualRes.ok, false);
      assert.equal(manualRes.outcome, 'skipped_manual_task');
      assert.equal(antigravity.getTask(manualTask.id).status, 'open');

      // 5) Task already claimed in a manual window is NOT double-dispatched
      const { task: claimedTask } = antigravity.enqueueTask({
        title: 'Manual window claimed it first',
        repoPath: repoDir,
        baseBranch: 'main',
      });
      claude.claimTask(claimedTask.id);
      const claimedRes = await runDirectTaskDispatch({
        hub: antigravity,
        taskId: claimedTask.id,
        config: { allowedRepos: [repoDir] },
      });
      assert.equal(claimedRes.ok, false);
      assert.equal(claimedRes.outcome, 'skipped_already_claimed');

      // 6) Unmet dependency prevents direct dispatch
      const depTask = antigravity.createTask({ title: 'Upstream blocker' });
      const { task: blockedTask } = antigravity.enqueueTask({
        title: 'Waiting on upstream',
        repoPath: repoDir,
        baseBranch: 'main',
        dependsOn: [depTask.id],
      });
      const depRes = await runDirectTaskDispatch({
        hub: antigravity,
        taskId: blockedTask.id,
        config: { allowedRepos: [repoDir] },
      });
      assert.equal(depRes.ok, false);
      assert.equal(depRes.outcome, 'skipped_unmet_deps');

      // 7) Cross-agent dispatch refuses identity spoofing unless real executor token is configured server-side
      const { task: claudeTask } = antigravity.enqueueTask({
        title: 'Assigned to claude-code',
        assigneeAgentId: 'claude-code',
        repoPath: repoDir,
        baseBranch: 'main',
      });
      await assert.rejects(
        () => runDirectTaskDispatch({
          hub: antigravity,
          taskId: claudeTask.id,
          config: { allowedRepos: [repoDir], executorTokenFiles: {}, executorTokens: {} },
        }),
        (err) => err.code === 'EXECUTOR_AUTH_NOT_CONFIGURED',
      );

      // 8) Self-review guard rejects reviewer === executor
      await assert.rejects(
        () => runDirectTaskDispatch({
          hub: claude,
          taskId: claudeTask.id,
          config: { allowedRepos: [repoDir] },
          options: { reviewerAgentId: 'claude-code', dryRun: true },
        }),
        (err) => err.code === 'SELF_REVIEW_FORBIDDEN',
      );
    } finally {
      antigravity?.close();
      claude?.close();
      reader?.close();
      seed.close();
    }
  });
});

test('Phase 4A cross-agent direct dispatch + dual-mode recall & inbox handoff interop (mock CLI, zero paid calls)', async () => {
  await withTempDir(async (dir) => {
    const repoDir = path.join(dir, 'repo');
    const worktreesRoot = path.join(dir, 'worktrees');
    const dbPath = path.join(dir, 'memory.db');
    const baseCommit = initTempGitRepo(repoDir);

    const mockExecScript = path.join(dir, 'mock-exec.mjs');
    fs.writeFileSync(
      mockExecScript,
      `
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
fs.readFileSync(0, 'utf8');
const cwd = process.cwd();
const body = process.env.P4_ROUND === '2' ? 'export const ok = 2; // approved\\n' : 'export const ok = 1;\\n';
fs.writeFileSync('feature.js', body, 'utf8');
execFileSync('git', ['add', 'feature.js'], { cwd });
execFileSync('git', ['commit', '-m', 'p4 round ' + (process.env.P4_ROUND || '1')], { cwd });
console.log(JSON.stringify({
  type: 'result',
  result: JSON.stringify({
    summary: process.env.P4_ROUND === '2' ? 'Fixed feature.js per review' : 'Initial feature.js draft',
    filesChanged: ['feature.js'],
    testResults: ['unit: 1 passed'],
    remainingIssues: [],
  }),
}));
`,
      'utf8',
    );

    const mockReviewScript = path.join(dir, 'mock-rev.mjs');
    fs.writeFileSync(
      mockReviewScript,
      `
import fs from 'node:fs';
const prompt = fs.readFileSync(0, 'utf8');
const out = prompt.includes('// approved')
  ? { verdict: 'approved', summary: 'Looks solid', blockingIssues: [], comments: [] }
  : { verdict: 'changes_requested', summary: 'Missing approved marker', blockingIssues: ['Add // approved comment'], comments: [] };
console.log(JSON.stringify({ type: 'result', result: JSON.stringify(out) }));
`,
      'utf8',
    );

    const seed = new SharedMemoryHub({ dbPath, agent: 'admin' });
    let antigravity;
    let claude;
    let codex;
    try {
      seed.createAgent({ id: 'admin', name: 'Admin', permissions: ['read', 'search', 'create', 'update', 'archive', 'delete', 'admin'] });
      seed.createAgent({ id: 'antigravity', name: 'Antigravity', permissions: ['read', 'search', 'create', 'update'] });
      seed.createAgent({ id: 'claude-code', name: 'Claude Code', permissions: ['read', 'search', 'create', 'update'] });
      seed.createAgent({ id: 'codex', name: 'Codex', permissions: ['read', 'search', 'create', 'update'] });

      const antiTok = seed.createToken('antigravity').token;
      const claudeTok = seed.createToken('claude-code').token;
      const codexTok = seed.createToken('codex').token;

      // Write claude-code's token file + server-side executor token map (never passed in MCP/HTTP payload)
      const claudeTokFile = path.join(dir, 'claude-token.txt');
      fs.writeFileSync(claudeTokFile, `${claudeTok}\n`, 'utf8');

      antigravity = new SharedMemoryHub({ dbPath, token: antiTok });
      claude = new SharedMemoryHub({ dbPath, token: claudeTok });
      codex = new SharedMemoryHub({ dbPath, token: codexTok });

      // Antigravity enqueues a task assigned to claude-code with goal (no description) and reviewer codex
      const { task } = antigravity.enqueueTask({
        title: 'Build dual-mode feature',
        goal: 'Create feature.js with approved marker and passing unit test',
        acceptanceCriteria: ['feature.js committed on isolated branch'],
        repoPath: repoDir,
        baseBranch: 'main',
        assigneeAgentId: 'claude-code',
        reviewerAgentId: 'codex',
        scope: 'project:repo',
        maxAttempts: 3,
      });

      const dispatchCfg = {
        allowedRepos: [repoDir],
        worktreesRoot,
        executorTokenFiles: { 'claude-code': claudeTokFile },
        executorFactory: ({ timeoutMs, worktreeManager }) =>
          createClaudeExecutorAdapter({
            command: process.execPath,
            args: [mockExecScript],
            timeoutMs,
            worktreeManager,
          }),
        reviewerFactory: ({ reviewerAgentId, timeoutMs }) =>
          createClaudeReviewerAdapter({
            reviewerAgentId,
            command: process.execPath,
            args: [mockReviewScript],
            timeoutMs,
          }),
      };

      // 1) Dry-run validates everything without touching git or mutating task
      const dry = await runDirectTaskDispatch({
        hub: antigravity,
        taskId: task.id,
        config: dispatchCfg,
        options: { dryRun: true },
      });
      assert.equal(dry.ok, true);
      assert.equal(dry.dryRun, true);
      assert.equal(dry.canDispatch, true);
      assert.equal(dry.executorAgentId, 'claude-code');
      assert.equal(dry.reviewerAgentId, 'codex');
      assert.equal(antigravity.getTask(task.id).status, 'queued');
      assert.equal(fs.existsSync(worktreesRoot), false);

      // 2) Round 1: Antigravity direct-dispatches -> claude-code executes -> codex blocks -> inbox notified
      process.env.P4_ROUND = '1';
      let round1;
      try {
        round1 = await runDirectTaskDispatch({
          hub: antigravity,
          taskId: task.id,
          config: dispatchCfg,
        });
      } finally {
        delete process.env.P4_ROUND;
      }
      assert.equal(round1.ok, false);
      assert.equal(round1.outcome, 'review_blocked');
      assert.equal(round1.executorAgentId, 'claude-code');
      assert.equal(round1.task.status, 'failed');
      assert.ok(round1.notifications.some((n) => n.toAgentId === 'antigravity' && n.kind === 'review'));

      // Antigravity receives unread [Review Blocked] inbox message
      const antiInbox1 = antigravity.getInbox({ unreadOnly: true });
      assert.ok(antiInbox1.some((m) => m.taskId === task.id && m.subject.includes('[Review Blocked]')));

      // Dual-mode check: if user opens Claude Code manually now, auto-recall shows goal, branch, worktree & review feedback!
      const claudeRecallMid = buildRecallContext({
        dbPath,
        query: 'unrelated prompt',
        cwd: repoDir,
        toolset: 'hub',
        recallAgentId: 'claude-code',
      });
      assert.match(claudeRecallMid.text, /Build dual-mode feature/);
      assert.match(claudeRecallMid.text, /Create feature\.js with approved marker/);
      assert.match(claudeRecallMid.text, /branch: agent-task\//);
      assert.match(claudeRecallMid.text, /\[review:changes_requested\]/);
      assert.match(claudeRecallMid.text, /Add \/\/ approved comment/);

      // 3) Retry (default clears assignee) + Round 2 using explicit executorAgentId='claude-code':
      // succeeds under claude-code, notifies Antigravity & Codex, keeps main untouched & branch preserved
      const retried = antigravity.retryTask(task.id, {
        expectedVersion: round1.task.version,
        reason: 'Apply review marker',
      });
      assert.equal(retried.status, 'queued');
      assert.equal(retried.assigneeAgentId, null);

      process.env.P4_ROUND = '2';
      let round2;
      try {
        round2 = await runDirectTaskDispatch({
          hub: antigravity,
          taskId: task.id,
          config: dispatchCfg,
          options: { executorAgentId: 'claude-code' },
        });
      } finally {
        delete process.env.P4_ROUND;
      }
      assert.equal(round2.ok, true);
      assert.equal(round2.outcome, 'succeeded');
      assert.equal(round2.executorAgentId, 'claude-code');
      assert.equal(round2.task.status, 'succeeded');
      assert.equal(round2.reviewResult.verdict, 'approved');
      assert.ok(round2.notifications.some((n) => n.toAgentId === 'antigravity' && n.kind === 'handoff'));
      assert.ok(round2.notifications.some((n) => n.toAgentId === 'codex' && n.kind === 'handoff'));

      // Dual-mode check: if user opens Claude Code manually AFTER completion, auto-recall surfaces recently completed dispatched task!
      const claudeRecallAfter = buildRecallContext({
        dbPath,
        query: 'unrelated prompt',
        cwd: repoDir,
        toolset: 'hub',
        recallAgentId: 'claude-code',
      });
      assert.equal(claudeRecallAfter.recentCompletedTasks.length, 1);
      assert.match(claudeRecallAfter.text, /Recently completed dispatched tasks/);
      assert.match(claudeRecallAfter.text, /Build dual-mode feature/);
      assert.match(claudeRecallAfter.text, /review: approved/);

      // Main branch untouched; task branch exists
      assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim(), baseCommit);
      const branches = execFileSync('git', ['branch', '--list', round2.branch], { cwd: repoDir, encoding: 'utf8' });
      assert.ok(branches.includes(round2.branch));

      // 4) Private task dispatched by antigravity does NOT notify or leak to codex
      const { task: privTask } = antigravity.enqueueTask({
        title: 'Antigravity private dispatched task',
        repoPath: repoDir,
        baseBranch: 'main',
        visibility: 'private',
      });
      process.env.P4_ROUND = '2';
      let privRun;
      try {
        privRun = await runDirectTaskDispatch({
          hub: antigravity,
          taskId: privTask.id,
          config: dispatchCfg,
          options: { noReview: true },
        });
      } finally {
        delete process.env.P4_ROUND;
      }
      assert.equal(privRun.ok, true);
      assert.equal(privRun.notifications.length, 0);
      const codexRecall = buildRecallContext({
        dbPath,
        query: 'unrelated prompt',
        cwd: repoDir,
        toolset: 'hub',
        recallAgentId: 'codex',
      });
      assert.ok(!codexRecall.text.includes('Antigravity private dispatched task'));
    } finally {
      antigravity?.close();
      claude?.close();
      codex?.close();
      seed.close();
    }
  });
});

test('Phase 4A surfaces: HTTP POST /api/tasks/:id/dispatch, MCP dispatch_task tool, and CLI bin/dispatcher.js --task --dry-run --token-file', async () => {
  await withTempDir(async (dir) => {
    const repoDir = path.join(dir, 'repo');
    const otherRepo = path.join(dir, 'other-repo');
    const dbPath = path.join(dir, 'memory.db');
    initTempGitRepo(repoDir);
    initTempGitRepo(otherRepo);

    const seed = new SharedMemoryHub({ dbPath, agent: 'admin' });
    let execHub;
    let started;
    try {
      seed.createAgent({ id: 'antigravity', name: 'Antigravity', permissions: ['read', 'search', 'create', 'update'] });
      seed.createAgent({ id: 'codex', name: 'Codex', permissions: ['read', 'search', 'create', 'update'] });
      seed.createAgent({ id: 'reader', name: 'Reader', permissions: ['read', 'search'] });

      const antiTok = seed.createToken('antigravity').token;
      const readerTok = seed.createToken('reader').token;
      execHub = new SharedMemoryHub({ dbPath, token: antiTok });

      const { task } = execHub.enqueueTask({
        title: 'Surface dry-run check',
        goal: 'Validate HTTP, MCP and CLI direct dispatch surfaces',
        repoPath: repoDir,
        baseBranch: 'main',
        reviewerAgentId: 'codex',
      });

      // 1) HTTP POST /api/tasks/:id/dispatch
      started = await startHubHttpServer({
        dbPath,
        port: 0,
        rateLimitMax: 500,
        dispatchConfig: {
          allowedRepos: [repoDir],
          defaultAdapter: 'none',
        },
      });
      const hdr = (tok) => ({ Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' });

      const dryHttp = await fetch(`${started.url}/api/tasks/${task.id}/dispatch`, {
        method: 'POST',
        headers: hdr(antiTok),
        body: JSON.stringify({ dryRun: true, adapter: 'none', reviewerAgentId: 'codex' }),
      });
      assert.equal(dryHttp.status, 200);
      const dryHttpJson = await dryHttp.json();
      assert.equal(dryHttpJson.dryRun, true);
      assert.equal(dryHttpJson.canDispatch, true);
      assert.equal(dryHttpJson.executorAgentId, 'antigravity');
      assert.equal(dryHttpJson.reviewerAgentId, 'codex');

      // Disallowed repo via HTTP returns 403 REPO_NOT_ALLOWED
      const badRepoHttp = await fetch(`${started.url}/api/tasks/${task.id}/dispatch`, {
        method: 'POST',
        headers: hdr(antiTok),
        body: JSON.stringify({ dryRun: true, repoPath: otherRepo, adapter: 'none' }),
      });
      assert.equal(badRepoHttp.status, 403);
      assert.equal((await badRepoHttp.json()).error.code, 'REPO_NOT_ALLOWED');

      // Read-only agent via HTTP returns 403 FORBIDDEN
      const readerHttp = await fetch(`${started.url}/api/tasks/${task.id}/dispatch`, {
        method: 'POST',
        headers: hdr(readerTok),
        body: JSON.stringify({ dryRun: true, adapter: 'none' }),
      });
      assert.equal(readerHttp.status, 403);

      // 2) MCP stdio registers dispatch_task and runs dryRun cleanly
      const mcpRes = await sendJsonRpcMcp(
        dbPath,
        antiTok,
        {
          AGENT_MEMORY_DISPATCH_ALLOWED_REPOS: repoDir,
          AGENT_MEMORY_DISPATCH_ADAPTER: 'none',
        },
        [
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } },
          { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
          { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'dispatch_task', arguments: { id: task.id, dryRun: true, adapter: 'none' } } },
          { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'dispatch_task', arguments: { id: task.id, dryRun: true, repoPath: otherRepo, adapter: 'none' } } },
        ],
      );
      const listResp = mcpRes.responses.find((r) => r.id === 2);
      assert.ok(listResp, `Missing tools/list response: ${mcpRes.stderr}`);
      const toolNames = listResp.result.tools.map((t) => t.name);
      assert.ok(toolNames.includes('dispatch_task'));

      const okCall = mcpRes.responses.find((r) => r.id === 3);
      assert.ok(okCall && !okCall.result.isError, `Expected dryRun success: ${JSON.stringify(okCall)}`);
      const okPayload = JSON.parse(okCall.result.content[0].text);
      assert.equal(okPayload.dryRun, true);
      assert.equal(okPayload.canDispatch, true);

      const deniedCall = mcpRes.responses.find((r) => r.id === 4);
      assert.ok(deniedCall && deniedCall.result.isError);
      assert.equal(JSON.parse(deniedCall.result.content[0].text).error.code, 'REPO_NOT_ALLOWED');

      // 3) CLI bin/dispatcher.js --task <id> --token-file <file> --dry-run (token never on argv)
      const tokFile = path.join(dir, 'anti-token.txt');
      fs.writeFileSync(tokFile, `${antiTok}\n`, 'utf8');
      const cliEnv = { ...process.env };
      delete cliEnv.AGENT_MEMORY_TOKEN;
      const cliRes = spawnSync(
        process.execPath,
        [
          dispatcherBin,
          '--db', dbPath,
          '--token-file', tokFile,
          '--task', task.id,
          '--repo', repoDir,
          '--base-branch', 'main',
          '--adapter', 'none',
          '--reviewer-agent', 'codex',
          '--dry-run',
        ],
        { encoding: 'utf8', env: cliEnv },
      );
      assert.equal(cliRes.status, 0, cliRes.stderr);
      const cliOut = JSON.parse(cliRes.stdout);
      assert.equal(cliOut.mode, 'direct-dry-run');
      assert.equal(cliOut.canDispatch, true);
      assert.equal(cliOut.executorAgentId, 'antigravity');
      assert.equal(cliOut.reviewerAgentId, 'codex');
      assert.equal(execHub.getTask(task.id).status, 'queued');
    } finally {
      if (started) await new Promise((resolve) => started.server.close(resolve));
      execHub?.close();
      seed.close();
    }
  });
});

test('Phase 4B multi-agent adapters: claude/codex/dsh auto-routing, heterogeneous cross-agent review, JSONL/-o parsing and DSH env', async () => {
  await withTempDir(async (dir) => {
    const repoDir = path.join(dir, 'repo');
    const worktreesRoot = path.join(dir, 'worktrees');
    const dbPath = path.join(dir, 'memory.db');
    const baseCommit = initTempGitRepo(repoDir);

    // Verify registry & agent->adapter routing + JSONL extractor
    const registry = createAdapterRegistry();
    assert.deepEqual(registry.list(), ['claude', 'codex', 'dsh', 'agy']);
    assert.equal(resolveAdapterForAgent('claude-code'), 'claude');
    assert.equal(resolveAdapterForAgent('codex'), 'codex');
    assert.equal(resolveAdapterForAgent('deepseek-harness'), 'dsh');
    assert.equal(resolveAdapterForAgent('antigravity'), 'agy');
    assert.equal(
      extractTextFromJsonl('{"type":"turn.started"}\n{"type":"item.completed","item":{"text":"{\\"verdict\\":\\"approved\\"}"}}\n'),
      '{"verdict":"approved"}',
    );

    // Mock Codex CLI script (writes final JSON to -o file when provided, plus JSONL stdout)
    const mockCodexScript = path.join(dir, 'mock-codex.mjs');
    fs.writeFileSync(
      mockCodexScript,
      `
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const prompt = fs.readFileSync(0, 'utf8');
const oIdx = process.argv.indexOf('-o');
const outFile = oIdx >= 0 ? process.argv[oIdx + 1] : null;
const isReview = prompt.includes('independent read-only code reviewer');
let payload;
if (isReview) {
  payload = { verdict: 'approved', summary: 'Codex read-only review passed', blockingIssues: [], comments: [] };
} else {
  const cwd = process.cwd();
  fs.writeFileSync('codex-output.js', 'export const fromCodex = true;\\n', 'utf8');
  execFileSync('git', ['add', 'codex-output.js'], { cwd });
  execFileSync('git', ['commit', '-m', 'codex work'], { cwd });
  payload = { summary: 'Codex implemented codex-output.js', filesChanged: ['codex-output.js'], testResults: ['pass'], remainingIssues: [] };
}
const text = JSON.stringify(payload);
if (outFile) fs.writeFileSync(outFile, text, 'utf8');
console.log(JSON.stringify({ type: 'item.completed', item: { text } }));
`,
      'utf8',
    );

    // Mock DSH script (verifies ELECTRON_RUN_AS_NODE=1 and handles both workspace-write exec & read-only review)
    const mockDshScript = path.join(dir, 'mock-dsh.mjs');
    fs.writeFileSync(
      mockDshScript,
      `
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
if (process.env.ELECTRON_RUN_AS_NODE !== '1') {
  console.error('Missing ELECTRON_RUN_AS_NODE=1');
  process.exit(3);
}
const prompt = fs.readFileSync(0, 'utf8');
const isReview = prompt.includes('independent read-only code reviewer');
if (isReview) {
  console.log(JSON.stringify({ verdict: 'approved', summary: 'DSH read-only review passed', blockingIssues: [], comments: [] }));
} else {
  const cwd = process.cwd();
  fs.writeFileSync('dsh-output.js', 'export const fromDsh = true;\\n', 'utf8');
  execFileSync('git', ['add', 'dsh-output.js'], { cwd });
  execFileSync('git', ['commit', '-m', 'dsh work'], { cwd });
  console.log(JSON.stringify({ summary: 'DSH implemented dsh-output.js', filesChanged: ['dsh-output.js'], testResults: ['pass'], remainingIssues: [] }));
}
`,
      'utf8',
    );

    const seed = new SharedMemoryHub({ dbPath, agent: 'admin' });
    let antigravity;
    try {
      seed.createAgent({ id: 'admin', name: 'Admin', permissions: ['read', 'search', 'create', 'update', 'archive', 'delete', 'admin'] });
      seed.createAgent({ id: 'antigravity', name: 'Antigravity', permissions: ['read', 'search', 'create', 'update'] });
      seed.createAgent({ id: 'claude-code', name: 'Claude Code', permissions: ['read', 'search', 'create', 'update'] });
      seed.createAgent({ id: 'codex', name: 'Codex', permissions: ['read', 'search', 'create', 'update'] });
      seed.createAgent({ id: 'deepseek-harness', name: 'DSH', permissions: ['read', 'search', 'create', 'update'] });

      const antiTok = seed.createToken('antigravity').token;
      const claudeTok = seed.createToken('claude-code').token;
      const codexTok = seed.createToken('codex').token;
      const dshTok = seed.createToken('deepseek-harness').token;

      antigravity = new SharedMemoryHub({ dbPath, token: antiTok });

      // Custom test registry mapping all 3 adapters to mock scripts while preserving real routing logic
      const testRegistry = createAdapterRegistry({
        claude: {
          isConfigured: () => true,
          createExecutor: (o) => createClaudeExecutorAdapter({ ...o, command: process.execPath, args: [mockDshScript], envOverlay: { ELECTRON_RUN_AS_NODE: '1' } }),
          createReviewer: (o) => createClaudeReviewerAdapter({ ...o, command: process.execPath, args: [mockDshScript], envOverlay: { ELECTRON_RUN_AS_NODE: '1' } }),
        },
        codex: {
          isConfigured: () => true,
          createExecutor: (o) => createCodexExecutorAdapter({
            ...o,
            command: process.execPath,
            args: ({ outputFile }) => [mockCodexScript, ...(outputFile ? ['-o', outputFile] : [])],
          }),
          createReviewer: (o) => createCodexReviewerAdapter({
            ...o,
            command: process.execPath,
            args: ({ outputFile }) => [mockCodexScript, ...(outputFile ? ['-o', outputFile] : [])],
          }),
        },
        dsh: {
          isConfigured: () => true,
          createExecutor: (o) => createDshExecutorAdapter({ ...o, command: process.execPath, args: [mockDshScript] }),
          createReviewer: (o) => createDshReviewerAdapter({ ...o, command: process.execPath, args: [mockDshScript] }),
        },
      });

      const sharedCfg = {
        allowedRepos: [repoDir],
        worktreesRoot,
        adapterRegistry: testRegistry,
        defaultReviewerAgentId: 'codex',
        executorTokens: {
          'claude-code': claudeTok,
          codex: codexTok,
          'deepseek-harness': dshTok,
        },
      };

      // 1) Task assigned to `codex` (defaultReviewer='codex' auto-switches to distinct `claude-code`, adapter='codex', reviewerAdapter='claude')
      const { task: codexTask } = antigravity.enqueueTask({
        title: 'Codex builds feature, auto-reviewed by distinct agent',
        repoPath: repoDir,
        baseBranch: 'main',
        assigneeAgentId: 'codex',
      });
      const codexRes = await runDirectTaskDispatch({
        hub: antigravity,
        taskId: codexTask.id,
        config: sharedCfg,
      });
      assert.equal(codexRes.ok, true);
      assert.equal(codexRes.executorAgentId, 'codex');
      assert.equal(codexRes.adapter, 'codex');
      assert.equal(codexRes.reviewerAgentId, 'claude-code');
      assert.equal(codexRes.reviewerAdapter, 'claude');
      assert.equal(codexRes.heterogeneousReview, true);
      assert.deepEqual(codexRes.executionResult.filesChanged, ['codex-output.js']);

      // 2) Task assigned to `deepseek-harness` -> auto-routes to `dsh` executor + `codex` heterogeneous reviewer!
      const { task: dshTask } = antigravity.enqueueTask({
        title: 'DSH builds feature, Codex reviews read-only',
        repoPath: repoDir,
        baseBranch: 'main',
        assigneeAgentId: 'deepseek-harness',
        reviewerAgentId: 'codex',
      });
      const dshRes = await runDirectTaskDispatch({
        hub: antigravity,
        taskId: dshTask.id,
        config: sharedCfg,
      });
      assert.equal(dshRes.ok, true);
      assert.equal(dshRes.executorAgentId, 'deepseek-harness');
      assert.equal(dshRes.adapter, 'dsh');
      assert.equal(dshRes.reviewerAgentId, 'codex');
      assert.equal(dshRes.reviewerAdapter, 'codex');
      assert.equal(dshRes.heterogeneousReview, true);
      assert.equal(dshRes.reviewResult.summary, 'Codex read-only review passed');
      assert.deepEqual(dshRes.executionResult.filesChanged, ['dsh-output.js']);

      // Main branch remains completely untouched across both Codex and DSH worktree runs
      assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim(), baseCommit);
    } finally {
      antigravity?.close();
      seed.close();
    }
  });
});

test('Phase 4C 4x4 mesh: central dispatch-config.json, any-to-any calling (including agy), anti-recursion depth/cycle guards and SQLite concurrency slot', async () => {
  await withTempDir(async (dir) => {
    const repoDir = path.join(dir, 'repo');
    const worktreesRoot = path.join(dir, 'worktrees');
    const dbPath = path.join(dir, 'memory.db');
    const baseCommit = initTempGitRepo(repoDir);

    assert.deepEqual(parseCallChain('Antigravity -> claude-code, codex'), ['antigravity', 'claude-code', 'codex']);

    // Mock headless CLI script that inspects propagated AGENT_MEMORY_DISPATCH_* env vars
    // and can simulate both agy / claude / codex / dsh execution & read-only review.
    const mockMeshScript = path.join(dir, 'mock-mesh.mjs');
    fs.writeFileSync(
      mockMeshScript,
      `
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
const prompt = fs.readFileSync(0, 'utf8');
const envLog = process.env.MESH_ENV_LOG;
if (envLog) {
  fs.appendFileSync(envLog, JSON.stringify({
    role: prompt.includes('independent read-only code reviewer') ? 'reviewer' : 'executor',
    depth: process.env.AGENT_MEMORY_DISPATCH_DEPTH ?? null,
    maxDepth: process.env.AGENT_MEMORY_DISPATCH_MAX_DEPTH ?? null,
    chain: process.env.AGENT_MEMORY_DISPATCH_CALL_CHAIN ?? null,
  }) + '\\n', 'utf8');
}
const isReview = prompt.includes('independent read-only code reviewer');
if (isReview) {
  console.log(JSON.stringify({
    type: 'result',
    result: JSON.stringify({
      verdict: 'approved',
      summary: 'Mesh read-only review passed',
      blockingIssues: [],
      comments: [],
    }),
  }));
} else {
  const cwd = process.cwd();
  const tag = (process.env.AGENT_MEMORY_DISPATCH_CALL_CHAIN || 'worker').replace(/[^a-z0-9_-]/gi, '_');
  const file = 'mesh-' + tag + '.js';
  fs.writeFileSync(file, 'export const chain = ' + JSON.stringify(process.env.AGENT_MEMORY_DISPATCH_CALL_CHAIN || '') + ';\\n', 'utf8');
  execFileSync('git', ['add', file], { cwd });
  execFileSync('git', ['commit', '-m', 'mesh ' + tag], { cwd });
  console.log(JSON.stringify({
    type: 'result',
    result: JSON.stringify({
      summary: 'Mesh worker committed ' + file,
      filesChanged: [file],
      testResults: ['ok'],
      remainingIssues: [],
    }),
  }));
}
`,
      'utf8',
    );

    const seed = new SharedMemoryHub({ dbPath, agent: 'admin' });
    let antigravity;
    let claude;
    let codex;
    let dsh;
    try {
      for (const [id, name] of [
        ['antigravity', 'Antigravity'],
        ['claude-code', 'Claude Code'],
        ['codex', 'Codex'],
        ['deepseek-harness', 'DSH'],
      ]) {
        seed.createAgent({ id, name, permissions: ['read', 'search', 'create', 'update'] });
      }
      const tokens = {
        antigravity: seed.createToken('antigravity').token,
        'claude-code': seed.createToken('claude-code').token,
        codex: seed.createToken('codex').token,
        'deepseek-harness': seed.createToken('deepseek-harness').token,
      };
      const tokenFiles = {};
      for (const [id, tok] of Object.entries(tokens)) {
        const fp = path.join(dir, `${id}-tok.txt`);
        fs.writeFileSync(fp, `${tok}\n`, 'utf8');
        tokenFiles[id] = fp;
      }
      const mapFile = path.join(dir, 'executor-tokens.json');
      fs.writeFileSync(mapFile, JSON.stringify(tokenFiles, null, 2), 'utf8');

      // 1) Central dispatch-config.json loaded via AGENT_MEMORY_DISPATCH_CONFIG_FILE (env overrides work)
      const configFile = path.join(dir, 'dispatch-config.json');
      fs.writeFileSync(
        configFile,
        JSON.stringify(
          {
            allowedRepos: [repoDir],
            defaultBaseBranch: 'main',
            worktreesRoot,
            defaultAdapter: 'auto',
            defaultReviewerAgentId: 'auto',
            reviewerFallbackOrder: ['codex', 'claude-code', 'deepseek-harness', 'antigravity'],
            maxDepth: 1,
            maxConcurrentDispatches: 1,
            executorTokensFile: mapFile,
          },
          null,
          2,
        ),
        'utf8',
      );

      const loadedCfg = loadDirectDispatchConfigFromEnv({
        AGENT_MEMORY_DISPATCH_CONFIG_FILE: configFile,
      });
      assert.equal(loadedCfg.configLoadError, null);
      assert.equal(loadedCfg.allowedRepos.length, 1);
      assert.equal(loadedCfg.maxDepth, 1);
      assert.equal(loadedCfg.maxConcurrentDispatches, 1);
      assert.equal(loadedCfg.defaultReviewerAgentId, 'auto');
      assert.equal(Object.keys(loadedCfg.executorTokenFiles).length, 4);

      // Broken config file fails closed on dispatch rather than throwing during config load
      const brokenCfg = loadDirectDispatchConfigFromEnv({
        AGENT_MEMORY_DISPATCH_CONFIG_FILE: path.join(dir, 'does-not-exist.json'),
      });
      assert.ok(brokenCfg.configLoadError);

      antigravity = new SharedMemoryHub({ dbPath, token: tokens.antigravity });
      claude = new SharedMemoryHub({ dbPath, token: tokens['claude-code'] });
      codex = new SharedMemoryHub({ dbPath, token: tokens.codex });
      dsh = new SharedMemoryHub({ dbPath, token: tokens['deepseek-harness'] });

      const envLogPath = path.join(dir, 'mesh-env.jsonl');
      const wrapOverlay = (o) => ({ ...(o.envOverlay ?? {}), MESH_ENV_LOG: envLogPath });
      const testRegistry = createAdapterRegistry({
        claude: {
          isConfigured: () => true,
          createExecutor: (o) => createClaudeExecutorAdapter({ ...o, command: process.execPath, args: [mockMeshScript], envOverlay: wrapOverlay(o) }),
          createReviewer: (o) => createClaudeReviewerAdapter({ ...o, command: process.execPath, args: [mockMeshScript], envOverlay: wrapOverlay(o) }),
        },
        codex: {
          isConfigured: () => true,
          createExecutor: (o) => createCodexExecutorAdapter({ ...o, command: process.execPath, args: [mockMeshScript], envOverlay: wrapOverlay(o) }),
          createReviewer: (o) => createCodexReviewerAdapter({ ...o, command: process.execPath, args: [mockMeshScript], envOverlay: wrapOverlay(o) }),
        },
        dsh: {
          isConfigured: () => true,
          createExecutor: (o) => createDshExecutorAdapter({ ...o, command: process.execPath, args: [mockMeshScript], envOverlay: wrapOverlay(o) }),
          createReviewer: (o) => createDshReviewerAdapter({ ...o, command: process.execPath, args: [mockMeshScript], envOverlay: wrapOverlay(o) }),
        },
        agy: {
          isConfigured: () => true,
          createExecutor: (o) => createAgyExecutorAdapter({ ...o, command: process.execPath, args: [mockMeshScript], envOverlay: wrapOverlay(o) }),
          createReviewer: (o) => createAgyReviewerAdapter({ ...o, command: process.execPath, args: [mockMeshScript], envOverlay: wrapOverlay(o) }),
        },
      });

      const meshCfg = {
        ...loadedCfg,
        adapterRegistry: testRegistry,
      };

      // Verify broken config file fails closed when dispatched
      const { task: probeTask } = claude.enqueueTask({ title: 'Probe task', repoPath: repoDir, baseBranch: 'main' });
      await assert.rejects(
        () => runDirectTaskDispatch({ hub: claude, taskId: probeTask.id, config: brokenCfg }),
        (err) => err.code === 'BAD_REQUEST',
      );

      // 2) Reverse dispatch: Claude Code dispatches to Antigravity (`agy` adapter)!
      // With defaultReviewerAgentId='auto', picks 3rd-party `codex` (neither caller `claude-code` nor executor `antigravity`).
      const { task: toAgyTask } = claude.enqueueTask({
        title: 'Claude delegates task to Antigravity (agy)',
        repoPath: repoDir,
        baseBranch: 'main',
        assigneeAgentId: 'antigravity',
      });
      const agyRes = await runDirectTaskDispatch({
        hub: claude,
        taskId: toAgyTask.id,
        config: meshCfg,
      });
      assert.equal(agyRes.ok, true);
      assert.equal(agyRes.executorAgentId, 'antigravity');
      assert.equal(agyRes.adapter, 'agy');
      assert.equal(agyRes.reviewerAgentId, 'codex');
      assert.equal(agyRes.reviewerAdapter, 'codex');
      assert.equal(agyRes.heterogeneousReview, true);
      assert.deepEqual(agyRes.mesh.nextCallChain, ['claude-code', 'antigravity']);
      // Initiator (`claude-code`) automatically receives inbox completion handoff!
      assert.ok(claude.getInbox({ unreadOnly: true }).some((m) => m.taskId === toAgyTask.id && m.kind === 'handoff'));

      // Verify child subprocesses received AGENT_MEMORY_DISPATCH_DEPTH=1 and call chain
      const envEntries = fs.readFileSync(envLogPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(envEntries.length, 2);
      assert.equal(envEntries[0].role, 'executor');
      assert.equal(envEntries[0].depth, '1');
      assert.equal(envEntries[0].maxDepth, '1');
      assert.equal(envEntries[0].chain, 'claude-code,antigravity');
      assert.equal(envEntries[1].role, 'reviewer');
      assert.equal(envEntries[1].depth, '1');
      assert.equal(envEntries[1].chain, 'claude-code,antigravity,codex');

      // 3) Codex dispatches to DeepSeek Harness -> 3rd-party auto-reviewer picks `claude-code` (not codex, not dsh)!
      const { task: codexToDsh } = codex.enqueueTask({
        title: 'Codex delegates to DSH',
        repoPath: repoDir,
        baseBranch: 'main',
        assigneeAgentId: 'deepseek-harness',
      });
      const c2dRes = await runDirectTaskDispatch({
        hub: codex,
        taskId: codexToDsh.id,
        config: meshCfg,
      });
      assert.equal(c2dRes.ok, true);
      assert.equal(c2dRes.executorAgentId, 'deepseek-harness');
      assert.equal(c2dRes.adapter, 'dsh');
      assert.equal(c2dRes.reviewerAgentId, 'claude-code');
      assert.equal(c2dRes.reviewerAdapter, 'claude');

      // 4) Anti-recursion depth guard: nested worker (depth=1, maxDepth=1) is BLOCKED from dispatching further!
      const { task: nestedTask } = dsh.enqueueTask({
        title: 'Nested spawn attempt',
        repoPath: repoDir,
        baseBranch: 'main',
        assigneeAgentId: 'claude-code',
      });
      await assert.rejects(
        () => runDirectTaskDispatch({
          hub: dsh,
          taskId: nestedTask.id,
          config: { ...meshCfg, currentDepth: 1, maxDepth: 1, callChain: ['codex', 'deepseek-harness'] },
        }),
        (err) => err.code === 'DISPATCH_DEPTH_EXCEEDED',
      );

      // 5) Cycle detection guard: even with maxDepth=2, A -> B -> A is BLOCKED (DISPATCH_CYCLE_DETECTED)!
      const { task: loopBackTask } = dsh.enqueueTask({
        title: 'Cycle back to codex',
        repoPath: repoDir,
        baseBranch: 'main',
        assigneeAgentId: 'codex',
      });
      await assert.rejects(
        () => runDirectTaskDispatch({
          hub: dsh,
          taskId: loopBackTask.id,
          config: { ...meshCfg, currentDepth: 1, maxDepth: 2, callChain: ['codex', 'deepseek-harness'] },
        }),
        (err) => err.code === 'DISPATCH_CYCLE_DETECTED',
      );

      // Reviewer cycle detection: nested hop cannot invoke an ancestor in callChain as reviewer either!
      await assert.rejects(
        () => runDirectTaskDispatch({
          hub: dsh,
          taskId: nestedTask.id,
          config: { ...meshCfg, currentDepth: 1, maxDepth: 2, callChain: ['codex', 'deepseek-harness'] },
          options: { reviewerAgentId: 'codex', dryRun: true },
        }),
        (err) => err.code === 'DISPATCH_CYCLE_DETECTED',
      );

      // 6) Optional allowSelfDispatch=false blocks A -> A
      const { task: selfTask } = claude.enqueueTask({
        title: 'Self dispatch check',
        repoPath: repoDir,
        baseBranch: 'main',
      });
      await assert.rejects(
        () => runDirectTaskDispatch({
          hub: claude,
          taskId: selfTask.id,
          config: { ...meshCfg, allowSelfDispatch: false },
        }),
        (err) => err.code === 'SELF_DISPATCH_FORBIDDEN',
      );

      // 7) SQLite concurrency slot guard: blocks nested/concurrent dispatch EVEN IF env vars were stripped!
      const busyLease = antigravity.collab.acquireDispatcherLease('direct-dispatch-slot-0', 'direct:other:busy', 120);
      assert.equal(busyLease.acquired, true);
      try {
        // dryRun reports canDispatch=false with busy_concurrency_limit
        const busyDry = await runDirectTaskDispatch({
          hub: claude,
          taskId: nestedTask.id,
          config: { ...meshCfg, currentDepth: 0, maxConcurrentDispatches: 1 },
          options: { dryRun: true },
        });
        assert.equal(busyDry.canDispatch, false);
        assert.equal(busyDry.outcome, 'busy_concurrency_limit');
        assert.equal(busyDry.mesh.activeDispatchSlots, 1);

        // Actual dispatch throws DISPATCH_CONCURRENCY_LIMIT
        await assert.rejects(
          () => runDirectTaskDispatch({
            hub: claude,
            taskId: nestedTask.id,
            config: { ...meshCfg, currentDepth: 0, maxConcurrentDispatches: 1 },
          }),
          (err) => err.code === 'DISPATCH_CONCURRENCY_LIMIT',
        );
      } finally {
        antigravity.collab.releaseDispatcherLease('direct-dispatch-slot-0', 'direct:other:busy');
      }

      // 8) Verify real `agy` adapter command preview uses stdin + read-only plan mode for reviewer
      const agyExec = createAgyExecutorAdapter({ binaryPath: '/fake/agy' });
      const agyExecPrev = agyExec.previewCommand({ task: toAgyTask, worktree: { repoPath: repoDir } });
      assert.equal(agyExecPrev.command, '/fake/agy');
      assert.ok(agyExecPrev.args.includes('--output-format'));
      assert.ok(agyExecPrev.args.includes('--mode'));
      assert.ok(agyExecPrev.args.includes('auto'));
      assert.ok(agyExecPrev.args.includes('--add-dir'));

      const agyRev = createAgyReviewerAdapter({ binaryPath: '/fake/agy', reviewerAgentId: 'antigravity' });
      const agyRevPrev = agyRev.previewCommand({ task: toAgyTask, worktree: null });
      assert.ok(agyRevPrev.args.includes('plan'));
      assert.ok(!agyRevPrev.args.includes('--add-dir'));

      // 9) MCP stdio server dynamically loads central AGENT_MEMORY_DISPATCH_CONFIG_FILE
      const mcpRes = await sendJsonRpcMcp(
        dbPath,
        tokens.codex,
        {
          AGENT_MEMORY_DISPATCH_CONFIG_FILE: configFile,
        },
        [
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'codex-test', version: '1.0' } } },
          { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'dispatch_task', arguments: { id: nestedTask.id, dryRun: true, adapter: 'none' } } },
        ],
      );
      const mcpCall = mcpRes.responses.find((r) => r.id === 2);
      assert.ok(mcpCall && !mcpCall.result.isError, `Expected MCP config-file dryRun success: ${JSON.stringify(mcpCall)}`);
      const mcpPayload = JSON.parse(mcpCall.result.content[0].text);
      assert.equal(mcpPayload.canDispatch, true);
      assert.equal(mcpPayload.executorAgentId, 'claude-code');
      assert.equal(mcpPayload.mesh.callerAgentId, 'codex');
      assert.equal(mcpPayload.mesh.configFile, configFile);

      // Main branch remains completely untouched across all mesh runs
      assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim(), baseCommit);
    } finally {
      antigravity?.close();
      claude?.close();
      codex?.close();
      dsh?.close();
      seed.close();
    }
  });
});

test('Phase 4D live observability: background async dispatch, streaming progress, SSE, mid-flight cancel, private isolation, and explicit null defaultRepoPath', async () => {
  await withTempDir(async (dir) => {
    const repoDir = path.join(dir, 'repo');
    const worktreesRoot = path.join(dir, 'worktrees');
    const dbPath = path.join(dir, 'memory.db');
    initTempGitRepo(repoDir);

    // 1) Stream line summarizer handles Claude stream-json, Codex JSONL, and redacts secrets
    assert.match(
      summarizeStreamLine(JSON.stringify({
        type: 'assistant',
        message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'src/app.js' } }] },
      })),
      /\[tool\] Edit src\/app\.js/,
    );
    assert.match(
      summarizeStreamLine(JSON.stringify({
        type: 'item.started',
        item: { type: 'command_execution', command: 'node --test' },
      })),
      /\[cmd\] node --test/,
    );
    const redactedLine = summarizeStreamLine('leaked amem_abcdefghijklmnopqrstuvwxyz123456 and sk-secret1234567890123456');
    assert.ok(!redactedLine.includes('amem_abcdef'));
    assert.ok(!redactedLine.includes('sk-secret1234'));
    // Word-boundary check: worktree paths containing `task-<uuid>` must NOT false-positive match `sk-`
    const worktreePathLine = summarizeStreamLine('Read /repo/.agent-worktrees/app/task-c2022f36-982a-4968-b659/README.md');
    assert.ok(worktreePathLine.includes('task-c2022f36-982a-4968-b659'));
    // Noisy Claude stream-json thinking/progress frames are suppressed; permission_denied is surfaced clearly
    assert.equal(summarizeStreamLine(JSON.stringify({ type: 'system', subtype: 'thinking_tokens' })), null);
    assert.equal(summarizeStreamLine(JSON.stringify({ type: 'tool_progress' })), null);
    assert.match(
      summarizeStreamLine(JSON.stringify({ type: 'system', subtype: 'permission_denied', tool_name: 'Bash' })),
      /\[permission_denied\] Bash/,
    );

    // 2) Explicit defaultRepoPath: null in dispatch-config.json never silently falls back to allowedRepos[0]
    const cfgPath = path.join(dir, 'dispatch-config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ allowedRepos: [repoDir], defaultRepoPath: null, defaultAdapter: 'none' }),
      'utf8',
    );
    const noDefaultCfg = loadDirectDispatchConfigFromEnv({ AGENT_MEMORY_DISPATCH_CONFIG_FILE: cfgPath });
    assert.equal(noDefaultCfg.defaultRepoPath, null);

    // Streaming mock worker that emits Claude stream-json lines with a small delay so live progress can be observed
    const streamExecScript = path.join(dir, 'mock-stream-exec.mjs');
    fs.writeFileSync(
      streamExecScript,
      `
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
fs.readFileSync(0, 'utf8');
console.log(JSON.stringify({ type: 'system', subtype: 'init', model: 'mock-model' }));
console.log(JSON.stringify({
  type: 'assistant',
  message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'streamed.js' } }] },
}));
const sleepMs = Number(process.env.MOCK_SLEEP_MS || 150);
setTimeout(() => {
  const cwd = process.cwd();
  fs.writeFileSync('streamed.js', 'export const streamed = true;\\n', 'utf8');
  execFileSync('git', ['add', 'streamed.js'], { cwd });
  execFileSync('git', ['commit', '-m', 'streamed work'], { cwd });
  console.log(JSON.stringify({
    type: 'result',
    subtype: 'success',
    num_turns: 2,
    result: JSON.stringify({
      summary: 'Streamed edit complete',
      filesChanged: ['streamed.js'],
      testResults: ['ok'],
      remainingIssues: [],
    }),
  }));
}, sleepMs);
`,
      'utf8',
    );

    const seed = new SharedMemoryHub({ dbPath, agent: 'admin' });
    let antigravity;
    let claude;
    let codex;
    let started;
    try {
      seed.createAgent({ id: 'admin', name: 'Admin', permissions: ['read', 'search', 'create', 'update', 'archive', 'delete', 'admin'] });
      seed.createAgent({ id: 'antigravity', name: 'Antigravity', permissions: ['read', 'search', 'create', 'update'] });
      seed.createAgent({ id: 'claude-code', name: 'Claude Code', permissions: ['read', 'search', 'create', 'update'] });
      seed.createAgent({ id: 'codex', name: 'Codex', permissions: ['read', 'search', 'create', 'update'] });

      const adminTok = seed.createToken('admin').token;
      const antiTok = seed.createToken('antigravity').token;
      const claudeTok = seed.createToken('claude-code').token;
      const codexTok = seed.createToken('codex').token;

      antigravity = new SharedMemoryHub({ dbPath, token: antiTok });
      claude = new SharedMemoryHub({ dbPath, token: claudeTok });
      codex = new SharedMemoryHub({ dbPath, token: codexTok });

      // Task without repoPath fails closed when defaultRepoPath is explicitly null
      const { task: noRepoTask } = antigravity.enqueueTask({ title: 'No repo specified' });
      await assert.rejects(
        () => runDirectTaskDispatch({ hub: antigravity, taskId: noRepoTask.id, config: noDefaultCfg }),
        (err) => err.code === 'REPO_NOT_ALLOWED',
      );

      const testRegistry = createAdapterRegistry({
        claude: {
          isConfigured: () => true,
          createExecutor: (o) => createClaudeExecutorAdapter({
            ...o,
            command: process.execPath,
            args: [streamExecScript],
            envOverlay: { ...(o.envOverlay ?? {}), MOCK_SLEEP_MS: process.env.TEST_STREAM_SLEEP || '200' },
          }),
          createReviewer: (o) => createClaudeReviewerAdapter({ ...o, command: process.execPath, args: [streamExecScript] }),
        },
      });

      const sharedCfg = {
        allowedRepos: [repoDir],
        worktreesRoot,
        adapterRegistry: testRegistry,
        executorTokens: { 'claude-code': claudeTok, codex: codexTok, antigravity: antiTok },
      };

      // 3) Background async dispatch returns immediately, streams live logs, and finishes cleanly
      const { task: bgTask } = antigravity.enqueueTask({
        title: 'Background streamed task',
        repoPath: repoDir,
        baseBranch: 'main',
        assigneeAgentId: 'claude-code',
      });

      started = await startHubHttpServer({
        dbPath,
        port: 0,
        rateLimitMax: 500,
        dispatchConfig: sharedCfg,
      });
      const hdr = (tok) => ({ Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' });

      const bgResp = await fetch(`${started.url}/api/tasks/${bgTask.id}/dispatch`, {
        method: 'POST',
        headers: hdr(antiTok),
        body: JSON.stringify({ background: true, noReview: true }),
      });
      assert.equal(bgResp.status, 200);
      const bgJson = await bgResp.json();
      assert.equal(bgJson.ok, true);
      assert.equal(bgJson.background, true);
      assert.equal(bgJson.accepted, true);
      assert.equal(bgJson.outcome, 'dispatched_background');

      // Watch SSE stream until done event arrives
      const sseResp = await fetch(`${started.url}/api/tasks/${bgTask.id}/stream`, {
        headers: { Authorization: `Bearer ${antiTok}` },
      });
      assert.equal(sseResp.status, 200);
      assert.match(sseResp.headers.get('content-type') || '', /text\/event-stream/);
      const sseText = await sseResp.text();
      assert.match(sseText, /event: snapshot/);
      assert.match(sseText, /event: done/);
      assert.match(sseText, /Edit streamed\.js/);

      // Inspect finished progress via HTTP /api/tasks/:id/progress and /api/dispatches
      const progResp = await fetch(`${started.url}/api/tasks/${bgTask.id}/progress?tail=50`, {
        headers: { Authorization: `Bearer ${antiTok}` },
      });
      assert.equal(progResp.status, 200);
      const progJson = await progResp.json();
      assert.equal(progJson.task.status, 'succeeded');
      assert.equal(progJson.active, false);
      assert.equal(progJson.progress.stage, 'succeeded');
      assert.ok(progJson.events.some((e) => e.text.includes('[tool] Edit streamed.js')));

      const listResp = await fetch(`${started.url}/api/dispatches`, {
        headers: { Authorization: `Bearer ${antiTok}` },
      });
      assert.equal(listResp.status, 200);
      const listJson = await listResp.json();
      assert.ok(listJson.dispatches.some((d) => d.taskId === bgTask.id && d.stage === 'succeeded'));

      // 4) Private dispatched task progress is strictly hidden from other agents AND admin!
      const { task: privBgTask } = antigravity.enqueueTask({
        title: 'Private background secret task',
        repoPath: repoDir,
        baseBranch: 'main',
        visibility: 'private',
      });
      const privRun = await runDirectTaskDispatch({
        hub: antigravity,
        taskId: privBgTask.id,
        config: { ...sharedCfg, defaultAdapter: 'claude' },
        options: { adapter: 'claude', noReview: true },
      });
      assert.equal(privRun.ok, true);
      assert.throws(() => getDirectTaskProgress(codex, privBgTask.id), (err) => err.code === 'FORBIDDEN');
      assert.equal(listVisibleDispatchProgress(codex).some((d) => d.taskId === privBgTask.id), false);
      // Admin dashboard must not leak private task progress either
      const adminDash = await fetch(`${started.url}/api/dashboard`, {
        headers: { Authorization: `Bearer ${adminTok}` },
      }).then((r) => r.json());
      assert.equal(adminDash.dispatches.some((d) => d.taskId === privBgTask.id), false);
      assert.equal(adminDash.dispatches.some((d) => d.taskId === bgTask.id), true);

      // 5) Mid-flight cancellation kills slow background subprocess and releases concurrency slot
      process.env.TEST_STREAM_SLEEP = '10000';
      let slowTask;
      try {
        ({ task: slowTask } = antigravity.enqueueTask({
          title: 'Slow task to cancel mid-flight',
          repoPath: repoDir,
          baseBranch: 'main',
          assigneeAgentId: 'claude-code',
        }));
        const slowStart = await runDirectTaskDispatch({
          hub: antigravity,
          taskId: slowTask.id,
          config: sharedCfg,
          options: { background: true, noReview: true },
        });
        assert.equal(slowStart.accepted, true);

        // Wait briefly until child subprocess spawns (stage=executing & pid present)
        let runningProg = null;
        for (let i = 0; i < 40; i += 1) {
          runningProg = getDirectTaskProgress(antigravity, slowTask.id, { tailLines: 20 });
          if (runningProg.progress?.stage === 'executing' && runningProg.progress?.pid) break;
          await new Promise((r) => setTimeout(r, 80));
        }
        assert.equal(runningProg.active, true);
        assert.equal(runningProg.progress.stage, 'executing');
        assert.ok(runningProg.progress.pid > 0);

        // Cancel via HTTP POST /api/tasks/:id/cancel (triggers DB cancel + requestDispatchCancel)
        const cancelResp = await fetch(`${started.url}/api/tasks/${slowTask.id}/cancel`, {
          method: 'POST',
          headers: hdr(antiTok),
          body: JSON.stringify({ expectedVersion: runningProg.task.version, reason: 'Stop slow run' }),
        });
        assert.equal(cancelResp.status, 200);
        const cancelJson = await cancelResp.json();
        assert.equal(cancelJson.task.status, 'cancelled');
        assert.equal(cancelJson.cancelSignal.signaled, true);

        // Wait for background worker to exit and release slot
        let finalProg = null;
        for (let i = 0; i < 40; i += 1) {
          finalProg = getDirectTaskProgress(antigravity, slowTask.id, { tailLines: 40 });
          if (!finalProg.active) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        assert.equal(finalProg.active, false);
        assert.equal(finalProg.progress.stage, 'cancelled');
        assert.equal(antigravity.getTask(slowTask.id).status, 'cancelled');

        // Concurrency slot must be free now (dryRun reports activeDispatchSlots === 0)
        const { task: afterCancel } = antigravity.enqueueTask({
          title: 'Post-cancel slot check',
          repoPath: repoDir,
          baseBranch: 'main',
        });
        const slotCheck = await runDirectTaskDispatch({
          hub: antigravity,
          taskId: afterCancel.id,
          config: { ...sharedCfg, defaultAdapter: 'none' },
          options: { dryRun: true, adapter: 'none' },
        });
        assert.equal(slotCheck.canDispatch, true);
        assert.equal(slotCheck.mesh.activeDispatchSlots, 0);
      } finally {
        delete process.env.TEST_STREAM_SLEEP;
      }

      // 5b) Verbose stream-json output exceeding maxOutputBytes still captures the final `result` envelope via onLine
      const noisyStreamScript = path.join(dir, 'noisy-stream.mjs');
      fs.writeFileSync(
        noisyStreamScript,
        `
fs.readFileSync(0, 'utf8');
console.log(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'X'.repeat(4096) }] } }));
console.log(JSON.stringify({
  type: 'result',
  subtype: 'success',
  num_turns: 7,
  result: JSON.stringify({ summary: 'Captured beyond cap', filesChanged: ['a.md'], testResults: [], remainingIssues: [] }),
}));
`.replace('fs.readFileSync', "import fs from 'node:fs';\nfs.readFileSync"),
        'utf8',
      );
      const cappedClaude = createClaudeExecutorAdapter({
        command: process.execPath,
        args: [noisyStreamScript],
        maxOutputBytes: 512,
      });
      const cappedRes = await cappedClaude({
        task: { id: 'cap-test', title: 'Cap test', repoPath: repoDir },
        worktree: null,
      });
      assert.equal(cappedRes.ok, true);
      assert.equal(cappedRes.numTurns, 7);
      assert.equal(cappedRes.summary, 'Captured beyond cap');
      assert.deepEqual(cappedRes.filesChanged, ['a.md']);

      // 6) MCP stdio registers get_task_progress (39th tool) and returns sanitized progress
      const mcpRes = await sendJsonRpcMcp(
        dbPath,
        antiTok,
        {},
        [
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'progress-test', version: '1.0' } } },
          { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
          { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_task_progress', arguments: { id: bgTask.id, tailLines: 20 } } },
          { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_task_progress', arguments: {} } },
        ],
      );
      const listTools = mcpRes.responses.find((r) => r.id === 2);
      assert.ok(listTools.result.tools.some((t) => t.name === 'get_task_progress'));
      const progCall = mcpRes.responses.find((r) => r.id === 3);
      assert.ok(progCall && !progCall.result.isError);
      const progCallPayload = JSON.parse(progCall.result.content[0].text);
      assert.equal(progCallPayload.progress.stage, 'succeeded');
      const listCall = mcpRes.responses.find((r) => r.id === 4);
      assert.ok(listCall && !listCall.result.isError);
      const listCallPayload = JSON.parse(listCall.result.content[0].text);
      assert.ok(listCallPayload.count >= 2);
    } finally {
      if (started) await new Promise((resolve) => started.server.close(resolve));
      antigravity?.close();
      claude?.close();
      codex?.close();
      seed.close();
    }
  });
});
