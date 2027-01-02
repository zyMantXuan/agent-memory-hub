import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { DISPATCH_TASK_EVENTS, sanitizeSensitiveText } from './collab.js';
import {
  clearDispatchCancel,
  createRunProgressTracker,
  hasDispatchCancelRequest,
  registerActiveController,
  unregisterActiveController,
} from './run-progress.js';

const DISPATCH_EVENT_SET = new Set(DISPATCH_TASK_EVENTS);

function normalizeRepoPath(p) {
  return path.resolve(String(p)).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase();
}

/**
 * Lightweight event-driven task dispatcher for Shared Memory Hub (Phase 3).
 *
 * Guarantees:
 * - Consumes ONLY explicit task dispatch events (`task.queued`, `task.retry_requested`);
 *   memory/message/lock events advance the persisted cursor without creating tasks.
 * - Persists `last_event_seq` and per-event deduplication in SQLite (`dispatcher_state`,
 *   `dispatcher_processed_events`) so restarts never duplicate work or worktrees.
 * - Uses a SQLite-backed Leader Lease (`acquireDispatcherLease`) to prevent
 *   concurrent dispatchers from double-dispatching.
 * - Automatically recovers stale `claimed`/`running` tasks whose leases expired
 *   after a crash (re-queueing while attemptCount < maxAttempts, else failing).
 * - Never pushes, merges, or deletes user branches; all mutations go through the
 *   authenticated `SharedMemoryHub` (token identity + MemoryPolicy).
 */
export class TaskDispatcher {
  constructor(options = {}) {
    if (!options.hub) throw new Error('TaskDispatcher requires an authenticated SharedMemoryHub instance');
    this.hub = options.hub;
    this.dispatcherId = String(options.dispatcherId ?? 'default').trim();
    this.instanceId = String(
      options.instanceId ?? `${os.hostname()}:${process.pid}:${crypto.randomUUID().slice(0, 8)}`,
    );
    this.pollIntervalMs = Math.max(200, Number(options.pollIntervalMs ?? 3000));
    this.leaseSeconds = Math.max(10, Number(options.leaseSeconds ?? 30));
    this.taskLeaseSeconds = Math.max(30, Number(options.taskLeaseSeconds ?? 600));
    this.maxConcurrency = Math.max(1, Math.min(16, Number(options.maxConcurrency ?? 1)));
    this.batchSize = Math.max(1, Math.min(200, Number(options.batchSize ?? 50)));
    this.defaultRepoPath = options.defaultRepoPath ? path.resolve(String(options.defaultRepoPath)) : null;
    this.defaultBaseBranch = options.defaultBaseBranch ? String(options.defaultBaseBranch).trim() : 'main';
    this.allowedRepos = Array.isArray(options.allowedRepos)
      ? options.allowedRepos.map(normalizeRepoPath)
      : (this.defaultRepoPath ? [normalizeRepoPath(this.defaultRepoPath)] : null);
    this.autoRecoverStale = options.autoRecoverStale !== false;
    this.executor = typeof options.executor === 'function' ? options.executor : null;
    this.reviewer = typeof options.reviewer === 'function' ? options.reviewer : null;
    this.worktreeManager = options.worktreeManager ?? null;
    this.cleanupWorktreeOnFailure = Boolean(options.cleanupWorktreeOnFailure);
    this.cleanupWorktreeOnSuccess = Boolean(options.cleanupWorktreeOnSuccess);
    this.notifyInbox = options.notifyInbox !== false;
    this.progressTracker = options.progressTracker ?? null;
    this.onProgressEvent = typeof options.onProgressEvent === 'function' ? options.onProgressEvent : null;
    this.onLog = typeof options.onLog === 'function' ? options.onLog : null;

    this._timer = null;
    this._running = false;
    this._inFlight = new Set();
    this._controllers = new Map();
  }

  _log(level, message, meta = {}) {
    if (!this.onLog) return;
    try {
      this.onLog({
        timestamp: new Date().toISOString(),
        level,
        dispatcherId: this.dispatcherId,
        instanceId: this.instanceId,
        message: sanitizeSensitiveText(message, 500),
        ...meta,
      });
    } catch {
      // Logging must never crash dispatch.
    }
  }

  _isRepoAllowed(repoPath) {
    if (!repoPath) return false;
    if (!this.allowedRepos || this.allowedRepos.length === 0) return true;
    return this.allowedRepos.includes(normalizeRepoPath(repoPath));
  }

  getState() {
    return this.hub.collab.getDispatcherState(this.dispatcherId);
  }

