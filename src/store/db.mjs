import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const BUSY_TIMEOUT_MS = 5000;

const SCHEMA = `
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS scheduler_cursors (
  job_id TEXT PRIMARY KEY,
  through_epoch_ms INTEGER NOT NULL DEFAULT 0,
  claimed_epoch_ms INTEGER DEFAULT NULL,
  last_run_id TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  job_title TEXT,
  trigger TEXT,
  scheduled_for_ms INTEGER,
  started_at_ms INTEGER,
  finished_at_ms INTEGER,
  duration_ms INTEGER,
  pid INTEGER,
  status TEXT,
  exit_code INTEGER,
  signal TEXT,
  attempts INTEGER DEFAULT 1,
  zero_side_effect INTEGER DEFAULT 0,
  summary TEXT,
  resume_hint TEXT,
  warnings_json TEXT,
  metrics_json TEXT,
  error_message TEXT,
  log_path TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_job_started ON runs(job_id, started_at_ms DESC);
CREATE INDEX IF NOT EXISTS idx_runs_status_finished ON runs(status, finished_at_ms DESC);
CREATE TABLE IF NOT EXISTS service_states (
  service_id TEXT PRIMARY KEY,
  state TEXT NOT NULL,
  pid INTEGER,
  started_at_ms INTEGER,
  restart_count INTEGER DEFAULT 0,
  consecutive_failures INTEGER DEFAULT 0,
  last_exit_code INTEGER,
  last_health_status TEXT,
  last_health_checked_at_ms INTEGER,
  updated_at_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS kv_state (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at_ms INTEGER NOT NULL
);
`;

