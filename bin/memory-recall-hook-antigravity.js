#!/usr/bin/env node
// Antigravity PreInvocation hook: inject shared agent memory once at the start
// of each user turn. Antigravity calls this before every model invocation, so
// non-initial invocations exit with an empty result.
import fs from 'node:fs';
import process from 'node:process';

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

async function main() {
  const raw = readStdin();
  if (!raw.trim()) {
    process.stdout.write('{}');
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write('{}');
    return;
  }

  // This hook is configured for PreInvocation. Ignore it for other events.
  if (payload.hookEventName && payload.hookEventName !== 'PreInvocation') {
    process.stdout.write('{}');
    return;
  }
  // PreInvocation fires before every model call. Only the first invocation
  // of a turn should inject memory; later tool-loop invocations see the
  // injected system message in the conversation.
  if (Number(payload.invocationNum) !== 0) {
    process.stdout.write('{}');
    return;
  }

  const prompt = typeof payload.lastUserInput === 'string' ? payload.lastUserInput.trim() : '';
  if (!prompt || /^\/[a-z][\w-]*$/i.test(prompt)) {
    process.stdout.write('{}');
    return;
  }

  const cwd = typeof payload.cwd === 'string' && payload.cwd.trim()
    ? payload.cwd.trim()
    : null;

  try {
    // Load the SQLite/recall modules only on the one invocation that will
    // actually search memory. Antigravity invokes PreInvocation before every
    // model call, so keeping the early-return path light matters.
    const { buildRecallContext } = await import('../src/recall.js');
    const { text } = buildRecallContext({ query: prompt, cwd, toolset: 'hub', recallAgentId: 'antigravity' });
    if (!text) {
      process.stdout.write('{}');
      return;
    }
    process.stdout.write(JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: text,
          },
        },
      ],
    }));
  } catch {
    // A recall failure must not block the model call.
    process.stdout.write('{}');
  }
}

await main();
