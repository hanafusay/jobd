#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const CLAUDE_CLI = process.env.CLAUDE_CLI_PATH || join(homedir(), '.local', 'bin', 'claude');
const prompt = process.env.JOBD_PROMPT || '';
const model = process.env.JOBD_MODEL || 'sonnet';
const maxTurns = process.env.JOBD_MAX_TURNS || '80';
const cwd = process.env.JOBD_CWD || process.cwd();
const resultFile = process.env.JOBD_RESULT_FILE;
const resumeScope = (process.env.JOBD_RESUME_SCOPE || '').trim();

if (!resultFile) {
  console.error('JOBD_RESULT_FILE required');
  process.exit(2);
}

if (resumeScope && resumeScope !== 'daily') {
  console.error(`unsupported JOBD_RESUME_SCOPE: ${resumeScope}`);
  process.exit(2);
}

function stripAgentEnv(env) {
  const out = { ...env };
  for (const key of Object.keys(out)) {
    if (key.startsWith('CLAUDE')) delete out[key];
  }
  out.PATH = env.PATH;
  return out;
}

function parseStream(stdout) {
  let resultMsg = null;
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.type === 'result') resultMsg = msg;
    } catch { /* noop */ }
  }
  return resultMsg;
}

const VALID_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function createDailySessionStore() {
  const stateDir = process.env.JOBD_STATE_DIR || join(homedir(), '.local', 'state', 'jobd');
  const jobId = (process.env.JOBD_JOB_ID || '').trim();
  const safeKey = jobId
    ? jobId.replace(/[^A-Za-z0-9._-]/g, '_')
    : `cwd-${createHash('sha256').update(cwd).digest('hex').slice(0, 12)}`;
  const stateFile = join(stateDir, 'claude-sessions', `${safeKey}.json`);
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: process.env.TZ || 'Asia/Tokyo' });

  return {
    load() {
      try {
        const data = JSON.parse(readFileSync(stateFile, 'utf8'));
        const sid = typeof data?.sessionId === 'string' ? data.sessionId.trim() : '';
        if (data?.date === today && data?.model === model && VALID_SESSION_ID.test(sid)) {
          return sid;
        }
      } catch {}
      return null;
    },
    save(sessionId) {
      const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
      if (!VALID_SESSION_ID.test(sid)) return null;
      const tmp = `${stateFile}.${process.pid}.tmp`;
      try {
        mkdirSync(dirname(stateFile), { recursive: true });
        writeFileSync(tmp, `${JSON.stringify({ date: today, model, sessionId: sid })}\n`);
        renameSync(tmp, stateFile);
        return null;
      } catch (err) {
        try { unlinkSync(tmp); } catch {}
        return `resume状態ファイルの保存に失敗: ${err.message}`;
      }
    },
    clear() {
      try { unlinkSync(stateFile); } catch {}
    },
  };
}

function runClaude(resumeId) {
  const args = [
    '--print',
    '--output-format', 'stream-json',
    '--max-turns', String(maxTurns),
    '--verbose',
    '--dangerously-skip-permissions',
    '--model', model,
  ];
  if (resumeId) args.push('--resume', resumeId);
  const r = spawnSync(CLAUDE_CLI, args, {
    cwd,
    input: prompt,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    env: stripAgentEnv(process.env),
  });
  const resultMsg = parseStream(r.stdout || '');
  const turns = resultMsg?.num_turns ?? 0;
  const cost = resultMsg?.total_cost_usd ?? 0;
  const isError = Boolean(r.status !== 0 || resultMsg?.is_error || (resultMsg && resultMsg.subtype !== 'success'));
  const launchFailed = r.error || (r.status !== 0 && !resultMsg);
  const zeroSideEffect = isError && (launchFailed || (turns <= 1 && cost === 0));
  return { r, resultMsg, turns, cost, isError, zeroSideEffect };
}

const sessionStore = resumeScope === 'daily' ? createDailySessionStore() : null;
const priorSessionId = sessionStore?.load() ?? null;
let run = runClaude(priorSessionId);

if (priorSessionId && run.isError) {
  sessionStore.clear();
  if (run.zeroSideEffect) {
    run = runClaude(null);
  }
}

const warnings = [];
if (!run.isError && run.turns > 0 && sessionStore && run.resultMsg?.session_id) {
  const saveWarning = sessionStore.save(run.resultMsg.session_id);
  if (saveWarning) warnings.push(saveWarning);
}

const { r, resultMsg, turns, cost, isError, zeroSideEffect } = run;
if (turns === 0) warnings.push('0ターン終了: スラッシュコマンド未解決の可能性');

const envelope = {
  version: 1,
  status: !isError ? 'ok' : 'error',
  retryable: zeroSideEffect,
  zeroSideEffect,
  summary: !isError ? 'claude run ok' : (r.stderr?.trim() || 'claude run failed'),
  resumeHint: resultMsg?.session_id ? `cd ${cwd} && claude --resume ${resultMsg.session_id}` : null,
  warnings,
  metrics: { engine: 'claude', model, turns, costUsd: cost },
};
if (!isError && turns === 0) envelope.status = 'warn';

writeFileSync(resultFile, `${JSON.stringify(envelope, null, 2)}\n`);
process.exit(isError ? (r.status || 1) : 0);
