#!/usr/bin/env node
// Shared auto-recall hook for Claude Code UserPromptSubmit and Codex
// UserPromptSubmit. Reads the host's JSON payload on stdin and writes either
// nothing or the standard hookSpecificOutput.additionalContext JSON.
import fs from 'node:fs';
import process from 'node:process';
import { buildRecallContext } from '../src/recall.js';

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function extractPrompt(payload) {
  const candidates = [
    payload?.prompt,
    payload?.user_prompt,
    payload?.userPrompt,
    payload?.message,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate;
  }
  return '';
}

function debugLog(entry) {
  const logPath = process.env.AGENT_MEMORY_HOOK_LOG;
  if (!logPath) return;
  try {
    fs.appendFileSync(logPath, `${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`);
  } catch {
    // Hooks must never fail a user prompt because diagnostics could not be written.
  }
}

function main() {
  const raw = readStdin();
  if (!raw.trim()) return;

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return;
  }

  const prompt = extractPrompt(payload);
  if (!prompt) return;
  if (/^\/[a-z][\w-]*$/i.test(prompt.trim())) return;

  const hasCwd = Object.prototype.hasOwnProperty.call(payload, 'cwd');
  const cwd = hasCwd
    ? (typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd.trim() : null)
    : process.cwd();

  try {
    const { text, memories } = buildRecallContext({
      query: prompt,
      cwd,
      toolset: process.env.AGENT_MEMORY_RECALL_TOOLSET || undefined,
      recallAgentId: process.env.AGENT_MEMORY_RECALL_AGENT || undefined,
    });
    debugLog({
      event: payload.hook_event_name ?? payload.hookEventName ?? 'UserPromptSubmit',
      promptLength: prompt.length,
      count: memories.length,
      cwd,
    });
    if (!text) return;
    process.stdout.write(
      `${JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext: text,
        },
      })}\n`,
    );
  } catch (error) {
    debugLog({
      event: payload.hook_event_name ?? payload.hookEventName ?? 'UserPromptSubmit',
      promptLength: prompt.length,
      count: 0,
      error: error instanceof Error ? error.message : String(error),
    });
    // A recall failure must not block the user's prompt.
  }
}

main();
