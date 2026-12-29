import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { DISPATCH_TASK_EVENTS, sanitizeSensitiveText } from './collab.js';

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

  async _executeTask(claimedTask, effectiveRepoPath) {
    this._inFlight.add(claimedTask.id);
    const controller = new AbortController();
    this._controllers.set(claimedTask.id, controller);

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
        worktree = await this.worktreeManager.ensureTaskWorktree({
          repoPath: effectiveRepoPath,
          baseBranch,
          taskId: current.id,
          existingWorktreePath: current.worktreePath,
          existingBranch: current.worktreeBranch,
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

      const execOutput = await this.executor({
        task: current,
        worktree,
        signal: controller.signal,
        hub: this.hub,
      });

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
        status: execOk ? 'succeeded' : (execOutput?.timedOut ? 'timed_out' : 'failed'),
        headCommit,
        exitCode: structured.exitCode,
        stdoutExcerpt: execOutput?.stdoutExcerpt ?? null,
        stderrExcerpt: execOutput?.stderrExcerpt ?? null,
        structuredOutput: structured,
        error: execErr,
      });

      if (!execOk) {
        return this._handleExecutionFailure(
          current,
          execErr ?? `Executor failed with exit code ${structured.exitCode}`,
          worktree,
          headCommit,
          structured,
        );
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
        });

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

        return {
          outcome: approved ? 'succeeded' : 'review_blocked',
          task: current,
          executionResult: structured,
          reviewResult: reviewRecord,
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
      return { outcome: 'succeeded', task: current, executionResult: structured };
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
      return this._handleExecutionFailure(current, errMessage, worktree, current.headCommit, null);
    } finally {
      this._inFlight.delete(claimedTask.id);
      this._controllers.delete(claimedTask.id);
    }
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
      return { outcome: 'failed', task: failed, error: errMessage };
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