function execWhenUnlocked(db, sql) {
  const started = Date.now();
  for (;;) {
    try {
      return db.exec(sql);
    } catch (err) {
      const locked = /database is locked/i.test(String(err.message));
      if (!locked || Date.now() - started >= BUSY_TIMEOUT_MS) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

export function ensureTextColumns(db, table, columns) {
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.exec('BEGIN IMMEDIATE');
  try {
    const names = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(column => column.name));
    for (const column of columns) {
      if (names.has(column)) continue;
      try {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
      } catch (err) {
        if (!/duplicate column name/i.test(String(err.message))) throw err;
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* the transaction is already closed */ }
    throw err;
  }
}

export function openDatabase(dbPath) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath, { timeout: BUSY_TIMEOUT_MS });
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  execWhenUnlocked(db, SCHEMA);
  ensureTextColumns(db, 'runs', ['job_title']);
  return db;
}

export function claimCursor(db, jobId, throughMs, nowMs = Date.now()) {
  const row = db.prepare('SELECT through_epoch_ms, claimed_epoch_ms FROM scheduler_cursors WHERE job_id = ?').get(jobId);
  if (row?.claimed_epoch_ms != null) return { ok: false, reason: 'already-claimed' };
  const prevThrough = row?.through_epoch_ms ?? 0;
  if (throughMs <= prevThrough) return { ok: false, reason: 'already-processed' };
  db.prepare(`
    INSERT INTO scheduler_cursors (job_id, through_epoch_ms, claimed_epoch_ms, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(job_id) DO UPDATE SET
      through_epoch_ms = excluded.through_epoch_ms,
      claimed_epoch_ms = excluded.claimed_epoch_ms,
      updated_at = excluded.updated_at
  `).run(jobId, throughMs, throughMs, nowMs);
  return { ok: true, previousThrough: prevThrough };
}

export function releaseCursorClaim(db, jobId, throughMs, runId, nowMs = Date.now()) {
  db.prepare(`
    UPDATE scheduler_cursors
    SET claimed_epoch_ms = NULL,
        through_epoch_ms = CASE WHEN through_epoch_ms < ? THEN ? ELSE through_epoch_ms END,
        last_run_id = ?,
        updated_at = ?
    WHERE job_id = ?
  `).run(throughMs ?? 0, throughMs ?? 0, runId, nowMs, jobId);
}

export function ensureSchedulerCursor(db, jobId, nowMs = Date.now()) {
  const row = getCursor(db, jobId);
  if (row) return row.through_epoch_ms ?? 0;
  const minute = Math.floor(nowMs / 60_000) * 60_000;
  db.prepare(`
    INSERT INTO scheduler_cursors (job_id, through_epoch_ms, claimed_epoch_ms, updated_at)
    VALUES (?, ?, NULL, ?)
  `).run(jobId, minute, nowMs);
  return minute;
}

export function recoverInterruptedRuns(db, nowMs = Date.now()) {
  db.prepare(`
    UPDATE runs
    SET status = 'error',
        finished_at_ms = @nowMs,
        duration_ms = @nowMs - started_at_ms,
        error_message = 'interrupted: jobd restarted before the run finished'
    WHERE status = 'running'
  `).run({ nowMs });
  db.prepare('UPDATE scheduler_cursors SET claimed_epoch_ms = NULL, updated_at = ? WHERE claimed_epoch_ms IS NOT NULL').run(nowMs);
}

export function getCursor(db, jobId) {
  return db.prepare('SELECT * FROM scheduler_cursors WHERE job_id = ?').get(jobId);
}

export function insertRun(db, run) {
  db.prepare(`
    INSERT INTO runs (
      run_id, job_id, job_title, trigger, scheduled_for_ms, started_at_ms, finished_at_ms, duration_ms,
      pid, status, exit_code, signal, attempts, zero_side_effect, summary, resume_hint,
      warnings_json, metrics_json, error_message, log_path
    ) VALUES (
      @run_id, @job_id, @job_title, @trigger, @scheduled_for_ms, @started_at_ms, @finished_at_ms, @duration_ms,
      @pid, @status, @exit_code, @signal, @attempts, @zero_side_effect, @summary, @resume_hint,
      @warnings_json, @metrics_json, @error_message, @log_path
    )
  `).run({
    ...run,
    job_title: run.job_title ?? null,
    zero_side_effect: run.zero_side_effect ? 1 : 0,
    warnings_json: run.warnings_json ? JSON.stringify(run.warnings_json) : null,
    metrics_json: run.metrics_json ? JSON.stringify(run.metrics_json) : null,
  });
}

export function updateRun(db, runId, patch) {
  const fields = Object.keys(patch).map((k) => `${k} = @${k}`).join(', ');
  db.prepare(`UPDATE runs SET ${fields} WHERE run_id = ?`).run({ ...patch }, runId);
}

export function listRuns(db, { jobId, runId, limit = 50 } = {}) {
  if (runId) return db.prepare('SELECT * FROM runs WHERE run_id = ? AND job_id = ?').all(runId, jobId);
  if (jobId) {
    return db.prepare('SELECT * FROM runs WHERE job_id = ? ORDER BY started_at_ms DESC LIMIT ?').all(jobId, limit);
  }
  return db.prepare('SELECT * FROM runs ORDER BY started_at_ms DESC LIMIT ?').all(limit);
}

export function upsertServiceState(db, serviceId, state, nowMs = Date.now()) {
  db.prepare(`
    INSERT INTO service_states (
      service_id, state, pid, started_at_ms, restart_count, consecutive_failures,
      last_exit_code, last_health_status, last_health_checked_at_ms, updated_at_ms
    ) VALUES (
      @service_id, @state, @pid, @started_at_ms, @restart_count, @consecutive_failures,
      @last_exit_code, @last_health_status, @last_health_checked_at_ms, @updated_at_ms
    )
    ON CONFLICT(service_id) DO UPDATE SET
      state = excluded.state,
      pid = excluded.pid,
      started_at_ms = excluded.started_at_ms,
      restart_count = excluded.restart_count,
      consecutive_failures = excluded.consecutive_failures,
      last_exit_code = excluded.last_exit_code,
      last_health_status = excluded.last_health_status,
      last_health_checked_at_ms = excluded.last_health_checked_at_ms,
      updated_at_ms = excluded.updated_at_ms
  `).run({ service_id: serviceId, ...state, updated_at_ms: nowMs });
}

export function getServiceState(db, serviceId) {
  return db.prepare('SELECT * FROM service_states WHERE service_id = ?').get(serviceId);
}

export function getKv(db, key) {
  const row = db.prepare('SELECT value_json FROM kv_state WHERE key = ?').get(key);
  return row ? JSON.parse(row.value_json) : null;
}

export function setKv(db, key, value, nowMs = Date.now()) {
  if (value == null) {
    db.prepare('DELETE FROM kv_state WHERE key = ?').run(key);
    return;
  }
  db.prepare(`
    INSERT INTO kv_state (key, value_json, updated_at_ms) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms
  `).run(key, JSON.stringify(value), nowMs);
}