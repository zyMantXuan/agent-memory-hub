export const MEMORY_INSTRUCTIONS = [
  'Shared agent memory is available through this server. It is one local store used by multiple agents (DeepSeek Harness, Claude, and others). In hosts that prefix MCP tools, the tools appear as mcp__agent_memory__memory_search, mcp__agent_memory__memory_remember, mcp__agent_memory__memory_get, mcp__agent_memory__memory_update, mcp__agent_memory__memory_forget, mcp__agent_memory__memory_list, and mcp__agent_memory__memory_stats.',
  '',
  'Use it automatically, without waiting to be asked:',
  '- At the start of a non-trivial task, call the memory search tool (memory_search) with one or two short queries for the task. Search before asking the user to repeat context or rediscovering known facts.',
  '- Apply recalled memories, but let the user’s current instruction win when it conflicts with an old memory.',
  '- Before finishing a task, call the memory remember tool (memory_remember) for durable knowledge worth reusing: user preferences/facts, project conventions, reusable commands/procedures, and errors or lessons. Store small, self-contained records, not long transcripts.',
  '- If new information corrects an existing memory, get it with memory_get and revise it with memory_update. If a memory is obsolete, call memory_forget.',
  '- Use scope "global" for machine/user-wide knowledge, "project:<name>" for repository-specific knowledge, and "agent:<name>" only for an agent’s own quirks.',
  '- Never store passwords, API keys, tokens, private keys, or large raw logs. Summarize instead.',
].join('\n');

export const HUB_MCP_INSTRUCTIONS = [
  'Shared agent memory is available through the authenticated Shared Memory Hub. Tools: search_memory, get_memory, list_memories, get_recent_memories, get_related_memories, create_memory, update_memory, append_memory, archive_memory, delete_memory, restore_memory, get_memory_history, get_memory_stats, get_agent_info, health_check.',
  '',
  'Use it automatically, without waiting to be asked:',
  '- At the start of a non-trivial task, call search_memory with one or two short task queries. Search before asking the user to repeat context or rediscovering known facts. Retrieval is currently FTS5/BM25 lexical search; do not describe it as embedding-semantic.',
  '- Apply recalled memories, but let the user’s current instruction win when it conflicts with an old memory.',
  '- Before finishing, use create_memory for small durable records: user preferences/facts, project conventions, reusable procedures and lessons. Set confirmed=true only when the user explicitly confirmed the fact. Never store passwords, API keys, tokens, private keys or large raw logs.',
  '- To revise a memory, first get_memory, then update_memory (or append_memory) with the current version as expectedVersion. A VERSION_CONFLICT response includes the current record: inspect it and retry safely; never blindly overwrite.',
  '- Use category values: User_Profile, User_Preferences, Project_Memory, Agent_Memory, Task_Memory, Knowledge_Memory, Decision_Memory, Workflow_Memory. Use scope "global", "project:<name>" or "agent:<name>".',
  '- Your writer identity and permissions come from the authenticated agent token. You cannot spoof another agent. Do not attempt administrative operations without permission.',
  '- Use archive_memory instead of delete_memory unless the record truly must be permanently removed. Deletion requires admin-granted permission. Use get_memory_history/restore_memory to recover a mistaken edit.',
].join('\n');
