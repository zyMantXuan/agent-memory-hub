import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import test from 'node:test';
import {
  EmbeddingRegistry,
  LocalEmbeddingProvider,
  OpenAIEmbeddingProvider,
  cosineSimilarity,
  decodeVector,
  embeddingModelId,
  encodeVector,
  mergeHybridResults,
} from '../src/embeddings.js';
import { SharedMemoryHub } from '../src/hub.js';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-emb-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDirAsync(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-emb-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeDeterministicProvider({ name = 'mock', model = 'det-v1', modelVersion = '1', dimensions = 3, fail = false } = {}) {
  const vectorFor = (text) => {
    const t = String(text ?? '').toLowerCase();
    // 3 orthogonal-ish axes for predictable cosine ranking:
    // axis 0: database / sqlite / backup
    // axis 1: ui / theme / color
    // axis 2: network / proxy / timeout
    const a = /(database|sqlite|backup|wal|restore|数据库|备份)/.test(t) ? 1 : 0.05;
    const b = /(theme|color|dark|font|主题|颜色|字体)/.test(t) ? 1 : 0.05;
    const c = /(proxy|network|timeout|vpn|代理|网络|超时)/.test(t) ? 1 : 0.05;
    if (dimensions === 4) return [a, b, c, 0.1];
    return [a, b, c];
  };
  return new LocalEmbeddingProvider({
    name,
    model,
    modelVersion,
    dimensions,
    embedFn: async (texts) => {
      if (fail) throw new Error('simulated provider failure');
      return texts.map(vectorFor);
    },
  });
}

test('embedding vector encoding, decoding and cosine similarity', () => {
  const blob = encodeVector([1, 2, 3], 3);
  const decoded = decodeVector(blob, 3);
  assert.equal(decoded.length, 3);
  assert.equal(decoded[0], 1);
  assert.equal(decoded[1], 2);
  assert.equal(decoded[2], 3);
  assert.ok(Math.abs(cosineSimilarity([1, 0, 0], [1, 0, 0]) - 1) < 1e-6);
  assert.ok(Math.abs(cosineSimilarity([1, 0, 0], [0, 1, 0])) < 1e-6);
  assert.equal(cosineSimilarity([0, 0, 0], [1, 2, 3]), 0);
  assert.throws(() => encodeVector([1, 2], 3), /dimension mismatch/);
});

test('OpenAI and Local providers report unavailable when unconfigured', async () => {
  const savedKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  try {
    const openai = new OpenAIEmbeddingProvider({ model: 'text-embedding-3-small', dimensions: 3 });
    assert.equal(await openai.isAvailable(), false);
    await assert.rejects(() => openai.embed(['hello']), /OPENAI_API_KEY/);

    const local = new LocalEmbeddingProvider({ model: 'unconfigured', dimensions: 3 });
    assert.equal(await local.isAvailable(), false);
    await assert.rejects(() => local.embed(['hello']), /embedFn or options\.endpoint/);
  } finally {
    if (savedKey !== undefined) process.env.OPENAI_API_KEY = savedKey;
  }
});

test('provider registration, model switching, reindex and hard-delete cleanup', async () => {
  await withTempDirAsync(async (dir) => {
    const dbPath = path.join(dir, 'memory.db');
    const registry = new EmbeddingRegistry();
    const hub = new SharedMemoryHub({ dbPath, agent: 'admin', embeddingRegistry: registry });
    try {
      const m1 = hub.createMemory({ kind: 'fact', title: 'SQLite WAL mode', content: 'Use WAL for concurrent database readers.' }).memory;
      const m2 = hub.createMemory({ kind: 'preference', title: 'Dark theme', content: 'User prefers dark color theme and crisp font.' }).memory;

      const p1 = makeDeterministicProvider({ model: 'det-v1', modelVersion: '1', dimensions: 3 });
      const p2 = makeDeterministicProvider({ model: 'det-v2', modelVersion: '2', dimensions: 4 });

      const rec1 = hub.registerEmbeddingProvider(p1, { activate: true });
      const rec2 = hub.registerEmbeddingProvider(p2, { activate: false });
      assert.equal(rec1.active, true);
      assert.equal(rec2.active, false);
      assert.equal(hub.listEmbeddingModels().length, 2);

      // First reindex writes 2 vectors
      const first = await hub.reindexEmbeddings({ modelId: rec1.id });
      assert.equal(first.indexed, 2);
      assert.equal(first.skipped, 0);

      // Second reindex skips unchanged content_hash
      const second = await hub.reindexEmbeddings({ modelId: rec1.id });
      assert.equal(second.indexed, 0);
      assert.equal(second.skipped, 2);

      // Force reindex regenerates all vectors
      const forced = await hub.reindexEmbeddings({ modelId: rec1.id, force: true });
      assert.equal(forced.indexed, 2);
      assert.equal(forced.skipped, 0);

      // Switching model preserves old model vectors
      hub.setActiveEmbeddingModel(rec2.id);
      assert.equal(hub.store.getActiveEmbeddingModel().id, rec2.id);
      await hub.reindexEmbeddings({ modelId: rec2.id });
      const stats = hub.embeddingStats();
      assert.equal(stats.vectorCountByModel[rec1.id], 2);
      assert.equal(stats.vectorCountByModel[rec2.id], 2);

      // Hard delete cleans up stored vectors
      hub.deleteMemory(m1.id, m1.version);
      assert.equal(hub.store.getMemoryEmbedding(m1.id, rec1.id), null);
      assert.equal(hub.store.getMemoryEmbedding(m1.id, rec2.id), null);
      assert.ok(hub.store.getMemoryEmbedding(m2.id, rec2.id));
    } finally {
      hub.close();
    }
  });
});

test('hybrid and semantic search respect private/restricted visibility and fall back safely to FTS5', async () => {
  await withTempDirAsync(async (dir) => {
    const dbPath = path.join(dir, 'memory.db');
    const registry = new EmbeddingRegistry();
    const adminHub = new SharedMemoryHub({ dbPath, agent: 'admin', embeddingRegistry: registry });
    try {
      adminHub.createAgent({ id: 'alice', name: 'Alice', permissions: ['read', 'search', 'create', 'update'] });
      adminHub.createAgent({ id: 'bob', name: 'Bob', permissions: ['read', 'search', 'create', 'update'] });
      const aliceToken = adminHub.createToken('alice', { label: 'test' }).token;
      const bobToken = adminHub.createToken('bob', { label: 'test' }).token;

      const aliceHub = new SharedMemoryHub({ dbPath, token: aliceToken, embeddingRegistry: registry });
      const bobHub = new SharedMemoryHub({ dbPath, token: bobToken, embeddingRegistry: registry });
      try {
        // Default search stays lexical even with no provider
        const defaultRes = await aliceHub.searchMemoryWithMeta({ query: 'sqlite' });
        assert.equal(defaultRes.retrieval, 'fts5_bm25_lexical');
        assert.equal(defaultRes.fallback, false);

        // Hybrid without active model falls back cleanly to FTS5
        const noModelRes = await aliceHub.searchMemoryWithMeta({ query: 'sqlite', mode: 'hybrid' });
        assert.equal(noModelRes.retrieval, 'fts5_bm25_lexical');
        assert.equal(noModelRes.fallback, true);

        const globalDb = adminHub.createMemory({
          kind: 'fact',
          title: 'Global DB note',
          content: 'SQLite backup uses WAL mode.',
          visibility: 'global',
        }).memory;
        const alicePrivate = aliceHub.createMemory({
          kind: 'fact',
          title: 'Alice private DB secret note',
          content: 'Database restore checklist for Alice only.',
          visibility: 'private',
        }).memory;
        const aliceRestricted = aliceHub.createMemory({
          kind: 'fact',
          title: 'Alice restricted proxy note',
          content: 'Network timeout proxy rule shared with none.',
          visibility: 'restricted',
          allowedAgents: [],
        }).memory;

        // Register deterministic provider and index
        const provider = makeDeterministicProvider({ model: 'det-iso', modelVersion: '1', dimensions: 3 });
        const model = adminHub.registerEmbeddingProvider(provider, { activate: true });
        await adminHub.reindexEmbeddings({ modelId: model.id });

        // Alice sees her private + restricted + global in hybrid search
        const aliceHybrid = await aliceHub.searchMemoryWithMeta({ query: '数据库备份', mode: 'hybrid', limit: 10 });
        assert.equal(aliceHybrid.retrieval, 'hybrid_fts5_vector');
        assert.equal(aliceHybrid.fallback, false);
        const aliceIds = new Set(aliceHybrid.results.map((r) => r.id));
        assert.ok(aliceIds.has(globalDb.id));
        assert.ok(aliceIds.has(alicePrivate.id));
        assert.ok(aliceIds.has(aliceRestricted.id));

        // Bob must NOT see Alice's private or restricted memories in semantic or hybrid search
        const bobSemantic = await bobHub.searchMemoryWithMeta({ query: '数据库备份', mode: 'semantic', limit: 10 });
        assert.equal(bobSemantic.retrieval, 'vector_cosine_semantic');
        const bobSemIds = new Set(bobSemantic.results.map((r) => r.id));
        assert.ok(bobSemIds.has(globalDb.id));
        assert.ok(!bobSemIds.has(alicePrivate.id));
        assert.ok(!bobSemIds.has(aliceRestricted.id));

        const bobHybrid = await bobHub.searchMemoryWithMeta({ query: 'proxy timeout', mode: 'hybrid', limit: 10 });
        const bobHybIds = new Set(bobHybrid.results.map((r) => r.id));
        assert.ok(!bobHybIds.has(aliceRestricted.id));
        assert.ok(!bobHybIds.has(alicePrivate.id));

        // Provider failure falls back cleanly to FTS5
        const failProvider = makeDeterministicProvider({ name: 'failmock', model: 'fail', modelVersion: '1', dimensions: 3, fail: true });
        const failModel = adminHub.registerEmbeddingProvider(failProvider, { activate: true });
        await adminHub.store.saveMemoryEmbedding(globalDb.id, failModel.id, 'hash', [1, 0, 0]);
        const fallbackRes = await bobHub.searchMemoryWithMeta({ query: 'WAL', mode: 'hybrid' });
        assert.equal(fallbackRes.retrieval, 'fts5_bm25_lexical');
        assert.equal(fallbackRes.fallback, true);
        assert.match(fallbackRes.fallbackReason, /simulated provider failure/);
      } finally {
        aliceHub.close();
        bobHub.close();
      }
    } finally {
      adminHub.close();
    }
  });
});

test('mergeHybridResults blends lexical and semantic scores deterministically', () => {
  const merged = mergeHybridResults(
    [
      { id: 'a', score: 1.0 },
      { id: 'b', score: 0.4 },
    ],
    [
      { memory: { id: 'b' }, similarity: 1.0 },
      { memory: { id: 'c' }, similarity: 0.8 },
    ],
    { limit: 3 },
  );
  assert.equal(merged.length, 3);
  assert.equal(merged[0].id, 'b'); // strong in both lexical and semantic
  assert.ok(merged[0].score > merged[1].score);
});

test('concurrent optimistic lock conflict and SQLite backup/restore verification', async () => {
  await withTempDirAsync(async (dir) => {
    const dbPath = path.join(dir, 'memory.db');
    const backupPath = path.join(dir, 'backup.db');
    const restorePath = path.join(dir, 'restore.db');

    const admin = new SharedMemoryHub({ dbPath, agent: 'admin' });
    try {
      admin.createAgent({ id: 'writer-a', name: 'Writer A', permissions: ['read', 'search', 'create', 'update'] });
      admin.createAgent({ id: 'writer-b', name: 'Writer B', permissions: ['read', 'search', 'create', 'update'] });
      const tokA = admin.createToken('writer-a').token;
      const tokB = admin.createToken('writer-b').token;

      const hubA = new SharedMemoryHub({ dbPath, token: tokA });
      const hubB = new SharedMemoryHub({ dbPath, token: tokB });
      try {
        const created = hubA.createMemory({ kind: 'fact', title: 'Concurrent test', content: 'v1 content' }).memory;
        assert.equal(created.version, 1);

        // Writer A wins v1 -> v2
        const updatedA = hubA.updateMemory(created.id, { content: 'v2 from A' }, 1);
        assert.equal(updatedA.version, 2);

        // Writer B attempts stale v1 -> VERSION_CONFLICT with current record
        assert.throws(
          () => hubB.updateMemory(created.id, { content: 'stale from B' }, 1),
          (err) => err.code === 'VERSION_CONFLICT' && err.currentVersion === 2 && err.current.content === 'v2 from A',
        );

        // Revoking Writer A token immediately blocks further calls
        const tokens = admin.listTokens('writer-a');
        admin.revokeToken(tokens[0].id);
        assert.throws(() => hubA.getMemory(created.id), (err) => err.code === 'AUTH_FAILED');

        // Consistent SQLite backup -> integrity_check -> restore copy read
        await backup(admin.store.db, backupPath);
        const checkDb = new DatabaseSync(backupPath);
        const integrity = checkDb.prepare('PRAGMA integrity_check').get();
        assert.equal(integrity.integrity_check, 'ok');
        checkDb.close();

        fs.copyFileSync(backupPath, restorePath);
        const restored = new SharedMemoryHub({ dbPath: restorePath, agent: 'admin' });
        try {
          const rec = restored.getMemory(created.id);
          assert.equal(rec.version, 2);
          assert.equal(rec.content, 'v2 from A');
          assert.equal(restored.stats().schemaVersion, 4);
        } finally {
          restored.close();
        }
      } finally {
        hubA.close();
        hubB.close();
      }
    } finally {
      admin.close();
    }
  });
});
