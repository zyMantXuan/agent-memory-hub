import fs from 'node:fs';
import path from 'node:path';
import { sanitizeSensitiveText } from './collab.js';

const MAX_LOG_FILE_BYTES = 2 * 1024 * 1024;
const STATE_FLUSH_INTERVAL_MS = 350;
const ACTIVE_CONTROLLERS = new Map();

export function resolveRunLogsDir(dbPath) {
  if (!dbPath || dbPath === ':memory:') return null;
  return path.join(path.dirname(path.resolve(String(dbPath))), 'run-logs');
}

export function safeTaskFileStem(taskId) {
  const cleaned = String(taskId ?? '')
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 120);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error(`Invalid taskId for run progress path: ${taskId}`);
  }
  return cleaned;
}

function progressPaths(dbPath, taskId) {
  const dir = resolveRunLogsDir(dbPath);
  if (!dir) return null;
  const stem = safeTaskFileStem(taskId);
  return {
    dir,
    stateFile: path.join(dir, `${stem}.state.json`),
    logFile: path.join(dir, `${stem}.log`),
    cancelFile: path.join(dir, `${stem}.cancel.json`),
  };
}

function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, serialized, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    try {
      fs.writeFileSync(filePath, serialized, 'utf8');
    } catch {
      // Best-effort status persistence.
    }
  }
}

function readJsonSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function clip(text, max = 260) {
  const clean = sanitizeSensitiveText(String(text ?? '').replace(/\s+/g, ' ').trim(), max);
  return clean || '';
}

/**
 * Turn a raw stdout/stderr line from Claude (`stream-json`), Codex (`--json`),
 * Antigravity (`stream-json`), or DSH into a concise, sanitized human-readable
 * progress message. Returns `null` for purely noisy / empty protocol frames.
 */
