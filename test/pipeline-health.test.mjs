import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { openDatabase } from '../src/store/db.mjs';
import { evaluatePipelineHealth, lastExpectedRunDate } from '../src/monitor/pipeline-health.mjs';
import { collectFailures, readWatermark, advanceWatermarkIfSaved } from '../src/monitor/job-health.mjs';

const snapshot = { latestSourceDate: '2026-11-27', unsortedFiles: [], extractTargets: [], otherRecentFiles: [] };
test('pipeline freshness preserves weekday boundary and missing-output detection', () => {
  assert.equal(lastExpectedRunDate(new Date('2026-11-29T10:00:00+09:00')), '2026-11-27');
  assert.deepEqual(evaluatePipelineHealth(snapshot, new Date('2026-11-30T09:40:00+09:00')).issues, []);
  assert.equal(evaluatePipelineHealth(snapshot, new Date('2026-12-01T09:40:00+09:00')).issues.length, 1);
  const missing = { ...snapshot, latestSourceDate: null, unsortedFiles: [{ date: '2026-11-27', name: 'example.md' }], extractTargets: [{ label: 'sample', mtimeMs: null }] };
  assert.equal(evaluatePipelineHealth(missing, new Date('2026-11-30T09:40:00+09:00')).issues.length, 3);
});

test('job failures use completed DB rows and advance only after inbox save', () => {
  const root = mkdtempSync(join(tmpdir(), 'jobd-monitor-'));
  const databasePath = join(root, 'state.db');
  const db = openDatabase(databasePath);
  const insert = db.prepare('INSERT INTO runs (run_id,job_id,status,finished_at_ms) VALUES (?,?,?,?)');
  insert.run('a', 'sample', 'error', 1000);
  insert.run('b', 'sample', 'ok', 2000);
  insert.run('c', 'sample', 'error', 3000);
  insert.run('d', 'sample', 'running', null);
  db.close();
  const stateFile = join(root, 'monitor.json');
  const failures = collectFailures(databasePath, new Date(1000).toISOString());
  assert.deepEqual(failures, [{ jobId: 'sample', atMs: 3000 }]);
  assert.equal(advanceWatermarkIfSaved(stateFile, false, failures), false);
  assert.equal(existsSync(stateFile), false);
  assert.equal(advanceWatermarkIfSaved(stateFile, true, failures), true);
  assert.equal(readWatermark(stateFile), new Date(3000).toISOString());
  assert.deepEqual(collectFailures(databasePath, readWatermark(stateFile)), []);
  writeFileSync(stateFile, '{invalid');
  assert.throws(() => readWatermark(stateFile));
});

test('dry-run reports issues without notification or watermark write', () => {
  const root = mkdtempSync(join(tmpdir(), 'jobd-monitor-dry-'));
  const databasePath = join(root, 'state.db');
  openDatabase(databasePath).close();
  const stateFile = join(root, 'monitor.json');
  const config = join(root, 'config.json');
  writeFileSync(config, JSON.stringify({ assistantRoot: root, sourceDir: 'sources', sortedDirs: ['sorted'], otherDir: 'other', extractTargets: [], databasePath, stateFile }));
  const result = spawnSync(process.execPath, ['scripts/pipeline-health.mjs', '--config', config, '--dry-run'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.shouldNotify, true);
  assert.equal(report.dryRun, true);
  assert.equal(existsSync(stateFile), false);
});

test('monitor saves failure to inbox before watermark and does not repeat it', () => {
  const root = mkdtempSync(join(tmpdir(), 'jobd-monitor-save-'));
  const databasePath = join(root, 'state.db');
  const db = openDatabase(databasePath);
  db.prepare('INSERT INTO runs (run_id,job_id,status,finished_at_ms) VALUES (?,?,?,?)').run('failed-run', 'example-job', 'error', 1000);
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date()).slice(2).replaceAll('-', '');
  mkdirSync(join(root, 'sources', today.slice(0, 4), today), { recursive: true });
  const stateFile = join(root, 'monitor.json');
  const config = join(root, 'config.json');
  writeFileSync(config, JSON.stringify({ assistantRoot: root, sourceDir: 'sources', sortedDirs: ['sorted'], otherDir: 'other', extractTargets: [], databasePath, stateFile }));
  const run = () => spawnSync(process.execPath, ['scripts/pipeline-health.mjs', '--config', config], { encoding: 'utf8' });
  db.exec("CREATE TABLE notifications (id TEXT PRIMARY KEY, source TEXT NOT NULL, title TEXT NOT NULL, message TEXT NOT NULL, created_at_ms INTEGER NOT NULL, read_at_ms INTEGER, dedupe_key TEXT UNIQUE)");
  db.exec("CREATE TRIGGER reject_notice BEFORE INSERT ON notifications BEGIN SELECT RAISE(ABORT, 'test write failure'); END");
  const rejected = run();
  assert.notEqual(rejected.status, 0);
  assert.equal(existsSync(stateFile), false);
  db.exec('DROP TRIGGER reject_notice');
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const messages = db.prepare('SELECT * FROM notifications').all();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].source, 'pipeline-health');
  assert.match(messages[0].message, /example-job/);
  assert.equal(readWatermark(stateFile), new Date(1000).toISOString());
  const second = run();
  assert.equal(second.status, 0, second.stderr);
  assert.equal(db.prepare('SELECT count(*) AS n FROM notifications').get().n, 1);
  db.close();
});
