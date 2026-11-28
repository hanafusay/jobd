import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as dbStore from '../src/store/db.mjs';
import * as logStore from '../src/store/log-store.mjs';
import { createSupervisor } from '../src/runtime/supervisor.mjs';

test('daemon shutdown resumes autostart while preserving explicit stops across DB reopen', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'jobd-shutdown-'));
  const path = join(stateDir, 'state.db');
  let db = dbStore.openDatabase(path);
  const services = ['auto', 'manual', 'never-started'].map(id => ({
    id, kind: 'service', enabled: true, autostart: id !== 'never-started',
    exec: { command: [process.execPath, '-e', 'setInterval(() => {}, 1000)'] },
    stop: { graceSeconds: 1 },
    restart: { policy: 'always', minDelaySeconds: 1, maxDelaySeconds: 10, crashLoopThreshold: { failures: 3, withinSeconds: 60 } },
  }));
  const create = () => createSupervisor({ db, stateDir, store: { ...dbStore, ...logStore }, getServices: () => services, getProfiles: () => ({}) });
  let supervisor = create();
  try {
    await supervisor.tick();
    assert.equal(supervisor.children.size, 2);
    await supervisor.stopService('manual', services[1]);
    await supervisor.stopAll();
    assert.equal(dbStore.getKv(db, 'service-meta:auto').intentionalStop, false);
    assert.equal(dbStore.getServiceState(db, 'auto').consecutive_failures, 0);
    assert.equal(dbStore.getKv(db, 'service-meta:manual').intentionalStop, true);
    assert.equal(dbStore.getServiceState(db, 'never-started'), undefined);
    await supervisor.tick();
    assert.equal(supervisor.children.size, 0);
    db.close();
    db = dbStore.openDatabase(path);
    supervisor = create();
    await supervisor.tick();
    assert.equal(supervisor.children.has('auto'), true);
    assert.equal(supervisor.children.has('manual'), false);
    assert.equal(supervisor.children.has('never-started'), false);
    supervisor.startService(services[1]);
    assert.equal(dbStore.getKv(db, 'service-meta:manual').intentionalStop, false);
  } finally {
    await supervisor.stopAll();
    db.close();
    rmSync(stateDir, { recursive: true, force: true });
  }
});
