/**
 * Embedding Provider contract and optional adapters (phase 2).
 *
 * Memory CRUD and the default FTS5/BM25 search do NOT depend on this module.
 * Providers are only used when semantic or hybrid retrieval is explicitly
 * configured and available. Never hard-code or persist API keys here.
 */
export class EmbeddingProvider {
  constructor({ name, model, modelVersion, dimensions, metadata = null } = {}) {
    if (!name || !model || !modelVersion || !Number.isInteger(dimensions) || dimensions < 1) {
      throw new Error('EmbeddingProvider requires name, model, modelVersion and positive integer dimensions');
    }
    this.name = String(name);
    this.model = String(model);
    this.modelVersion = String(modelVersion);
    this.dimensions = dimensions;
    this.metadata = metadata;
  }

  /** @returns {Promise<number[][]>} one vector per input text */
  async embed(_texts) {
    throw new Error(`Embedding provider ${this.name} does not implement embed()`);
  }

  async isAvailable() {
    return false;
  }

  describe() {
    return {
      name: this.name,
      model: this.model,
      modelVersion: this.modelVersion,
      dimensions: this.dimensions,
      metadata: this.metadata,
    };
  }
}

export function embeddingModelId({ name, model, modelVersion, dimensions }) {
  return [name, model, modelVersion, dimensions].map(String).join('::');
}

function assertValidVector(vector, expectedDimensions) {
  if (!Array.isArray(vector) && !ArrayBuffer.isView(vector)) {
    throw new Error('Embedding vector must be an array or typed array');
  }
  if (expectedDimensions !== undefined && vector.length !== expectedDimensions) {
    throw new Error(`Embedding vector dimension mismatch: expected ${expectedDimensions}, got ${vector.length}`);
  }
  for (let i = 0; i < vector.length; i += 1) {
    if (!Number.isFinite(Number(vector[i]))) {
      throw new Error(`Embedding vector contains a non-finite number at index ${i}`);
    }
  }
}

/** Encode a numeric vector into a compact Float32 little-endian Buffer for SQLite BLOB storage. */
export function encodeVector(vector, expectedDimensions) {
  assertValidVector(vector, expectedDimensions);
  const floats = vector instanceof Float32Array ? vector : Float32Array.from(vector, Number);
  return Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength);
}

/** Decode a Float32 BLOB back into a Float32Array. */
export function decodeVector(blob, expectedDimensions) {
  if (!blob || !(blob instanceof Uint8Array || ArrayBuffer.isView(blob))) {
    throw new Error('Embedding BLOB must be a Buffer or typed array');
  }
  const bytes = blob instanceof Buffer ? blob : Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
  if (bytes.byteLength % 4 !== 0) {
    throw new Error(`Invalid Float32 BLOB byte length: ${bytes.byteLength}`);
  }
  const view = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  if (expectedDimensions !== undefined && view.length !== expectedDimensions) {
    throw new Error(`Decoded embedding dimension mismatch: expected ${expectedDimensions}, got ${view.length}`);
  }
  return view;
}

/** Cosine similarity in [-1, 1]; returns 0 for zero-norm vectors. */
export function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) {
    throw new Error('cosineSimilarity requires non-empty vectors of equal length');
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = Number(a[i]);
    const y = Number(b[i]);
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) return 0;
  return dot / denom;
}

/**
 * Blend lexical (BM25/FTS5) and semantic (cosine similarity) rankings.
 * Each item is keyed by `memory.id`. Output scores are normalized in [0, 1].
 */
