import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function failuresLogPath(stateDir) {
  return join(stateDir, 'logs', 'failures.jsonl');
}

export function appendFailure(stateDir, record) {
  const path = failuresLogPath(stateDir);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify({ ...record, atMs: record.atMs ?? Date.now() })}\n`);
  return path;
}