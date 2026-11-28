import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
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

const store = { ...dbApi, ...logStore, ...resourceLock };

test('http api serves health and static favicon', async (t) => {
  const configDir = mkdtempSync(join(tmpdir(), 'jobd-api-cfg-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'jobd-api-st-'));
  mkdirSync(join(configDir, 'jobs.d'), { recursive: true });
  writeFileSync(join(configDir, 'config.yaml'), 'ui:\n  port: 0\n');
  writeFileSync(join(configDir, 'profiles.yaml'), 'profiles: {}\n');
  const cfg = createConfigStore(configDir);
  const db = dbApi.openDatabase(join(stateDir, 'state.db'));
  t.after(() => { db.close(); });
  const scheduler = createScheduler({ db, stateDir, getProfiles: () => ({}), getJobs: () => [], store });
  const supervisor = createSupervisor({ db, stateDir, getProfiles: () => ({}), getServices: () => [], store });
  const handle = createRoutes({
    getJobs: () => [],
    getServices: () => [],
    getObserved: () => [],
    getProfiles: () => ({}),
    scheduler,
    supervisor,
    reloadConfig: () => cfg.reload(),
    pauseJob: () => null,
    resumeJob: () => null,
    validateAll: () => ({ ok: true, count: 0 }),
    getHealth: () => ({ ok: true }),
    tailJobLog: async () => '',
  });
  const server = createJobdServer({ host: '127.0.0.1', port: 0, handle, socketPath: null });
  const { httpServer } = server.start();
  await once(httpServer, 'listening');
  const port = httpServer.address().port;
  const health = await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.json());
  assert.equal(health.ok, true);
  const fav = await fetch(`http://127.0.0.1:${port}/favicon.svg`);
  assert.equal(fav.status, 200);
  await new Promise((resolve) => httpServer.close(resolve));
});