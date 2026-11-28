import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConfigStore } from '../src/store/config-store.mjs';

test('pause and resume survive reload and a fresh store', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-pause-'));
  try {
    mkdirSync(join(dir, 'jobs.d'));
    writeFileSync(join(dir, 'config.yaml'), '{}');
    const store = createConfigStore(dir);
    store.createJob({ kind: 'scheduled', id: 'example', timeoutSeconds: 30, enabled: false, schedule: { type: 'interval', everySeconds: 60 }, exec: { command: ['echo', 'hello'] } });
    store.resumeJob('example');
    const legacy = new Map([['job-paused:example', { paused: true }]]);
    const upgraded = createConfigStore(dir, null, { get: (_, key) => legacy.get(key), set: (_, key, value) => legacy.set(key, value) });
    assert.equal(upgraded.getJobs()[0].enabled, false);
    assert.equal(legacy.get('job-paused:example'), null);
    store.resumeJob('example');
    store.reload();
    assert.equal(store.getJobs()[0].enabled, true);
    assert.equal(createConfigStore(dir).getJobs()[0].enabled, true);
    store.pauseJob('example');
    store.reload();
    assert.equal(store.getJobs()[0].enabled, false);
    assert.equal(createConfigStore(dir).getJobs()[0].enabled, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