export function summarizeStreamLine(rawLine, stream = 'stdout') {
  const trimmed = String(rawLine ?? '').trim();
  if (!trimmed) return null;

  if (stream === 'stderr') {
    return `[stderr] ${clip(trimmed, 240)}`;
  }

  if (trimmed.startsWith('{')) {
    try {
      const ev = JSON.parse(trimmed);
      if (!ev || typeof ev !== 'object') return clip(trimmed, 240);

      // Claude Code stream-json / Agy stream-json
      if (ev.type === 'system') {
        const sub = String(ev.subtype ?? '').trim();
        if (
          sub === 'thinking_tokens' ||
          sub === 'task_started' ||
          sub === 'task_updated' ||
          sub === 'task_notification' ||
          sub === 'background_tasks_changed' ||
          sub === 'hook_started' ||
          sub === 'hook_response'
        ) {
          return null;
        }
        if (sub === 'permission_denied') {
          const detail = ev.tool_name ?? ev.command ?? ev.reason ?? ev.message ?? '';
          return clip(`[permission_denied] ${detail || 'tool request denied'}`, 220);
        }
        if (sub === 'init' || !sub) {
          const model = ev.model ? ` model=${ev.model}` : '';
          return clip(`[system:init] session initialized${model}`, 200);
        }
        return clip(`[system:${sub}] ${ev.message ?? ''}`.trim(), 200);
      }
      if (ev.type === 'tool_progress' || ev.type === 'stream_event' || ev.type === 'ping') {
        return null;
      }
      if (ev.type === 'assistant') {
        const content = Array.isArray(ev.message?.content) ? ev.message.content : [];
        const parts = [];
        for (const block of content) {
          if (block?.type === 'tool_use' && block.name) {
            const target =
              block.input?.file_path ??
              block.input?.path ??
              block.input?.command ??
              block.input?.pattern ??
              '';
            parts.push(`[tool] ${block.name}${target ? ` ${clip(target, 120)}` : ''}`);
          } else if (block?.type === 'text' && block.text) {
            parts.push(clip(block.text, 200));
          }
        }
        if (parts.length > 0) return clip(parts.join(' | '), 260);
        if (typeof ev.text === 'string' && ev.text.trim()) return clip(ev.text, 240);
        return null;
      }
      if (ev.type === 'user' && Array.isArray(ev.message?.content)) {
        const errBlock = ev.message.content.find((b) => b?.type === 'tool_result' && b.is_error);
        if (errBlock) {
          return clip(`[tool_error] ${typeof errBlock.content === 'string' ? errBlock.content : 'error'}`, 220);
        }
        return null;
      }
      if (ev.type === 'tool_use' || ev.type === 'tool_call') {
        const name = ev.name ?? ev.tool ?? ev.tool_name ?? 'tool';
        const target = ev.input?.file_path ?? ev.input?.path ?? ev.input?.command ?? ev.args?.path ?? '';
        return clip(`[tool] ${name}${target ? ` ${clip(target, 120)}` : ''}`, 220);
      }
      if (ev.type === 'result') {
        const sub = ev.subtype ? ` (${ev.subtype})` : '';
        const turns = Number.isFinite(Number(ev.num_turns)) ? ` turns=${ev.num_turns}` : '';
        const excerpt = typeof ev.result === 'string' && ev.result.trim() ? `: ${clip(ev.result, 160)}` : '';
        return clip(`[result${sub}${turns}]${excerpt}`, 260);
      }

      // OpenAI Codex JSONL stream (`codex exec --json`)
      if (ev.type === 'thread.started') return '[codex] session started';
      if (ev.type === 'turn.started') return '[codex] turn started';
      if (ev.type === 'turn.completed') {
        const usage = ev.usage ? ` (in=${ev.usage.input_tokens ?? '?'} out=${ev.usage.output_tokens ?? '?'})` : '';
        return clip(`[codex] turn completed${usage}`, 200);
      }
      if (ev.type === 'item.started' || ev.type === 'item.completed') {
        const item = ev.item ?? {};
        if (item.type === 'command_execution' && item.command) {
          const prefix = ev.type === 'item.started' ? '[cmd]' : `[cmd exit=${item.exit_code ?? 0}]`;
          return clip(`${prefix} ${item.command}`, 240);
        }
        if (item.type === 'file_change' && Array.isArray(item.changes)) {
          const files = item.changes.map((c) => c.path).filter(Boolean).slice(0, 4).join(', ');
          return clip(`[files] ${files || 'updated files'}`, 240);
        }
        if (typeof item.text === 'string' && item.text.trim()) {
          return clip(`[${item.type || 'msg'}] ${item.text}`, 240);
        }
        return null;
      }
      if (typeof ev.text === 'string' && ev.text.trim()) return clip(ev.text, 240);
      if (typeof ev.message === 'string' && ev.message.trim()) return clip(ev.message, 240);
      if (typeof ev.summary === 'string' && ev.summary.trim()) return clip(ev.summary, 240);
      if (ev.type) return clip(`[event] ${ev.type}`, 160);
    } catch {
      // Plain non-JSON line starting with `{`.
    }
  }

  return clip(trimmed, 260);
}

export function registerActiveController(taskId, controller) {
  const id = String(taskId ?? '').trim();
  if (!id || !controller) return;
  let set = ACTIVE_CONTROLLERS.get(id);
  if (!set) {
    set = new Set();
    ACTIVE_CONTROLLERS.set(id, set);
  }
  set.add(controller);
}

export function unregisterActiveController(taskId, controller) {
  const id = String(taskId ?? '').trim();
  const set = ACTIVE_CONTROLLERS.get(id);
  if (!set) return;
  set.delete(controller);
  if (set.size === 0) ACTIVE_CONTROLLERS.delete(id);
}

