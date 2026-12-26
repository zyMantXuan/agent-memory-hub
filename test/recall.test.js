import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { AgentMemory } from '../src/store.js';
import { buildRecallContext, projectScopeFromPath } from '../src/recall.js';

const hookPath = fileURLToPath(new URL('../bin/memory-recall-hook.js', import.meta.url));

test('auto-recall finds global and matching project memories', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-recall-test-'));
  const dbPath = path.join(dir, 'memory.db');
  const store = new AgentMemory({ dbPath, agent: 'deepseek-harness' });
  try {
    const global = store.remember({
      kind: 'procedure',
      title: 'Claude Code 下载失败处理',
      content: '直连 downloads.claude.ai 会 403，需要用代理手动安装 Claude Code。',
      scope: 'global',
      tags: ['claude-code', 'proxy'],
    }).memory;
    const project = store.remember({
      kind: 'project',
      title: 'ccdpv4 记忆库',
      content: 'ccdpv4 使用 Node.js 和 SQLite 共享记忆库。',
      scope: 'project:ccdpv4',
      tags: ['ccdpv4'],
    }).memory;
    store.remember({
      kind: 'fact',
      title: '无关水果',
      content: '香蕉和苹果是水果。',
      scope: 'global',
      tags: ['fruit'],
    });

    assert.equal(projectScopeFromPath('C:/Users/example/workspace/ccdpv4'), 'project:ccdpv4');

    const result = buildRecallContext({
      dbPath,
      query: 'ccdpv4 Claude Code 代理下载失败',
      cwd: 'C:/Users/example/workspace/ccdpv4',
    });
    assert.match(result.text, /Shared agent memory/);
    assert.ok(result.memories.some((memory) => memory.id === global.id));
    assert.ok(result.memories.some((memory) => memory.id === project.id));
    assert.ok(!result.text.includes('香蕉'));
    assert.match(result.text, /memory_remember/);

    const projectOnly = buildRecallContext({
      dbPath,
      query: 'Node SQLite',
      cwd: 'C:/Users/example/workspace/ccdpv4',
    });
    assert.ok(projectOnly.memories.some((memory) => memory.id === project.id));
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('memory-recall-hook writes standard additionalContext JSON', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-hook-test-'));
  const dbPath = path.join(dir, 'memory.db');
  const store = new AgentMemory({ dbPath, agent: 'test' });
  try {
    store.remember({
      kind: 'fact',
      title: 'Hook 测试记忆',
      content: '自动召回钩子应当返回这一条。',
      scope: 'global',
    });
  } finally {
    store.close();
  }

  const result = spawnSync(process.execPath, [hookPath], {
    input: JSON.stringify({ prompt: '自动召回钩子应该返回什么？', cwd: dir }),
    encoding: 'utf8',
    env: { ...process.env, AGENT_MEMORY_DB: dbPath },
  });
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(output.hookSpecificOutput.additionalContext, /Hook 测试记忆/);
  fs.rmSync(dir, { recursive: true, force: true });
});
