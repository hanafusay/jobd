import { entryDisplayTitle } from '../core/display-title.mjs';
import { BUSY_TIMEOUT_MS, getKv, setKv } from './db.mjs';
import { ensureNotificationsTable } from './notifications.mjs';

const BACKFILL_KEY = 'legacy_title_backfill_v1';

function applyTitleBackfill(db, { jobs = [], services = [] } = {}) {
  const updateRun = db.prepare('UPDATE runs SET job_title = ? WHERE job_id = ? AND job_title IS NULL');
  const updateJobNotification = db.prepare('UPDATE notifications SET target_title = ? WHERE job_id = ? AND target_title IS NULL');
  const updateServiceNotification = db.prepare('UPDATE notifications SET target_title = ? WHERE service_id = ? AND target_title IS NULL');

  for (const job of jobs) {
    const title = entryDisplayTitle(job);
    if (!title) continue;
    updateRun.run(title, job.id);
    updateJobNotification.run(title, job.id);
  }
  for (const service of services) {
    const title = entryDisplayTitle(service);
    if (!title) continue;
    updateServiceNotification.run(title, service.id);
  }
}

export function backfillTargetTitles(db, { jobs = [], services = [] } = {}) {
  ensureNotificationsTable(db);
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  db.exec('BEGIN IMMEDIATE');
  try {
    if (getKv(db, BACKFILL_KEY)) {
      db.exec('COMMIT');
      return;
    }
    applyTitleBackfill(db, { jobs, services });
    setKv(db, BACKFILL_KEY, { completedAtMs: Date.now() });
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* the transaction is already closed */ }
    throw err;
  }
}
