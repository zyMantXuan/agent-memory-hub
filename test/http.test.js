import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startHubHttpServer } from '../src/http-server.js';
import { SharedMemoryHub } from '../src/hub.js';

test('Hub HTTP API authenticates, enforces scopes and serves the admin panel', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-http-test-'));
  const dbPath = path.join(dir, 'memory.db');
  const seed = new SharedMemoryHub({ dbPath, agent: 'admin' });
  let started;
  let seedClosed = false;
  try {
    seed.createAgent({ id: 'admin', name: 'Hub Admin', kind: 'admin', permissions: ['admin'] });
    seed.createAgent({
      id: 'codex', name: 'Codex (local)', kind: 'openai-codex',
      permissions: ['read', 'search', 'create', 'update', 'archive'],
    });
    const adminToken = seed.createToken('admin', { label: 'http-test-admin' });
    const codexToken = seed.createToken('codex', { label: 'http-test-codex' });
    seed.close();
    seedClosed = true;
    started = await startHubHttpServer({ dbPath, port: 0, rateLimitMax: 1000 });
    const base = started.url;
    const adminHeaders = { Authorization: `Bearer ${adminToken.token}`, 'Content-Type': 'application/json' };
    const codexHeaders = { Authorization: `Bearer ${codexToken.token}`, 'Content-Type': 'application/json' };

    let response = await fetch(`${base}/api/health`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).ok, true);

    response = await fetch(`${base}/api/dashboard`);
    assert.equal(response.status, 401);
    response = await fetch(`${base}/api/dashboard`, { headers: adminHeaders });
    assert.equal(response.status, 200);
    const dashboard = await response.json();
    assert.equal(dashboard.codex.id, 'codex');
    assert.equal(dashboard.stats.schemaVersion, 6);
    assert.ok(dashboard.agents.some((agent) => agent.id === 'admin'));
    assert.match(await (await fetch(`${base}/admin`)).text(), /Agent Memory Hub/);

    response = await fetch(`${base}/api/memories`, {
      method: 'POST', headers: codexHeaders,
      body: JSON.stringify({ category: 'Decision_Memory', content: 'HTTP 测试决策：使用本地 Codex。', scope: 'global', confirmed: false }),
    });
    assert.equal(response.status, 200);
    const created = await response.json();
    assert.equal(created.memory.version, 1);
    assert.equal(created.memory.sourceAgent, 'codex');
    const id = created.memory.id;

    response = await fetch(`${base}/api/memories/${id}`, {
      method: 'PATCH', headers: codexHeaders,
      body: JSON.stringify({ expectedVersion: 1, importance: 5 }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).memory.version, 2);

    response = await fetch(`${base}/api/memories/${id}`, {
      method: 'PATCH', headers: codexHeaders,
      body: JSON.stringify({ expectedVersion: 1, title: '过期版本覆盖' }),
    });
    assert.equal(response.status, 409);
    const conflict = await response.json();
    assert.equal(conflict.error.code, 'VERSION_CONFLICT');
    assert.equal(conflict.error.currentVersion, 2);

    response = await fetch(`${base}/api/memories/${id}?expectedVersion=2`, {
      method: 'DELETE', headers: codexHeaders,
    });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error.code, 'FORBIDDEN');

    response = await fetch(`${base}/api/memories/${id}/history`, { headers: codexHeaders });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).history.length, 2);

    response = await fetch(`${base}/api/tokens/${codexToken.id}/revoke`, {
      method: 'POST', headers: adminHeaders,
    });
    assert.equal(response.status, 200);
    response = await fetch(`${base}/api/memories/${id}`, { headers: codexHeaders });
    assert.equal(response.status, 401);

    response = await fetch(`${base}/api/events?since=0`, { headers: adminHeaders });
    assert.equal(response.status, 200);
    assert.ok((await response.json()).events.length >= 2);
  } finally {
    if (started) {
      started.server.closeAllConnections?.();
      await new Promise((resolve) => started.server.close(resolve));
    }
    if (!seedClosed) {
      try { seed.close(); } catch { /* already closed by a failed startup */ }
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        break;
      } catch (error) {
        if (attempt === 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
  }
});
