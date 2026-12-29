import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sanitizeSensitiveText } from './collab.js';

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_MAX_OUTPUT_BYTES = 512 * 1024;

/**
 * Safely spawn a headless CLI subprocess with:
 * - `shell: false` (zero shell interpolation / command injection)
 * - hard timeout & AbortSignal cancellation
 * - bounded stdout/stderr buffers (prevents OOM on noisy tools)
 * - redacted environment (strips AGENT_MEMORY_TOKEN unless explicitly opted in)
 */
export function runSubprocess({
  command,
  args = [],
  cwd,
  stdinText = '',
  env = null,
  envOverlay = null,
  allowHubToken = false,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  signal = null,
}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const safeEnv = { ...(env ?? process.env), ...(envOverlay ?? {}) };
    // Never leak the dispatcher's Hub token into arbitrary agent subprocesses unless explicitly opted in.
    if (!allowHubToken) {
      delete safeEnv.AGENT_MEMORY_TOKEN;
    }

    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env: safeEnv,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({
        ok: false,
        exitCode: -1,
        timedOut: false,
        cancelled: false,
        stdout: '',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        durationMs: Date.now() - startedAt,
        error: sanitizeSensitiveText(error instanceof Error ? error.message : String(error), 1000),
      });
      return;
    }

    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    const stdoutChunks = [];
    const stderrChunks = [];

    const killChild = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // Process may already be gone.
      }
      setTimeout(() => {
        try {
          if (child.exitCode === null) child.kill('SIGKILL');
        } catch {
          // Ignore.
        }
      }, 1500).unref?.();
    };

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          killChild();
        }, timeoutMs)
      : null;

    const onAbort = () => {
      cancelled = true;
      killChild();
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const finish = (exitCode, spawnError = null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      const rawStdout = Buffer.concat(stdoutChunks).toString('utf8');
      const rawStderr = Buffer.concat(stderrChunks).toString('utf8');
      const stdout = sanitizeSensitiveText(rawStdout, maxOutputBytes) ?? '';
      const stderr = sanitizeSensitiveText(rawStderr, maxOutputBytes) ?? '';
      const ok = !spawnError && !timedOut && !cancelled && exitCode === 0;
      const error = spawnError
        ? sanitizeSensitiveText(spawnError.message, 1000)
        : timedOut
          ? `Process timed out after ${timeoutMs}ms`
          : cancelled
            ? 'Process cancelled via AbortSignal'
            : exitCode !== 0
              ? `Process exited with code ${exitCode}`
              : null;
      resolve({
        ok,
        exitCode: exitCode ?? -1,
        timedOut,
        cancelled,
        stdout,
        stderr,
        stdoutTruncated,
        stderrTruncated,
        durationMs: Date.now() - startedAt,
        error,
      });
    };

    child.stdout.on('data', (chunk) => {
      if (stdoutBytes >= maxOutputBytes) {
        stdoutTruncated = true;
        return;
      }
      const remaining = maxOutputBytes - stdoutBytes;
      if (chunk.length > remaining) {
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes += remaining;
        stdoutTruncated = true;
      } else {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      }
    });

    child.stderr.on('data', (chunk) => {
      if (stderrBytes >= maxOutputBytes) {
        stderrTruncated = true;
        return;
      }
      const remaining = maxOutputBytes - stderrBytes;
      if (chunk.length > remaining) {
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrBytes += remaining;
        stderrTruncated = true;
      } else {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      }
    });

    child.once('error', (err) => finish(-1, err));
    child.once('close', (code) => finish(code));

    try {
      child.stdin.end(stdinText ?? '', 'utf8');
    } catch {
      // Ignore broken pipe if child exited immediately.
    }
  });
}

/**
 * Extract structured JSON from either raw JSON, a Claude CLI JSON envelope
 * (`{ result: "..." }`), or a markdown fenced JSON block.
 */
