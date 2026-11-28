import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import * as dbApi from '../src/store/db.mjs';
import * as logStore from '../src/store/log-store.mjs';
import * as resourceLock from '../src/store/resource-lock.mjs';
import { addNotification, listNotifications, markNotificationRead } from '../src/store/notifications.mjs';
import { createNotifier } from '../src/notify/dispatcher.mjs';
import { createScheduler } from '../src/runtime/scheduler.mjs';
import { createConfigStore } from '../src/store/config-store.mjs';
import { createRoutes } from '../src/api/routes.mjs';
import { backfillTargetTitles } from '../src/store/title-backfill.mjs';

const store = { ...dbApi, ...logStore, ...resourceLock, addNotification };

function writeJobConfig(configDir, jobsYaml) {
  mkdirSync(join(configDir, 'jobs.d'), { recursive: true });
  writeFileSync(join(configDir, 'config.yaml'), 'ui:\n  port: 0\n');
  writeFileSync(join(configDir, 'profiles.yaml'), 'profiles: {}\n');
  writeFileSync(join(configDir, 'jobs.d', 'titled.yaml'), jobsYaml ?? `- kind: scheduled
  id: title-target-job
  title: 週次レポート整理
  group: qa
  description: 失敗時の通知を確認する
  enabled: true
  schedule: { type: interval, everySeconds: 3600 }
  timeoutSeconds: 5
  exec:
    command: ["node", "-e", "console.error('title repro failure'); process.exit(1)"]
`);
}

async function runFailingJob(t, jobsYaml) {
  const configDir = mkdtempSync(join(tmpdir(), 'jobd-title-cfg-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'jobd-title-state-'));
  t.after(() => { rmSync(configDir, { recursive: true, force: true }); rmSync(stateDir, { recursive: true, force: true }); });
  writeJobConfig(configDir, jobsYaml);
  const cfg = createConfigStore(configDir);
  const db = dbApi.openDatabase(join(stateDir, 'state.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  const notifier = createNotifier({ db, stateDir, store });
  const scheduler = createScheduler({
    db,
    stateDir,
    getProfiles: () => cfg.getProfiles(),
    getJobs: () => cfg.getJobs(),
    notifyFailure: notifier.notifyFailure,
    store,
  });
  const handle = createRoutes({
    listNotifications: () => listNotifications(db),
    markNotificationRead: () => null,
    getJobs: () => cfg.getJobs(),
    getServices: () => [],
    getObserved: () => [],
    getProfiles: () => cfg.getProfiles(),
    scheduler,
    supervisor: {},
    reloadConfig: () => cfg.reload(),
    pauseJob: () => null,
    resumeJob: () => null,
    validateAll: () => cfg.validateAll(),
    getHealth: () => ({}),
    tailJobLog: async (jobId, runs) => {
      const list = runs?.length ? runs : scheduler.listRuns({ jobId, limit: 1 });
      return list[0]?.log_path ? logStore.tailLog(list[0].log_path, 200) : '';
    },
  });

  const result = await scheduler.executeJob(cfg.getJobs()[0], 'manual', Date.now());
  assert.equal(result.result.status, 'error');
  return { cfg, handle, scheduler };
}

test('run and notification APIs show the job title and retain it after job deletion', async (t) => {
  const { cfg, handle, scheduler } = await runFailingJob(t);
  const run = (await handle('GET', '/api/runs', { query: { limit: '1' } })).body[0];
  assert.equal(run.job_display_title, '週次レポート整理');
  const notification = (await handle('GET', '/api/notifications')).body[0];
  assert.match(notification.title, /週次レポート整理/);
  assert.equal(notification.target_display_title, '週次レポート整理');

  cfg.deleteJob('title-target-job');
  const deletedRun = (await handle('GET', '/api/runs', { query: { limit: '1' } })).body[0];
  assert.equal(deletedRun.job_display_title, '週次レポート整理');
  const deletedNotification = (await handle('GET', '/api/notifications')).body[0];
  assert.equal(deletedNotification.target_display_title, '週次レポート整理');
  const log = await handle('GET', `/api/logs/${encodeURIComponent('title-target-job')}`, { query: { runId: deletedRun.run_id } });
  assert.equal(log.status, 200);
  assert.match(log.body.log, /title repro failure/);
  assert.equal(scheduler.listRuns({ jobId: 'title-target-job' }).length, 1);
});

test('legacy runs and notifications gain nullable title fields without losing rows', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-title-migrate-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); });
  const path = join(dir, 'state.db');
  const legacy = new DatabaseSync(path);
  legacy.exec(`CREATE TABLE runs (
    run_id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL,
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
  INSERT INTO runs (run_id, job_id, status) VALUES ('legacy-run', 'legacy-job', 'error');
  CREATE TABLE notifications (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    read_at_ms INTEGER,
    dedupe_key TEXT UNIQUE,
    job_id TEXT,
    run_id TEXT,
    service_id TEXT
  );
  INSERT INTO notifications VALUES ('legacy-notification', 'job', 'Failure', 'detail', 10, 20, 'legacy-run', 'legacy-job', 'legacy-run', NULL)`);
  legacy.close();

  const db = dbApi.openDatabase(path);
  t.after(() => { if (db.isOpen) db.close(); });
  const runColumns = new Set(db.prepare('PRAGMA table_info(runs)').all().map(column => column.name));
  assert.equal(runColumns.has('job_title'), true);
  assert.equal(dbApi.listRuns(db, { jobId: 'legacy-job' })[0].job_title, null);
  backfillTargetTitles(db, { jobs: [{ id: 'legacy-job', title: '移行前のジョブ表示名' }] });
  assert.equal(dbApi.listRuns(db, { jobId: 'legacy-job' })[0].job_title, '移行前のジョブ表示名');
  const notification = listNotifications(db)[0];
  assert.equal(notification.target_title, '移行前のジョブ表示名');
  assert.equal(notification.read_at_ms, 20);
});

