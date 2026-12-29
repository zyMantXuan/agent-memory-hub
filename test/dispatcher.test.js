import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TaskDispatcher } from '../src/dispatcher.js';
import { SharedMemoryHub } from '../src/hub.js';
import { startHubHttpServer } from '../src/http-server.js';

async function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-memory-disp-'));
  try {
    return await fn(dir);
  } finally {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 80));
      }
    }
  }
}

test('dispatcher ignores non-task events, advances persisted cursor, deduplicates tasks and survives restarts', async () => {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, 'memory.db');
    const seed = new SharedMemoryHub({ dbPath, agent: 'admin' });
    let workerHub;
    let workerHub2;
    try {
      seed.createAgent({ id: 'codex', name: 'Codex', permissions: ['read', 'search', 'create', 'update', 'archive'] });
      const codexToken = seed.createToken('codex').token;
      workerHub = new SharedMemoryHub({ dbPath, token: codexToken });

      // Generate non-task events: memory, message, lock
      workerHub.createMemory({ kind: 'fact', title: 'Not a task', content: 'Ordinary memory event.' });
      workerHub.sendMessage({ kind: 'info', body: 'Broadcast note' });
      workerHub.acquireLock('src/demo.js');

      const executed = [];
      const d1 = new TaskDispatcher({
        hub: workerHub,
        dispatcherId: 'main-dispatcher',
        executor: async ({ task }) => {
          executed.push(task.id);
          return { summary: 'done', filesChanged: ['a.js'], testResults: ['pass'], remainingIssues: [], exitCode: 0 };
        },
      });

      // Poll 1: non-task events are ignored and cursor advances without executing anything
      const r1 = await d1.pollOnce();
      assert.equal(r1.acquired, true);
      assert.equal(executed.length, 0);
      assert.ok(r1.lastEventSeq >= 3);
      assert.ok(r1.processed.every((p) => p.outcome === 'ignored_non_task_event'));

      // Enqueue a task with dedupeKey twice -> second call deduplicates and emits no duplicate event
      const q1 = workerHub.enqueueTask({
        title: 'Add unit test',
        goal: 'Cover edge case',
        acceptanceCriteria: ['node --test passes'],
        dedupeKey: 'task-edge-1',
      });
      const q2 = workerHub.enqueueTask({
        title: 'Add unit test (duplicate)',
        dedupeKey: 'task-edge-1',
      });
      assert.equal(q1.deduped, false);
      assert.equal(q2.deduped, true);
      assert.equal(q1.task.id, q2.task.id);
      assert.ok(q1.eventSeq > r1.lastEventSeq);

      // Poll 2: dispatches task once and advances cursor
      const r2 = await d1.pollOnce();
      assert.equal(executed.length, 1);
      assert.equal(executed[0], q1.task.id);
      assert.equal(workerHub.getTask(q1.task.id).status, 'succeeded');
      const seqAfterRun = r2.lastEventSeq;
      d1.stop();

      // Simulate restart with a brand new hub & dispatcher instance -> resumes from persisted cursor, does NOT re-execute
      workerHub2 = new SharedMemoryHub({ dbPath, token: codexToken });
      const d2 = new TaskDispatcher({
        hub: workerHub2,
        dispatcherId: 'main-dispatcher',
        executor: async ({ task }) => {
          executed.push(`re-run:${task.id}`);
          return { summary: 'should not run', exitCode: 0 };
        },
      });
      const r3 = await d2.pollOnce();
      assert.equal(r3.acquired, true);
      assert.equal(r3.lastEventSeq >= seqAfterRun, true);
      assert.equal(executed.length, 1);

      // Even if cursor is manually rewound, dispatcher_processed_events prevents duplicate execution
      workerHub2.store.db
        .prepare('UPDATE dispatcher_state SET last_event_seq = 0 WHERE dispatcher_id = ?')
        .run('main-dispatcher');
      const r4 = await d2.pollOnce();
      assert.equal(executed.length, 1);
      assert.ok(r4.processed.some((p) => p.outcome === 'duplicate_skipped'));
      d2.stop();
    } finally {
      workerHub?.close();
      workerHub2?.close();
      seed.close();
    }
  });
});

