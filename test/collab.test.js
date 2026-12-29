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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-collab-'));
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

test('tasks enforce dependencies, atomic claim, lease expiry takeover, optimistic locks and handoff', async () => {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, 'memory.db');
    const admin = new SharedMemoryHub({ dbPath, agent: 'admin' });
    try {
      admin.createAgent({ id: 'codex', name: 'Codex', permissions: ['read', 'search', 'create', 'update', 'archive'] });
      admin.createAgent({ id: 'claude-code', name: 'Claude', permissions: ['read', 'search', 'create', 'update', 'archive'] });
      const codexToken = admin.createToken('codex').token;
      const claudeToken = admin.createToken('claude-code').token;

      const codex = new SharedMemoryHub({ dbPath, token: codexToken });
      const claude = new SharedMemoryHub({ dbPath, token: claudeToken });
      try {
        const dep = codex.createTask({
          title: 'Design API contract',
          description: 'Define schema before implementation.',
          scope: 'project:hub',
          priority: 5,
        });
        const child = codex.createTask({
          title: 'Implement endpoint',
          description: 'Depends on API contract.',
          scope: 'project:hub',
          priority: 4,
          dependsOn: [dep.id],
        });

        // Dependent task is blocked until prerequisite is done
        assert.throws(
          () => claude.claimTask(child.id),
          (err) => err.code === 'TASK_BLOCKED_BY_DEPS' && err.unmetDependencies.length === 1,
        );

        // Codex claims dep atomically
        const claimed = codex.claimTask(dep.id, { leaseSeconds: 300 });
        assert.equal(claimed.task.status, 'claimed');
        assert.equal(claimed.task.assigneeAgentId, 'codex');
        assert.equal(claimed.task.version, 2);

        // Claude cannot double-claim while lease is active
        assert.throws(
          () => claude.claimTask(dep.id),
          (err) => err.code === 'TASK_ALREADY_CLAIMED',
        );

        // Codex renews own lease and updates progress
        const renewed = codex.claimTask(dep.id, { leaseSeconds: 600 });
        assert.equal(renewed.renewed, true);
        assert.equal(renewed.task.version, 3);

        // Stale expectedVersion fails with VERSION_CONFLICT
        assert.throws(
          () => codex.updateTask(dep.id, { status: 'in_progress' }, 2),
          (err) => err.code === 'VERSION_CONFLICT' && err.currentVersion === 3,
        );

        // Simulate lease expiration on dep -> Claude can take over!
        admin.store.db
          .prepare('UPDATE tasks SET lease_expires_at = ? WHERE id = ?')
          .run(new Date(Date.now() - 5000).toISOString(), dep.id);
        const takeover = claude.claimTask(dep.id, { leaseSeconds: 300 });
        assert.equal(takeover.takeover, true);
        assert.equal(takeover.task.assigneeAgentId, 'claude-code');
        assert.equal(takeover.task.version, 4);

        // Claude completes dep and automatically hands off to Codex
        const completed = claude.completeTask(
          dep.id,
          {
            resultSummary: 'API contract finalized.',
            handoff: { filesChanged: ['docs/api.md'], nextStep: 'Implement endpoint' },
            handoffToAgent: 'codex',
          },
          takeover.task.version,
        );
        assert.equal(completed.task.status, 'done');
        assert.ok(completed.handoffMessage);
        assert.equal(completed.handoffMessage.toAgentId, 'codex');
        assert.equal(completed.handoffMessage.kind, 'handoff');

        // Dependent child task is now claimable!
        const childClaimed = codex.claimTask(child.id);
        assert.equal(childClaimed.task.status, 'claimed');
        assert.equal(childClaimed.task.assigneeAgentId, 'codex');

        // Release task back to open
        const released = codex.releaseTask(child.id, { expectedVersion: childClaimed.task.version });
        assert.equal(released.status, 'open');
        assert.equal(released.assigneeAgentId, null);
      } finally {
        codex.close();
        claude.close();
      }
    } finally {
      admin.close();
    }
  });
});

