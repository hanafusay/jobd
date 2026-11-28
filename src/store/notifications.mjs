import { randomUUID } from 'node:crypto';
import { BUSY_TIMEOUT_MS, ensureTextColumns } from './db.mjs';

export function ensureNotificationsTable(db) {
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.exec(`CREATE TABLE IF NOT EXISTS notifications (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    read_at_ms INTEGER,
    dedupe_key TEXT UNIQUE,
    job_id TEXT,
    target_title TEXT,
    run_id TEXT,
    service_id TEXT,
    log_path TEXT
  )`);
  ensureTextColumns(db, 'notifications', ['job_id', 'target_title', 'run_id', 'service_id', 'log_path']);
}

export function addNotification(db, { title, message, source, createdAtMs = Date.now(), dedupeKey = null, jobId = null, targetTitle = null, runId = null, serviceId = null, logPath = null }) {
  ensureNotificationsTable(db);
  const id = randomUUID();
  db.prepare(`INSERT INTO notifications (id, source, title, message, created_at_ms, dedupe_key, job_id, target_title, run_id, service_id, log_path)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(dedupe_key) DO NOTHING`)
    .run(id, source, title, message, createdAtMs, dedupeKey, jobId, targetTitle, runId, serviceId, logPath);
  return dedupeKey
    ? db.prepare('SELECT * FROM notifications WHERE dedupe_key = ?').get(dedupeKey)
    : db.prepare('SELECT * FROM notifications WHERE id = ?').get(id);
}

export function getNotification(db, id) {
  ensureNotificationsTable(db);
  return db.prepare('SELECT * FROM notifications WHERE id = ?').get(id) ?? null;
}

export function rebindServiceLog(db, serviceId, previousPath, archivedPath) {
  ensureNotificationsTable(db);
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`UPDATE notifications
      SET log_path = ?
      WHERE service_id = ? AND (log_path IS NULL OR log_path = '' OR log_path = ?)`).run(archivedPath, serviceId, previousPath);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* the transaction is already closed */ }
    throw err;
  }
}

export function listNotifications(db) {
  ensureNotificationsTable(db);
  return db.prepare('SELECT * FROM notifications ORDER BY created_at_ms DESC, id DESC').all();
}

export function markNotificationRead(db, id, nowMs = Date.now()) {
  ensureNotificationsTable(db);
  db.prepare('UPDATE notifications SET read_at_ms = COALESCE(read_at_ms, ?) WHERE id = ?').run(nowMs, id);
  return db.prepare('SELECT * FROM notifications WHERE id = ?').get(id) ?? null;
}
