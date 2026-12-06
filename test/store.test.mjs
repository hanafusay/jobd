import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openDatabase, claimCursor, insertRun, listRuns, recoverInterruptedRuns } from '../src/store/db.mjs';
import { tryAcquireLock, releaseLock, ccSlackBridgeLeasePath } from '../src/store/resource-lock.mjs';
import { appendLog, tailLog, rotateBySize } from '../src/store/log-store.mjs';

test('sqlite runs and cursor claim', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-db-'));
  const db = openDatabase(join(dir, 'state.db'));
  t.after(() => { db.close(); });
  const claim = claimCursor(db, 'job-a', 1000);
  assert.equal(claim.ok, true);
  insertRun(db, {
    run_id: 'r1', job_id: 'job-a', trigger: 'manual', scheduled_for_ms: 1000,
    started_at_ms: 1000, finished_at_ms: 1100, duration_ms: 100, pid: 1,
    status: 'ok', exit_code: 0, signal: null, attempts: 1, zero_side_effect: 0,
    summary: null, resume_hint: null, warnings_json: null, metrics_json: null,
    error_message: null, log_path: '/tmp/x.log',
  });
  assert.equal(listRuns(db, { jobId: 'job-a' }).length, 1);
});

test('startup recovery frees a claim and run left by a jobd process that died mid-run', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-db-'));
  const db = openDatabase(join(dir, 'state.db'));
  t.after(() => { db.close(); });
  const slot = 1_000_000;
  claimCursor(db, 'job-a', slot, slot);
  insertRun(db, {
    run_id: 'orphan', job_id: 'job-a', trigger: 'scheduled', scheduled_for_ms: slot,
    started_at_ms: slot, finished_at_ms: null, duration_ms: null, pid: null,
    status: 'running', exit_code: null, signal: null, attempts: 1, zero_side_effect: 0,
    summary: null, resume_hint: null, warnings_json: null, metrics_json: null,
    error_message: null, log_path: '/tmp/x.log',
  });

  const restartedAt = slot + 2 * 60_000;
  recoverInterruptedRuns(db, restartedAt);

  assert.equal(claimCursor(db, 'job-a', slot + 5 * 60_000, restartedAt).ok, true);
  const [run] = listRuns(db, { jobId: 'job-a' });
  assert.equal(run.status, 'error');
  assert.equal(run.finished_at_ms, restartedAt);
  assert.match(run.error_message, /jobd restarted/);
});

test('resource lock acquire and release', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-lock-'));
  const path = join(dir, 'a.lease');
  const a = tryAcquireLock(path, 'run-1');
  assert.equal(a.acquired, true);
  const b = tryAcquireLock(path, 'run-2');
  assert.equal(b.acquired, false);
  releaseLock(path, a.token);
  const c = tryAcquireLock(path, 'run-2');
  assert.equal(c.acquired, true);
});

test('cc-slack-bridge lease path compatibility', () => {
  const p = ccSlackBridgeLeasePath('/tmp/bridge-data', 'default');
  assert.match(p, /workspace-leases\/default\.lease$/);
});

test('log tail and rotate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-log-'));
  const path = join(dir, 'job.log');
  appendLog(path, 'line1');
  appendLog(path, 'line2');
  assert.match(tailLog(path), /line2/);
  rotateBySize(path, 1, 1);
});