export function requestDispatchCancel(dbPath, taskId, { actor = 'unknown', reason = null } = {}) {
  const id = String(taskId ?? '').trim();
  if (!id) return { signaled: false, inProcessCount: 0, cancelFileWritten: false };

  let inProcessCount = 0;
  const controllers = ACTIVE_CONTROLLERS.get(id);
  if (controllers) {
    for (const ctrl of controllers) {
      try {
        if (!ctrl.signal.aborted) {
          ctrl.abort();
          inProcessCount += 1;
        }
      } catch {
        // Ignore abort errors.
      }
    }
  }

  const paths = progressPaths(dbPath, id);
  let cancelFileWritten = false;
  if (paths) {
    const now = new Date().toISOString();
    const payload = {
      taskId: id,
      requestedBy: sanitizeSensitiveText(String(actor), 80),
      requestedAt: now,
      reason: reason ? sanitizeSensitiveText(String(reason), 500) : null,
    };
    atomicWriteJson(paths.cancelFile, payload);
    cancelFileWritten = true;

    const existingState = readJsonSafe(paths.stateFile);
    if (existingState) {
      existingState.cancelRequested = true;
      existingState.cancelRequestedBy = payload.requestedBy;
      existingState.cancelRequestedAt = now;
      existingState.updatedAt = now;
      atomicWriteJson(paths.stateFile, existingState);
    }
  }

  return {
    signaled: inProcessCount > 0 || cancelFileWritten,
    inProcessCount,
    cancelFileWritten,
  };
}

export function clearDispatchCancel(dbPath, taskId) {
  const paths = progressPaths(dbPath, taskId);
  if (!paths) return;
  try {
    if (fs.existsSync(paths.cancelFile)) fs.rmSync(paths.cancelFile, { force: true });
  } catch {
    // Ignore cleanup errors.
  }
}

export function hasDispatchCancelRequest(dbPath, taskId) {
  const paths = progressPaths(dbPath, taskId);
  if (!paths) return null;
  return readJsonSafe(paths.cancelFile);
}

/**
 * Live progress tracker for a single dispatched task run.
 * Writes sanitized NDJSON stream events to `<dbDir>/run-logs/<taskId>.log` and
 * atomically updates `<dbDir>/run-logs/<taskId>.state.json` so MCP clients,
 * CLI runners, and the `/admin` HTTP dashboard can all watch in real time.
 */