export function mergeHybridResults(lexicalResults = [], semanticResults = [], options = {}) {
  const lexicalWeight = Number(options.lexicalWeight ?? 0.55);
  const semanticWeight = Number(options.semanticWeight ?? 0.45);
  const totalWeight = lexicalWeight + semanticWeight || 1;
  const limit = Math.max(1, Number(options.limit ?? 8));

  const byId = new Map();

  for (const item of lexicalResults) {
    const id = item.id;
    const lexScore = Number.isFinite(Number(item.score)) ? Math.max(0, Math.min(1, Number(item.score))) : 0;
    byId.set(id, { memory: item, lexicalScore: lexScore, semanticScore: 0 });
  }

  for (const entry of semanticResults) {
    const memory = entry.memory ?? entry;
    const id = memory.id;
    const rawSim = Number.isFinite(Number(entry.similarity)) ? Number(entry.similarity) : 0;
    const semScore = Math.max(0, Math.min(1, (rawSim + 1) / 2));
    const existing = byId.get(id);
    if (existing) {
      existing.semanticScore = Math.max(existing.semanticScore, semScore);
    } else {
      byId.set(id, { memory, lexicalScore: 0, semanticScore: semScore });
    }
  }

  return [...byId.values()]
    .map(({ memory, lexicalScore, semanticScore }) => {
      const score = (lexicalWeight * lexicalScore + semanticWeight * semanticScore) / totalWeight;
      return { ...memory, score, lexicalScore, semanticScore };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

/**
 * OpenAI Embeddings adapter. Requires an explicit API key (via constructor
 * option or OPENAI_API_KEY env var) and never logs or persists it.
 */
export class OpenAIEmbeddingProvider extends EmbeddingProvider {
  constructor(options = {}) {
    const model = options.model ?? 'text-embedding-3-small';
    const modelVersion = options.modelVersion ?? '1';
    const dimensions = options.dimensions ?? 1536;
    super({
      name: options.name ?? 'openai',
      model,
      modelVersion,
      dimensions,
      metadata: {
        baseUrl: String(options.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, ''),
        requiresApiKey: true,
        ...(options.metadata ?? {}),
      },
    });
    this._apiKeyOption = options.apiKey ?? null;
    this.baseUrl = this.metadata.baseUrl;
    this.timeoutMs = Number(options.timeoutMs ?? 15_000);
    this._fetch = options.fetchImpl ?? globalThis.fetch;
  }

  _apiKey() {
    const key = this._apiKeyOption ?? process.env.OPENAI_API_KEY ?? '';
    return typeof key === 'string' && key.trim() ? key.trim() : null;
  }

  async isAvailable() {
    return Boolean(this._apiKey() && typeof this._fetch === 'function');
  }

  async embed(texts) {
    const apiKey = this._apiKey();
    if (!apiKey) throw new Error('OpenAIEmbeddingProvider requires OPENAI_API_KEY or options.apiKey');
    if (!Array.isArray(texts) || texts.length === 0) return [];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this._fetch(`${this.baseUrl}/embeddings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: this.model,
          input: texts,
          dimensions: this.dimensions,
        }),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`OpenAI Embeddings API returned HTTP ${response.status}`);
      }
      const data = await response.json();
      if (!Array.isArray(data?.data) || data.data.length !== texts.length) {
        throw new Error('OpenAI Embeddings API returned an unexpected payload');
      }
      const sorted = [...data.data].sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0));
      const vectors = sorted.map((item) => item.embedding);
      for (const vector of vectors) assertValidVector(vector, this.dimensions);
      return vectors;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Local Embedding adapter. Supports either:
 * - an in-process `embedFn(texts)` (e.g. transformers.js wrapper or test double)
 * - an HTTP `endpoint` serving OpenAI-compatible `{ data: [{ embedding }] }`
 *   or Ollama `{ embeddings: [[...]] }` responses.
 *
 * Does NOT download models or make network requests during construction.
 */
export class LocalEmbeddingProvider extends EmbeddingProvider {
  constructor(options = {}) {
    const model = options.model ?? 'local-unconfigured';
    const modelVersion = options.modelVersion ?? '1';
    const dimensions = options.dimensions ?? 384;
    super({
      name: options.name ?? 'local',
      model,
      modelVersion,
      dimensions,
      metadata: {
        endpoint: options.endpoint ?? null,
        format: options.format ?? 'openai',
        ...(options.metadata ?? {}),
      },
    });
    this._embedFn = typeof options.embedFn === 'function' ? options.embedFn : null;
    this.endpoint = options.endpoint ? String(options.endpoint).trim() : null;
    this.format = options.format ?? 'openai';
    this.timeoutMs = Number(options.timeoutMs ?? 15_000);
    this._fetch = options.fetchImpl ?? globalThis.fetch;
  }

  async isAvailable() {
    if (this._embedFn) return true;
    return Boolean(this.endpoint && typeof this._fetch === 'function');
  }

  async embed(texts) {
    if (!Array.isArray(texts) || texts.length === 0) return [];
    if (this._embedFn) {
      const vectors = await this._embedFn(texts);
      if (!Array.isArray(vectors) || vectors.length !== texts.length) {
        throw new Error('Local embedding embedFn returned an unexpected number of vectors');
      }
      for (const vector of vectors) assertValidVector(vector, this.dimensions);
      return vectors;
    }
    if (!this.endpoint) {
      throw new Error('LocalEmbeddingProvider requires options.embedFn or options.endpoint');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const body = this.format === 'ollama'
        ? { model: this.model, input: texts }
        : { model: this.model, input: texts };
      const response = await this._fetch(this.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new Error(`Local embedding endpoint returned HTTP ${response.status}`);
      }
      const data = await response.json();
      const vectors = this.format === 'ollama'
        ? data?.embeddings
        : Array.isArray(data?.data)
          ? [...data.data].sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0)).map((item) => item.embedding)
          : null;
      if (!Array.isArray(vectors) || vectors.length !== texts.length) {
        throw new Error('Local embedding endpoint returned an unexpected payload');
      }
      for (const vector of vectors) assertValidVector(vector, this.dimensions);
      return vectors;
    } finally {
      clearTimeout(timer);
    }
  }
}

export class EmbeddingRegistry {
  constructor() {
    this.providers = new Map();
  }

  register(provider) {
    if (!(provider instanceof EmbeddingProvider)) {
      throw new Error('provider must extend EmbeddingProvider');
    }
    const key = embeddingModelId({
      name: provider.name,
      model: provider.model,
      modelVersion: provider.modelVersion,
      dimensions: provider.dimensions,
    });
    if (this.providers.has(key)) throw new Error(`Embedding provider already registered: ${key}`);
    this.providers.set(key, provider);
    return key;
  }

  unregister(id) {
    return this.providers.delete(id);
  }

  get(id) {
    return this.providers.get(id) ?? null;
  }

  list() {
    return [...this.providers.values()].map((provider) => ({
      id: embeddingModelId(provider),
      ...provider.describe(),
    }));
  }

  async embed(id, texts) {
    const provider = this.get(id);
    if (!provider) throw new Error(`Embedding provider not registered: ${id}`);
    if (!(await provider.isAvailable())) throw new Error(`Embedding provider not available: ${id}`);
    const vectors = await provider.embed(texts);
    if (!Array.isArray(vectors) || vectors.length !== texts.length) {
      throw new Error('Embedding provider returned an unexpected number of vectors');
    }
    for (const vector of vectors) {
      assertValidVector(vector, provider.dimensions);
    }
    return vectors;
  }
}

export const defaultEmbeddingRegistry = new EmbeddingRegistry();

/**
 * Create an EmbeddingRegistry from environment variables, or null when no
 * provider is explicitly configured. Keeps FTS5 as the zero-dependency default.
 *
 * Supported env vars:
 * - AGENT_MEMORY_EMBEDDING_PROVIDER: "ollama" | "openai" | "local" (unset = disabled)
 * - AGENT_MEMORY_EMBEDDING_ENDPOINT: e.g. http://127.0.0.1:11434/api/embed
 * - AGENT_MEMORY_EMBEDDING_MODEL: e.g. nomic-embed-text
 * - AGENT_MEMORY_EMBEDDING_MODEL_VERSION: default "1"
 * - AGENT_MEMORY_EMBEDDING_DIMENSIONS: e.g. 768
 */
export function buildEmbeddingConfigFromEnv(env = process.env) {
  const raw = String(env.AGENT_MEMORY_EMBEDDING_PROVIDER ?? '').trim().toLowerCase();
  if (!raw || raw === 'none' || raw === 'disabled' || raw === 'false') return null;

  if (raw === 'ollama') {
    return {
      kind: 'ollama',
      name: 'ollama',
      endpoint: String(env.AGENT_MEMORY_EMBEDDING_ENDPOINT ?? 'http://127.0.0.1:11434/api/embed').trim(),
      model: String(env.AGENT_MEMORY_EMBEDDING_MODEL ?? 'nomic-embed-text').trim(),
      modelVersion: String(env.AGENT_MEMORY_EMBEDDING_MODEL_VERSION ?? '1').trim(),
      dimensions: Number(env.AGENT_MEMORY_EMBEDDING_DIMENSIONS ?? 768),
      format: 'ollama',
    };
  }

  if (raw === 'fastembed') {
    return {
      kind: 'fastembed',
      name: 'fastembed',
      endpoint: String(env.AGENT_MEMORY_EMBEDDING_ENDPOINT ?? 'http://127.0.0.1:11435/v1/embeddings').trim(),
      model: String(env.AGENT_MEMORY_EMBEDDING_MODEL ?? 'BAAI/bge-small-zh-v1.5').trim(),
      modelVersion: String(env.AGENT_MEMORY_EMBEDDING_MODEL_VERSION ?? '1').trim(),
      dimensions: Number(env.AGENT_MEMORY_EMBEDDING_DIMENSIONS ?? 512),
      format: 'openai',
    };
  }

  if (raw === 'local') {
    const endpoint = String(env.AGENT_MEMORY_EMBEDDING_ENDPOINT ?? '').trim() || null;
    return {
      kind: 'local',
      name: 'local',
      endpoint,
      model: String(env.AGENT_MEMORY_EMBEDDING_MODEL ?? 'local-unconfigured').trim(),
      modelVersion: String(env.AGENT_MEMORY_EMBEDDING_MODEL_VERSION ?? '1').trim(),
      dimensions: Number(env.AGENT_MEMORY_EMBEDDING_DIMENSIONS ?? 384),
      format: String(env.AGENT_MEMORY_EMBEDDING_FORMAT ?? 'openai').trim().toLowerCase(),
    };
  }

  if (raw === 'openai') {
    return {
      kind: 'openai',
      name: 'openai',
      baseUrl: String(env.AGENT_MEMORY_EMBEDDING_ENDPOINT ?? 'https://api.openai.com/v1').trim(),
      model: String(env.AGENT_MEMORY_EMBEDDING_MODEL ?? 'text-embedding-3-small').trim(),
      modelVersion: String(env.AGENT_MEMORY_EMBEDDING_MODEL_VERSION ?? '1').trim(),
      dimensions: Number(env.AGENT_MEMORY_EMBEDDING_DIMENSIONS ?? 1536),
    };
  }

  throw new Error(`Unsupported AGENT_MEMORY_EMBEDDING_PROVIDER: ${raw}`);
}

export function buildEmbeddingRegistryFromEnv(env = process.env) {
  const config = buildEmbeddingConfigFromEnv(env);
  if (!config) return null;
  const registry = new EmbeddingRegistry();
  const provider = config.kind === 'openai'
    ? new OpenAIEmbeddingProvider({
        name: config.name,
        baseUrl: config.baseUrl,
        model: config.model,
        modelVersion: config.modelVersion,
        dimensions: config.dimensions,
        apiKey: env.OPENAI_API_KEY,
      })
    : new LocalEmbeddingProvider({
        name: config.name,
        endpoint: config.endpoint,
        model: config.model,
        modelVersion: config.modelVersion,
        dimensions: config.dimensions,
        format: config.format,
      });
  registry.register(provider);
  return { registry, provider, config };
}
