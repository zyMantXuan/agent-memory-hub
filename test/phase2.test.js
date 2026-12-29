import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { startHubHttpServer } from '../src/http-server.js';
import { SharedMemoryHub } from '../src/hub.js';
import { buildRecallContext } from '../src/recall.js';

const binPath = fileURLToPath(new URL('../bin/agent-memory.js', import.meta.url));
const antigravityHookPath = fileURLToPath(new URL('../bin/memory-recall-hook-antigravity.js', import.meta.url));

async function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-p2-'));
  try {
    return await fn(dir);
  } finally {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 80));
      }
    }
  }
}

function connectMcpClient(child) {
  const pending = new Map();
  let nextId = 1;
  const rl = readline.createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const message = JSON.parse(line);
    if (message.id !== undefined && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    }
  });
  return {
    request(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    notify(method, params) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    },
    close() {
      rl.close();
      child.stdin.end();
    },
  };
}

function callResult(response) {
  return JSON.parse(response.content[0].text);
}

test('resource locks normalize paths, enforce mutual exclusion, bump fencingToken on expiry takeover and auto-release on task completion', async () => {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, 'memory.db');
    const bootstrap = new SharedMemoryHub({ dbPath, agent: 'admin' });
    let admin;
    let codex;
    let claude;
    try {
      bootstrap.createAgent({ id: 'admin', name: 'Admin', permissions: ['admin'] });
      bootstrap.createAgent({ id: 'codex', name: 'Codex', permissions: ['read', 'search', 'create', 'update'] });
      bootstrap.createAgent({ id: 'claude-code', name: 'Claude', permissions: ['read', 'search', 'create', 'update'] });
      admin = new SharedMemoryHub({ dbPath, token: bootstrap.createToken('admin').token });
      codex = new SharedMemoryHub({ dbPath, token: bootstrap.createToken('codex').token });
      claude = new SharedMemoryHub({ dbPath, token: bootstrap.createToken('claude-code').token });

      const task = codex.createTask({ title: 'Refactor hub.js', scope: 'project:hub' });
      const claimed = codex.claimTask(task.id);

      // Acquire using Windows-style backslash path
      const first = codex.acquireLock('src\\hub.js', {
        taskId: task.id,
        scope: 'project:hub',
        reason: 'Editing auth flow',
        ttlSeconds: 300,
      });
      assert.equal(first.lock.resourceKey, 'src/hub.js');
      assert.equal(first.fencingToken, 1);
      assert.equal(first.renewed, false);

      // Claude attempting normalized POSIX equivalent gets LOCK_HELD
      assert.throws(
        () => claude.acquireLock('./src/hub.js', { scope: 'project:hub' }),
        (err) => err.code === 'LOCK_HELD' && err.current.holderAgentId === 'codex' && err.current.fencingToken === 1,
      );

      // Same agent renews lock without changing fencingToken
      const renewed = codex.acquireLock('src/hub.js', { ttlSeconds: 600 });
      assert.equal(renewed.renewed, true);
      assert.equal(renewed.fencingToken, 1);

      // Non-holder cannot release (nor force-release without admin)
      assert.throws(() => claude.releaseLock({ resourceKey: 'src/hub.js' }), (e) => e.code === 'FORBIDDEN');
      assert.throws(() => claude.releaseLock({ resourceKey: 'src/hub.js', force: true }), (e) => e.code === 'FORBIDDEN');

      // Expire lock -> Claude takes over and fencingToken increments monotonically to 2
      bootstrap.store.db
        .prepare('UPDATE resource_locks SET expires_at = ? WHERE resource_key = ?')
        .run(new Date(Date.now() - 5000).toISOString(), 'src/hub.js');
      const taken = claude.acquireLock('src/hub.js', { scope: 'project:hub', reason: 'Taking over stale lock' });
      assert.equal(taken.takeover, true);
      assert.equal(taken.fencingToken, 2);
      assert.equal(taken.lock.holderAgentId, 'claude-code');

      // Admin can force-release a stuck lock
      const forced = admin.releaseLock({ resourceKey: 'src/hub.js', force: true });
      assert.equal(forced.released, 1);

      // Re-acquire tied to task -> completing task automatically releases its locks
      codex.acquireLock('src/collab.js', { taskId: task.id, scope: 'project:hub' });
      assert.equal(codex.listLocks({ taskId: task.id }).length, 1);
      codex.completeTask(task.id, { resultSummary: 'Done' }, claimed.task.version);
      assert.equal(codex.listLocks({ taskId: task.id }).length, 0);
    } finally {
      admin?.close();
      codex?.close();
      claude?.close();
      bootstrap.close();
    }
  });
});

