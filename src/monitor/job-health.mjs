import { DatabaseSync } from 'node:sqlite';
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';

export function collectFailures(databasePath, lastReportedTs) {
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    return db.prepare("SELECT job_id, finished_at_ms FROM runs WHERE status = 'error' AND finished_at_ms > ? ORDER BY finished_at_ms, run_id")
      .all(lastReportedTs ? Date.parse(lastReportedTs) : 0)
      .map(row => ({ jobId: row.job_id, atMs: row.finished_at_ms }));
  } finally { db.close(); }
}

export function readWatermark(stateFile) {
  try {
    const { lastReportedTs } = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (lastReportedTs !== null && !Number.isFinite(Date.parse(lastReportedTs))) throw new Error('Invalid monitor watermark');
    return lastReportedTs;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function advanceWatermarkIfSaved(stateFile, saved, failures) {
  if (!saved || !failures.length) return false;
  const lastReportedTs = new Date(Math.max(...failures.map(f => f.atMs))).toISOString();
  mkdirSync(dirname(stateFile), { recursive: true });
  const temporary = `${stateFile}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify({ lastReportedTs }) + '\n', { mode: 0o600 });
  renameSync(temporary, stateFile);
  return true;
}

export function formatFailures(failures) {
  const groups = [];
  for (const failure of failures) {
    const previous = groups.at(-1);
    if (previous && failure.atMs - previous.at(-1).atMs <= 60 * 60_000) previous.push(failure);
    else groups.push([failure]);
  }
  const time = ms => new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit', hour12: false }).format(ms);
  return groups.map(group => {
    const jobs = new Map();
    for (const f of group) jobs.set(f.jobId, [...(jobs.get(f.jobId) ?? []), f]);
    return `⚠️ *jobd 実行失敗*: ${time(group[0].atMs)}〜${time(group.at(-1).atMs)}\n` +
      [...jobs].map(([id, occurrences]) => `  • ${id} (${occurrences.length}回)`).join('\n');
  });
}