  /**
   * Recover tasks whose leases expired while in `claimed`/`running`/`in_progress`.
   * Re-queues tasks with remaining attempts; marks exhausted tasks as `failed`.
   */
  recoverStaleTasks() {
    const stale = this.hub.collab.listStaleActiveTasks(50);
    const recovered = [];
    for (const task of stale) {
      try {
        if (task.attemptCount < task.maxAttempts) {
          const isClaimedOnly = task.status === 'claimed';
          const retryOptions = isClaimedOnly
            ? {
                expectedVersion: task.version,
                reason: `Crash recovery: claim lease expired at ${task.leaseExpiresAt}`,
              }
            : {
                expectedVersion: task.version,
                reason: `Crash recovery: lease expired at ${task.leaseExpiresAt}`,
                lastError: `Crash recovery: lease expired at ${task.leaseExpiresAt} during attempt ${task.attemptCount}`,
                clearReviewResult: true,
              };
          const retried = this.hub.retryTask(task.id, retryOptions);
          recovered.push({ taskId: task.id, action: 'requeued', status: retried.status, version: retried.version });
          this._log('warn', `Recovered stale task ${task.id} -> queued`, { taskId: task.id });
        } else {
          const failed = this.hub.transitionTask(task.id, 'failed', {
            expectedVersion: task.version,
            reason: 'Crash recovery: lease expired and maxAttempts reached',
            lastError: `Lease expired at ${task.leaseExpiresAt} after ${task.attemptCount}/${task.maxAttempts} attempts`,
          });
          recovered.push({ taskId: task.id, action: 'failed', status: failed.status, version: failed.version });
          this._log('warn', `Marked exhausted stale task ${task.id} -> failed`, { taskId: task.id });
        }
      } catch (error) {
        this._log('error', `Failed recovering stale task ${task.id}: ${error.message}`, { taskId: task.id });
      }
    }
    return recovered;
  }

  /**
   * Execute one synchronous-safe poll cycle:
   * 1. Acquire/renew leader lease (prevents concurrent dispatchers).
   * 2. Optionally recover lease-expired tasks.
   * 3. Consume new Hub events strictly after persisted `last_event_seq`.
   * 4. Skip non-dispatch events while advancing cursor; idempotently dispatch
   *    explicit `task.queued` / `task.retry_requested` events.
   */
  async pollOnce() {
    const lease = this.hub.collab.acquireDispatcherLease(this.dispatcherId, this.instanceId, this.leaseSeconds);
    if (!lease.acquired) {
      return {
        acquired: false,
        heldBy: lease.heldBy,
        lastEventSeq: lease.state.lastEventSeq,
        recovered: [],
        processed: [],
      };
    }

    const recovered = this.autoRecoverStale ? this.recoverStaleTasks() : [];
    const state = this.hub.collab.getDispatcherState(this.dispatcherId);
    const events = this.hub.store.eventsSince(state.lastEventSeq, { limit: this.batchSize });
    const processed = [];

    for (const event of events) {
      // Idempotency guard: never process the same event sequence twice.
      const priorOutcome = this.hub.collab.isEventProcessed(this.dispatcherId, event.seq);
      if (priorOutcome) {
        this.hub.collab.recordDispatcherEvent({
          dispatcherId: this.dispatcherId,
          eventSeq: event.seq,
          taskId: event.memoryId,
          outcome: priorOutcome,
        });
        processed.push({ seq: event.seq, type: event.type, outcome: 'duplicate_skipped' });
        continue;
      }

      // Non-dispatch events (memory.*, message.*, lock.*, agent.*) are NOT tasks.
      if (!DISPATCH_EVENT_SET.has(event.type)) {
        this.hub.collab.recordDispatcherEvent({
          dispatcherId: this.dispatcherId,
          eventSeq: event.seq,
          taskId: event.memoryId,
          outcome: 'ignored_non_task_event',
        });
        processed.push({ seq: event.seq, type: event.type, outcome: 'ignored_non_task_event' });
        continue;
      }

      // Respect maxConcurrency without dropping or skipping the queued event.
      if (this._inFlight.size >= this.maxConcurrency) {
        processed.push({ seq: event.seq, type: event.type, outcome: 'deferred_concurrency_limit' });
        break;
      }

      const taskId = event.memoryId;
      if (!taskId) {
        this.hub.collab.recordDispatcherEvent({
          dispatcherId: this.dispatcherId,
          eventSeq: event.seq,
          outcome: 'ignored_missing_task_id',
        });
        processed.push({ seq: event.seq, type: event.type, outcome: 'ignored_missing_task_id' });
        continue;
      }

      const outcome = await this._handleTaskEvent(event, taskId);
      processed.push({ seq: event.seq, type: event.type, taskId, ...outcome });
    }

    return {
      acquired: true,
      takeover: lease.takeover,
      lastEventSeq: this.hub.collab.getDispatcherState(this.dispatcherId).lastEventSeq,
      recovered,
      processed,
    };
  }