export function createRunProgressTracker({
  dbPath,
  taskId,
  title = '',
  attempt = null,
  callerAgentId = null,
  executorAgentId = null,
  reviewerAgentId = null,
  adapter = null,
  reviewerAdapter = null,
  heterogeneousReview = false,
  callChain = [],
  repoRoot = null,
  resetLog = true,
  onEvent = null,
} = {}) {
  const paths = progressPaths(dbPath, taskId);
  const startedAt = new Date().toISOString();
  let seq = 0;
  let logBytes = 0;
  let logCapped = false;
  let lastStateFlushMs = 0;

  const state = {
    taskId: String(taskId),
    title: sanitizeSensitiveText(String(title ?? ''), 200),
    attempt: attempt ?? null,
    stage: 'starting',
    active: true,
    callerAgentId: callerAgentId ?? null,
    executorAgentId: executorAgentId ?? null,
    reviewerAgentId: reviewerAgentId ?? null,
    adapter: adapter ?? null,
    reviewerAdapter: reviewerAdapter ?? null,
    heterogeneousReview: Boolean(heterogeneousReview),
    callChain: Array.isArray(callChain) ? callChain : [],
    repoRoot: repoRoot ?? null,
    branch: null,
    worktreePath: null,
    pid: null,
    ownerPid: process.pid,
    startedAt,
    updatedAt: startedAt,
    finishedAt: null,
    lastLine: 'Starting direct dispatch...',
    eventCount: 0,
    logFile: paths?.logFile ?? null,
    logTruncated: false,
    cancelRequested: false,
    cancelRequestedBy: null,
    cancelRequestedAt: null,
    outcome: null,
    error: null,
  };

  if (paths) {
    try {
      fs.mkdirSync(paths.dir, { recursive: true });
      if (resetLog) {
        fs.writeFileSync(paths.logFile, '', 'utf8');
      } else if (fs.existsSync(paths.logFile)) {
        const existing = fs.readFileSync(paths.logFile, 'utf8');
        logBytes = Buffer.byteLength(existing, 'utf8');
        seq = existing ? existing.trim().split('\n').filter(Boolean).length : 0;
        state.eventCount = seq;
      }
      atomicWriteJson(paths.stateFile, state);
      lastStateFlushMs = Date.now();
    } catch {
      // Best-effort init.
    }
  }

  const flushState = (force = false) => {
    if (!paths) return;
    const nowMs = Date.now();
    if (!force && nowMs - lastStateFlushMs < STATE_FLUSH_INTERVAL_MS) return;
    lastStateFlushMs = nowMs;
    atomicWriteJson(paths.stateFile, state);
  };

  const appendEvent = ({ stage = null, stream = 'system', kind = 'event', text }) => {
    const cleanText = sanitizeSensitiveText(String(text ?? '').trim(), 1000);
    if (!cleanText) return null;
    const now = new Date().toISOString();
    seq += 1;
    const entry = {
      seq,
      ts: now,
      stage: stage ?? state.stage,
      stream,
      kind,
      text: cleanText,
    };
    state.eventCount = seq;
    state.lastLine = cleanText.slice(0, 260);
    state.updatedAt = now;

    if (paths && !logCapped) {
      const line = `${JSON.stringify(entry)}\n`;
      const bytes = Buffer.byteLength(line, 'utf8');
      if (logBytes + bytes > MAX_LOG_FILE_BYTES) {
        logCapped = true;
        state.logTruncated = true;
        const capLine = `${JSON.stringify({
          seq: seq + 1,
          ts: now,
          stage: state.stage,
          stream: 'system',
          kind: 'truncated',
          text: '[log file size cap reached; further verbose output omitted]',
        })}\n`;
        try { fs.appendFileSync(paths.logFile, capLine, 'utf8'); } catch { /* ignore */ }
      } else {
        logBytes += bytes;
        try { fs.appendFileSync(paths.logFile, line, 'utf8'); } catch { /* ignore */ }
      }
    }

    flushState(kind === 'stage' || kind === 'finish' || kind === 'spawn' || kind === 'error');
    if (typeof onEvent === 'function') {
      try { onEvent(entry, { ...state }); } catch { /* ignore */ }
    }
    return entry;
  };

  return {
    getState() {
      const nowMs = Date.now();
      const startMs = Date.parse(state.startedAt);
      const endMs = state.finishedAt ? Date.parse(state.finishedAt) : nowMs;
      return {
        ...state,
        elapsedMs: Number.isFinite(startMs) ? Math.max(0, endMs - startMs) : 0,
      };
    },
    setStage(stage, message = null, patch = {}) {
      Object.assign(state, patch);
      state.stage = String(stage);
      state.updatedAt = new Date().toISOString();
      if (message) {
        appendEvent({ stage: state.stage, stream: 'system', kind: 'stage', text: message });
      } else {
        flushState(true);
      }
    },
    setPid(pid, role = 'executor') {
      state.pid = Number.isInteger(Number(pid)) ? Number(pid) : null;
      state.updatedAt = new Date().toISOString();
      if (state.pid) {
        appendEvent({ stage: state.stage, stream: 'system', kind: 'spawn', text: `[${role}] process started (pid=${state.pid})` });
      } else {
        flushState(true);
      }
    },
    recordLine(stream, rawLine) {
      const summary = summarizeStreamLine(rawLine, stream);
      if (!summary) return null;
      return appendEvent({ stage: state.stage, stream, kind: 'output', text: summary });
    },
    appendNote(text, kind = 'info') {
      return appendEvent({ stage: state.stage, stream: 'system', kind, text });
    },
    finish({ stage, outcome, error = null, summary = null, patch = {} } = {}) {
      const now = new Date().toISOString();
      Object.assign(state, patch);
      state.stage = stage ?? outcome ?? 'finished';
      state.active = false;
      state.pid = null;
      state.finishedAt = now;
      state.updatedAt = now;
      state.outcome = outcome ?? state.stage;
      state.error = error ? sanitizeSensitiveText(String(error), 1000) : null;
      const msg = summary
        ? `[done:${state.outcome}] ${summary}`
        : state.error
          ? `[done:${state.outcome}] ${state.error}`
          : `[done:${state.outcome}]`;
      appendEvent({ stage: state.stage, stream: 'system', kind: 'finish', text: msg });
      flushState(true);
    },
  };
}