test('backfill keeps legacy run and notification titles available after deletion', async (t) => {
  const configDir = mkdtempSync(join(tmpdir(), 'jobd-title-backfill-cfg-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'jobd-title-backfill-state-'));
  t.after(() => { rmSync(configDir, { recursive: true, force: true }); rmSync(stateDir, { recursive: true, force: true }); });
  writeJobConfig(configDir);
  const cfg = createConfigStore(configDir);
  const db = dbApi.openDatabase(join(stateDir, 'state.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  dbApi.insertRun(db, {
    run_id: 'legacy-titleless-run', job_id: 'title-target-job', trigger: 'manual',
    scheduled_for_ms: 1000, started_at_ms: 1000, finished_at_ms: 1100, duration_ms: 100,
    pid: null, status: 'error', exit_code: 1, signal: null, attempts: 1, zero_side_effect: 0,
    summary: null, resume_hint: null, warnings_json: null, metrics_json: null,
    error_message: 'legacy failure', log_path: null,
  });
  addNotification(db, {
    source: 'job', title: 'ジョブ失敗: title-target-job', message: 'legacy failure',
    createdAtMs: 1100, dedupeKey: 'run:legacy-titleless-run', jobId: 'title-target-job', runId: 'legacy-titleless-run',
  });

  backfillTargetTitles(db, { jobs: cfg.getJobs(), services: [] });
  cfg.deleteJob('title-target-job');

  const handle = createRoutes({
    listNotifications: () => listNotifications(db),
    markNotificationRead: () => null,
    getJobs: () => cfg.getJobs(),
    getServices: () => [],
    getObserved: () => [],
    getProfiles: () => cfg.getProfiles(),
    scheduler: { listRuns: (opts) => dbApi.listRuns(db, opts) },
    supervisor: {},
    reloadConfig: () => cfg.reload(),
    pauseJob: () => null,
    resumeJob: () => null,
    validateAll: () => cfg.validateAll(),
    getHealth: () => ({}),
    tailJobLog: async () => '',
  });
  const run = (await handle('GET', '/api/runs', { query: { limit: '1' } })).body[0];
  assert.equal(run.job_display_title, '週次レポート整理');
  const notification = (await handle('GET', '/api/notifications')).body[0];
  assert.equal(notification.target_display_title, '週次レポート整理');
});

test('a blank title is kept in settings and shown as the description or id', async (t) => {
  const jobsYaml = `- kind: scheduled
  id: blank-title-job
  title: ""
  description: 失敗の説明
  enabled: true
  schedule: { type: interval, everySeconds: 3600 }
  timeoutSeconds: 5
  exec:
    command: ["node", "-e", "console.error('blank title'); process.exit(1)"]
`;
  const { handle } = await runFailingJob(t, jobsYaml);
  const run = (await handle('GET', '/api/runs', { query: { limit: '1' } })).body[0];
  assert.equal(run.job_title, '失敗の説明');
  assert.equal(run.job_display_title, '失敗の説明');
  const notification = (await handle('GET', '/api/notifications')).body[0];
  assert.equal(notification.target_title, '失敗の説明');
  assert.equal(notification.target_display_title, '失敗の説明');
  assert.match(notification.title, /失敗の説明/);
});

test('settings load and job save reject a non-string title', async () => {
  const configDir = mkdtempSync(join(tmpdir(), 'jobd-title-type-'));
  try {
    writeJobConfig(configDir, `- kind: scheduled
  id: object-title-job
  title:
    unexpected: true
  enabled: true
  schedule: { type: interval, everySeconds: 3600 }
  timeoutSeconds: 5
  exec:
    command: ["node", "-e", "process.exit(0)"]
`);
    assert.throws(() => createConfigStore(configDir), /title must be a string/);
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }

  const validDir = mkdtempSync(join(tmpdir(), 'jobd-title-save-'));
  try {
    writeJobConfig(validDir, '[]\n');
    const cfg = createConfigStore(validDir);
    const handle = createRoutes({
      createJob: (body) => cfg.createJob(body),
      getJobs: () => cfg.getJobs(),
      getServices: () => [],
      getProfiles: () => ({}),
      validateAll: () => cfg.validateAll(),
    });
    const blank = await handle('POST', '/api/jobs', { body: {
      id: 'blank-title-job', title: '', description: '', enabled: true, timeoutSeconds: 5,
      schedule: { type: 'interval', everySeconds: 3600 }, exec: { command: ['true'] },
    } });
    assert.equal(blank.status, 201);
    assert.equal(blank.body.title, '');
    const rejected = await handle('POST', '/api/jobs', { body: {
      id: 'object-title-job', title: { unexpected: true }, enabled: true, timeoutSeconds: 5,
      schedule: { type: 'interval', everySeconds: 3600 }, exec: { command: ['true'] },
    } });
    assert.equal(rejected.status, 400);
    assert.match(rejected.body.error, /title must be a string/);
    const rejectedDescription = await handle('POST', '/api/jobs', { body: {
      id: 'bad-description-job', description: 1, enabled: true, timeoutSeconds: 5,
      schedule: { type: 'interval', everySeconds: 3600 }, exec: { command: ['true'] },
    } });
    assert.equal(rejectedDescription.status, 400);
    assert.match(rejectedDescription.body.error, /description must be a string/);
  } finally {
    rmSync(validDir, { recursive: true, force: true });
  }
});

test('notification read returns the same stored display title as the list', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-title-read-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = dbApi.openDatabase(join(dir, 'state.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  dbApi.insertRun(db, {
    run_id: 'old-run', job_id: 'reuse-job', job_title: null, trigger: 'manual',
    scheduled_for_ms: 1000, started_at_ms: 1000, finished_at_ms: 1100, duration_ms: 100,
    pid: null, status: 'error', exit_code: 1, signal: null, attempts: 1, zero_side_effect: 0,
    summary: null, resume_hint: null, warnings_json: null, metrics_json: null,
    error_message: 'old failure', log_path: null,
  });
  const saved = addNotification(db, {
    source: 'job', title: 'ジョブ失敗: reuse-job', message: 'old failure', createdAtMs: 1100,
    dedupeKey: 'run:old-run', jobId: 'reuse-job', targetTitle: null, runId: 'old-run',
  });
  const handle = createRoutes({
    listNotifications: () => listNotifications(db),
    markNotificationRead: (id) => markNotificationRead(db, id),
    getJobs: () => [{ id: 'reuse-job', title: '再利用後の別ジョブ' }],
    getServices: () => [],
    scheduler: { listRuns: (opts) => dbApi.listRuns(db, opts) },
  });
  const listed = (await handle('GET', '/api/notifications')).body[0];
  const read = await handle('POST', `/api/notifications/${saved.id}/read`);
  assert.equal(listed.target_display_title, 'reuse-job');
  assert.equal(read.body.target_display_title, listed.target_display_title);
  assert.equal((await handle('GET', '/api/runs', { query: { limit: '1' } })).body[0].job_display_title, 'reuse-job');
});

test('title backfill runs once and API keeps the original id after reuse', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-title-once-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = dbApi.openDatabase(join(dir, 'state.db'));
  t.after(() => { if (db.isOpen) db.close(); });
  dbApi.insertRun(db, {
    run_id: 'legacy-null', job_id: 'reuse-job', job_title: null, trigger: 'manual',
    scheduled_for_ms: 1000, started_at_ms: 1000, finished_at_ms: 1100, duration_ms: 100,
    pid: null, status: 'error', exit_code: 1, signal: null, attempts: 1, zero_side_effect: 0,
    summary: null, resume_hint: null, warnings_json: null, metrics_json: null,
    error_message: 'legacy', log_path: null,
  });
  dbApi.insertRun(db, {
    run_id: 'runtime-title', job_id: 'kept-job', job_title: '実行時の名前', trigger: 'manual',
    scheduled_for_ms: 1000, started_at_ms: 1000, finished_at_ms: 1100, duration_ms: 100,
    pid: null, status: 'error', exit_code: 1, signal: null, attempts: 1, zero_side_effect: 0,
    summary: null, resume_hint: null, warnings_json: null, metrics_json: null,
    error_message: 'kept', log_path: null,
  });
  const saved = addNotification(db, {
    source: 'job', title: 'ジョブ失敗: reuse-job', message: 'legacy', createdAtMs: 1100,
    dedupeKey: 'run:legacy-null', jobId: 'reuse-job', targetTitle: null, runId: 'legacy-null',
  });
  backfillTargetTitles(db, { jobs: [] });
  backfillTargetTitles(db, { jobs: [{ id: 'reuse-job', title: '再利用後の別ジョブ' }, { id: 'kept-job', title: '別の名前' }] });
  assert.equal(dbApi.listRuns(db, { jobId: 'reuse-job' })[0].job_title, null);
  assert.equal(listNotifications(db)[0].target_title, null);
  assert.equal(dbApi.listRuns(db, { jobId: 'kept-job' })[0].job_title, '実行時の名前');

  const handle = createRoutes({
    listNotifications: () => listNotifications(db),
    markNotificationRead: (id) => markNotificationRead(db, id),
    getJobs: () => [{ id: 'reuse-job', title: '再利用後の別ジョブ' }, { id: 'kept-job', title: '別の名前' }],
    getServices: () => [],
    scheduler: { listRuns: (opts) => dbApi.listRuns(db, opts) },
  });
  const runs = (await handle('GET', '/api/runs', { query: { limit: '10' } })).body;
  assert.equal(runs.find((run) => run.job_id === 'reuse-job').job_display_title, 'reuse-job');
  assert.equal(runs.find((run) => run.job_id === 'kept-job').job_display_title, '実行時の名前');
  const listed = (await handle('GET', '/api/notifications')).body[0];
  const read = await handle('POST', `/api/notifications/${saved.id}/read`);
  assert.equal(listed.target_display_title, 'reuse-job');
  assert.equal(read.body.target_display_title, 'reuse-job');
});

