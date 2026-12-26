#!/usr/bin/env node
// Codex uses the authenticated Hub tool names and may recall its own private memories.
process.env.AGENT_MEMORY_RECALL_TOOLSET = 'hub';
process.env.AGENT_MEMORY_RECALL_AGENT = 'codex';
await import('./memory-recall-hook.js');
