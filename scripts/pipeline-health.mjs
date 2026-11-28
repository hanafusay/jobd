#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { collectSnapshot, evaluatePipelineHealth, formatReport } from '../src/monitor/pipeline-health.mjs';
import { collectFailures, readWatermark, advanceWatermarkIfSaved, formatFailures } from '../src/monitor/job-health.mjs';
import { DatabaseSync } from 'node:sqlite';

const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('Usage: pipeline-health.mjs [--config config.json] [--dry-run]');
  process.exit(0);
}
const configIndex = args.indexOf('--config');
if (configIndex >= 0 && !args[configIndex + 1]) throw new Error('--config requires a path');
const configFile = configIndex >= 0 ? args[configIndex + 1] : join(process.env.JOBD_CONFIG_DIR ?? join(homedir(), '.config/jobd'), 'pipeline-health.json');
const config = JSON.parse(readFileSync(configFile, 'utf8'));
for (const key of ['assistantRoot', 'sourceDir', 'otherDir']) {
  if (typeof config[key] !== 'string' || !config[key]) throw new Error(`Missing pipeline health config: ${key}`);
}
if (!Array.isArray(config.sortedDirs) || !Array.isArray(config.extractTargets)) throw new Error('sortedDirs and extractTargets must be arrays');
const stateDir = process.env.JOBD_STATE_DIR ?? join(homedir(), '.local/state/jobd');
const stateFile = config.stateFile ?? join(stateDir, 'pipeline-health-state.json');
const dryRun = args.includes('--dry-run');
const now = new Date();
const result = evaluatePipelineHealth(collectSnapshot(config, now, { fetchRemote: !dryRun }), now);
const failures = collectFailures(config.databasePath ?? join(stateDir, 'state.db'), readWatermark(stateFile));
const monday = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Tokyo', weekday: 'short' }).format(now) === 'Mon';
const shouldNotify = result.issues.length > 0 || failures.length > 0 || (monday && result.review.length > 0);
const report = [formatReport({ issues: result.issues, review: result.issues.length || monday ? result.review : [] }), ...formatFailures(failures)].join('\n');
console.log(JSON.stringify({ dryRun, shouldNotify, issues: result.issues.length, review: result.review.length, failures: failures.length, report }));
if (!dryRun && shouldNotify) {
  const { addNotification } = await import('../src/store/notifications.mjs');
  const db = new DatabaseSync(config.databasePath ?? join(stateDir, 'state.db'));
  try {
    addNotification(db, { title: '議事録パイプライン健診', message: report, source: 'pipeline-health', createdAtMs: now.getTime() });
    advanceWatermarkIfSaved(stateFile, true, failures);
    console.log('Notification saved to inbox');
  } finally { db.close(); }
}
