#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const prompt = process.env.JOBD_PROMPT || '';
const model = process.env.JOBD_MODEL || '';
const effort = process.env.JOBD_CODEX_REASONING_EFFORT || '';
const cwd = process.env.JOBD_CWD || process.cwd();
const resultFile = process.env.JOBD_RESULT_FILE;
const CODEX_CLI = process.env.CODEX_CLI_PATH || 'codex';

if (!resultFile) {
  console.error('JOBD_RESULT_FILE required');
  process.exit(2);
}

function cleanEnv(env) {
  const out = { ...env };
  for (const key of Object.keys(out)) {
    if (key === 'OPENAI_API_KEY' || key === 'CODEX_API_KEY' || key.startsWith('CLAUDE')) delete out[key];
  }
  return out;
}

function parseEvents(stdout) {
  let turns = 0;
  let failed = false;
  let sessionId = null;
  let hadSideEffect = false;
  let cost = 0;
  for (const line of (stdout || '').split('\n')) {
    if (!line.trim()) continue;
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    const payload = ev.payload ?? ev;
    const type = ev.type ?? payload.type;
    if (type === 'turn.completed' || payload?.type === 'turn.completed') turns += 1;
    if (type === 'session_meta' || payload?.type === 'session_meta') sessionId = payload.session_id || payload.thread_id || sessionId;
    if (type === 'task_complete') hadSideEffect = true;
    if (type === 'turn.failed' || type === 'task_failed' || type === 'turn_aborted' || payload?.type === 'error') failed = true;
    if (payload?.usage?.total_cost != null) cost = payload.usage.total_cost;
  }
  return { turns, failed, sessionId, hadSideEffect, cost };
}

const args = ['exec', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox'];
if (model) args.push('-m', model);
if (effort) args.push('-c', `model_reasoning_effort="${effort}"`);
args.push('-');

const r = spawnSync(CODEX_CLI, args, {
  cwd,
  input: prompt,
  encoding: 'utf8',
  maxBuffer: 32 * 1024 * 1024,
  env: cleanEnv(process.env),
});

const parsed = parseEvents(r.stdout);
const launchFailed = r.status !== 0 && parsed.turns === 0 && !parsed.failed;
const isError = r.status !== 0 || parsed.failed;
const zeroSideEffect = isError && !parsed.hadSideEffect && (launchFailed || (parsed.turns <= 1 && parsed.cost === 0));

const envelope = {
  version: 1,
  status: isError ? 'error' : 'ok',
  retryable: zeroSideEffect,
  zeroSideEffect,
  summary: isError ? (r.stderr?.trim() || 'codex run failed') : 'codex run ok',
  resumeHint: parsed.sessionId ? `cd ${cwd} && codex exec resume ${parsed.sessionId}` : null,
  warnings: parsed.turns === 0 ? ['0ターン終了: スラッシュコマンド未解決の可能性'] : [],
  metrics: { engine: 'codex', model: model || 'default', turns: parsed.turns, costUsd: parsed.cost },
};

writeFileSync(resultFile, `${JSON.stringify(envelope, null, 2)}\n`);
process.exit(isError ? (r.status || 1) : 0);