#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CLAUDE_CLI = process.env.CLAUDE_CLI_PATH || join(homedir(), '.local', 'bin', 'claude');
const prompt = process.env.JOBD_PROMPT || '';
const model = process.env.JOBD_MODEL || 'sonnet';
const maxTurns = process.env.JOBD_MAX_TURNS || '80';
const cwd = process.env.JOBD_CWD || process.cwd();
const resultFile = process.env.JOBD_RESULT_FILE;

if (!resultFile) {
  console.error('JOBD_RESULT_FILE required');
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
  const rl = createInterface({ input: Readable.from([stdout]) });
  for (const line of stdout.split('\n')) {
    if (!line.trim()) continue;
    try {
      const msg = JSON.parse(line);
      if (msg.type === 'result') resultMsg = msg;
    } catch { /* noop */ }
  }
  rl.close();
  return resultMsg;
}

const args = [
  '--print',
  '--output-format', 'stream-json',
  '--max-turns', String(maxTurns),
  '--verbose',
  '--dangerously-skip-permissions',
  '--model', model,
];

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

const envelope = {
  version: 1,
  status: !isError ? 'ok' : 'error',
  retryable: zeroSideEffect,
  zeroSideEffect,
  summary: !isError ? 'claude run ok' : (r.stderr?.trim() || 'claude run failed'),
  resumeHint: resultMsg?.session_id ? `cd ${cwd} && claude --resume ${resultMsg.session_id}` : null,
  warnings: turns === 0 ? ['0ターン終了: スラッシュコマンド未解決の可能性'] : [],
  metrics: { engine: 'claude', model, turns, costUsd: cost },
};
if (!isError && turns === 0) envelope.status = 'warn';

writeFileSync(resultFile, `${JSON.stringify(envelope, null, 2)}\n`);
process.exit(isError ? (r.status || 1) : 0);