const legacyRunsTableSql = `CREATE TABLE runs (
  run_id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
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
)`;

function legacyNotificationsDatabase(path) {
  const legacy = new DatabaseSync(path);
  legacy.exec(`CREATE TABLE notifications (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    read_at_ms INTEGER,
    dedupe_key TEXT UNIQUE,
    job_id TEXT,
    run_id TEXT,
    service_id TEXT
  );
  INSERT INTO notifications VALUES ('legacy-notification', 'job', 'Failure', 'detail', 10, 20, 'legacy-run', 'legacy-job', 'legacy-run', NULL)`);
  legacy.close();
}

function runMigrationWorker(dbPath, body) {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-title-worker-'));
  const file = join(dir, 'worker.mjs');
  writeFileSync(file, body);
  const worker = new Worker(file, { workerData: { path: dbPath } });
  const messages = [];
  const closed = new Promise((resolve, reject) => {
    worker.on('message', (message) => messages.push(message));
    worker.once('error', reject);
    worker.once('exit', (code) => {
      rmSync(dir, { recursive: true, force: true });
      if (code === 0) resolve(messages);
      else reject(new Error(`migration worker exited ${code}`));
    });
  });
  return { messages, closed };
}

async function waitForMessage(workerRun, predicate) {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const found = workerRun.messages.find(predicate);
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`worker message missing: ${JSON.stringify(workerRun.messages)}`);
}