test('concurrent dispatcher leader lease, concurrent claim race, and crash recovery of expired leases', async () => {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, 'memory.db');
    const seed = new SharedMemoryHub({ dbPath, agent: 'admin' });
    let hubA;
    let hubB;
    try {
      seed.createAgent({ id: 'agent-a', name: 'A', permissions: ['read', 'search', 'create', 'update'] });
      seed.createAgent({ id: 'agent-b', name: 'B', permissions: ['read', 'search', 'create', 'update'] });
      hubA = new SharedMemoryHub({ dbPath, token: seed.createToken('agent-a').token });
      hubB = new SharedMemoryHub({ dbPath, token: seed.createToken('agent-b').token });

      // Two concurrent dispatchers on same dispatcherId: only first acquires leader lease
      const dispA = new TaskDispatcher({ hub: hubA, dispatcherId: 'shared', leaseSeconds: 60 });
      const dispB = new TaskDispatcher({ hub: hubB, dispatcherId: 'shared', leaseSeconds: 60 });
      const pollA = await dispA.pollOnce();
      const pollB = await dispB.pollOnce();
      assert.equal(pollA.acquired, true);
      assert.equal(pollB.acquired, false);
      assert.equal(pollB.heldBy, dispA.instanceId);

      // Concurrent task claim: only one agent succeeds
      const { task } = hubA.enqueueTask({ title: 'Race task', maxAttempts: 2 });
      const claimA = hubA.claimTask(task.id, { leaseSeconds: 60 });
      assert.equal(claimA.task.assigneeAgentId, 'agent-a');
      assert.throws(
        () => hubB.claimTask(task.id, { leaseSeconds: 60 }),
        (err) => err.code === 'TASK_ALREADY_CLAIMED',
      );

      // Simulate agent-a crashing mid-run (running + expired lease) with a stale reviewResult left from an earlier round
      const running = hubA.transitionTask(task.id, 'running', {
        expectedVersion: claimA.task.version,
        incrementAttempt: true,
        reason: 'started work',
        patch: {
          reviewResult: { attempt: 0, verdict: 'changes_requested', summary: 'Stale pre-crash review' },
        },
      });
      assert.equal(running.attemptCount, 1);
      seed.store.db
        .prepare('UPDATE tasks SET lease_expires_at = ? WHERE id = ?')
        .run(new Date(Date.now() - 10_000).toISOString(), task.id);

      // Release dispA lease and have dispB recover the stale task -> re-queued cleanly (attempt 1 < maxAttempts 2)
      // Crash recovery clears stale reviewResult and binds crash error to attempt 1 so attempt 2 sees why attempt 1 failed
      dispA.stop();
      const recPoll = await dispB.pollOnce();
      assert.equal(recPoll.acquired, true);
      assert.equal(recPoll.recovered.length, 1);
      assert.equal(recPoll.recovered[0].action, 'requeued');

      // Exhaust maxAttempts (2/2) and expire lease again -> recovery marks task as failed
      const claimed2 = hubB.getTask(task.id);
      assert.equal(claimed2.status, 'claimed');
      assert.equal(claimed2.reviewResult, null);
      assert.match(claimed2.lastError, /Crash recovery: lease expired/i);
      assert.equal(claimed2.executionResult.attempt, 1);
      assert.equal(claimed2.executionResult.ok, false);
      const run2 = hubB.transitionTask(task.id, 'running', {
        expectedVersion: claimed2.version,
        incrementAttempt: true,
        reason: 'second attempt',
      });
      assert.equal(run2.attemptCount, 2);
      seed.store.db
        .prepare('UPDATE tasks SET lease_expires_at = ? WHERE id = ?')
        .run(new Date(Date.now() - 10_000).toISOString(), task.id);

      const recPoll2 = await dispB.pollOnce();
      assert.equal(recPoll2.recovered.length, 1);
      assert.equal(recPoll2.recovered[0].action, 'failed');
      assert.equal(hubB.getTask(task.id).status, 'failed');
      dispB.stop();
    } finally {
      hubA?.close();
      hubB?.close();
      seed.close();
    }
  });
});