test('tasks and inbox enforce strict visibility isolation (including against admin)', async () => {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, 'memory.db');
    const bootstrap = new SharedMemoryHub({ dbPath, agent: 'admin' });
    let admin;
    let alice;
    let bob;
    let carol;
    try {
      bootstrap.createAgent({ id: 'admin', name: 'Admin', permissions: ['admin'] });
      bootstrap.createAgent({ id: 'alice', name: 'Alice', permissions: ['read', 'search', 'create', 'update'] });
      bootstrap.createAgent({ id: 'bob', name: 'Bob', permissions: ['read', 'search', 'create', 'update'] });
      bootstrap.createAgent({ id: 'carol', name: 'Carol', permissions: ['read', 'search', 'create', 'update'] });

      admin = new SharedMemoryHub({ dbPath, token: bootstrap.createToken('admin').token });
      alice = new SharedMemoryHub({ dbPath, token: bootstrap.createToken('alice').token });
      bob = new SharedMemoryHub({ dbPath, token: bootstrap.createToken('bob').token });
      carol = new SharedMemoryHub({ dbPath, token: bootstrap.createToken('carol').token });

      const privTask = alice.createTask({ title: 'Alice private task', visibility: 'private' });
      const restrTask = alice.createTask({
        title: 'Alice+Bob restricted task',
        visibility: 'restricted',
        allowedAgents: ['bob'],
      });
      const globalTask = alice.createTask({ title: 'Global shared task', visibility: 'global' });

      // Private task hidden from Bob, Carol AND Admin
      assert.throws(() => bob.getTask(privTask.id), (e) => e.code === 'FORBIDDEN');
      assert.throws(() => admin.getTask(privTask.id), (e) => e.code === 'FORBIDDEN');
      assert.ok(!bob.listTasks().some((t) => t.id === privTask.id));
      assert.ok(!admin.listTasks().some((t) => t.id === privTask.id));

      // Restricted task visible to Bob, hidden from Carol and Admin
      assert.equal(bob.getTask(restrTask.id).id, restrTask.id);
      assert.throws(() => carol.getTask(restrTask.id), (e) => e.code === 'FORBIDDEN');
      assert.throws(() => admin.getTask(restrTask.id), (e) => e.code === 'FORBIDDEN');

      // Direct message from Alice -> Bob is hidden from Carol and Admin
      const dm = alice.sendMessage({
        toAgentId: 'bob',
        taskId: restrTask.id,
        kind: 'handoff',
        subject: 'Secret handoff',
        body: 'Bob please review private branch.',
      });
      assert.equal(bob.getInbox({ unreadOnly: true }).length, 1);
      assert.equal(carol.getInbox({ includeSent: true }).length, 0);
      assert.equal(admin.getInbox({ includeSent: true }).length, 0);
      assert.throws(() => carol.ackMessage([dm.id]), (e) => e.code === 'FORBIDDEN');

      // Broadcast message has independent read status per agent
      const broadcast = alice.sendMessage({
        taskId: globalTask.id,
        kind: 'info',
        subject: 'Standup',
        body: 'All agents sync on schema v4.',
      });
      assert.equal(bob.getInbox({ unreadOnly: true }).length, 2);
      assert.equal(carol.getInbox({ unreadOnly: true }).length, 1);
      bob.ackMessage([dm.id, broadcast.id]);
      assert.equal(bob.getInbox({ unreadOnly: true }).length, 0);
      // Carol still has broadcast unread
      assert.equal(carol.getInbox({ unreadOnly: true }).length, 1);
      carol.ackMessage([broadcast.id]);
      assert.equal(carol.getInbox({ unreadOnly: true }).length, 0);
    } finally {
      admin?.close();
      alice?.close();
      bob?.close();
      carol?.close();
      bootstrap.close();
    }
  });
});