export function extractStructuredJson(rawText) {
  const text = String(rawText ?? '').trim();
  if (!text) return null;

  const tryParse = (str) => {
    try {
      const parsed = JSON.parse(str);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  };

  let parsed = tryParse(text);
  if (parsed && typeof parsed.result === 'string' && !parsed.summary && !parsed.verdict) {
    const inner = extractStructuredJson(parsed.result);
    if (inner) return inner;
  }
  if (parsed && parsed.structured_output && typeof parsed.structured_output === 'object') {
    return parsed.structured_output;
  }
  if (parsed && (parsed.summary !== undefined || parsed.verdict !== undefined || Array.isArray(parsed.filesChanged))) {
    return parsed;
  }

  const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  if (fence) {
    const fromFence = tryParse(fence[1].trim());
    if (fromFence) return fromFence;
  }

  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const fromSlice = tryParse(text.slice(firstBrace, lastBrace + 1));
    if (fromSlice) return fromSlice;
  }
  return null;
}

export function detectClaudeBinary(explicitPath = null) {
  const candidates = [
    explicitPath,
    process.env.AGENT_MEMORY_CLAUDE_BIN,
    path.join(os.homedir(), 'AppData', 'Roaming', 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
    '/usr/local/bin/claude',
    '/usr/bin/claude',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

const ACTIONABLE_REVIEW_VERDICTS = new Set(['changes_requested', 'rejected']);
const MAX_REVIEW_SUMMARY_CHARS = 800;
const MAX_REVIEW_ITEMS = 10;
const MAX_REVIEW_ITEM_CHARS = 300;
const MAX_FEEDBACK_BLOCK_CHARS = 2400;
const MAX_LAST_ERROR_CHARS = 1200;

function parsePositiveAttempt(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function formatSanitizedList(items, { emptyText, maxItems = MAX_REVIEW_ITEMS, maxItemChars = MAX_REVIEW_ITEM_CHARS }) {
  if (!Array.isArray(items)) return emptyText;
  const cleaned = items
    .map((item) => sanitizeSensitiveText(String(item ?? '').trim(), maxItemChars))
    .filter(Boolean);
  if (cleaned.length === 0) return emptyText;
  const shown = cleaned.slice(0, maxItems).map((item, i) => `${i + 1}. ${item}`);
  if (cleaned.length > maxItems) {
    shown.push(`... (${cleaned.length - maxItems} more omitted)`);
  }
  return shown.join('\n');
}

export function buildExecutionPrompt(task, worktree) {
  const criteria = Array.isArray(task.acceptanceCriteria) && task.acceptanceCriteria.length
    ? task.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join('\n')
    : '(None explicitly listed; keep changes minimal and verified.)';
  const attemptCount = parsePositiveAttempt(task.attemptCount) ?? 1;
  const lines = [
    'You are executing an isolated coding task inside a dedicated git worktree.',
    '',
    `Task ID: ${task.id}`,
    `Title: ${task.title}`,
    `Goal: ${task.goal || task.description || task.title}`,
    `Attempt: ${attemptCount}`,
    `Branch: ${worktree?.branch ?? '(none)'}`,
    `Acceptance Criteria:\n${criteria}`,
  ];

  // Only inject prior attempt feedback/errors on retries (attemptCount > 1), strictly bound to attemptCount - 1.
  if (attemptCount > 1) {
    const previousAttempt = attemptCount - 1;
    const review = task.reviewResult && typeof task.reviewResult === 'object' && !Array.isArray(task.reviewResult)
      ? task.reviewResult
      : null;
    const exec = task.executionResult && typeof task.executionResult === 'object' && !Array.isArray(task.executionResult)
      ? task.executionResult
      : null;
    const verdict = review ? String(review.verdict ?? '').trim().toLowerCase() : '';
    const reviewAttempt = review ? parsePositiveAttempt(review.attempt) : null;
    const execAttempt = exec ? parsePositiveAttempt(exec.attempt) : null;
    const prevExecFailed = Boolean(execAttempt === previousAttempt && exec.ok === false);
    const reviewMatchesPreviousAttempt = Boolean(
      review &&
      ACTIONABLE_REVIEW_VERDICTS.has(verdict) &&
      (reviewAttempt !== null ? reviewAttempt === previousAttempt : !prevExecFailed),
    );

    if (reviewMatchesPreviousAttempt) {
      const reviewer = sanitizeSensitiveText(String(review.reviewerAgentId ?? 'reviewer').trim() || 'reviewer', 80);
      const summary = sanitizeSensitiveText(String(review.summary ?? '').trim() || '(none)', MAX_REVIEW_SUMMARY_CHARS);
      const blocking = formatSanitizedList(review.blockingIssues, { emptyText: '(none listed)' });
      const comments = formatSanitizedList(review.comments, { emptyText: '(none)', maxItems: 8, maxItemChars: 250 });
      const feedbackBlock = sanitizeSensitiveText(
        [
          `Previous Review Feedback (from Attempt ${previousAttempt}; MUST address every blocking issue in this retry):`,
          `Verdict: ${verdict} (by ${reviewer})`,
          `Summary: ${summary}`,
          `Blocking Issues:\n${blocking}`,
          `Comments:\n${comments}`,
        ].join('\n'),
        MAX_FEEDBACK_BLOCK_CHARS,
      );
      lines.push('', feedbackBlock);
    } else {
      let previousError = null;
      if (execAttempt !== null) {
        if (execAttempt === previousAttempt) {
          const execError = typeof exec.error === 'string' && exec.error.trim() ? exec.error.trim() : null;
          previousError = execError ?? (exec.ok === false && task.lastError ? String(task.lastError).trim() : null);
        }
      } else if (task.lastError) {
        const reviewIsFromOlderAttempt = Boolean(reviewAttempt !== null && reviewAttempt !== previousAttempt);
        const reviewWasApproved = verdict === 'approved';
        if (!reviewIsFromOlderAttempt && !reviewWasApproved) {
          previousError = String(task.lastError).trim();
        }
      }
      if (previousError) {
        const sanitizedError = sanitizeSensitiveText(previousError, MAX_LAST_ERROR_CHARS);
        lines.push('', `Previous Attempt Error (from Attempt ${previousAttempt}):\n${sanitizedError}`);
      }
    }
  }

  lines.push(
    '',
    'Strict Safety Rules:',
    '- Work ONLY inside the current working directory (the isolated worktree).',
    '- NEVER run git push, git merge, git rebase onto main, or delete branches.',
    '- NEVER print, log, or commit secrets, tokens, or API keys.',
    '- Commit your verified changes on the current task branch if git changes were made.',
    '',
    'Return ONLY a JSON object with this exact shape:',
    '{"summary":"...","filesChanged":["..."],"testResults":["..."],"remainingIssues":["..."]}',
  );
  return lines.join('\n');
}

export function buildReviewPrompt(task, diff, executionResult) {
  const criteria = Array.isArray(task.acceptanceCriteria) && task.acceptanceCriteria.length
    ? task.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join('\n')
    : '(None explicitly listed)';
  return [
    'You are an independent read-only code reviewer. Do NOT modify any files.',
    '',
    `Task ID: ${task.id}`,
    `Title: ${task.title}`,
    `Goal: ${task.goal || task.description || task.title}`,
    `Acceptance Criteria:\n${criteria}`,
    `Executor Summary: ${executionResult?.summary ?? '(none)'}`,
    `Executor Test Results: ${JSON.stringify(executionResult?.testResults ?? [])}`,
    '',
    'Unified Diff (read-only):',
    '```diff',
    diff || '(empty diff)',
    '```',
    '',
    'Return ONLY a JSON object with this exact shape:',
    '{"verdict":"approved|changes_requested|rejected","summary":"...","blockingIssues":["..."],"comments":["..."]}',
  ].join('\n');
}

export const DEFAULT_CLAUDE_EXECUTOR_ALLOWED_TOOLS =
  'Read,Edit,Write,Glob,Grep,Bash(git status*),Bash(git diff*),Bash(git add*),Bash(git commit*),Bash(node --test*)';

export const DEFAULT_CLAUDE_EXECUTOR_DISALLOWED_TOOLS =
  'Bash(git push*),Bash(git merge*),Bash(git rebase*),Bash(git branch -D*),Bash(git branch -d*),Bash(git reset --hard*)';

export const DEFAULT_CLAUDE_REVIEWER_DISALLOWED_TOOLS =
  'Edit,Write,Bash,NotebookEdit';

/**
 * Headless Claude Code executor adapter. Invokes native `claude.exe` (or custom
 * command/args in tests) with `shell: false`, passes prompt on stdin, enforces
 * timeout & output limits, isolates MCP/slash-commands and returns normalized
 * structured execution output.
 */
export function createClaudeExecutorAdapter(options = {}) {
  const binary = options.binaryPath ?? detectClaudeBinary();
  const timeoutMs = Number(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxOutputBytes = Number(options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
  const permissionMode = options.permissionMode ?? 'acceptEdits';
  const allowedTools = options.allowedTools ?? DEFAULT_CLAUDE_EXECUTOR_ALLOWED_TOOLS;
  const disallowedTools = options.disallowedTools ?? DEFAULT_CLAUDE_EXECUTOR_DISALLOWED_TOOLS;
  const maxBudgetUsd = options.maxBudgetUsd !== undefined && options.maxBudgetUsd !== null
    ? Number(options.maxBudgetUsd)
    : null;
  const isolateMcp = options.isolateMcp !== false;
  const extraArgs = Array.isArray(options.extraArgs) ? options.extraArgs : [];
  const envOverlay = options.envOverlay ?? null;
  const worktreeManager = options.worktreeManager ?? null;

  const buildArgs = ({ task, worktree }) => {
    if (options.args) {
      return typeof options.args === 'function' ? options.args({ task, worktree }) : options.args;
    }
    const args = [
      '-p',
      '--output-format', 'json',
      '--no-session-persistence',
      '--disable-slash-commands',
      '--permission-mode', permissionMode,
      '--allowedTools', allowedTools,
      '--disallowedTools', disallowedTools,
    ];
    if (isolateMcp) args.push('--strict-mcp-config');
    if (maxBudgetUsd && Number.isFinite(maxBudgetUsd) && maxBudgetUsd > 0) {
      args.push('--max-budget-usd', String(maxBudgetUsd));
    }
    args.push(...extraArgs);
    return args;
  };

  const adapter = async ({ task, worktree, signal }) => {
    const command = options.command ?? binary;
    if (!command) {
      throw new Error('Claude Code CLI binary not found. Set --claude-bin or AGENT_MEMORY_CLAUDE_BIN.');
    }
    const args = buildArgs({ task, worktree });
    const prompt = buildExecutionPrompt(task, worktree);
    const cwd = worktree?.worktreePath ?? task.repoPath ?? process.cwd();
    const res = await runSubprocess({
      command,
      args,
      cwd,
      stdinText: prompt,
      envOverlay,
      timeoutMs,
      maxOutputBytes,
      signal,
    });

    let envelope = null;
    try { envelope = JSON.parse(res.stdout); } catch { envelope = null; }
    const parsed = extractStructuredJson(res.stdout) ?? {};
    let filesChanged = Array.isArray(parsed.filesChanged)
      ? parsed.filesChanged.map((f) => String(f).replaceAll('\\', '/'))
      : [];
    if (filesChanged.length === 0 && worktree && worktreeManager) {
      try {
        filesChanged = await worktreeManager.getChangedFiles(worktree.worktreePath, worktree.baseCommit);
      } catch {
        // Ignore.
      }
    }

    return {
      ok: res.ok,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      cancelled: res.cancelled,
      durationMs: res.durationMs,
      numTurns: envelope?.num_turns ?? null,
      totalCostUsd: envelope?.total_cost_usd ?? null,
      usage: envelope?.usage ?? null,
      summary: String(parsed.summary ?? (res.ok ? 'Execution completed.' : res.error ?? 'Execution failed.')).trim(),
      filesChanged,
      testResults: Array.isArray(parsed.testResults) ? parsed.testResults.map(String) : [],
      remainingIssues: Array.isArray(parsed.remainingIssues) ? parsed.remainingIssues.map(String) : [],
      stdoutExcerpt: sanitizeSensitiveText(res.stdout, 4000),
      stderrExcerpt: sanitizeSensitiveText(res.stderr, 4000),
      error: res.error,
    };
  };

  adapter.adapterName = options.adapterName ?? 'claude-code-headless';
  adapter.isConfigured = () => Boolean(options.command ?? binary);
  adapter.previewCommand = (ctx = {}) => ({ command: options.command ?? binary, args: buildArgs(ctx) });
  return adapter;
}

/**
 * Independent read-only reviewer adapter. Disables all write/shell tools (and
 * defaults to `--tools ""` diff-only evaluation) when invoking Claude CLI,
 * feeds only the read-only diff + task context on stdin, and returns a
 * structured verdict + blocking issues.
 */
export function createClaudeReviewerAdapter(options = {}) {
  const reviewerAgentId = String(options.reviewerAgentId ?? '').trim().toLowerCase();
  if (!reviewerAgentId) {
    throw new Error('createClaudeReviewerAdapter requires a distinct reviewerAgentId');
  }
  const binary = options.binaryPath ?? detectClaudeBinary();
  const timeoutMs = Number(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxOutputBytes = Number(options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
  const allowReadTools = Boolean(options.allowReadTools);
  const maxBudgetUsd = options.maxBudgetUsd !== undefined && options.maxBudgetUsd !== null
    ? Number(options.maxBudgetUsd)
    : null;
  const isolateMcp = options.isolateMcp !== false;
  const extraArgs = Array.isArray(options.extraArgs) ? options.extraArgs : [];
  const envOverlay = options.envOverlay ?? null;

  const buildArgs = ({ task, worktree, diff }) => {
    if (options.args) {
      return typeof options.args === 'function' ? options.args({ task, worktree, diff }) : options.args;
    }
    const args = [
      '-p',
      '--output-format', 'json',
      '--no-session-persistence',
      '--disable-slash-commands',
      '--tools', allowReadTools ? 'Read,Glob,Grep' : '',
      '--disallowedTools', DEFAULT_CLAUDE_REVIEWER_DISALLOWED_TOOLS,
    ];
    if (isolateMcp) args.push('--strict-mcp-config');
    if (maxBudgetUsd && Number.isFinite(maxBudgetUsd) && maxBudgetUsd > 0) {
      args.push('--max-budget-usd', String(maxBudgetUsd));
    }
    args.push(...extraArgs);
    return args;
  };

  const adapter = async ({ task, worktree, diff, executionResult, signal }) => {
    const command = options.command ?? binary;
    if (!command) {
      throw new Error('Claude Code CLI binary not found for reviewer adapter.');
    }
    const args = buildArgs({ task, worktree, diff });
    const prompt = buildReviewPrompt(task, diff, executionResult);
    const cwd = worktree?.worktreePath ?? task.repoPath ?? process.cwd();
    const res = await runSubprocess({
      command,
      args,
      cwd,
      stdinText: prompt,
      envOverlay,
      timeoutMs,
      maxOutputBytes,
      signal,
    });

    let envelope = null;
    try { envelope = JSON.parse(res.stdout); } catch { envelope = null; }
    const parsed = extractStructuredJson(res.stdout) ?? {};
    const rawVerdict = String(parsed.verdict ?? (res.ok ? 'changes_requested' : 'rejected')).trim().toLowerCase();
    const verdict = ['approved', 'changes_requested', 'rejected'].includes(rawVerdict)
      ? rawVerdict
      : 'rejected';
    const blockingIssues = Array.isArray(parsed.blockingIssues)
      ? parsed.blockingIssues.map((s) => String(s).trim()).filter(Boolean)
      : (res.ok ? [] : [res.error ?? `Reviewer exited with code ${res.exitCode}`]);
    const comments = Array.isArray(parsed.comments)
      ? parsed.comments.map((s) => String(s).trim()).filter(Boolean)
      : [];

    return {
      verdict,
      summary: String(parsed.summary ?? (res.ok ? `Review verdict: ${verdict}` : res.error ?? 'Review failed')).trim(),
      blockingIssues,
      comments,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      numTurns: envelope?.num_turns ?? null,
      totalCostUsd: envelope?.total_cost_usd ?? null,
      usage: envelope?.usage ?? null,
      stdoutExcerpt: sanitizeSensitiveText(res.stdout, 4000),
      stderrExcerpt: sanitizeSensitiveText(res.stderr, 4000),
    };
  };

  adapter.adapterName = options.adapterName ?? 'claude-code-readonly-reviewer';
  adapter.reviewerAgentId = reviewerAgentId;
  adapter.isConfigured = () => Boolean(options.command ?? binary);
  adapter.previewCommand = (ctx = {}) => ({ command: options.command ?? binary, args: buildArgs(ctx) });
  return adapter;
}