test('state machine guards, audit transitions, version conflicts, RBAC permissions, private isolation and self-review prohibition', async () => {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, 'memory.db');
    const seed = new SharedMemoryHub({ dbPath, agent: 'admin' });
    let admin;
    let reader;
    let execHub;
    let revHub;
    let started;
    try {
      seed.createAgent({ id: 'admin', name: 'Admin', permissions: ['admin'] });
      seed.createAgent({ id: 'reader', name: 'Reader', permissions: ['read', 'search'] });
      seed.createAgent({ id: 'executor', name: 'Executor', permissions: ['read', 'search', 'create', 'update'] });
      seed.createAgent({ id: 'reviewer', name: 'Reviewer', permissions: ['read', 'search', 'create', 'update'] });

      const adminTok = seed.createToken('admin').token;
      const readerTok = seed.createToken('reader').token;
      const execTok = seed.createToken('executor').token;
      const revTok = seed.createToken('reviewer').token;

      admin = new SharedMemoryHub({ dbPath, token: adminTok });
      reader = new SharedMemoryHub({ dbPath, token: readerTok });
      execHub = new SharedMemoryHub({ dbPath, token: execTok });
      revHub = new SharedMemoryHub({ dbPath, token: revTok });

      // Read-only agent cannot enqueue tasks
      assert.throws(
        () => reader.enqueueTask({ title: 'Unauthorized task' }),
        (err) => err.code === 'FORBIDDEN',
      );

      // Client-supplied agent/ownerAgentId spoofing is ignored; identity comes strictly from token
      const { task } = execHub.enqueueTask({
        title: 'Strict state machine test',
        agent: 'admin',
        ownerAgentId: 'admin',
        visibility: 'global',
      });
      assert.equal(task.ownerAgentId, 'executor');

      // Read-only agent cannot claim or cancel
      assert.throws(() => reader.claimTask(task.id), (e) => e.code === 'FORBIDDEN');
      assert.throws(() => reader.cancelTask(task.id, { expectedVersion: task.version }), (e) => e.code === 'FORBIDDEN');

      // Invalid transition queued -> succeeded directly is rejected
      assert.throws(
        () => execHub.transitionTask(task.id, 'succeeded', { expectedVersion: task.version }),
        (e) => e.code === 'INVALID_STATE_TRANSITION',
      );

      // Claim -> running -> reviewing
      const c = execHub.claimTask(task.id);
      const r = execHub.transitionTask(task.id, 'running', {
        expectedVersion: c.task.version,
        incrementAttempt: true,
        lastError: 'leak test amem_secret1234567890 sk-abcdefgh1234567890',
      });
      // Secrets are redacted automatically
      assert.ok(!r.lastError.includes('amem_secret1234567890'));
      assert.ok(!r.lastError.includes('sk-abcdefgh1234567890'));

      // Stale expectedVersion returns VERSION_CONFLICT
      assert.throws(
        () => execHub.transitionTask(task.id, 'reviewing', { expectedVersion: c.task.version }),
        (e) => e.code === 'VERSION_CONFLICT' && e.currentVersion === r.version,
      );

      const rev = execHub.transitionTask(task.id, 'reviewing', { expectedVersion: r.version });

      // Executor CANNOT review their own task!
      assert.throws(
        () => execHub.submitTaskReview(task.id, { verdict: 'approved', summary: 'Looks great to me!' }, rev.version),
        (e) => e.code === 'SELF_REVIEW_FORBIDDEN',
      );

      // Independent reviewer rejects with blocking issue -> task transitions to failed
      const rejected = revHub.submitTaskReview(
        task.id,
        { verdict: 'changes_requested', summary: 'Missing error check', blockingIssues: ['Check null input'] },
        rev.version,
      );
      assert.equal(rejected.status, 'failed');
      assert.equal(rejected.reviewResult.reviewerAgentId, 'reviewer');

      // Retry moves failed -> queued, then claim -> running -> reviewing -> approved -> succeeded (terminal)
      const retried = execHub.retryTask(task.id, { expectedVersion: rejected.version, reason: 'Fixing null check' });
      assert.equal(retried.status, 'queued');
      const c2 = execHub.claimTask(task.id);
      const r2 = execHub.transitionTask(task.id, 'running', { expectedVersion: c2.task.version, incrementAttempt: true });
      const rv2 = execHub.transitionTask(task.id, 'reviewing', { expectedVersion: r2.version });
      const approved = revHub.submitTaskReview(
        task.id,
        { verdict: 'approved', summary: 'Fixed cleanly', blockingIssues: [] },
        rv2.version,
      );
      assert.equal(approved.status, 'succeeded');

      // Terminal state cannot transition further
      assert.throws(
        () => execHub.transitionTask(task.id, 'queued', { expectedVersion: approved.version }),
        (e) => e.code === 'INVALID_STATE_TRANSITION',
      );

      // Immutable transition history recorded every hop
      const hist = execHub.getTaskHistory(task.id);
      assert.ok(hist.transitions.length >= 8);
      assert.equal(hist.transitions[0].toStatus, 'queued');
      assert.equal(hist.transitions[hist.transitions.length - 1].toStatus, 'succeeded');

      // Private task & its history are hidden even from admin
      const { task: priv } = execHub.enqueueTask({ title: 'Private task', visibility: 'private' });
      assert.throws(() => admin.getTaskHistory(priv.id), (e) => e.code === 'FORBIDDEN');
      assert.throws(() => revHub.claimTask(priv.id), (e) => e.code === 'FORBIDDEN');

      // HTTP API returns 403 SELF_REVIEW_FORBIDDEN and 409 INVALID_STATE_TRANSITION
      started = await startHubHttpServer({ dbPath, port: 0, rateLimitMax: 500 });
      const base = started.url;
      const hdr = (tok) => ({ Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' });
      const badTrans = await fetch(`${base}/api/tasks/${task.id}/transition`, {
        method: 'POST',
        headers: hdr(execTok),
        body: JSON.stringify({ toStatus: 'queued', expectedVersion: approved.version }),
      });
      assert.equal(badTrans.status, 409);
      assert.equal((await badTrans.json()).error.code, 'INVALID_STATE_TRANSITION');

      const dispRes = await fetch(`${base}/api/dispatcher?dispatcherId=default`, { headers: hdr(readerTok) });
      assert.equal(dispRes.status, 200);
      assert.equal((await dispRes.json()).dispatcher.dispatcherId, 'default');
    } finally {
      if (started) await new Promise((resolve) => started.server.close(resolve));
      admin?.close();
      reader?.close();
      execHub?.close();
      revHub?.close();
      seed.close();
    }
  });
});

