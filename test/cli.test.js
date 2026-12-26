import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/agent-memory.js', import.meta.url));

test('CLI stores and retrieves a memory, with --db before or after the command', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-cli-test-'));
  const db = path.join(dir, 'memory.db');
  try {
    const added = execFileSync(
      process.execPath,
      [
        bin,
        '--db',
        db,
        'add',
        '--kind',
        'fact',
        '--title',
        'CLI 测试',
        '--content',
        '这条记忆由命令行写入。',
        '--tag',
        'cli,test',
        '--json',
      ],
      { encoding: 'utf8' },
    );
    const parsedAdded = JSON.parse(added);
    assert.equal(parsedAdded.deduped, false);
    assert.equal(parsedAdded.memory.kind, 'fact');

    const searched = execFileSync(
      process.execPath,
      [bin, 'search', '命令行写入', '--db', db, '--json'],
      { encoding: 'utf8' },
    );
    const parsedSearched = JSON.parse(searched);
    assert.equal(parsedSearched.count, 1);
    assert.equal(parsedSearched.results[0].id, parsedAdded.memory.id);
    assert.deepEqual(parsedSearched.results[0].tags, ['cli', 'test']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
