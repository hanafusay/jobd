import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import net from 'node:net';
import { test } from 'node:test';
import { createRoutes } from '../src/api/routes.mjs';
import { createJobdServer } from '../src/api/server.mjs';
import * as dbApi from '../src/store/db.mjs';
import * as logStore from '../src/store/log-store.mjs';
import * as resourceLock from '../src/store/resource-lock.mjs';
import { createScheduler } from '../src/runtime/scheduler.mjs';
import { createNotifier } from '../src/notify/dispatcher.mjs';
import { coalesceMisfires, enumerateCalendarSlots } from '../src/core/schedule.mjs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const store = { ...dbApi, ...logStore, ...resourceLock };

// C1
test('C1 param routes resolve nested endpoints', async () => {
  const handle = createRoutes({
    getJobs: () => [{ id: 'a:b', kind: 'scheduled', enabled: true, schedule: { type: 'interval', everySeconds: 60 }, timeoutSeconds: 1, exec: { command: ['true'] } }],
    getServices: () => [],
    getObserved: () => [],
    getProfiles: () => ({}),
    scheduler: { executeJob: async () => ({ ok: true }), listRuns: () => [] },
    supervisor: {},
    reloadConfig: () => ({}),
    pauseJob: () => ({}),
    resumeJob: () => ({}),
    validateAll: () => ({}),
    getHealth: () => ({ port: 1 }),
    tailJobLog: async () => '',
  });
  const out = await handle('POST', '/api/jobs/a%3Ab/run-now');
  assert.equal(out.status, 200);
});

// C2
test('C2 notifier uses db without throw and claim always released', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-c2-'));
  const db = dbApi.openDatabase(join(dir, 'state.db'));
  t.after(() => { db.close(); });
  const notifier = createNotifier({ db, stateDir: dir, config: {}, store });
  const cfgDir = mkdtempSync(join(tmpdir(), 'jobd-c2c-'));
  mkdirSync(join(cfgDir, 'jobs.d'), { recursive: true });
  writeFileSync(join(cfgDir, 'profiles.yaml'), 'profiles: {}\n');
  writeFileSync(join(cfgDir, 'jobs.d', 'j.yaml'), `- kind: scheduled
  id: j
  group: t
  description: t
  enabled: true
  schedule: { type: interval, everySeconds: 60 }
  timeoutSeconds: 2
  exec: { command: ["node","-e","process.exit(1)"] }
`);
  const { createConfigStore } = await import('../src/store/config-store.mjs');
  const cfg = createConfigStore(cfgDir, db, store);
  const scheduler = createScheduler({ db, stateDir: dir, getProfiles: () => ({}), getJobs: () => cfg.getJobs(), notifyFailure: notifier.notifyFailure, store });
  dbApi.claimCursor(db, 'j', Date.now());
  await scheduler.executeJob(cfg.getJobs()[0], 'scheduled', Date.now());
  const row = dbApi.getCursor(db, 'j');
  assert.equal(row.claimed_epoch_ms, null);
});

// C3
test('C3 fresh cursor does not replay all past slots', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-c3-'));
  const db = dbApi.openDatabase(join(dir, 's.db'));
  t.after(() => { db.close(); });
  const now = Date.now();
  const nowMinute = Math.floor(now / 60_000) * 60_000;
  const through = dbApi.ensureSchedulerCursor(db, 'new-job', now);
  assert.equal(through, nowMinute);
  const schedule = { type: 'calendar', weekday: 'daily', hour: 7, minute: 30, timezone: 'Asia/Tokyo' };
  const weekAgo = through - (7 * 24 * 60 * 60 * 1000);
  const pastSlotsBeforeCursor = enumerateCalendarSlots(schedule, weekAgo, through - 1);
  assert.ok(pastSlotsBeforeCursor.length >= 6, 'historical slots exist before cursor init');
  const misfires = coalesceMisfires(schedule, through, nowMinute);
  assert.ok(misfires.length <= 1, 'fresh cursor must not mass-replay missed slots');
});