test('HTTP collaboration endpoints and dashboard respect auth, conflicts and visibility', async () => {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, 'memory.db');
    const seed = new SharedMemoryHub({ dbPath, agent: 'admin' });
    let started;
    try {
      seed.createAgent({ id: 'admin', name: 'Admin', permissions: ['admin'] });
      seed.createAgent({ id: 'codex', name: 'Codex', permissions: ['read', 'search', 'create', 'update'] });
      seed.createAgent({ id: 'claude-code', name: 'Claude', permissions: ['read', 'search', 'create', 'update'] });
      const adminToken = seed.createToken('admin').token;
      const codexToken = seed.createToken('codex').token;
      const claudeToken = seed.createToken('claude-code').token;
      seed.close();

      started = await startHubHttpServer({ dbPath, port: 0, rateLimitMax: 500 });
      const base = started.url;
      const headers = (tok) => ({ Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' });

      // Codex creates a global task and a private task
      let res = await fetch(`${base}/api/tasks`, {
        method: 'POST',
        headers: headers(codexToken),
        body: JSON.stringify({ title: 'HTTP collab task', scope: 'project:demo', priority: 5 }),
      });
      assert.equal(res.status, 200);
      const task = (await res.json()).task;

      res = await fetch(`${base}/api/tasks`, {
        method: 'POST',
        headers: headers(codexToken),
        body: JSON.stringify({ title: 'Codex private draft', visibility: 'private' }),
      });
      assert.equal(res.status, 200);
      const priv = (await res.json()).task;

      // Codex claims task; Claude gets 409 TASK_ALREADY_CLAIMED
      res = await fetch(`${base}/api/tasks/${task.id}/claim`, {
        method: 'POST',
        headers: headers(codexToken),
        body: JSON.stringify({ leaseSeconds: 300 }),
      });
      assert.equal(res.status, 200);
      const claimed = (await res.json()).task;

      res = await fetch(`${base}/api/tasks/${task.id}/claim`, {
        method: 'POST',
        headers: headers(claudeToken),
        body: JSON.stringify({}),
      });
      assert.equal(res.status, 409);
      assert.equal((await res.json()).error.code, 'TASK_ALREADY_CLAIMED');

      // Codex completes task with handoff to claude-code
      res = await fetch(`${base}/api/tasks/${task.id}/complete`, {
        method: 'POST',
        headers: headers(codexToken),
        body: JSON.stringify({
          expectedVersion: claimed.version,
          submitForReview: true,
          resultSummary: 'Ready for review',
          handoffToAgent: 'claude-code',
        }),
      });
      assert.equal(res.status, 200);
      const doneBody = await res.json();
      assert.equal(doneBody.task.status, 'review');
      assert.equal(doneBody.handoffMessage.kind, 'review');

      // Claude reads inbox and acks
      res = await fetch(`${base}/api/inbox?unreadOnly=true`, { headers: headers(claudeToken) });
      assert.equal(res.status, 200);
      const inbox = (await res.json()).messages;
      assert.equal(inbox.length, 1);

      res = await fetch(`${base}/api/messages/ack`, {
        method: 'POST',
        headers: headers(claudeToken),
        body: JSON.stringify({ messageId: inbox[0].id }),
      });
      assert.equal(res.status, 200);

      // Admin dashboard exposes collab summary, and does NOT leak Codex's private task
      res = await fetch(`${base}/api/dashboard`, { headers: headers(adminToken) });
      assert.equal(res.status, 200);
      const dash = await res.json();
      assert.ok(dash.collab.activeTasks.some((t) => t.id === task.id));
      assert.ok(!dash.collab.activeTasks.some((t) => t.id === priv.id));
    } finally {
      if (started) await new Promise((resolve) => started.server.close(resolve));
    }
  });
});

