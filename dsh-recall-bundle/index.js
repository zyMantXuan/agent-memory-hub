import { spawn } from 'node:child_process';

const RECALL_CONTEXT_NAME = 'agent-memory:recall';
const RECALL_ORDER = 900;
const DEFAULT_TIMEOUT_MS = 5000;

function messageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') return part.text ?? part.content ?? '';
        return '';
      })
      .join('\n');
  }
  if (content && typeof content === 'object') return content.text ?? content.content ?? '';
  return '';
}

function findUserMessage(messages) {
  const eligible = (messages ?? []).filter(
    (message) => message?.role === 'user' && messageText(message).trim(),
  );
  const human = eligible.filter((message) => message?.source?.kind === 'user');
  const candidates = human.length > 0 ? human : eligible;
  return candidates[candidates.length - 1] ?? null;
}

function runRecall(prompt, config) {
  return new Promise((resolve) => {
    let settled = false;
    let timer;
    let child;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };

    if (!config.hookPath) {
      finish('');
      return;
    }
    try {
      child = spawn(config.nodePath || 'node', [config.hookPath], {
        env: {
          ...process.env,
          ...(config.dbPath ? { AGENT_MEMORY_DB: config.dbPath } : {}),
          AGENT_MEMORY_RECALL_TOOLSET: 'hub',
          AGENT_MEMORY_RECALL_AGENT: 'deepseek-harness',
        },
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      });
    } catch {
      finish('');
      return;
    }

    let stdout = '';
    const timeoutMs = Number(config.timeoutMs) || DEFAULT_TIMEOUT_MS;
    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // The process may already have ended.
      }
      finish('');
    }, timeoutMs);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.on('error', () => finish(''));
    child.on('close', () => {
      if (!stdout.trim()) return finish('');
      try {
        const parsed = JSON.parse(stdout);
        finish(parsed?.hookSpecificOutput?.additionalContext ?? '');
      } catch {
        finish('');
      }
    });
    try {
      child.stdin.end(
        JSON.stringify({ prompt, cwd: null, hook_event_name: 'UserPromptSubmit' }),
      );
    } catch {
      finish('');
    }
  });
}

export const inject = ['systemPrompt'];

export function apply(ctx, config = {}) {
  const state = new Map();

  const offContext = ctx.systemPrompt.context({
    name: RECALL_CONTEXT_NAME,
    order: RECALL_ORDER,
    interpolate: false,
    text: (assembly) => {
      const agentId = assembly?.agent?.id ?? assembly?.session?.id;
      if (!agentId) return '';
      return state.get(agentId)?.context ?? '';
    },
  });

  const offPreStep = ctx.on('agent/pre-step', async (payload, next) => {
    try {
      const message = findUserMessage(payload?.messages);
      const agentId = payload?.agent?.id;
      if (message && agentId) {
        const text = messageText(message);
        const key = String(message.id ?? text);
        const previous = state.get(agentId);
        if (previous?.key !== key) {
          state.set(agentId, { key, context: '' });
          const context = await runRecall(text, config);
          state.set(agentId, { key, context });
        }
      }
    } catch {
      // Auto-recall must not block the agent.
    }
    return next();
  });

  const offDisposed = ctx.on('agent/disposed', (payload) => {
    if (payload?.agent?.id) state.delete(payload.agent.id);
  });

  return () => {
    offContext?.();
    offPreStep?.();
    offDisposed?.();
  };
}
