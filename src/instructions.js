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
  'Shared agent memory and multi-agent collaboration are available through the authenticated Shared Memory Hub.',
  'Memory tools: search_memory, get_memory, list_memories, get_recent_memories, get_related_memories, create_memory, update_memory, append_memory, archive_memory, delete_memory, restore_memory, get_memory_history, get_memory_stats, get_agent_info, health_check.',
  'Collaboration tools: create_task, enqueue_task, dispatch_task, get_task_progress, list_tasks, get_task, claim_task, update_task, transition_task, retry_task, release_task, complete_task, cancel_task, submit_task_review, get_task_history, get_dispatcher_status, send_message, get_inbox, ack_message, acquire_lock, release_lock, list_locks, set_agent_status, list_agents_directory.',
  '',
  'Use it automatically, without waiting to be asked:',
  '- At the start of a non-trivial task, call search_memory with one or two short task queries, and check get_inbox(unreadOnly=true) / list_tasks(onlyMine=true) if collaborating with other agents. Default retrieval is FTS5/BM25 lexical search; semantic/hybrid is used only when configured and active.',
  '- Apply recalled memories and handoffs, but let the user’s current instruction win when it conflicts with an old memory.',
  '- When coordinating across agents: claim a task with claim_task before working on it (atomic lease prevents double work), acquire soft resource locks with acquire_lock before modifying shared files/modules (returns a monotonic fencingToken), update progress with expectedVersion, finish with complete_task (auto-releases task locks; optionally pass structured handoff + handoffToAgent for automatic inbox handoff), and acknowledge processed inbox messages with ack_message. Use list_agents_directory / set_agent_status to discover capabilities and presence.',
  '- For controlled headless direct dispatch across the 4-agent mesh (claude-code, codex, deepseek-harness, antigravity): create a queued task via enqueue_task and call dispatch_task (prefer dryRun=true first; pass background=true for non-blocking execution). Watch real-time stage and logs with get_task_progress (or /admin) and abort in-flight runs with cancel_task. Manual "open" tasks are never hijacked, recursion depth/call-chain/concurrency guards prevent loops, and branches are never auto-merged or pushed.',
  '- Before finishing, use create_memory for small durable records: user preferences/facts, project conventions, reusable procedures and lessons. Set confirmed=true only when the user explicitly confirmed the fact. Never store passwords, API keys, tokens, private keys or large raw logs.',
  '- To revise a memory or task, read it first and send its current version as expectedVersion. On VERSION_CONFLICT inspect the returned current record and retry safely; never blindly overwrite.',
  '- Use category values: User_Profile, User_Preferences, Project_Memory, Agent_Memory, Task_Memory, Knowledge_Memory, Decision_Memory, Workflow_Memory. Use scope "global", "project:<name>" or "agent:<name>".',
  '- Your writer identity and permissions come from the authenticated agent token. You cannot spoof another agent. Do not attempt administrative operations without permission.',
  '- Use archive_memory instead of delete_memory unless the record truly must be permanently removed. Deletion requires admin-granted permission. Use get_memory_history/restore_memory to recover a mistaken edit.',
].join('\n');
