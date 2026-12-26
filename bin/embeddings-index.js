#!/usr/bin/env node
// Register, activate and generate embeddings for active memories using the
// configured local (e.g. Ollama) or OpenAI embedding provider.
// Never prints tokens or API keys.
import process from 'node:process';
import { LocalEmbeddingProvider, OpenAIEmbeddingProvider, EmbeddingRegistry } from '../src/embeddings.js';
import { SharedMemoryHub } from '../src/hub.js';
import { resolveDbPath } from '../src/paths.js';

function flag(name, fallback = null) {
  const index = process.argv.indexOf(name);
  if (index >= 0 && process.argv[index + 1] && !process.argv[index + 1].startsWith('--')) {
    return process.argv[index + 1];
  }
  const prefixed = process.argv.find((arg) => arg.startsWith(`${name}=`));
  return prefixed ? prefixed.slice(name.length + 1) : fallback;
}

const hasFlag = (name) => process.argv.includes(name);

async function main() {
  const providerKind = String(flag('--provider', process.env.AGENT_MEMORY_EMBEDDING_PROVIDER ?? 'ollama')).toLowerCase();
  const model = String(flag('--model', process.env.AGENT_MEMORY_EMBEDDING_MODEL ?? 'nomic-embed-text'));
  const modelVersion = String(flag('--model-version', process.env.AGENT_MEMORY_EMBEDDING_MODEL_VERSION ?? '1'));
  const dimensions = Number(flag('--dimensions', process.env.AGENT_MEMORY_EMBEDDING_DIMENSIONS ?? (providerKind === 'openai' ? 1536 : 768)));
  const endpoint = String(flag('--endpoint', process.env.AGENT_MEMORY_EMBEDDING_ENDPOINT ?? 'http://127.0.0.1:11434/api/embed'));
  const force = hasFlag('--force');
  const noActivate = hasFlag('--no-activate');
  const dbPath = resolveDbPath(flag('--db', process.env.AGENT_MEMORY_DB));

  const registry = new EmbeddingRegistry();
  const provider = providerKind === 'openai'
    ? new OpenAIEmbeddingProvider({ model, modelVersion, dimensions, baseUrl: endpoint })
    : new LocalEmbeddingProvider({
        name: providerKind,
        model,
        modelVersion,
        dimensions,
        endpoint,
        format: providerKind === 'ollama' ? 'ollama' : 'openai',
      });
  registry.register(provider);

  if (!(await provider.isAvailable())) {
    throw new Error(`Embedding provider "${providerKind}" is not available or missing configuration.`);
  }

  const hub = new SharedMemoryHub({ dbPath, agent: 'admin', embeddingRegistry: registry });
  try {
    const modelRecord = hub.registerEmbeddingProvider(provider, { activate: !noActivate });
    const result = await hub.reindexEmbeddings({ modelId: modelRecord.id, force });
    const stats = hub.embeddingStats();
    console.log(JSON.stringify({
      ok: true,
      dbPath,
      model: modelRecord.id,
      activeModelId: stats.activeModelId,
      dimensions: modelRecord.dimensions,
      ...result,
      totalVectors: stats.totalVectors,
    }, null, 2));
  } finally {
    hub.close();
  }
}

main().catch((error) => {
  console.error('Embedding indexing failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
