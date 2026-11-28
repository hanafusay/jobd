import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as dbApi from '../src/store/db.mjs';
import * as logStore from '../src/store/log-store.mjs';
import * as resourceLock from '../src/store/resource-lock.mjs';
import { createScheduler } from '../src/runtime/scheduler.mjs';
import { createConfigStore } from '../src/store/config-store.mjs';
import { parseResultEnvelope } from '../src/runtime/result-envelope.mjs';
import { runExecSpec } from '../src/runtime/process-runner.mjs';

const store = { ...dbApi, ...logStore, ...resourceLock };

function makeSandbox() {
  const configDir = mkdtempSync(join(tmpdir(), 'jobd-cfg-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'jobd-st-'));
  mkdirSync(join(configDir, 'jobs.d'), { recursive: true });
  writeFileSync(join(configDir, 'config.yaml'), 'ui:\n  port: 18771\n');
  writeFileSync(join(configDir, 'profiles.yaml'), 'profiles: {}\n');
  writeFileSync(join(configDir, 'jobs.d', 'demo.yaml'), `- kind: scheduled
  id: echo-job
  group: test
  description: echo
  enabled: true
  schedule: { type: interval, everySeconds: 60 }
  timeoutSeconds: 5
  exec:
    command: ["node", "-e", "console.log('ok')"]
`);
  return { configDir, stateDir };
}

test('scheduler executes command job in sandbox', async (t) => {
  const { configDir, stateDir } = makeSandbox();
  const cfg = createConfigStore(configDir);
  const db = dbApi.openDatabase(join(stateDir, 'state.db'));
  t.after(() => { db.close(); });
  const events = [];
  const scheduler = createScheduler({
    db,
    stateDir,
    getProfiles: () => cfg.getProfiles(),
    getJobs: () => cfg.getJobs(),
    notifyFailure: (e) => events.push(e),
    store,
  });
  const now = new Date();
  dbApi.setKv(db, 'retry:echo-job', null);
  const res = await scheduler.executeJob(cfg.getJobs()[0], 'manual', now.getTime());
  assert.ok(res.runId);
  assert.equal(res.result.status, 'ok');
});

test('result envelope validation', () => {
  const env = parseResultEnvelope(JSON.stringify({
    version: 1, status: 'ok', retryable: false, zeroSideEffect: false, warnings: [],
  }));
  assert.equal(env.status, 'ok');
});

test('dry run does not spawn child process', async () => {
  const out = await runExecSpec({ command: ['echo', 'x'] }, { dryRun: true });
  assert.equal(out.dryRun, true);
  assert.deepEqual(out.argv.at(-1), 'x');
});