import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AgentMemory } from '../src/store.js';

const hookPath = fileURLToPath(new URL('../bin/memory-recall-hook-antigravity.js', import.meta.url));

test('Antigravity PreInvocation hook injects shared memory on the first invocation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-antigravity-test-'));
  const dbPath = path.join(dir, 'memory.db');
  const store = new AgentMemory({ dbPath, agent: 'test' });
  try {
    store.remember({
      kind: 'procedure',
      title: 'Antigravity 注入测试记忆',
      content: '这是给 Antigravity 的 PreInvocation hook 用的测试记忆。',
      scope: 'global',
    });
  } finally {
    store.close();
  }

  try {
    const result = spawnSync(process.execPath, [hookPath], {
      input: JSON.stringify({
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        lastUserInput: 'Antigravity 预调用钩子应该注入哪条记忆？',
        cwd: dir,
        conversationId: 'test-conversation',
      }),
      encoding: 'utf8',
      env: { ...process.env, AGENT_MEMORY_DB: dbPath },
    });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.injectSteps.length, 1);
    assert.match(output.injectSteps[0].systemMessage.systemMessage, /Antigravity 注入测试记忆/);
  assert.match(output.injectSteps[0].systemMessage.systemMessage, /create_memory/);

    const later = spawnSync(process.execPath, [hookPath], {
      input: JSON.stringify({
        hookEventName: 'PreInvocation',
        invocationNum: 1,
        lastUserInput: 'Antigravity 预调用钩子应该注入哪条记忆？',
        cwd: dir,
      }),
      encoding: 'utf8',
      env: { ...process.env, AGENT_MEMORY_DB: dbPath },
    });
    assert.equal(later.status, 0, later.stderr);
    assert.deepEqual(JSON.parse(later.stdout), {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Antigravity hook returns an empty object when there is no prompt or match', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-antigravity-empty-'));
  const dbPath = path.join(dir, 'memory.db');
  const store = new AgentMemory({ dbPath, agent: 'test' });
  store.close();
  try {
    const noMatch = spawnSync(process.execPath, [hookPath], {
      input: JSON.stringify({
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        lastUserInput: '这是一个空的共享记忆库，应当没有可注入的记录',
        cwd: dir,
      }),
      encoding: 'utf8',
      env: { ...process.env, AGENT_MEMORY_DB: dbPath },
    });
    assert.equal(noMatch.status, 0, noMatch.stderr);
    assert.deepEqual(JSON.parse(noMatch.stdout), {});

    const noPrompt = spawnSync(process.execPath, [hookPath], {
      input: JSON.stringify({ hookEventName: 'PreInvocation', invocationNum: 0 }),
      encoding: 'utf8',
      env: { ...process.env, AGENT_MEMORY_DB: dbPath },
    });
    assert.equal(noPrompt.status, 0, noPrompt.stderr);
    assert.deepEqual(JSON.parse(noPrompt.stdout), {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
