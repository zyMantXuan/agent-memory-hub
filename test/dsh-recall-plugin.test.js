import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { apply } from '../dsh-recall-bundle/index.js';
import { AgentMemory } from '../src/store.js';

const hookPath = fileURLToPath(new URL('../bin/memory-recall-hook.js', import.meta.url));

function createMockContext() {
  const contextProviders = new Map();
  const listeners = new Map();
  return {
    contextProviders,
    listeners,
    ctx: {
      systemPrompt: {
        context(definition) {
          contextProviders.set(definition.name, definition);
          return () => contextProviders.delete(definition.name);
        },
      },
      on(event, handler) {
        if (!listeners.has(event)) listeners.set(event, []);
        const list = listeners.get(event);
        list.push(handler);
        return () => {
          const index = list.indexOf(handler);
          if (index >= 0) list.splice(index, 1);
        };
      },
    },
  };
}

test('DSH recall plugin injects relevant shared memory into the prompt context', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-dsh-plugin-test-'));
  const dbPath = path.join(dir, 'memory.db');
  const store = new AgentMemory({ dbPath, agent: 'deepseek-harness' });
  try {
    store.remember({
      kind: 'procedure',
      title: '自动召回插件测试记忆',
      content: 'DSH 自动召回插件应该在用户消息进入模型前注入这条记忆。',
      scope: 'global',
    });
  } finally {
    store.close();
  }

  const mock = createMockContext();
  const cleanup = apply(mock.ctx, {
    nodePath: process.execPath,
    hookPath,
    dbPath,
    timeoutMs: 5000,
  });
  try {
    const preStepHandlers = mock.listeners.get('agent/pre-step') ?? [];
    assert.equal(preStepHandlers.length, 1);
    const decision = await preStepHandlers[0](
      {
        agent: { id: 'test-agent' },
        messages: [
          {
            id: 'message-1',
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: '自动召回插件测试：会注入哪条记忆？' }],
          },
        ],
      },
      async () => ({ kind: 'enter', messages: [] }),
    );
    assert.deepEqual(decision, { kind: 'enter', messages: [] });

    const provider = mock.contextProviders.get('agent-memory:recall');
    assert.ok(provider);
    const context = provider.text({ agent: { id: 'test-agent' } });
    assert.match(context, /自动召回插件测试记忆/);
  assert.match(context, /create_memory/);
  } finally {
    cleanup();
    assert.equal(mock.contextProviders.size, 0);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