export function readTaskProgress(dbPath, taskId, { tailLines = 40, sinceSeq = 0 } = {}) {
  const paths = progressPaths(dbPath, taskId);
  if (!paths) {
    return { state: null, events: [], totalLines: 0, elapsedMs: 0, hasMore: false };
  }
  const rawState = readJsonSafe(paths.stateFile);
  const cancelReq = readJsonSafe(paths.cancelFile);
  let state = rawState ? { ...rawState } : null;
  if (state) {
    const startMs = Date.parse(state.startedAt);
    const endMs = state.finishedAt ? Date.parse(state.finishedAt) : Date.now();
    state.elapsedMs = Number.isFinite(startMs) ? Math.max(0, endMs - startMs) : 0;
    state.ownerAlive = state.active ? isPidAlive(state.ownerPid) : false;
    state.childAlive = state.active && state.pid ? isPidAlive(state.pid) : false;
    if (cancelReq && !state.cancelRequested) {
      state.cancelRequested = true;
      state.cancelRequestedBy = cancelReq.requestedBy ?? null;
      state.cancelRequestedAt = cancelReq.requestedAt ?? null;
    }
  }

  const allEvents = [];
  if (fs.existsSync(paths.logFile)) {
    try {
      const content = fs.readFileSync(paths.logFile, 'utf8');
      const lines = content.split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object') allEvents.push(parsed);
        } catch {
          allEvents.push({ seq: allEvents.length + 1, ts: null, stage: null, stream: 'raw', kind: 'output', text: trimmed });
        }
      }
    } catch {
      // Ignore concurrent read glitches.
    }
  }

  const minSeq = Math.max(0, Number(sinceSeq ?? 0) || 0);
  const maxLines = Math.max(1, Math.min(500, Number(tailLines ?? 40) || 40));
  const filtered = minSeq > 0
    ? allEvents.filter((ev) => Number(ev.seq ?? 0) > minSeq)
    : allEvents;
  const sliced = filtered.length > maxLines ? filtered.slice(filtered.length - maxLines) : filtered;

  return {
    state,
    events: sliced,
    totalLines: allEvents.length,
    lastSeq: allEvents.length ? Number(allEvents[allEvents.length - 1].seq ?? allEvents.length) : 0,
    elapsedMs: state?.elapsedMs ?? 0,
    hasMore: filtered.length > sliced.length,
  };
}

export function listDispatchProgress(dbPath, { limit = 20, activeOnly = false } = {}) {
  const dir = resolveRunLogsDir(dbPath);
  if (!dir || !fs.existsSync(dir)) return [];
  const cap = Math.max(1, Math.min(100, Number(limit ?? 20) || 20));
  let entries;
  try {
    entries = fs.readdirSync(dir).filter((name) => name.endsWith('.state.json'));
  } catch {
    return [];
  }
  const items = [];
  for (const name of entries) {
    const parsed = readJsonSafe(path.join(dir, name));
    if (!parsed || !parsed.taskId) continue;
    const startMs = Date.parse(parsed.startedAt);
    const endMs = parsed.finishedAt ? Date.parse(parsed.finishedAt) : Date.now();
    const item = {
      ...parsed,
      elapsedMs: Number.isFinite(startMs) ? Math.max(0, endMs - startMs) : 0,
      ownerAlive: parsed.active ? isPidAlive(parsed.ownerPid) : false,
      childAlive: parsed.active && parsed.pid ? isPidAlive(parsed.pid) : false,
    };
    if (activeOnly && !item.active) continue;
    items.push(item);
  }
  items.sort((a, b) => {
    if (Boolean(a.active) !== Boolean(b.active)) return a.active ? -1 : 1;
    return String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? ''));
  });
  return items.slice(0, cap);
}