  async _handleTaskEvent(event, taskId) {
    let task;
    try {
      task = this.hub.getTask(taskId);
    } catch (error) {
      // Visibility/FORBIDDEN or unreadable task: advance cursor safely without leaking details.
      this.hub.collab.recordDispatcherEvent({
        dispatcherId: this.dispatcherId,
        eventSeq: event.seq,
        taskId,
        outcome: 'skipped_inaccessible',
      });
      return { outcome: 'skipped_inaccessible', reason: error.code ?? 'FORBIDDEN' };
    }

    if (!task) {
      this.hub.collab.recordDispatcherEvent({
        dispatcherId: this.dispatcherId,
        eventSeq: event.seq,
        taskId,
        outcome: 'skipped_not_found',
      });
      return { outcome: 'skipped_not_found' };
    }

    if (task.status !== 'queued') {
      this.hub.collab.recordDispatcherEvent({
        dispatcherId: this.dispatcherId,
        eventSeq: event.seq,
        taskId,
        outcome: `skipped_status_${task.status}`,
      });
      return { outcome: `skipped_status_${task.status}` };
    }

    if (task.unmetDependencies && task.unmetDependencies.length > 0) {
      // Do not consume permanently if blocked? Record event as deferred_deps; task can be retried/enqueued once deps finish.
      this.hub.collab.recordDispatcherEvent({
        dispatcherId: this.dispatcherId,
        eventSeq: event.seq,
        taskId,
        outcome: 'skipped_unmet_deps',
      });
      return { outcome: 'skipped_unmet_deps', unmetDependencies: task.unmetDependencies };
    }

    // Repo allowlist validation when a repoPath is set or worktreeManager is active.
    const effectiveRepoPath = task.repoPath ?? this.defaultRepoPath;
    if ((task.repoPath || this.worktreeManager) && !this._isRepoAllowed(effectiveRepoPath)) {
      const errMsg = `Repository not allowed or not configured for task ${task.id}`;
      try {
        this.hub.transitionTask(task.id, 'failed', {
          expectedVersion: task.version,
          reason: 'repo_not_allowed',
          lastError: errMsg,
        });
      } catch {
        // Task may have changed concurrently.
      }
      this.hub.collab.recordDispatcherEvent({
        dispatcherId: this.dispatcherId,
        eventSeq: event.seq,
        taskId,
        outcome: 'failed_repo_not_allowed',
        error: errMsg,
      });
      return { outcome: 'failed_repo_not_allowed', error: errMsg };
    }

    // Attempt atomic claim under the dispatcher's authenticated identity.
    let claimed;
    try {
      claimed = this.hub.claimTask(task.id, {
        leaseSeconds: this.taskLeaseSeconds,
        expectedVersion: task.version,
      });
    } catch (error) {
      const outcome = error.code === 'TASK_ALREADY_CLAIMED' || error.code === 'VERSION_CONFLICT'
        ? 'skipped_already_claimed'
        : `claim_error_${error.code ?? 'unknown'}`;
      this.hub.collab.recordDispatcherEvent({
        dispatcherId: this.dispatcherId,
        eventSeq: event.seq,
        taskId,
        outcome,
      });
      return { outcome, error: error.message };
    }

    // Record event processed BEFORE executing so a crash mid-execution never re-dispatches the same event.
    this.hub.collab.recordDispatcherEvent({
      dispatcherId: this.dispatcherId,
      eventSeq: event.seq,
      taskId,
      outcome: 'dispatched',
      dispatched: true,
    });

    if (!this.executor) {
      return { outcome: 'claimed_no_executor', task: claimed.task };
    }

    return this._executeTask(claimed.task, effectiveRepoPath);
  }

  /**
   * Targeted single-task direct dispatch.
   *
   * Dual-mode safety guarantees:
   * - Never hijacks manual `open` tasks (requires `queued`).
   * - Uses atomic `claimTask` with optimistic locking, so a task already claimed
   *   in a manual Agent window will never be double-executed.
   * - Fails closed on disallowed repos without mutating the task.
   */
  async dispatchTask(taskId) {
    const id = String(taskId ?? '').trim();
    if (!id) {
      return { outcome: 'not_found', taskId: id, error: 'taskId is required' };
    }
    const task = this.hub.getTask(id);
    if (!task) {
      return { outcome: 'not_found', taskId: id };
    }
    if (task.status === 'open') {
      return {
        outcome: 'skipped_manual_task',
        taskId: task.id,
        task,
        reason: 'Task is in manual status "open"; use enqueue_task or transition to "queued" before direct dispatch.',
      };
    }
    if (['claimed', 'running', 'in_progress'].includes(task.status)) {
      return {
        outcome: 'skipped_already_claimed',
        taskId: task.id,
        task,
        assigneeAgentId: task.assigneeAgentId,
      };
    }
    if (task.status !== 'queued') {
      return {
        outcome: `skipped_status_${task.status}`,
        taskId: task.id,
        task,
      };
    }
    if (task.unmetDependencies && task.unmetDependencies.length > 0) {
      return {
        outcome: 'skipped_unmet_deps',
        taskId: task.id,
        task,
        unmetDependencies: task.unmetDependencies,
      };
    }

    const effectiveRepoPath = task.repoPath ?? this.defaultRepoPath;
    if ((task.repoPath || this.worktreeManager) && !this._isRepoAllowed(effectiveRepoPath)) {
      return {
        outcome: 'rejected_repo_not_allowed',
        taskId: task.id,
        task,
        error: `Repository not allowed or not configured for task ${task.id}`,
      };
    }

    let claimed;
    try {
      claimed = this.hub.claimTask(task.id, {
        leaseSeconds: this.taskLeaseSeconds,
        expectedVersion: task.version,
      });
    } catch (error) {
      const outcome = error.code === 'TASK_ALREADY_CLAIMED' || error.code === 'VERSION_CONFLICT'
        ? 'skipped_already_claimed'
        : `claim_error_${error.code ?? 'unknown'}`;
      return { outcome, taskId: task.id, error: error.message };
    }

    if (!this.executor) {
      return { outcome: 'claimed_no_executor', taskId: task.id, task: claimed.task };
    }
    return this._executeTask(claimed.task, effectiveRepoPath);
  }

