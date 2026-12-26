import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentMemory } from '../src/store.js';

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-test-'));
  return {
    dir,
    dbPath: path.join(dir, 'memory.db'),
    cleanup() {
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('remember, dedupe, search, filters, update, and forget', () => {
  const temp = tempDb();
  const store = new AgentMemory({ dbPath: temp.dbPath, agent: 'deepseek-harness', scope: 'global' });
  try {
    const content =
      '在 Windows 上用代理下载 claude.exe.zst，校验 SHA-256 后安装到 Claude 的缓存目录。';
    const first = store.remember({
      kind: 'procedure',
      title: '安装 Claude Code',
      content,
      scope: 'global',
      tags: ['Claude Code', 'Windows'],
      importance: 5,
      source: 'test',
    });
    assert.equal(first.deduped, false);
    assert.equal(first.memory.kind, 'procedure');
    assert.deepEqual(first.memory.tags, ['claude code', 'windows']);
    assert.equal(first.memory.scope, 'global');
    assert.equal(first.memory.agent, 'deepseek-harness');

    const duplicate = store.remember({
      kind: 'procedure',
      title: '安装 Claude Code',
      content,
      scope: 'global',
      tags: ['部署'],
      importance: 4,
    });
    assert.equal(duplicate.deduped, true);
    assert.equal(duplicate.memory.id, first.memory.id);
    assert.equal(duplicate.memory.importance, 5);
    assert.deepEqual(duplicate.memory.tags, ['claude code', 'windows', '部署']);

    const hits = store.search('claude code 下载 代理 windows', { limit: 5 });
    assert.ok(hits.length >= 1);
    assert.equal(hits[0].id, first.memory.id);
    assert.ok(hits[0].score > 0);
    assert.ok(hits[0].accessCount >= 1);

    const tagged = store.search('claude', { tags: ['windows', 'claude code'] });
    assert.equal(tagged.length, 1);
    const wrongScope = store.search('claude', { scope: 'project:ccdpv4' });
    assert.equal(wrongScope.length, 0);

    const fetched = store.get(first.memory.id);
    assert.ok(fetched.content.includes('SHA-256'));
    assert.ok(fetched.accessCount >= 2);

    const updated = store.update(first.memory.id, {
      title: '安装并验证 Claude Code',
      importance: 4,
    });
    assert.equal(updated.title, '安装并验证 Claude Code');
    assert.equal(updated.importance, 4);
    assert.ok(store.search('验证 Claude', { limit: 5 }).some((item) => item.id === first.memory.id));

    const archived = store.forget(first.memory.id);
    assert.equal(archived.action, 'archived');
    assert.equal(store.search('claude code 下载', { limit: 5 }).length, 0);
    assert.equal(store.search('claude code 下载', { includeArchived: true, limit: 5 }).length, 1);
    assert.equal(store.get(first.memory.id).status, 'archived');

    const deleted = store.forget(first.memory.id, { hard: true });
    assert.equal(deleted.action, 'deleted');
    assert.equal(store.get(first.memory.id), null);
    assert.equal(store.stats().total, 0);
  } finally {
    store.close();
    temp.cleanup();
  }
});

test('two agents share one SQLite database', () => {
  const temp = tempDb();
  const dsh = new AgentMemory({ dbPath: temp.dbPath, agent: 'deepseek-harness' });
  const claude = new AgentMemory({ dbPath: temp.dbPath, agent: 'claude-desktop' });
  try {
    dsh.remember({
      kind: 'preference',
      title: '回答语言',
      content: '用户希望默认用中文回答。',
      scope: 'global',
      tags: ['language'],
    });
    const recalled = claude.search('中文回答', { limit: 5 });
    assert.equal(recalled.length, 1);
    assert.equal(recalled[0].agent, 'deepseek-harness');
    assert.equal(recalled[0].id, dsh.list({ limit: 1 })[0].id);

    claude.remember({
      kind: 'project',
      title: 'ccdpv4 约定',
      content: '这个仓库使用 Node.js 和 SQLite。',
      scope: 'project:ccdpv4',
      tags: ['ccdpv4'],
    });
    const projectHits = dsh.search('SQLite', { scope: 'project:ccdpv4' });
    assert.equal(projectHits.length, 1);
    assert.equal(projectHits[0].agent, 'claude-desktop');
  } finally {
    dsh.close();
    claude.close();
    temp.cleanup();
  }
});

test('validation and expiry are enforced', () => {
  const temp = tempDb();
  const store = new AgentMemory({ dbPath: temp.dbPath });
  try {
    assert.throws(() => store.remember({ content: '' }), /content must not be empty/);
    assert.throws(() => store.remember({ kind: 'diary', content: 'x' }), /Invalid kind/);
    assert.throws(() => store.remember({ content: 'x', importance: 9 }), /importance/);

    const { memory } = store.remember({
      kind: 'fact',
      content: '临时记忆',
      scope: 'session:test',
      expiresInDays: 30,
    });
    assert.ok(memory.expiresAt);
    store.db
      .prepare('UPDATE memories SET expires_at = ? WHERE uid = ?')
      .run(new Date(Date.now() - 1000).toISOString(), memory.id);
    assert.equal(store.search('临时记忆', { scope: 'session:test' }).length, 0);
    assert.equal(
      store.search('临时记忆', { scope: 'session:test', includeExpired: true }).length,
      1,
    );
  } finally {
    store.close();
    temp.cleanup();
  }
});
