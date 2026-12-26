#!/usr/bin/env node
// One-time / idempotent local setup for the Shared Memory Hub and local Codex.
// Secrets are written only to the local admin-token file and Codex's env table;
// raw tokens are never printed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SharedMemoryHub } from '../src/hub.js';
import { resolveDbPath } from '../src/paths.js';

function flag(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  const prefixed = process.argv.find((arg) => arg.startsWith(`${name}=`));
  return prefixed ? prefixed.slice(name.length + 1) : fallback;
}

function readSectionValue(text, section, key) {
  const lines = text.split(/\r?\n/);
  let start = lines.findIndex((line) => line.trim() === `[${section}]`);
  if (start < 0) return null;
  for (let i = start + 1; i < lines.length && !lines[i].trim().startsWith('['); i += 1) {
    const match = new RegExp(`^\\s*${key}\\s*=\\s*"([^"]*)"`).exec(lines[i]);
    if (match) return match[1];
  }
  return null;
}

function setSectionValue(text, section, key, value) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  let start = lines.findIndex((line) => line.trim() === `[${section}]`);
  const line = `${key} = "${value}"`;
  if (start < 0) {
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    lines.push('', `[${section}]`, line, '');
    return lines.join(eol);
  }
  let end = start + 1;
  while (end < lines.length && !lines[end].trim().startsWith('[')) end += 1;
  for (let i = start + 1; i < end; i += 1) {
    if (new RegExp(`^\\s*${key}\\s*=`).test(lines[i])) {
      lines[i] = line;
      return lines.join(eol);
    }
  }
  let insertAt = end;
  while (insertAt > start + 1 && lines[insertAt - 1].trim() === '') insertAt -= 1;
  lines.splice(insertAt, 0, line);
  return lines.join(eol);
}

const dbPath = resolveDbPath(flag('--db', process.env.AGENT_MEMORY_DB));
const codexHome = flag('--codex-home', process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
const tokenDir = path.join(os.homedir(), '.agent-memory');
const adminTokenPath = path.join(tokenDir, 'admin-token.txt');
const configPath = path.join(codexHome, 'config.toml');
const hooksPath = path.join(codexHome, 'hooks.json');
const hub = new SharedMemoryHub({ dbPath, agent: 'admin' });
const changedFiles = [];

try {
  const agents = hub.listAgents();
  if (!agents.some((agent) => agent.id === 'admin')) {
    hub.createAgent({ id: 'admin', name: 'Hub Admin', kind: 'admin', permissions: ['admin'], description: 'Local Hub administrator' });
  } else {
    const adminAgent = agents.find((agent) => agent.id === 'admin');
    if (!adminAgent.permissions.includes('admin')) {
      hub.updateAgent('admin', { permissions: ['admin'], status: 'active' });
    }
  }
  if (!agents.some((agent) => agent.id === 'codex')) {
    hub.createAgent({
      id: 'codex',
      name: 'Codex (local)',
      kind: 'openai-codex',
      permissions: ['read', 'search', 'create', 'update', 'archive'],
      description: 'Local Codex MCP client; no delete/admin permissions by default',
    });
  }

  fs.mkdirSync(tokenDir, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });

  let adminToken = fs.existsSync(adminTokenPath) ? fs.readFileSync(adminTokenPath, 'utf8').trim() : '';
  let adminTokenNote = 'reused existing admin token';
  const existingAdminAuth = adminToken ? hub.authenticateToken(adminToken) : null;
  if (!existingAdminAuth || existingAdminAuth.agentId !== 'admin' || !existingAdminAuth.isAdmin) {
    adminToken = hub.createToken('admin', { label: 'local-admin-panel' }).token;
    fs.writeFileSync(adminTokenPath, `${adminToken}\n`, { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(adminTokenPath, 0o600); } catch { /* Windows may not honor POSIX modes. */ }
    adminTokenNote = 'created new admin token';
  }

  let configText = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
  let codexToken = readSectionValue(configText, 'mcp_servers.agent_memory.env', 'AGENT_MEMORY_TOKEN') ?? '';
  let codexAuth = codexToken ? hub.authenticateToken(codexToken) : null;
  let codexTokenNote = 'reused existing Codex token';
  if (!codexAuth || codexAuth.agentId !== 'codex') {
    codexToken = hub.createToken('codex', { label: 'codex-local-mcp' }).token;
    codexTokenNote = 'created new Codex token';
  }

  if (configText) {
    if (!configText.includes('[mcp_servers.agent_memory]') || !configText.includes('[mcp_servers.agent_memory.env]')) {
      throw new Error(`Codex config is missing [mcp_servers.agent_memory.env]: ${configPath}`);
    }
    const nextConfig = setSectionValue(configText, 'mcp_servers.agent_memory.env', 'AGENT_MEMORY_TOKEN', codexToken);
    if (nextConfig !== configText) {
      const backup = `${configPath}.hub-backup-${Date.now()}`;
      fs.copyFileSync(configPath, backup);
      fs.writeFileSync(configPath, nextConfig, { encoding: 'utf8', mode: 0o600 });
      changedFiles.push(`config: ${configPath} (backup: ${backup})`);
    }
  } else {
    console.warn(`Codex config not found at ${configPath}; Codex token was created but not installed.`);
  }

  if (fs.existsSync(hooksPath)) {
    const hooksText = fs.readFileSync(hooksPath, 'utf8');
    try {
      const hooks = JSON.parse(hooksText);
      const wrapper = fileURLToPath(new URL('./memory-recall-hook-codex.js', import.meta.url)).replaceAll('\\', '/');
      const command = `node ${wrapper}`;
      let updated = false;
      for (const group of hooks?.hooks?.UserPromptSubmit ?? []) {
        for (const hook of group?.hooks ?? []) {
          if (hook?.type === 'command' && typeof hook.command === 'string' && hook.command.includes('memory-recall-hook')) {
            if (hook.command !== command) { hook.command = command; updated = true; }
          }
        }
      }
      if (updated) {
        const backup = `${hooksPath}.hub-backup-${Date.now()}`;
        fs.copyFileSync(hooksPath, backup);
        fs.writeFileSync(hooksPath, `${JSON.stringify(hooks, null, 2)}\n`, 'utf8');
        changedFiles.push(`hooks: ${hooksPath} (backup: ${backup})`);
      }
    } catch (error) {
      console.warn(`Codex hooks.json was not updated: ${error instanceof Error ? error.message : error}`);
    }
  }

  const stats = hub.stats();
  console.log('Shared Memory Hub bootstrap complete.');
  console.log(`database: ${dbPath}`);
  console.log(`schema: ${stats.schemaVersion}; memories: ${stats.total}; active: ${stats.active}`);
  console.log(`admin token: ${adminTokenNote}; read it from ${adminTokenPath}`);
  console.log(`codex token: ${codexTokenNote}; installed in Codex MCP env (value hidden)`);
  for (const change of changedFiles) console.log(change);
  console.log('Next: restart the Codex app (or start a new Codex session) so MCP reloads; then trust the UserPromptSubmit hook once via /hooks if needed.');
} catch (error) {
  console.error('Hub bootstrap failed:', error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  hub.close();
}