  _notifyDispatchOutcome(task, outcome, { executionResult = null, reviewResult = null, error = null } = {}) {
    if (!this.notifyInbox || !task) return [];
    const actor = this.hub.auth.agentId;
    const candidates = [];
    for (const candidate of [task.ownerAgentId, task.reviewerAgentId]) {
      if (candidate && candidate !== actor && !candidates.includes(candidate)) {
        candidates.push(candidate);
      }
    }
    const recipients = candidates.filter((recipient) => {
      if (task.visibility === 'private') return recipient === task.ownerAgentId;
      if (task.visibility === 'restricted') {
        return recipient === task.ownerAgentId || (Array.isArray(task.allowedAgents) && task.allowedAgents.includes(recipient));
      }
      return true;
    });
    if (recipients.length === 0) return [];

    const kind = outcome === 'succeeded' ? 'handoff' : outcome === 'review_blocked' ? 'review' : 'blocker';
    const prefix = outcome === 'succeeded'
      ? '[Dispatched OK]'
      : outcome === 'review_blocked'
        ? '[Review Blocked]'
        : '[Dispatched Failed]';
    const subject = sanitizeSensitiveText(`${prefix} ${task.title}`, 200);
    const bodyLines = [
      `Task ${task.id} (${task.status}, attempt ${task.attemptCount}/${task.maxAttempts}) handled by ${actor}.`,
    ];
    if (task.worktreeBranch) {
      const commits = task.baseCommit && task.headCommit
        ? ` (${task.baseCommit.slice(0, 7)}..${task.headCommit.slice(0, 7)})`
        : '';
      bodyLines.push(`Branch: ${task.worktreeBranch}${commits}`);
    }
    if (task.worktreePath && (outcome !== 'succeeded' || !this.cleanupWorktreeOnSuccess)) {
      bodyLines.push(`Worktree: ${task.worktreePath}`);
    }
    if (executionResult?.summary) {
      bodyLines.push(`Summary: ${sanitizeSensitiveText(executionResult.summary, 600)}`);
    }
    if (Array.isArray(executionResult?.filesChanged) && executionResult.filesChanged.length > 0) {
      bodyLines.push(`Files changed: ${executionResult.filesChanged.slice(0, 20).join(', ')}`);
    }
    if (reviewResult) {
      bodyLines.push(`Review (${reviewResult.reviewerAgentId ?? 'reviewer'}): ${reviewResult.verdict} — ${sanitizeSensitiveText(reviewResult.summary ?? '', 400)}`);
      if (Array.isArray(reviewResult.blockingIssues) && reviewResult.blockingIssues.length > 0) {
        bodyLines.push(`Blocking issues: ${sanitizeSensitiveText(reviewResult.blockingIssues.join('; '), 600)}`);
      }
    } else if (error) {
      bodyLines.push(`Error: ${sanitizeSensitiveText(error, 600)}`);
    }
    if (outcome === 'succeeded') {
      bodyLines.push('Not auto-merged or pushed. Inspect branch diff before merging.');
    } else {
      bodyLines.push('Worktree retained for retry or manual continuation in another agent window.');
    }

    const body = sanitizeSensitiveText(bodyLines.join('\n'), 4000);
    const sent = [];
    for (const toAgentId of recipients) {
      try {
        const msg = this.hub.sendMessage({
          toAgentId,
          taskId: task.id,
          kind,
          subject,
          body,
          payload: {
            outcome,
            status: task.status,
            attemptCount: task.attemptCount,
            branch: task.worktreeBranch ?? null,
            baseCommit: task.baseCommit ?? null,
            headCommit: task.headCommit ?? null,
            filesChanged: Array.isArray(executionResult?.filesChanged) ? executionResult.filesChanged.slice(0, 50) : [],
            reviewVerdict: reviewResult?.verdict ?? null,
          },
        });
        sent.push({ id: msg.id, toAgentId, kind });
      } catch {
        // Best-effort notification: never fail a completed dispatch if a recipient is inactive/missing.
      }
    }
    return sent;
  }