test('MCP stdio collaboration tools work end-to-end across two agents', async () => {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, 'memory.db');
    const seed = new SharedMemoryHub({ dbPath, agent: 'admin' });
    let child;
    let client;
    try {
      seed.createAgent({ id: 'codex', name: 'Codex', permissions: ['read', 'search', 'create', 'update', 'archive'] });
      seed.createAgent({ id: 'antigravity', name: 'Antigravity', permissions: ['read', 'search', 'create', 'update', 'archive'] });
      const codexToken = seed.createToken('codex').token;
      const agToken = seed.createToken('antigravity').token;

      child = spawn(process.execPath, [binPath, 'serve-mcp', '--db', dbPath], {
        env: { ...process.env, AGENT_MEMORY_TOKEN: codexToken },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      client = connectMcpClient(child);
      await client.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'collab-mcp-test', version: '0.4.0' },
      });
      client.notify('notifications/initialized');

      const created = callResult(await client.request('tools/call', {
        name: 'create_task',
        arguments: { title: 'MCP collab task', scope: 'project:test', priority: 5 },
      }));
      assert.equal(created.task.status, 'open');

      const claimed = callResult(await client.request('tools/call', {
        name: 'claim_task',
        arguments: { id: created.task.id, leaseSeconds: 120 },
      }));
      assert.equal(claimed.task.assigneeAgentId, 'codex');

      const completed = callResult(await client.request('tools/call', {
        name: 'complete_task',
        arguments: {
          id: created.task.id,
          expectedVersion: claimed.task.version,
          resultSummary: 'Implemented and tested',
          handoffToAgent: 'antigravity',
        },
      }));
      assert.equal(completed.task.status, 'done');
      assert.equal(completed.handoffMessage.toAgentId, 'antigravity');

      // Antigravity receives the handoff via hub
      const ag = new SharedMemoryHub({ dbPath, token: agToken });
      try {
        const inbox = ag.getInbox({ unreadOnly: true });
        assert.equal(inbox.length, 1);
        assert.equal(inbox[0].kind, 'handoff');
        assert.equal(inbox[0].taskId, created.task.id);
      } finally {
        ag.close();
      }
    } finally {
      client?.close();
      if (child && child.exitCode === null) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 1500);
          child.once('exit', () => { clearTimeout(timer); resolve(); });
          child.kill();
        });
      }
      seed.close();
    }
  });
});

test('auto-recall hook injects unread handoffs and assigned tasks with agent isolation', async () => {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, 'memory.db');
    const seed = new SharedMemoryHub({ dbPath, agent: 'admin' });
    try {
      seed.createAgent({ id: 'codex', name: 'Codex', permissions: ['read', 'search', 'create', 'update'] });
      seed.createAgent({ id: 'antigravity', name: 'Antigravity', permissions: ['read', 'search', 'create', 'update'] });
      const codex = new SharedMemoryHub({ dbPath, token: seed.createToken('codex').token });
      try {
        const assignedTask = codex.createTask({
          title: 'Review auth patch',
          description: 'Verify token revocation edge cases.',
          scope: 'project:demo',
          assigneeAgentId: 'antigravity',
          priority: 5,
        });
        codex.createTask({
          title: 'Codex private secret task',
          visibility: 'private',
          scope: 'project:demo',
        });
        codex.sendMessage({
          toAgentId: 'antigravity',
          taskId: assignedTask.id,
          kind: 'handoff',
          subject: 'Auth patch ready',
          body: 'Please verify tests and merge.',
        });
      } finally {
        codex.close();
      }
    } finally {
      seed.close();
    }

    // Even when prompt doesn't match any memory, Antigravity hook injects pending handoff & task
    const res = spawnSync(process.execPath, [antigravityHookPath], {
      input: JSON.stringify({
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        lastUserInput: 'unrelated prompt xyz123',
        cwd: path.join(dir, 'demo'),
      }),
      encoding: 'utf8',
      env: { ...process.env, AGENT_MEMORY_DB: dbPath },
    });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    const injected = out.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    assert.match(injected, /Multi-agent collaboration/);
    assert.match(injected, /Auth patch ready/);
    assert.match(injected, /Review auth patch/);
    assert.ok(!injected.includes('Codex private secret task'));

    // Another agent (codex) must NOT see Antigravity's direct handoff message in recall
    const codexRecall = buildRecallContext({
      dbPath,
      query: 'unrelated prompt xyz123',
      cwd: path.join(dir, 'demo'),
      toolset: 'hub',
      recallAgentId: 'codex',
    });
    assert.equal(codexRecall.unreadMessages.length, 0);
  });
});