test('agent capabilities, directory routing, capability-matched tasks and structured handoff validation', async () => {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, 'memory.db');
    const bootstrap = new SharedMemoryHub({ dbPath, agent: 'admin' });
    let codex;
    let claude;
    try {
      bootstrap.createAgent({
        id: 'codex',
        name: 'Codex',
        permissions: ['read', 'search', 'create', 'update'],
        capabilities: ['code', 'test'],
      });
      bootstrap.createAgent({
        id: 'claude-code',
        name: 'Claude',
        permissions: ['read', 'search', 'create', 'update'],
        capabilities: ['review', 'docs'],
      });
      codex = new SharedMemoryHub({ dbPath, token: bootstrap.createToken('codex').token });
      claude = new SharedMemoryHub({ dbPath, token: bootstrap.createToken('claude-code').token });

      // Update own presence and capabilities
      const updated = codex.setAgentStatus({
        presence: 'busy',
        capabilities: ['code', 'test', 'sql'],
        statusNote: 'Implementing schema v5',
      });
      assert.equal(updated.presence, 'busy');
      assert.deepEqual(updated.capabilities, ['code', 'test', 'sql']);

      // Directory returns public collaboration fields without leaking permissions or token counts
      const reviewers = codex.listAgentsDirectory({ capability: 'review' });
      assert.equal(reviewers.length, 1);
      assert.equal(reviewers[0].id, 'claude-code');
      assert.equal(reviewers[0].permissions, undefined);
      assert.equal(reviewers[0].activeTokenCount, undefined);

      // Capability-matched task filtering
      const codeTask = codex.createTask({ title: 'Write SQL migration', requiredCapabilities: ['code', 'sql'] });
      const docsTask = codex.createTask({ title: 'Polish user docs', requiredCapabilities: ['docs'] });
      const openTask = codex.createTask({ title: 'General cleanup' });

      const codexMatched = codex.listTasks({ matchMyCapabilities: true }).map((t) => t.id);
      assert.ok(codexMatched.includes(codeTask.id));
      assert.ok(codexMatched.includes(openTask.id));
      assert.ok(!codexMatched.includes(docsTask.id));

      const claudeMatched = claude.listTasks({ matchMyCapabilities: true }).map((t) => t.id);
      assert.ok(claudeMatched.includes(docsTask.id));
      assert.ok(claudeMatched.includes(openTask.id));
      assert.ok(!claudeMatched.includes(codeTask.id));

      // Structured handoff rejects invalid testStatus
      const claimed = codex.claimTask(codeTask.id);
      assert.throws(
        () => codex.completeTask(codeTask.id, { handoff: { testStatus: 'maybe' } }, claimed.task.version),
        (err) => err.code === 'BAD_REQUEST' && /testStatus/.test(err.message),
      );

      // Valid structured handoff formats readable inbox message body automatically
      const completed = codex.completeTask(
        codeTask.id,
        {
          handoff: {
            summary: 'Schema v5 migration implemented.',
            completed: ['Added resource_locks table', 'Added capabilities column'],
            filesChanged: ['src\\store.js', 'src/collab.js'],
            testStatus: 'passed',
            nextSteps: ['Review fencing token semantics'],
          },
          submitForReview: true,
          handoffToAgent: 'claude-code',
        },
        claimed.task.version,
      );
      assert.equal(completed.task.handoff.filesChanged[0], 'src/store.js');
      assert.match(completed.handoffMessage.body, /Summary: Schema v5 migration implemented\./);
      assert.match(completed.handoffMessage.body, /Files changed: src\/store\.js, src\/collab\.js/);
      assert.match(completed.handoffMessage.body, /Test status: passed/);
      assert.match(completed.handoffMessage.body, /Next steps: Review fencing token semantics/);
    } finally {
      codex?.close();
      claude?.close();
      bootstrap.close();
    }
  });
});