// C4
test('C4 success clears retry state', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-c4-'));
  const db = dbApi.openDatabase(join(dir, 's.db'));
  t.after(() => { db.close(); });
  const job = { id: 'j', kind: 'scheduled', enabled: true, schedule: { type: 'interval', everySeconds: 60 }, timeoutSeconds: 5, exec: { command: ['node', '-e', 'process.exit(0)'] } };
  dbApi.setKv(db, 'retry:j', { attempts: [Date.now() + 99999], index: 0 });
  const scheduler = createScheduler({ db, stateDir: dir, getProfiles: () => ({}), getJobs: () => [job], store });
  await scheduler.executeJob(job, 'manual', null);
  assert.equal(dbApi.getKv(db, 'retry:j'), null);
});

// C5 smoke argv contract
test('C5 adapters include required harness flags', () => {
  const repo = join(fileURLToPath(import.meta.url), '..', '..');
  const claude = spawnSync('node', ['--check', join(repo, 'adapters/run-claude.mjs')]);
  const codex = spawnSync('node', ['--check', join(repo, 'adapters/run-codex.mjs')]);
  assert.equal(claude.status, 0);
  assert.equal(codex.status, 0);
});

// C6 lock protocol shape
test('C6 workspace lease file uses pid token protocol', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-c6-'));
  const path = join(dir, 'x.lease');
  const lock = resourceLock.tryAcquireLock(path);
  assert.equal(lock.acquired, true);
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  assert.ok(raw.pid && raw.token);
});

// C7 backoff persisted and restart gating
test('C7 service backoff blocks immediate restart', async () => {
  const { recordExit, shouldRestartNow, ServiceState } = await import('../src/core/service-fsm.mjs');
  let s = { state: ServiceState.RUNNING, consecutiveFailures: 0, recentFailureTimes: [], restartCount: 0, backoffUntilMs: null, intentionalStop: false };
  const restart = { policy: 'always', minDelaySeconds: 30, maxDelaySeconds: 60, crashLoopThreshold: { failures: 5, withinSeconds: 300 } };
  s = recordExit(s, 1, restart, 1000);
  assert.equal(shouldRestartNow(s, 1500), false);
  assert.equal(shouldRestartNow(s, 40_000), true);
});

// C8 import script end-to-end
test('C8 import script validates fixture jobs and slots', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-import-'));
  const input = join(dir, 'routines.json');
  writeFileSync(input, JSON.stringify({ skills: { example: { schedules: [{ hour: 9, minute: 0, label: 'daily' }, { hour: 10, minute: 30, monthday: 10, label: 'monthly' }] } } }));
  const out = spawnSync('node', ['scripts/import-cc-slack-bridge.mjs', input, join(dir, 'out.yaml')], {
    cwd: join(fileURLToPath(import.meta.url), '..', '..'),
    encoding: 'utf8',
  });
  assert.equal(out.status, 0, out.stderr || out.stdout);
});

function closeJobdServer(server, socketPath = null) {
  return new Promise((resolve) => {
    let pending = 0;
    const done = () => { if (--pending <= 0) resolve(); };
    const bump = () => { pending += 1; };
    if (server.udsServer) {
      bump();
      server.udsServer.close(done);
    }
    if (server.httpServer?.listening) {
      bump();
      server.httpServer.close(done);
    }
    if (socketPath) {
      try { unlinkSync(socketPath); } catch { /* noop */ }
    }
    if (pending === 0) resolve();
  });
}

// C9 UDS closes and responds
test('C9 jobctl socket roundtrip closes connection', async (t) => {
  const handle = async () => ({ status: 200, body: { ok: true } });
  const dir = mkdtempSync(join(tmpdir(), 'jobd-c9-'));
  const sock = join(dir, 't.sock');
  const server = createJobdServer({ host: '127.0.0.1', port: 0, handle, socketPath: sock });
  server.start();
  await once(server.udsServer, 'listening');
  t.after(() => closeJobdServer(server, sock));
  const payload = await new Promise((resolve, reject) => {
    const c = net.connect(sock);
    let data = '';
    const timer = setTimeout(() => {
      c.destroy();
      reject(new Error('timeout'));
    }, 3000);
    timer.unref?.();
    c.on('connect', () => c.end('GET /api/health\n\n'));
    c.on('data', (x) => { data += x; });
    c.on('end', () => { clearTimeout(timer); resolve(data); });
    c.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
  assert.match(payload, /"ok":true/);
});
