import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SharedMemoryHub } from '../src/hub.js';

const bin = fileURLToPath(new URL('../bin/agent-memory.js', import.meta.url));

function connectClient(child) {
  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  let nextId = 1;
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.id === undefined || !pending.has(message.id)) return;
    const { resolve, reject, timer } = pending.get(message.id);
    pending.delete(message.id);
    clearTimeout(timer);
    if (message.error) reject(new Error(JSON.stringify(message.error)));
    else resolve(message.result);
  });
  return {
    getStderr: () => stderr,
    request(method, params = {}, timeoutMs = 15_000) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timed out waiting for ${method}; stderr: ${stderr.slice(-2000)}`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });
    },
    notify(method, params = {}) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    },
    close() { rl.close(); },
  };
}

function callResult(response) {
  return JSON.parse(response.content[0].text);
}

test('authenticated MCP client gets the Hub tool surface and scoped permissions', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-hub-mcp-test-'));
  const db = path.join(dir, 'memory.db');
  let child;
  let client;
  let seed;
  try {
    seed = new SharedMemoryHub({ dbPath: db, agent: 'admin' });
    seed.createAgent({ id: 'admin', name: 'Hub Admin', kind: 'admin', permissions: ['admin'] });
    seed.createAgent({
      id: 'codex',
      name: 'Codex (local)',
      kind: 'openai-codex',
      permissions: ['read', 'search', 'create', 'update', 'archive'],
    });
    const token = seed.createToken('codex', { label: 'mcp-test' });
    seed.close();
    seed = null;

    child = spawn(process.execPath, [bin, 'serve-mcp', '--db', db], {
      env: { ...process.env, AGENT_MEMORY_DB: db, AGENT_MEMORY_AGENT: 'codex', AGENT_MEMORY_TOKEN: token.token },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    client = connectClient(child);
    const initialized = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'agent-memory-hub-test', version: '0.2.0' },
    });
    assert.match(initialized.instructions ?? '', /Shared Memory Hub/);
    client.notify('notifications/initialized');
    const listed = await client.request('tools/list');
    const names = new Set(listed.tools.map((tool) => tool.name));
    for (const name of [
      'search_memory', 'get_memory', 'list_memories', 'get_recent_memories',
      'get_related_memories', 'create_memory', 'update_memory', 'append_memory',
      'archive_memory', 'delete_memory', 'restore_memory', 'get_memory_history',
      'get_memory_stats', 'get_agent_info', 'health_check',
      'create_task', 'list_tasks', 'get_task', 'claim_task', 'update_task',
      'release_task', 'complete_task', 'send_message', 'get_inbox', 'ack_message',
      'acquire_lock', 'release_lock', 'list_locks', 'set_agent_status', 'list_agents_directory',
      'enqueue_task', 'transition_task', 'retry_task', 'cancel_task',
      'submit_task_review', 'get_task_history', 'get_dispatcher_status',
    ]) assert.ok(names.has(name), `missing hub tool ${name}`);
    assert.equal(names.has('memory_remember'), false);

    const createdResponse = await client.request('tools/call', {
      name: 'create_memory',
      arguments: {
        category: 'Workflow_Memory',
        title: 'MCP Hub 测试',
        content: '通过认证的 MCP Hub 工具写入的知识。',
        scope: 'global',
        tags: ['hub-mcp-test'],
      },
    });
    assert.equal(createdResponse.isError, undefined);
    const created = callResult(createdResponse);
    assert.equal(created.memory.version, 1);
    assert.equal(created.memory.sourceAgent, 'codex');
    assert.equal(created.memory.category, 'Workflow_Memory');
    assert.equal(created.memory.kind, 'procedure');

    const searched = await client.request('tools/call', {
      name: 'search_memory',
      arguments: { query: 'MCP Hub 认证', limit: 5 },
    });
    const searchPayload = callResult(searched);
    assert.ok(searchPayload.results.some((memory) => memory.id === created.memory.id));

    const updated = await client.request('tools/call', {
      name: 'update_memory',
      arguments: { id: created.memory.id, expectedVersion: 1, importance: 5 },
    });
    assert.equal(callResult(updated).memory.version, 2);

    const stale = await client.request('tools/call', {
      name: 'update_memory',
      arguments: { id: created.memory.id, expectedVersion: 1, title: '旧版本覆盖' },
    });
    assert.equal(stale.isError, true);
    const conflict = callResult(stale);
    assert.equal(conflict.error.code, 'VERSION_CONFLICT');
    assert.equal(conflict.error.currentVersion, 2);
    assert.equal(conflict.error.current.title, 'MCP Hub 测试');

    const forbidden = await client.request('tools/call', {
      name: 'delete_memory',
      arguments: { id: created.memory.id, expectedVersion: 2 },
    });
    assert.equal(forbidden.isError, true);
    assert.equal(callResult(forbidden).error.code, 'FORBIDDEN');

    const health = callResult(await client.request('tools/call', { name: 'health_check', arguments: {} }));
    assert.equal(health.ok, true);
    assert.equal(health.schemaVersion, 6);
  } finally {
    client?.close();
    if (child && child.exitCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1500);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
        child.kill();
      });
    }
    seed?.close();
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