  async _executeTask(claimedTask, effectiveRepoPath) {
    this._inFlight.add(claimedTask.id);
    const controller = new AbortController();
    this._controllers.set(claimedTask.id, controller);
    registerActiveController(claimedTask.id, controller);

    const dbPath = this.hub.store?.dbPath ?? null;
    clearDispatchCancel(dbPath, claimedTask.id);

    const tracker = this.progressTracker ?? createRunProgressTracker({
      dbPath,
      taskId: claimedTask.id,
      title: claimedTask.title,
      attempt: (claimedTask.attemptCount ?? 0) + 1,
      callerAgentId: claimedTask.ownerAgentId,
      executorAgentId: this.hub.auth.agentId,
      reviewerAgentId: this.reviewer?.reviewerAgentId ?? claimedTask.reviewerAgentId ?? null,
      adapter: this.executor?.adapterName ?? null,
      reviewerAdapter: this.reviewer?.adapterName ?? null,
      repoRoot: effectiveRepoPath ?? claimedTask.repoPath ?? null,
      onEvent: this.onProgressEvent,
    });

    // Watch for cross-process cancellation requests (cancel_task from another MCP/HTTP process or /admin).
    let externalCancelRequest = null;
    const cancelPollTimer = setInterval(() => {
      if (controller.signal.aborted) return;
      const req = hasDispatchCancelRequest(dbPath, claimedTask.id);
      if (req) {
        externalCancelRequest = req;
        tracker.appendNote(
          `Cancellation requested by ${req.requestedBy ?? 'user'}${req.reason ? `: ${req.reason}` : ''}`,
          'cancel',
        );
        controller.abort();
        return;
      }
      try {
        const latest = this.hub.getTask(claimedTask.id);
        if (latest && latest.status === 'cancelled') {
          externalCancelRequest = { requestedBy: 'hub', reason: 'Task marked cancelled in database' };
          tracker.appendNote('Task marked cancelled in database; aborting subprocess.', 'cancel');
          controller.abort();
        }
      } catch {
        // Ignore transient read errors during poll.
      }
    }, 300);
    cancelPollTimer.unref?.();

    let current = claimedTask;
    let worktree = null;
    let execRun = null;

    try {
      const baseBranch = current.baseBranch ?? this.defaultBaseBranch;

      // Phase 3B: isolate task in its own git worktree and branch (never touching main workspace).
      if (this.worktreeManager) {
        if (!effectiveRepoPath) {
          throw new Error('Cannot create worktree: repoPath is not configured');
        }
        tracker.setStage('preparing_worktree', `Preparing isolated git worktree on base branch "${baseBranch}"...`);
        worktree = await this.worktreeManager.ensureTaskWorktree({
          repoPath: effectiveRepoPath,
          baseBranch,
          taskId: current.id,
          existingWorktreePath: current.worktreePath,
          existingBranch: current.worktreeBranch,
        });
        tracker.setStage('preparing_worktree', `Worktree ready on branch ${worktree.branch}`, {
          repoRoot: worktree.repoPath,
          branch: worktree.branch,
          worktreePath: worktree.worktreePath,
        });
      }

      // Transition claimed -> running and increment attemptCount
      current = this.hub.transitionTask(current.id, 'running', {
        expectedVersion: current.version,
        incrementAttempt: true,
        reason: worktree ? `running in worktree ${worktree.branch}` : 'running',
        patch: worktree
          ? {
              repoPath: effectiveRepoPath,
              baseBranch,
              worktreePath: worktree.worktreePath,
              worktreeBranch: worktree.branch,
              baseCommit: worktree.baseCommit,
              headCommit: worktree.headCommit,
            }
          : {},
      });

      execRun = this.hub.collab.recordTaskRun({
        taskId: current.id,
        role: 'executor',
        agentId: this.hub.auth.agentId,
        adapter: this.executor.adapterName ?? 'custom',
        attempt: current.attemptCount,
        worktreePath: worktree?.worktreePath ?? current.worktreePath,
        worktreeBranch: worktree?.branch ?? current.worktreeBranch,
        baseCommit: worktree?.baseCommit ?? current.baseCommit,
        headCommit: worktree?.headCommit ?? current.headCommit,
      });

      tracker.setStage(
        'executing',
        `Executing attempt #${current.attemptCount} via ${this.hub.auth.agentId} (${this.executor.adapterName ?? 'custom'})`,
        {
          attempt: current.attemptCount,
          branch: worktree?.branch ?? current.worktreeBranch ?? null,
          worktreePath: worktree?.worktreePath ?? current.worktreePath ?? null,
        },
      );

      const execOutput = await this.executor({
        task: current,
        worktree,
        signal: controller.signal,
        hub: this.hub,
        onSpawn: ({ pid }) => tracker.setPid(pid, 'executor'),
        onLine: ({ stream, line }) => tracker.recordLine(stream, line),
      });
      tracker.setPid(null, 'executor');

      const headCommit = worktree && this.worktreeManager
        ? await this.worktreeManager.getHeadCommit(worktree.worktreePath)
        : (execOutput?.headCommit ?? current.headCommit);

      const execOk = execOutput?.ok !== false && (execOutput?.exitCode === undefined || execOutput.exitCode === 0);
      const execErr = execOk
        ? null
        : sanitizeSensitiveText(execOutput?.error ?? `Executor exited with code ${execOutput?.exitCode ?? -1}`, 1500);

      const structured = {
        attempt: current.attemptCount,
        ok: execOk,
        summary: String(execOutput?.summary ?? '').trim() || 'Execution completed.',
        filesChanged: Array.isArray(execOutput?.filesChanged) ? execOutput.filesChanged : [],
        testResults: Array.isArray(execOutput?.testResults) ? execOutput.testResults : [],
        remainingIssues: Array.isArray(execOutput?.remainingIssues) ? execOutput.remainingIssues : [],
        exitCode: execOutput?.exitCode ?? (execOk ? 0 : -1),
        durationMs: execOutput?.durationMs ?? null,
        error: execErr,
      };

      this.hub.collab.finishTaskRun(execRun.id, {
        status: execOk
          ? 'succeeded'
          : (execOutput?.cancelled || controller.signal.aborted
              ? 'cancelled'
              : (execOutput?.timedOut ? 'timed_out' : 'failed')),
        headCommit,
        exitCode: structured.exitCode,
        stdoutExcerpt: execOutput?.stdoutExcerpt ?? null,
        stderrExcerpt: execOutput?.stderrExcerpt ?? null,
        structuredOutput: structured,
        error: execErr,
      });

      if (!execOk) {
        if ((execOutput?.cancelled || controller.signal.aborted) && externalCancelRequest) {
          return this._handleExternalCancel(current, externalCancelRequest, tracker);
        }
        const failRes = await this._handleExecutionFailure(
          current,
          execErr ?? `Executor failed with exit code ${structured.exitCode}`,
          worktree,
          headCommit,
          structured,
        );
        tracker.finish({
          stage: failRes.outcome === 'preserved_cancelled' ? 'cancelled' : 'failed',
          outcome: failRes.outcome,
          error: failRes.error ?? execErr,
        });
        return failRes;
      }

      // If an independent reviewer is configured, transition running -> reviewing and run read-only review.
      if (this.reviewer) {
        const reviewerAgentId = this.reviewer.reviewerAgentId ?? current.reviewerAgentId;
        if (!reviewerAgentId) {
          throw new Error('Reviewer adapter must expose reviewerAgentId (distinct from executor agent)');
        }
        if (reviewerAgentId === this.hub.auth.agentId || reviewerAgentId === current.assigneeAgentId) {
          const err = new Error(`Self-review forbidden: reviewer "${reviewerAgentId}" matches executor "${this.hub.auth.agentId}"`);
          err.code = 'SELF_REVIEW_FORBIDDEN';
          throw err;
        }

        current = this.hub.transitionTask(current.id, 'reviewing', {
          expectedVersion: current.version,
          reason: `submitting to independent reviewer ${reviewerAgentId}`,
          lastError: null,
          patch: {
            reviewerAgentId,
            headCommit,
            executionResult: structured,
            reviewResult: null,
            resultSummary: structured.summary,
          },
        });

        tracker.setStage(
          'reviewing',
          `Submitting read-only diff to independent reviewer ${reviewerAgentId} (${this.reviewer.adapterName ?? 'reviewer'})`,
          { reviewerAgentId },
        );

        const diff = worktree && this.worktreeManager
          ? await this.worktreeManager.getDiff(worktree.worktreePath, worktree.baseCommit)
          : (execOutput?.diff ?? '');

        const reviewRun = this.hub.collab.recordTaskRun({
          taskId: current.id,
          role: 'reviewer',
          agentId: reviewerAgentId,
          adapter: this.reviewer.adapterName ?? 'reviewer',
          attempt: current.attemptCount,
          worktreePath: worktree?.worktreePath ?? current.worktreePath,
          worktreeBranch: worktree?.branch ?? current.worktreeBranch,
          baseCommit: worktree?.baseCommit ?? current.baseCommit,
          headCommit,
        });

        const reviewOut = await this.reviewer({
          task: current,
          worktree,
          diff,
          executionResult: structured,
          signal: controller.signal,
          onSpawn: ({ pid }) => tracker.setPid(pid, 'reviewer'),
          onLine: ({ stream, line }) => tracker.recordLine(stream, line),
        });
        tracker.setPid(null, 'reviewer');

        if (controller.signal.aborted && externalCancelRequest) {
          this.hub.collab.finishTaskRun(reviewRun.id, {
            status: 'cancelled',
            headCommit,
            exitCode: reviewOut?.exitCode ?? -1,
            error: 'Review cancelled by user request',
          });
          return this._handleExternalCancel(current, externalCancelRequest, tracker);
        }

        const verdict = String(reviewOut?.verdict ?? 'rejected').toLowerCase();
        const blockingIssues = Array.isArray(reviewOut?.blockingIssues) ? reviewOut.blockingIssues : [];
        const reviewRecord = {
          attempt: current.attemptCount,
          verdict,
          summary: String(reviewOut?.summary ?? '').trim() || `Review verdict: ${verdict}`,
          blockingIssues,
          comments: Array.isArray(reviewOut?.comments) ? reviewOut.comments : [],
          reviewerAgentId,
          reviewedAt: new Date().toISOString(),
        };

        const approved = verdict === 'approved' && blockingIssues.length === 0;

        this.hub.collab.finishTaskRun(reviewRun.id, {
          status: approved ? 'succeeded' : 'failed',
          headCommit,
          exitCode: reviewOut?.exitCode ?? (approved ? 0 : 1),
          stdoutExcerpt: reviewOut?.stdoutExcerpt ?? null,
          stderrExcerpt: reviewOut?.stderrExcerpt ?? null,
          structuredOutput: reviewRecord,
          error: approved ? null : reviewRecord.summary,
        });

        // Submit review using reviewer's own hub if supplied, else record via hub transition (already verified distinct).
        const finalStatus = approved ? 'succeeded' : 'failed';
        current = this.hub.transitionTask(current.id, finalStatus, {
          expectedVersion: current.version,
          reason: `review ${verdict} by ${reviewerAgentId}`,
          lastError: approved ? null : `Review blocked: ${blockingIssues.join('; ') || reviewRecord.summary}`,
          patch: {
            reviewResult: reviewRecord,
            headCommit,
          },
        });

        let worktreeCleanup = null;
        if (approved && this.cleanupWorktreeOnSuccess && worktree && this.worktreeManager) {
          try {
            worktreeCleanup = await this.worktreeManager.cleanupTaskWorktree({
              repoPath: worktree.repoPath,
              worktreePath: worktree.worktreePath,
              branch: worktree.branch,
              deleteBranch: false, // Never delete user branches automatically
            });
          } catch {
            // Best-effort cleanup.
          }
        }

        const outcome = approved ? 'succeeded' : 'review_blocked';
        const notifications = this._notifyDispatchOutcome(current, outcome, {
          executionResult: structured,
          reviewResult: reviewRecord,
        });

        tracker.finish({
          stage: outcome,
          outcome,
          summary: approved
            ? `Approved by ${reviewerAgentId}: ${reviewRecord.summary}`
            : `Review ${verdict} by ${reviewerAgentId}: ${blockingIssues.join('; ') || reviewRecord.summary}`,
          error: approved ? null : reviewRecord.summary,
        });

        return {
          outcome,
          task: current,
          executionResult: structured,
          reviewResult: reviewRecord,
          branch: current.worktreeBranch,
          worktreePath: current.worktreePath,
          baseCommit: current.baseCommit,
          headCommit: current.headCommit,
          worktreeCleanup,
          notifications,
          progress: tracker.getState(),
        };
      }

      // No reviewer configured: mark succeeded directly (never auto-merge/push).
      current = this.hub.transitionTask(current.id, 'succeeded', {
        expectedVersion: current.version,
        reason: 'execution succeeded',
        lastError: null,
        patch: {
          headCommit,
          executionResult: structured,
          reviewResult: null,
          resultSummary: structured.summary,
        },
      });
      let worktreeCleanup = null;
      if (this.cleanupWorktreeOnSuccess && worktree && this.worktreeManager) {
        try {
          worktreeCleanup = await this.worktreeManager.cleanupTaskWorktree({
            repoPath: worktree.repoPath,
            worktreePath: worktree.worktreePath,
            branch: worktree.branch,
            deleteBranch: false,
          });
        } catch {
          // Best-effort cleanup.
        }
      }
      const notifications = this._notifyDispatchOutcome(current, 'succeeded', {
        executionResult: structured,
      });
      tracker.finish({
        stage: 'succeeded',
        outcome: 'succeeded',
        summary: structured.summary,
      });
      return {
        outcome: 'succeeded',
        task: current,
        executionResult: structured,
        branch: current.worktreeBranch,
        worktreePath: current.worktreePath,
        baseCommit: current.baseCommit,
        headCommit: current.headCommit,
        worktreeCleanup,
        notifications,
        progress: tracker.getState(),
      };
    } catch (error) {
      const errMessage = sanitizeSensitiveText(error instanceof Error ? error.message : String(error), 1500);
      if (execRun && !execRun.finishedAt) {
        try {
          this.hub.collab.finishTaskRun(execRun.id, {
            status: controller.signal.aborted ? 'cancelled' : 'failed',
            error: errMessage,
          });
        } catch {
          // Best-effort run record completion.
        }
      }
      if (controller.signal.aborted && externalCancelRequest) {
        return this._handleExternalCancel(current, externalCancelRequest, tracker);
      }
      const failRes = await this._handleExecutionFailure(current, errMessage, worktree, current.headCommit, null);
      tracker.finish({
        stage: failRes.outcome === 'preserved_cancelled' ? 'cancelled' : 'failed',
        outcome: failRes.outcome,
        error: failRes.error ?? errMessage,
      });
      return failRes;
    } finally {
      clearInterval(cancelPollTimer);
      unregisterActiveController(claimedTask.id, controller);
      this._inFlight.delete(claimedTask.id);
      this._controllers.delete(claimedTask.id);
    }
  }