test('title column migration waits for a database lock and survives parallel adds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-title-lock-'));
  try {
    const path = join(dir, 'state.db');
    legacyNotificationsDatabase(path);
    const holder = new DatabaseSync(path);
    holder.exec('BEGIN IMMEDIATE');
    const notificationsHref = new URL('../src/store/notifications.mjs', import.meta.url).href;
    const pending = runMigrationWorker(path, `import { ensureNotificationsTable } from ${JSON.stringify(notificationsHref)};
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
const db = new DatabaseSync(workerData.path);
parentPort.postMessage({ phase: 'started' });
try {
  ensureNotificationsTable(db);
  const names = db.prepare('PRAGMA table_info(notifications)').all().map((column) => column.name);
  const row = db.prepare('SELECT read_at_ms, target_title FROM notifications WHERE id = ?').get('legacy-notification');
  parentPort.postMessage({ phase: 'done', ok: names.includes('target_title') && row?.read_at_ms === 20 && row.target_title == null });
} catch (err) {
  parentPort.postMessage({ phase: 'done', ok: false, message: err.message });
} finally {
  db.close();
}
`);
    await waitForMessage(pending, (message) => message.phase === 'started');
    await new Promise((resolve) => setTimeout(resolve, 100));
    holder.exec('COMMIT');
    holder.close();
    const migrated = (await pending.closed).find((message) => message.phase === 'done');
    assert.equal(migrated.ok, true, migrated.message);

    const runsPath = join(dir, 'runs.db');
    const legacyRuns = new DatabaseSync(runsPath);
    legacyRuns.exec(`${legacyRunsTableSql};
      INSERT INTO runs (run_id, job_id, status, started_at_ms, finished_at_ms) VALUES ('legacy-run', 'legacy-job', 'error', 10, 20)`);
    legacyRuns.close();
    const runsHolder = new DatabaseSync(runsPath);
    runsHolder.exec('BEGIN IMMEDIATE');
    const dbHref = new URL('../src/store/db.mjs', import.meta.url).href;
    const runsPending = runMigrationWorker(runsPath, `import { openDatabase } from ${JSON.stringify(dbHref)};
import { parentPort, workerData } from 'node:worker_threads';
parentPort.postMessage({ phase: 'started' });
try {
  const db = openDatabase(workerData.path);
  try {
    const names = db.prepare('PRAGMA table_info(runs)').all().map((column) => column.name);
    const row = db.prepare('SELECT job_id, job_title, started_at_ms FROM runs WHERE run_id = ?').get('legacy-run');
    parentPort.postMessage({ phase: 'done', ok: names.includes('job_title') && row?.job_id === 'legacy-job' && row.job_title == null && row.started_at_ms === 10 });
  } finally {
    db.close();
  }
} catch (err) {
  parentPort.postMessage({ phase: 'done', ok: false, message: err.message });
}
`);
    await waitForMessage(runsPending, (message) => message.phase === 'started');
    await new Promise((resolve) => setTimeout(resolve, 100));
    runsHolder.exec('COMMIT');
    runsHolder.close();
    const runsMigrated = (await runsPending.closed).find((message) => message.phase === 'done');
    assert.equal(runsMigrated.ok, true, runsMigrated.message);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  let duplicateFailures = 0;
  for (let round = 0; round < 8; round += 1) {
    const raceDir = mkdtempSync(join(tmpdir(), 'jobd-title-race-'));
    const racePath = join(raceDir, 'state.db');
    legacyNotificationsDatabase(racePath);
    const notificationsHref = new URL('../src/store/notifications.mjs', import.meta.url).href;
    const workers = Array.from({ length: 6 }, () => runMigrationWorker(racePath, `import { ensureNotificationsTable } from ${JSON.stringify(notificationsHref)};
import { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
const db = new DatabaseSync(workerData.path);
try {
  ensureNotificationsTable(db);
  parentPort.postMessage({ ok: true });
} catch (err) {
  parentPort.postMessage({ ok: false, message: err.message });
} finally {
  db.close();
}
`));
    const results = (await Promise.all(workers.map((worker) => worker.closed))).map((messages) => messages.at(-1));
    duplicateFailures += results.filter((result) => result.ok !== true).length;
    rmSync(raceDir, { recursive: true, force: true });
  }
  assert.equal(duplicateFailures, 0);
});
