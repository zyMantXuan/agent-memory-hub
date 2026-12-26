#!/usr/bin/env node
// Claude uses the authenticated Hub tool names.
process.env.AGENT_MEMORY_RECALL_TOOLSET = 'hub';
process.env.AGENT_MEMORY_RECALL_AGENT = 'claude-code';
await import('./memory-recall-hook.js');
