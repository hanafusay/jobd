import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import * as dbApi from '../src/store/db.mjs';
import * as logStore from '../src/store/log-store.mjs';
import * as resourceLock from '../src/store/resource-lock.mjs';
import { createScheduler } from '../src/runtime/scheduler.mjs';
import { createSupervisor } from '../src/runtime/supervisor.mjs';
import { createConfigStore } from '../src/store/config-store.mjs';
import { createRoutes } from '../src/api/routes.mjs';
import { createJobdServer } from '../src/api/server.mjs';
import { runStartupBootstrap } from '../src/runtime/bootstrap.mjs';
import { initialServiceState, shouldRestartNow } from '../src/core/service-fsm.mjs';

const store = { ...dbApi, ...logStore, ...resourceLock };

function makeServer(ctx = {}) {
  const configDir = mkdtempSync(join(tmpdir(), 'jobd-qa-cfg-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'jobd-qa-st-'));
  mkdirSync(join(configDir, 'jobs.d'), { recursive: true });
  writeFileSync(join(configDir, 'config.yaml'), 'ui:\n  port: 0\n');
  writeFileSync(join(configDir, 'profiles.yaml'), 'profiles: {}\n');
  const cfg = createConfigStore(configDir);
  const db = dbApi.openDatabase(join(stateDir, 'state.db'));
  const scheduler = createScheduler({ db, stateDir, getProfiles: () => ({}), getJobs: () => [], store });
  const supervisor = createSupervisor({ db, stateDir, getProfiles: () => ({}), getServices: () => [], store });
  const handle = createRoutes({
    getJobs: () => cfg.getJobs(),
    getServices: () => cfg.getServices(),
    getObserved: () => [],
    getProfiles: () => cfg.getProfiles(),
    scheduler,
    supervisor,
    reloadConfig: () => cfg.reload(),
    pauseJob: () => null,
    resumeJob: () => null,
    createJob: (b, o) => cfg.createJob(b, o),
    updateJob: (id, b) => cfg.updateJob(id, b),
    deleteJob: (id) => cfg.deleteJob(id),
    createService: (b, o) => cfg.createService(b, o),
    updateService: (id, b) => cfg.updateService(id, b),
    deleteService: (id) => cfg.deleteService(id),
    validateAll: () => cfg.validateAll(),
    getHealth: () => ({ ok: true }),
    tailJobLog: async () => '',
    ...ctx,
  });
  const server = createJobdServer({ host: '127.0.0.1', port: 0, handle, socketPath: null });
  const { httpServer } = server.start();
  return { httpServer, server, configDir, stateDir, db, cfg, supervisor };
}

test('JOBD-008 GET unknown /api route returns 404 not 500', async (t) => {
  const { httpServer, db } = makeServer();
  t.after(() => { db.close(); httpServer.close(); });
  await once(httpServer, 'listening');
  const port = httpServer.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/api/no-such-route`);
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.error, 'not found');
});

test('JOBD-008 invalid id returns 400', async (t) => {
  const { httpServer, db } = makeServer();
  t.after(() => { db.close(); httpServer.close(); });
  await once(httpServer, 'listening');
  const port = httpServer.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/api/logs/bad%20id`);
  assert.equal(res.status, 400);
});

test('JOBD-008 static path traversal blocked', async (t) => {
  const { httpServer, db } = makeServer();
  t.after(() => { db.close(); httpServer.close(); });
  await once(httpServer, 'listening');
  const port = httpServer.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/..%2F..%2Fetc%2Fpasswd`);
  assert.equal(res.status, 404);
});

test('JOBD-011 intentional stop does not restart', () => {
  const stopped = { ...initialServiceState(), state: 'stopped', intentionalStop: true };
  assert.equal(shouldRestartNow(stopped), false);
  const fresh = initialServiceState();
  assert.equal(shouldRestartNow(fresh), true);
});

test('startup bootstrap writes heartbeat', async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), 'jobd-boot-'));
  const supervisor = { tick: async () => {} };
  const scheduler = { tick: async () => {} };
  const server = { touchHeartbeat: (dir) => mkdirSync(dir, { recursive: true }) };
  runStartupBootstrap({ server, stateDir, supervisor, scheduler });
  const hb = readFileSync(join(stateDir, 'heartbeat'), 'utf8');
  assert.ok(Number(hb.trim()) > 0);
});

test('CRUD job create update delete with CSRF from browser origin', async (t) => {
  const { httpServer, db, configDir } = makeServer();
  t.after(() => { db.close(); httpServer.close(); });
  await once(httpServer, 'listening');
  const port = httpServer.address().port;
  const origin = { Origin: `http://127.0.0.1:${port}` };
  const job = {
    kind: 'scheduled',
    id: 'qa-test-job',
    group: 'test',
    description: 'qa',
    enabled: true,
    schedule: { type: 'interval', everySeconds: 120 },
    timeoutSeconds: 10,
    exec: { command: ['node', '-e', '1'] },
  };
  const created = await fetch(`http://127.0.0.1:${port}/api/jobs`, {
    method: 'POST',
    headers: { ...origin, 'content-type': 'application/json' },
    body: JSON.stringify(job),
  });
  assert.equal(created.status, 201);
  const badCsrf = await fetch(`http://127.0.0.1:${port}/api/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...job, id: 'qa-2' }),
  });
  assert.equal(badCsrf.status, 403);
  job.description = 'updated';
  const put = await fetch(`http://127.0.0.1:${port}/api/jobs/qa-test-job`, {
    method: 'PUT',
    headers: { ...origin, 'content-type': 'application/json' },
    body: JSON.stringify(job),
  });
  assert.equal(put.status, 200);
  const del = await fetch(`http://127.0.0.1:${port}/api/jobs/qa-test-job`, {
    method: 'DELETE',
    headers: origin,
  });
  assert.equal(del.status, 200);
  assert.ok(readFileSync(join(configDir, 'jobs.d', 'custom.yaml'), 'utf8').includes('[]') || !readFileSync(join(configDir, 'jobs.d', 'custom.yaml'), 'utf8').includes('qa-test-job'));
});

test('CRUD rejects invalid job', async (t) => {
  const { httpServer, db } = makeServer();
  t.after(() => { db.close(); httpServer.close(); });
  await once(httpServer, 'listening');
  const port = httpServer.address().port;
  const res = await fetch(`http://127.0.0.1:${port}/api/jobs`, {
    method: 'POST',
    headers: { Origin: `http://127.0.0.1:${port}`, 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'scheduled', id: 'x' }),
  });
  assert.equal(res.status, 400);
});