test('crash recovery preserves review on claimed expiry, resetAttempts clears all context, legacy executionResult is preserved, and HTTP /retry whitelists fields', async () => {
  await withTempDir(async (dir) => {
    const dbPath = path.join(dir, 'memory.db');
    const seed = new SharedMemoryHub({ dbPath, agent: 'admin' });
    let execHub;
    let revHub;
    let started;
    try {
      seed.createAgent({ id: 'executor', name: 'Executor', permissions: ['read', 'search', 'create', 'update'] });
      seed.createAgent({ id: 'reviewer', name: 'Reviewer', permissions: ['read', 'search', 'create', 'update'] });
      const execTok = seed.createToken('executor').token;
      const revTok = seed.createToken('reviewer').token;
      execHub = new SharedMemoryHub({ dbPath, token: execTok });
      revHub = new SharedMemoryHub({ dbPath, token: revTok });

      // 1) claimed lease expiry after attempt 1 review block MUST preserve attempt 1 reviewResult
      const { task: t1 } = execHub.enqueueTask({ title: 'Claimed expiry preserves review', maxAttempts: 3 });
      const c1 = execHub.claimTask(t1.id, { leaseSeconds: 60 });
      const r1 = execHub.transitionTask(t1.id, 'running', { expectedVersion: c1.task.version, incrementAttempt: true });
      const rv1 = execHub.transitionTask(t1.id, 'reviewing', {
        expectedVersion: r1.version,
        patch: { resultSummary: 'Round 1 work', executionResult: { attempt: 1, ok: true, summary: 'Round 1 work' } },
      });
      const blocked = revHub.submitTaskReview(
        t1.id,
        { verdict: 'changes_requested', summary: 'Need null guard', blockingIssues: ['Guard null input'] },
        rv1.version,
      );
      assert.equal(blocked.reviewResult.attempt, 1);

      const requeued = execHub.retryTask(t1.id, { expectedVersion: blocked.version, reason: 'Will fix' });
      const claimedBeforeCrash = execHub.claimTask(t1.id, { leaseSeconds: 60, expectedVersion: requeued.version });
      assert.equal(claimedBeforeCrash.task.status, 'claimed');
      assert.equal(claimedBeforeCrash.task.attemptCount, 1);

      // Expire lease while still in `claimed` (attempt 2 has NOT started)
      seed.store.db
        .prepare('UPDATE tasks SET lease_expires_at = ? WHERE id = ?')
        .run(new Date(Date.now() - 10_000).toISOString(), t1.id);

      const disp = new TaskDispatcher({ hub: execHub, dispatcherId: 'claimed-recovery-check' });
      const recovered = disp.recoverStaleTasks();
      assert.equal(recovered.length, 1);
      assert.equal(recovered[0].action, 'requeued');

      const afterClaimRecovery = execHub.getTask(t1.id);
      assert.equal(afterClaimRecovery.status, 'queued');
      assert.equal(afterClaimRecovery.attemptCount, 1);
      assert.equal(afterClaimRecovery.reviewResult.attempt, 1);
      assert.equal(afterClaimRecovery.reviewResult.verdict, 'changes_requested');
      assert.deepEqual(afterClaimRecovery.reviewResult.blockingIssues, ['Guard null input']);
      assert.doesNotMatch(String(afterClaimRecovery.lastError ?? ''), /Crash recovery/i);

      // 2) claimed lease expiry before attempt 1 ever ran (attemptCount === 0) leaves lastError null
      const { task: tFresh } = execHub.enqueueTask({ title: 'Fresh claimed expiry', maxAttempts: 2 });
      execHub.claimTask(tFresh.id, { leaseSeconds: 60 });
      seed.store.db
        .prepare('UPDATE tasks SET lease_expires_at = ? WHERE id = ?')
        .run(new Date(Date.now() - 10_000).toISOString(), tFresh.id);
      const recoveredFresh = disp.recoverStaleTasks();
      assert.equal(recoveredFresh.length, 1);
      const afterFreshRecovery = execHub.getTask(tFresh.id);
      assert.equal(afterFreshRecovery.status, 'queued');
      assert.equal(afterFreshRecovery.attemptCount, 0);
      assert.equal(afterFreshRecovery.lastError, null);
      disp.stop();

      // 3) resetAttempts=true clears attemptCount, lastError, reviewResult, executionResult and resultSummary
      const reset = execHub.retryTask(t1.id, {
        expectedVersion: afterClaimRecovery.version,
        resetAttempts: true,
        reason: 'Full reset',
      });
      assert.equal(reset.status, 'queued');
      assert.equal(reset.attemptCount, 0);
      assert.equal(reset.lastError, null);
      assert.equal(reset.reviewResult, null);
      assert.equal(reset.executionResult, null);
      assert.equal(reset.resultSummary, null);

      // 4) Legacy executionResult (no .attempt field) retains original fields when retryTask binds lastError
      const { task: tLegacy } = execHub.enqueueTask({ title: 'Legacy exec result', maxAttempts: 3 });
      const cl = execHub.claimTask(tLegacy.id, { leaseSeconds: 60 });
      const rl = execHub.transitionTask(tLegacy.id, 'running', { expectedVersion: cl.task.version, incrementAttempt: true });
      const fl = execHub.transitionTask(tLegacy.id, 'failed', {
        expectedVersion: rl.version,
        lastError: 'Legacy CLI timed out',
        patch: {
          executionResult: { summary: 'Legacy partial run', filesChanged: ['old.js'], exitCode: -1 },
        },
      });
      const retriedLegacy = execHub.retryTask(tLegacy.id, { expectedVersion: fl.version, reason: 'Retry legacy' });
      assert.equal(retriedLegacy.lastError, 'Legacy CLI timed out');
      assert.equal(retriedLegacy.executionResult.attempt, 1);
      assert.equal(retriedLegacy.executionResult.ok, false);
      assert.equal(retriedLegacy.executionResult.error, 'Legacy CLI timed out');
      assert.equal(retriedLegacy.executionResult.summary, 'Legacy partial run');
      assert.deepEqual(retriedLegacy.executionResult.filesChanged, ['old.js']);
      assert.equal(retriedLegacy.executionResult.exitCode, -1);

      // 5) HTTP POST /api/tasks/:id/retry strictly whitelists fields (ignores spoofed executionResult & lastError)
      started = await startHubHttpServer({ dbPath, port: 0, rateLimitMax: 500 });
      const { task: tHttp } = execHub.enqueueTask({ title: 'HTTP retry whitelist', maxAttempts: 3 });
      const ch = execHub.claimTask(tHttp.id, { leaseSeconds: 60 });
      const rh = execHub.transitionTask(tHttp.id, 'running', { expectedVersion: ch.task.version, incrementAttempt: true });
      const fh = execHub.transitionTask(tHttp.id, 'failed', {
        expectedVersion: rh.version,
        lastError: 'Real failure',
        patch: { executionResult: { attempt: 1, ok: false, error: 'Real failure' } },
      });
      const httpRes = await fetch(`${started.url}/api/tasks/${tHttp.id}/retry`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${execTok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          expectedVersion: fh.version,
          reason: 'Safe HTTP retry',
          executionResult: { hacked: true },
          lastError: 'Spoofed error via HTTP',
        }),
      });
      assert.equal(httpRes.status, 200);
      const httpBody = await httpRes.json();
      assert.equal(httpBody.task.status, 'queued');
      assert.equal(httpBody.task.lastError, 'Real failure');
      assert.equal(httpBody.task.executionResult.hacked, undefined);
      assert.equal(httpBody.task.executionResult.error, 'Real failure');
    } finally {
      if (started) await new Promise((resolve) => started.server.close(resolve));
      execHub?.close();
      revHub?.close();
      seed.close();
    }
  });
});