test('HTTP lock/directory/status routes, MCP tools and auto-recall lock warnings work end-to-end', async () => {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, 'memory.db');
    const seed = new SharedMemoryHub({ dbPath, agent: 'admin' });
    let started;
    let child;
    let client;
    try {
      seed.createAgent({ id: 'admin', name: 'Admin', permissions: ['admin'] });
      seed.createAgent({ id: 'codex', name: 'Codex', permissions: ['read', 'search', 'create', 'update'], capabilities: ['code'] });
      seed.createAgent({ id: 'antigravity', name: 'Antigravity', permissions: ['read', 'search', 'create', 'update'], capabilities: ['review'] });
      const adminToken = seed.createToken('admin').token;
      const codexToken = seed.createToken('codex').token;
      const agToken = seed.createToken('antigravity').token;

      // 1) HTTP routes
      started = await startHubHttpServer({ dbPath, port: 0, rateLimitMax: 500 });
      const base = started.url;
      const hdr = (tok) => ({ Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' });

      let res = await fetch(`${base}/api/agent/status`, {
        method: 'PATCH',
        headers: hdr(codexToken),
        body: JSON.stringify({ presence: 'busy', statusNote: 'Working on demo' }),
      });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).agent.presence, 'busy');

      res = await fetch(`${base}/api/directory?capability=review`, { headers: hdr(codexToken) });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).agents[0].id, 'antigravity');

      res = await fetch(`${base}/api/locks/acquire`, {
        method: 'POST',
        headers: hdr(codexToken),
        body: JSON.stringify({ resourceKey: 'src/app.js', scope: 'project:demo', reason: 'Refactoring' }),
      });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).fencingToken, 1);

      // Antigravity gets 409 LOCK_HELD
      res = await fetch(`${base}/api/locks/acquire`, {
        method: 'POST',
        headers: hdr(agToken),
        body: JSON.stringify({ resourceKey: 'src/app.js', scope: 'project:demo' }),
      });
      assert.equal(res.status, 409);
      assert.equal((await res.json()).error.code, 'LOCK_HELD');

      // Dashboard includes activeLocks
      res = await fetch(`${base}/api/dashboard`, { headers: hdr(adminToken) });
      assert.equal(res.status, 200);
      const dash = await res.json();
      assert.equal(dash.collab.activeLockCount, 1);
      assert.equal(dash.collab.activeLocks[0].resourceKey, 'src/app.js');

      // 2) Auto-recall warns Antigravity about Codex's active lock in project:demo
      const hookOut = spawnSync(process.execPath, [antigravityHookPath], {
        input: JSON.stringify({
          hookEventName: 'PreInvocation',
          invocationNum: 0,
          lastUserInput: 'unrelated prompt',
          cwd: path.join(dir, 'demo'),
        }),
        encoding: 'utf8',
        env: { ...process.env, AGENT_MEMORY_DB: dbPath },
      });
      assert.equal(hookOut.status, 0, hookOut.stderr);
      const injected = JSON.parse(hookOut.stdout).injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
      assert.match(injected, /Active resource locks held by other agents/);
      assert.match(injected, /src\/app\.js/);

      // Codex does not get warned about its own lock
      const codexRecall = buildRecallContext({
        dbPath,
        query: 'unrelated prompt',
        cwd: path.join(dir, 'demo'),
        toolset: 'hub',
        recallAgentId: 'codex',
      });
      assert.equal(codexRecall.otherLocks.length, 0);

      // 3) MCP stdio Phase 2 tools
      child = spawn(process.execPath, [binPath, 'serve-mcp', '--db', dbPath], {
        env: { ...process.env, AGENT_MEMORY_TOKEN: codexToken },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      client = connectMcpClient(child);
      await client.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'p2-mcp-test', version: '0.5.0' },
      });
      client.notify('notifications/initialized');

      const dirRes = callResult(await client.request('tools/call', {
        name: 'list_agents_directory',
        arguments: {},
      }));
      assert.equal(dirRes.count, 3);

      const locksRes = callResult(await client.request('tools/call', {
        name: 'list_locks',
        arguments: { scope: 'project:demo' },
      }));
      assert.equal(locksRes.count, 1);

      const relRes = callResult(await client.request('tools/call', {
        name: 'release_lock',
        arguments: { resourceKey: 'src/app.js' },
      }));
      assert.equal(relRes.released, 1);
    } finally {
      client?.close();
      if (child && child.exitCode === null) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 1500);
          child.once('exit', () => { clearTimeout(timer); resolve(); });
          child.kill();
        });
      }
      if (started) await new Promise((resolve) => started.server.close(resolve));
      seed.close();
    }
  });
});
