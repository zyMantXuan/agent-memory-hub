import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SharedMemoryHub } from '../src/hub.js';

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-hub-test-'));
  return {
    dir,
    dbPath: path.join(dir, 'memory.db'),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('Hub enforces optimistic locks, history, permissions and token revocation', () => {
  const temp = tempDb();
  const admin = new SharedMemoryHub({ dbPath: temp.dbPath, agent: 'admin' });
  let codex;
  let adminLater;
  try {
    admin.createAgent({ id: 'admin', name: 'Hub Admin', kind: 'admin', permissions: ['admin'] });
    admin.createAgent({
      id: 'codex',
      name: 'Codex (local)',
      kind: 'openai-codex',
      permissions: ['read', 'search', 'create', 'update', 'archive'],
    });
    const token = admin.createToken('codex', { label: 'codex-local' });
    codex = new SharedMemoryHub({ dbPath: temp.dbPath, token: token.token });
    assert.equal(codex.auth.agentId, 'codex');

    const created = codex.createMemory({
      kind: 'preference',
      category: 'User_Preferences',
      title: 'Hub 测试偏好',
      content: 'Hub 测试用户偏好：回答要简洁。',
      scope: 'global',
      tags: ['hub-test'],
      importance: 4,
      confidence: 0.9,
      visibility: 'global',
      confirmed: true,
    });
    assert.equal(created.deduped, false);
    assert.equal(created.memory.category, 'User_Preferences');
    assert.equal(created.memory.sourceAgent, 'codex');
    assert.equal(created.memory.version, 1);
    assert.equal(created.memory.confirmed, true);
    const id = created.memory.id;

    const updated = codex.updateMemory(id, { title: 'Hub 测试偏好（修订）', importance: 5 }, 1);
    assert.equal(updated.title, 'Hub 测试偏好（修订）');
    assert.equal(updated.version, 2);
    assert.throws(
      () => codex.updateMemory(id, { title: '用旧版本覆盖' }, 1),
      (error) => error.code === 'VERSION_CONFLICT' &&
        error.currentVersion === 2 &&
        error.current.title === 'Hub 测试偏好（修订）',
    );

    const appended = codex.appendMemory(id, '补充：先给结论。', 2);
    assert.equal(appended.version, 3);
    assert.match(appended.content, /先给结论/);
    const archived = codex.archiveMemory(id, 3);
    assert.equal(archived.status, 'archived');
    assert.equal(archived.version, 4);
    assert.equal(codex.searchMemory({ query: 'Hub 测试' }).length, 0);

    const restored = codex.restoreMemory(id, 2, 4);
    assert.equal(restored.version, 5);
    assert.equal(restored.title, 'Hub 测试偏好（修订）');
    assert.equal(restored.status, 'active');
    assert.equal(restored.content, 'Hub 测试用户偏好：回答要简洁。');

    assert.throws(
      () => codex.deleteMemory(id, 5),
      (error) => error.code === 'FORBIDDEN',
    );
    assert.ok(codex.getMemory(id));

    const history = codex.history(id);
    assert.deepEqual(history.map((entry) => entry.version), [5, 4, 3, 2, 1]);
    assert.ok(history.some((entry) => entry.action === 'restore'));
    const audit = codex.store.auditLog({ limit: 100 });
    assert.ok(audit.some((entry) => entry.action === 'denied' && entry.outcome === 'denied'));
    assert.ok(audit.some((entry) => entry.action === 'update'));
    assert.ok(codex.store.eventsSince(0).some((event) => event.type === 'memory.updated'));

    admin.revokeToken(token.id);
    assert.throws(() => codex.getMemory(id), (error) => error.code === 'AUTH_FAILED');

    adminLater = new SharedMemoryHub({ dbPath: temp.dbPath, agent: 'admin' });
    const deleted = adminLater.deleteMemory(id, 5);
    assert.equal(deleted.action, 'deleted');
    assert.equal(adminLater.getMemory(id), null);
    const deletedHistory = adminLater.history(id);
    assert.equal(deletedHistory[0].action, 'delete');
  } finally {
    codex?.close();
    admin.close();
    adminLater?.close();
    temp.cleanup();
  }
});

test('Hub private memories stay hidden from other agent tokens and token permissions take effect', () => {
  const temp = tempDb();
  const admin = new SharedMemoryHub({ dbPath: temp.dbPath, agent: 'admin' });
  let alice;
  let bob;
  try {
    admin.createAgent({ id: 'admin', name: 'Hub Admin', kind: 'admin', permissions: ['admin'] });
    admin.createAgent({ id: 'alice', name: 'Alice', permissions: ['read', 'search', 'create', 'update'] });
    admin.createAgent({ id: 'bob', name: 'Bob', permissions: ['read', 'search', 'create', 'update'] });
    const aliceToken = admin.createToken('alice', { label: 'alice-test' });
    const bobToken = admin.createToken('bob', { label: 'bob-test' });
    alice = new SharedMemoryHub({ dbPath: temp.dbPath, token: aliceToken.token });
    bob = new SharedMemoryHub({ dbPath: temp.dbPath, token: bobToken.token });
    const { memory } = alice.createMemory({
      category: 'User_Profile',
      content: 'Alice 的私密测试档案。',
      visibility: 'private',
      scope: 'global',
    });
    assert.equal(memory.visibility, 'private');
    assert.equal(memory.ownerId, 'local-user');
    assert.equal(memory.ownerAgentId, 'alice');
    assert.equal(memory.kind, 'fact');
    assert.equal(alice.getMemory(memory.id).content, 'Alice 的私密测试档案。');
    assert.equal(bob.searchMemory({ query: '私密测试档案' }).length, 0);
    assert.throws(() => bob.getMemory(memory.id), (error) => error.code === 'FORBIDDEN');
    assert.throws(() => admin.getMemory(memory.id), (error) => error.code === 'FORBIDDEN');

    admin.updateAgent('bob', { permissions: ['read'] });
    assert.throws(
      () => bob.createMemory({ category: 'Knowledge_Memory', content: 'Bob 不应能创建' }),
      (error) => error.code === 'FORBIDDEN',
    );
    const restricted = alice.updateMemory(
      memory.id,
      { visibility: 'restricted', allowedAgents: ['bob'] },
      1,
    );
    assert.equal(restricted.visibility, 'restricted');
    assert.deepEqual(restricted.allowedAgents, ['bob']);
    assert.equal(bob.getMemory(memory.id).content, 'Alice 的私密测试档案。');
    assert.throws(
      () => bob.updateMemory(memory.id, { visibility: 'global' }, 2),
      (error) => error.code === 'FORBIDDEN',
    );
    assert.throws(() => admin.getMemory(memory.id), (error) => error.code === 'FORBIDDEN');
  } finally {
    alice?.close();
    bob?.close();
    admin.close();
    temp.cleanup();
  }
});
