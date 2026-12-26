import fs from 'node:fs';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { resolveDbPath } from './paths.js';
import { AgentMemory } from './store.js';

const OPTIONS = {
  db: { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  json: { type: 'boolean' },
  kind: { type: 'string' },
  title: { type: 'string' },
  content: { type: 'string' },
  file: { type: 'string' },
  stdin: { type: 'boolean' },
  tag: { type: 'string', multiple: true },
  scope: { type: 'string' },
  importance: { type: 'string' },
  confidence: { type: 'string' },
  source: { type: 'string' },
  agent: { type: 'string' },
  session: { type: 'string' },
  'expires-in-days': { type: 'string' },
  status: { type: 'string' },
  limit: { type: 'string' },
  offset: { type: 'string' },
  'include-archived': { type: 'boolean' },
  'include-expired': { type: 'boolean' },
  'clear-tags': { type: 'boolean' },
  hard: { type: 'boolean' },
};

const HELP = `agent-memory — shared local memory for multiple AI agents

用法:
  agent-memory <command> [options]

命令:
  add                 新增一条记忆（别名 remember）
  search [query...]   检索记忆（别名 recall；query 为空时按重要度/时间列出）
  get <id>            读取一条完整记忆
  update <id>         修改一条记忆
  forget <id>         归档一条记忆；--hard 永久删除
  list                列出记忆
  stats               查看数据库路径、数量、类型统计
  init                初始化数据库并显示路径
  serve-mcp           以 MCP stdio server 运行（供 Claude / DSH 接入）

常用选项:
  --db <path>                   SQLite 文件路径（默认 ~/.agent-memory/memory.db）
  --json                        输出 JSON
  --kind <kind>                 fact | preference | project | procedure | episode | summary
  --title <text>               记忆标题
  --content <text>             记忆内容；--content - 或 --stdin 从标准输入读取
  --file <path>                从文件读取内容
  --tag <tag>                  可重复；多个标签用逗号分隔也可以
  --scope <scope>              global | project:<name> | agent:<name>
  --importance <1-5>           重要度，默认 3
  --confidence <0-1>           置信度，默认 0.8
  --source <text>              来源说明
  --agent <name>               写入者/过滤条件
  --session <id>               会话 ID
  --expires-in-days <n>        过期天数；update 时 0 表示清除
  --status active|archived     update 时修改状态
  --limit <n>                  返回数量
  --offset <n>                 list 偏移
  --include-archived           包含已归档
  --include-expired            包含已过期
  --clear-tags                 清空标签（update）
  -h, --help                   显示帮助

示例:
  agent-memory add --kind procedure --scope global \\
    --title "在本机启用代理" --content "先启动代理客户端..." --tag proxy,claude
  agent-memory search "claude code 下载失败" --kind procedure --limit 5
  agent-memory list --scope project:ccdpv4 --limit 20
`;

function parseNumber(value, name) {
  if (value === undefined || value === null) return undefined;
  const number = Number(value);
  if (!Number.isFinite(number)) throw new Error(`${name} must be a number`);
  return number;
}

function tagsFromArgs(values) {
  if (values.tag === undefined) return undefined;
  const tags = [];
  for (const raw of values.tag) {
    for (const part of String(raw).split(',')) tags.push(part);
  }
  return tags;
}

function readStdin() {
  return fs.readFileSync(0, 'utf8');
}

function contentFromArgs(values, { required }) {
  if (values.content === '-') return readStdin();
  if (values.content !== undefined) return values.content;
  if (values.file === '-') return readStdin();
  if (values.file !== undefined) return fs.readFileSync(values.file, 'utf8');
  if (values.stdin) return readStdin();
  if (required) throw new Error('Provide --content, --file, or --stdin.');
  return undefined;
}

function openStore(values) {
  return new AgentMemory({
    dbPath: values.db,
    agent: process.env.AGENT_MEMORY_AGENT ?? 'cli',
    scope: process.env.AGENT_MEMORY_SCOPE ?? 'global',
  });
}

function memoryForHuman(memory, { contentLimit, showScore = false } = {}) {
  const lines = [
    `[${memory.kind}] ${memory.title}`,
    `  id: ${memory.id}`,
    `  scope: ${memory.scope}  importance: ${memory.importance}  confidence: ${memory.confidence}`,
  ];
  if (showScore && memory.score !== undefined) lines.push(`  score: ${memory.score}`);
  if (memory.tags?.length) lines.push(`  tags: ${memory.tags.join(', ')}`);
  lines.push(`  status: ${memory.status}  updated: ${memory.updatedAt}`);
  if (memory.expiresAt) lines.push(`  expires: ${memory.expiresAt}`);
  if (memory.source) lines.push(`  source: ${memory.source}`);
  if (memory.agent) lines.push(`  agent: ${memory.agent}`);
  let content = memory.content ?? '';
  if (contentLimit !== undefined && content.length > contentLimit) {
    content = `${content.slice(0, contentLimit)}… (use get for full text)`;
  }
  lines.push('  content:', ...content.split('\n').map((line) => `    ${line}`));
  return lines.join('\n');
}

function printList(memories, { contentLimit = 1200, showScore = false } = {}) {
  if (memories.length === 0) {
    console.log('No matching memories.');
    return;
  }
  memories.forEach((memory, index) => {
    if (index > 0) console.log('');
    console.log(memoryForHuman(memory, { contentLimit, showScore }));
  });
}

function jsonOrHuman(value, values, human) {
  if (values.json) {
    console.log(JSON.stringify(value, null, 2));
  } else if (human !== undefined) {
    console.log(human);
  }
}

export async function main(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: OPTIONS,
      allowPositionals: true,
      strict: true,
    });
  } catch (error) {
    throw new Error(`${error.message}\nRun "agent-memory --help" for usage.`);
  }

  const { values, positionals } = parsed;
  if (values.help || positionals.length === 0) {
    console.log(HELP);
    return;
  }

  const command = positionals[0];
  const rest = positionals.slice(1);

  if (['add', 'remember', 'search', 'recall', 'get', 'update', 'forget', 'list', 'ls', 'stats', 'init'].includes(command)) {
    const store = openStore(values);
    try {
      switch (command) {
        case 'init': {
          const stats = store.stats();
          if (values.json) {
            console.log(JSON.stringify(stats, null, 2));
          } else {
            console.log(`Memory database ready at: ${stats.dbPath}`);
            console.log(`Stored memories: ${stats.total} (active ${stats.active}, archived ${stats.archived})`);
          }
          break;
        }
        case 'add':
        case 'remember': {
          const content = contentFromArgs(values, { required: true });
          const result = store.remember({
            kind: values.kind,
            title: values.title,
            content,
            scope: values.scope,
            tags: tagsFromArgs(values),
            importance: parseNumber(values.importance, 'importance'),
            confidence: parseNumber(values.confidence, 'confidence'),
            source: values.source,
            agent: values.agent,
            sessionId: values.session,
            expiresInDays: parseNumber(values['expires-in-days'], 'expires-in-days'),
          });
          if (values.json) {
            console.log(JSON.stringify(result, null, 2));
          } else {
            console.log(
              result.deduped
                ? `Merged with existing memory: ${result.memory.id}`
                : `Stored memory: ${result.memory.id}`,
            );
            console.log(memoryForHuman(result.memory));
          }
          break;
        }
        case 'search':
        case 'recall': {
          const query = rest.join(' ').trim();
          const results = store.search(query, {
            kind: values.kind,
            scope: values.scope,
            tags: tagsFromArgs(values),
            agent: values.agent,
            includeArchived: values['include-archived'],
            includeExpired: values['include-expired'],
            limit: parseNumber(values.limit, 'limit'),
          });
          if (values.json) {
            console.log(JSON.stringify({ query, count: results.length, results }, null, 2));
          } else {
            printList(results, { showScore: Boolean(query) });
          }
          break;
        }
        case 'get': {
          const id = rest[0];
          if (!id) throw new Error('get requires a memory id.');
          const memory = store.get(id);
          if (!memory) throw new Error(`Memory not found: ${id}`);
          jsonOrHuman({ memory }, values, memoryForHuman(memory));
          break;
        }
        case 'update': {
          const id = rest[0];
          if (!id) throw new Error('update requires a memory id.');
          const patch = {};
          if (values.kind !== undefined) patch.kind = values.kind;
          if (values.title !== undefined) patch.title = values.title;
          const content = contentFromArgs(values, { required: false });
          if (content !== undefined) patch.content = content;
          if (values.scope !== undefined) patch.scope = values.scope;
          if (values['clear-tags']) patch.tags = [];
          else if (tagsFromArgs(values) !== undefined) patch.tags = tagsFromArgs(values);
          if (values.importance !== undefined) patch.importance = parseNumber(values.importance, 'importance');
          if (values.confidence !== undefined) patch.confidence = parseNumber(values.confidence, 'confidence');
          if (values.source !== undefined) patch.source = values.source;
          if (values.agent !== undefined) patch.agent = values.agent;
          if (values.session !== undefined) patch.sessionId = values.session;
          if (values['expires-in-days'] !== undefined) {
            patch.expiresInDays = parseNumber(values['expires-in-days'], 'expires-in-days');
          }
          if (values.status !== undefined) patch.status = values.status;
          if (Object.keys(patch).length === 0) throw new Error('Provide at least one field to update.');
          const memory = store.update(id, patch);
          jsonOrHuman({ memory }, values, memoryForHuman(memory));
          break;
        }
        case 'forget': {
          const id = rest[0];
          if (!id) throw new Error('forget requires a memory id.');
          const result = store.forget(id, { hard: values.hard });
          jsonOrHuman(result, values, `${result.action}: ${result.id}`);
          break;
        }
        case 'list':
        case 'ls': {
          const memories = store.list({
            kind: values.kind,
            scope: values.scope,
            tags: tagsFromArgs(values),
            agent: values.agent,
            includeArchived: values['include-archived'],
            includeExpired: values['include-expired'],
            limit: parseNumber(values.limit, 'limit'),
            offset: parseNumber(values.offset, 'offset'),
          });
          if (values.json) {
            console.log(JSON.stringify({ count: memories.length, memories }, null, 2));
          } else {
            printList(memories);
          }
          break;
        }
        case 'stats': {
          const stats = store.stats();
          if (values.json) {
            console.log(JSON.stringify(stats, null, 2));
          } else {
            console.log(`Database: ${stats.dbPath}`);
            console.log(`Size: ${stats.dbSizeBytes} bytes`);
            console.log(`Total ${stats.total} | active ${stats.active} | archived ${stats.archived} | expired ${stats.expired}`);
            console.log(`Kinds: ${Object.entries(stats.kinds).map(([key, value]) => `${key}=${value}`).join(', ')}`);
            console.log(`Scopes: ${Object.entries(stats.scopes).map(([key, value]) => `${key}=${value}`).join(', ') || '(none)'}`);
            console.log(`Last updated: ${stats.lastUpdatedAt ?? '(never)'}`);
          }
          break;
        }
      }
    } finally {
      store.close();
    }
    return;
  }

  if (command === 'serve-mcp') {
    const { startMcpServer } = await import('./mcp-server.js');
    const { store } = startMcpServer({
      dbPath: resolveDbPath(values.db),
      agent: values.agent ?? process.env.AGENT_MEMORY_AGENT,
      scope: values.scope ?? process.env.AGENT_MEMORY_SCOPE,
    });
    process.once('exit', () => {
      try {
        store.close();
      } catch {
        // Already closed.
      }
    });
    return;
  }

  throw new Error(`Unknown command: ${command}\nRun "agent-memory --help" for usage.`);
}
