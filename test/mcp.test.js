import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/agent-memory.js', import.meta.url));

test('MCP stdio refuses unauthenticated startup', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-mcp-auth-test-'));
  try {
    const result = spawnSync(process.execPath, [bin, 'serve-mcp', '--db', path.join(dir, 'memory.db')], {
      env: { ...process.env, AGENT_MEMORY_AGENT: 'codex', AGENT_MEMORY_DB: path.join(dir, 'memory.db'), AGENT_MEMORY_TOKEN: '' },
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /AGENT_MEMORY_TOKEN is required/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