  _handleExternalCancel(current, cancelReq, tracker) {
    let latest = current;
    try {
      latest = this.hub.getTask(current.id) ?? current;
      if (!['cancelled', 'succeeded', 'done'].includes(latest.status)) {
        latest = this.hub.cancelTask(latest.id, {
          expectedVersion: latest.version,
          reason: cancelReq?.reason || `Cancelled by ${cancelReq?.requestedBy ?? 'user'}`,
        });
      }
    } catch {
      // Task may already be cancelled by the requesting process.
      latest = this.hub.getTask(current.id) ?? latest;
    }
    tracker.finish({
      stage: 'cancelled',
      outcome: 'cancelled',
      summary: `Cancelled by ${cancelReq?.requestedBy ?? 'user'}${cancelReq?.reason ? `: ${cancelReq.reason}` : ''}`,
      error: cancelReq?.reason ?? 'Cancelled',
    });
    return {
      outcome: 'cancelled',
      task: latest,
      branch: latest.worktreeBranch,
      worktreePath: latest.worktreePath,
      progress: tracker.getState(),
    };
  }

  async _handleExecutionFailure(current, errMessage, worktree, headCommit, executionResult) {
    try {
      const latest = this.hub.getTask(current.id) ?? current;
      if (latest.status === 'cancelled' || latest.status === 'succeeded' || latest.status === 'done') {
        return { outcome: `preserved_${latest.status}`, task: latest };
      }
      const sanitizedErr = sanitizeSensitiveText(errMessage, 1500);
      const baseExec = executionResult && typeof executionResult === 'object'
        ? executionResult
        : (latest.status === 'reviewing' &&
            latest.executionResult &&
            Number(latest.executionResult.attempt) === latest.attemptCount
            ? latest.executionResult
            : {});
      const failedExecutionResult = {
        ...baseExec,
        attempt: latest.attemptCount,
        ok: false,
        error: sanitizedErr,
      };
      const patch = {
        ...(headCommit ? { headCommit } : {}),
        executionResult: failedExecutionResult,
        reviewResult: null,
      };
      const failed = this.hub.transitionTask(latest.id, 'failed', {
        expectedVersion: latest.version,
        reason: 'execution failed',
        lastError: sanitizedErr,
        patch,
      });
      if (this.cleanupWorktreeOnFailure && worktree && this.worktreeManager) {
        try {
          await this.worktreeManager.cleanupTaskWorktree({
            repoPath: worktree.repoPath,
            worktreePath: worktree.worktreePath,
            branch: worktree.branch,
            deleteBranch: false, // Never delete user branches automatically in Phase 3
          });
        } catch {
          // Best-effort cleanup.
        }
      }
      const notifications = this._notifyDispatchOutcome(failed, 'failed', {
        executionResult: failedExecutionResult,
        error: sanitizedErr,
      });
      return {
        outcome: 'failed',
        task: failed,
        error: sanitizedErr,
        branch: failed.worktreeBranch,
        worktreePath: failed.worktreePath,
        notifications,
      };
    } catch (transitionErr) {
      return { outcome: 'failed', error: `${errMessage} (transition error: ${transitionErr.message})` };
    }
  }

  cancelInFlight(taskId) {
    const controller = this._controllers.get(taskId);
    if (controller) {
      controller.abort();
      return true;
    }
    return false;
  }

  start() {
    if (this._running) return;
    this._running = true;
    const tick = async () => {
      if (!this._running) return;
      try {
        await this.pollOnce();
      } catch (error) {
        this._log('error', `Dispatcher poll error: ${error instanceof Error ? error.message : error}`);
      }
      if (this._running) {
        this._timer = setTimeout(tick, this.pollIntervalMs);
      }
    };
    tick();
  }

  stop() {
    this._running = false;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    for (const controller of this._controllers.values()) {
      controller.abort();
    }
    this._controllers.clear();
    try {
      this.hub.collab.releaseDispatcherLease(this.dispatcherId, this.instanceId);
    } catch {
      // Best-effort release.
    }
  }
}
