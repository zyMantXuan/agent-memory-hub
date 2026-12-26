import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function defaultDbPath() {
  const configured = process.env.AGENT_MEMORY_DB;
  if (configured && configured.trim()) return path.resolve(configured.trim());

  const home = process.env.AGENT_MEMORY_HOME
    ? path.resolve(process.env.AGENT_MEMORY_HOME.trim())
    : path.join(os.homedir(), '.agent-memory');
  return path.join(home, 'memory.db');
}

export function resolveDbPath(explicit) {
  const value = explicit == null ? '' : String(explicit).trim();
  return value ? path.resolve(value) : defaultDbPath();
}

export function ensureParentDir(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
}
