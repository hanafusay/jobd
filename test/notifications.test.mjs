import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as store from '../src/store/db.mjs';
import { addNotification, listNotifications, markNotificationRead } from '../src/store/notifications.mjs';
import { createNotifier } from '../src/notify/dispatcher.mjs';
import { createRoutes } from '../src/api/routes.mjs';

test('notifications persist, deduplicate, sort and retain first read time through API', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-notifications-'));
  const path = join(dir, 'state.db');
  let db = store.openDatabase(path);
  try {
    const first = addNotification(db, { source: 'job', title: 'Failure', message: 'detail', createdAtMs: 10, dedupeKey: 'run:1' });
    assert.equal(addNotification(db, { source: 'job', title: 'Duplicate', message: '', dedupeKey: 'run:1' }).id, first.id);
    addNotification(db, { source: 'monitor', title: 'Monitor', message: 'detail', createdAtMs: 20 });
    markNotificationRead(db, first.id, 30);
    db.close();
    db = store.openDatabase(path);
    const handle = createRoutes({ listNotifications: () => listNotifications(db), markNotificationRead: (id) => markNotificationRead(db, id, 40) });
    const listed = await handle('GET', '/api/notifications');
    assert.equal(listed.body.length, 2);
    assert.equal(listed.body[0].source, 'monitor');
    assert.equal(listed.body[0].read_at_ms, null);
    assert.equal((await handle('POST', `/api/notifications/${first.id}/read`)).body.read_at_ms, 30);
    assert.equal((await handle('POST', '/api/notifications/missing/read')).status, 404);
    assert.equal((await handle('POST', '/api/notifications/%2E%2E/read')).status, 400);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('job and service failures save locally; failed persistence does not advance watermark', () => {
  const db = store.openDatabase(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'jobd-notifier-'));
  try {
    const notifier = createNotifier({ db, stateDir: dir, store: { ...store, addNotification }, config: () => { throw new Error('external settings must not be read'); } });
    const event = { job: { id: 'example-job' }, runId: 'run-1', result: { error_message: 'failure detail' } };
    assert.equal(notifier.notifyFailure(event).saved, true);
    notifier.notifyFailure(event);
    notifier.notifyFailure({ service: { id: 'example-service' }, unhealthy: true });
    const rows = listNotifications(db);
    assert.equal(rows.length, 2);
    assert.ok(rows.some(row => row.message === 'failure detail' && row.job_id === 'example-job' && row.run_id === 'run-1'));
    assert.ok(rows.some(row => row.source === 'service' && row.service_id === 'example-service' && row.message.includes('ヘルスチェック')));
    const watermark = store.getKv(db, 'alert_watermark');
    db.exec("CREATE TRIGGER reject_notification BEFORE INSERT ON notifications BEGIN SELECT RAISE(FAIL, 'blocked'); END");
    assert.equal(notifier.notifyFailure({ ...event, runId: 'run-2' }).saved, false);
    assert.deepEqual(store.getKv(db, 'alert_watermark'), watermark);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});


test('legacy notifications gain nullable job and run IDs without losing read state', () => {
  const db = store.openDatabase(':memory:');
  try {
    db.exec(`CREATE TABLE notifications (id TEXT PRIMARY KEY, source TEXT NOT NULL, title TEXT NOT NULL, message TEXT NOT NULL, created_at_ms INTEGER NOT NULL, read_at_ms INTEGER, dedupe_key TEXT UNIQUE);
      INSERT INTO notifications VALUES ('old', 'job', 'Failure', 'detail', 10, 20, 'old-run')`);
    const old = listNotifications(db)[0];
    assert.equal(old.job_id, null);
    assert.equal(old.run_id, null);
    assert.equal(old.service_id, null);
    assert.equal(old.log_path, null);
    assert.equal(old.read_at_ms, 20);
    assert.equal(listNotifications(db).length, 1);
  } finally { db.close(); }
});
