import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandProfile, validateEntry } from '../src/core/schema.mjs';

const adapter = join(fileURLToPath(import.meta.url), '..', '..', 'adapters', 'run-claude.mjs');

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-run-claude-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeClaude(dir, scriptBody) {
  const fake = join(dir, 'claude');
  writeFileSync(fake, `#!/bin/sh\n${scriptBody}\n`);
  chmodSync(fake, 0o755);
  return fake;
}

function runAdapter(dir, fake, extraEnv = {}) {
  const resultFile = join(dir, 'result.json');
  const stateDir = join(dir, 'state');
  const workDir = join(dir, 'work');
  mkdirSync(workDir, { recursive: true });
  const r = spawnSync('node', [adapter], {
    encoding: 'utf8',
    env: {
      ...process.env,
      CLAUDE_CLI_PATH: fake,
      JOBD_RESULT_FILE: resultFile,
      JOBD_PROMPT: 'check',
      JOBD_MODEL: 'sonnet',
      JOBD_CWD: workDir,
      JOBD_STATE_DIR: stateDir,
      JOBD_JOB_ID: 'sample:job',
      ...extraEnv,
    },
  });
  const envelope = existsSync(resultFile) ? JSON.parse(readFileSync(resultFile, 'utf8')) : null;
  return { r, envelope, stateDir, workDir };
}

test('schema maps valid resumeScope and rejects unknown values', () => {
  const profiles = { 'claude-skill': { command: ['node', 'run-claude.mjs'], resultProtocol: 'envelope-file' } };
  const exec = expandProfile({ profile: 'claude-skill', with: { prompt: 'hi', resumeScope: 'daily' } }, profiles);
  assert.equal(exec.env.JOBD_RESUME_SCOPE, 'daily');
  assert.throws(
    () => validateEntry({
      kind: 'scheduled',
      id: 'bad-scope',
      schedule: { type: 'interval', everySeconds: 60 },
      timeoutSeconds: 30,
      exec: { profile: 'claude-skill', with: { prompt: 'hi', resumeScope: 'weekly' } },
    }, profiles),
    /resumeScope/,
  );
  assert.throws(
    () => validateEntry({
      kind: 'scheduled',
      id: 'worktree-resume',
      schedule: { type: 'interval', everySeconds: 60 },
      timeoutSeconds: 30,
      exec: { profile: 'claude-skill', worktree: { repo: '/tmp/repo' }, with: { prompt: 'hi', resumeScope: 'daily' } },
    }, profiles),
    /mutually exclusive/,
  );
});

test('daily resumeScope ignores unsafe sessionId starting with dash and skips saving 0-turn warn sessions', (t) => {
  const dir = makeTempDir(t);
  const argsLog = join(dir, 'args.log');
  const fake = makeFakeClaude(dir, `
echo "$*" >> "${argsLog}"
echo '{"type":"result","subtype":"success","is_error":false,"num_turns":0,"total_cost_usd":0,"session_id":"warn-sess"}'
`);
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
  const stateDir = join(dir, 'state');
  const stateFile = join(stateDir, 'claude-sessions', 'sample_job.json');
  mkdirSync(join(stateDir, 'claude-sessions'), { recursive: true });
  writeFileSync(stateFile, JSON.stringify({ date: today, model: 'sonnet', sessionId: '--evil-flag' }));

  const res = runAdapter(dir, fake, { JOBD_RESUME_SCOPE: 'daily', TZ: 'Asia/Tokyo' });
  assert.equal(res.r.status, 0);
  assert.equal(res.envelope.status, 'warn');
  assert.doesNotMatch(readFileSync(argsLog, 'utf8'), /--resume/);
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).sessionId, '--evil-flag');
});

test('adapter rejects unknown JOBD_RESUME_SCOPE with exit code 2', (t) => {
  const dir = makeTempDir(t);
  const fake = makeFakeClaude(dir, 'exit 0');
  const { r } = runAdapter(dir, fake, { JOBD_RESUME_SCOPE: 'weekly' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /unsupported JOBD_RESUME_SCOPE/);
});

test('without resumeScope, adapter never passes --resume or creates session state', (t) => {
  const dir = makeTempDir(t);
  const argsLog = join(dir, 'args.log');
  const fake = makeFakeClaude(dir, `
echo "$*" >> "${argsLog}"
echo '{"type":"result","subtype":"success","is_error":false,"num_turns":2,"total_cost_usd":0.01,"session_id":"sess-1"}'
`);
  const { r, envelope, stateDir, workDir } = runAdapter(dir, fake);
  assert.equal(r.status, 0);
  assert.equal(envelope.status, 'ok');
  assert.doesNotMatch(readFileSync(argsLog, 'utf8'), /--resume/);
  assert.equal(existsSync(join(stateDir, 'claude-sessions')), false);
  assert.equal(existsSync(join(workDir, '.jobd-claude-session.json')), false);
});

test('daily resumeScope stores state outside cwd, isolates by job/model, and rotates on new date', (t) => {
  const dir = makeTempDir(t);
  const argsLog = join(dir, 'args.log');
  const fake = makeFakeClaude(dir, `
echo "$*" >> "${argsLog}"
n=$(wc -l < "${argsLog}" | tr -d ' ')
echo "{\\"type\\":\\"result\\",\\"subtype\\":\\"success\\",\\"is_error\\":false,\\"num_turns\\":2,\\"total_cost_usd\\":0.01,\\"session_id\\":\\"sess-$n\\"}"
`);

  const first = runAdapter(dir, fake, { JOBD_RESUME_SCOPE: 'daily' });
  assert.equal(first.r.status, 0);
  assert.equal(existsSync(join(first.workDir, '.jobd-claude-session.json')), false);

  const second = runAdapter(dir, fake, { JOBD_RESUME_SCOPE: 'daily' });
  assert.equal(second.r.status, 0);

  const otherJob = runAdapter(dir, fake, { JOBD_RESUME_SCOPE: 'daily', JOBD_JOB_ID: 'other:job' });
  assert.equal(otherJob.r.status, 0);

  const newModel = runAdapter(dir, fake, { JOBD_RESUME_SCOPE: 'daily', JOBD_MODEL: 'opus' });
  assert.equal(newModel.r.status, 0);

  const stateFile = join(first.stateDir, 'claude-sessions', 'sample_job.json');
  writeFileSync(stateFile, JSON.stringify({ date: '2020-01-01', model: 'sonnet', sessionId: 'old-sess' }));
  const rotated = runAdapter(dir, fake, { JOBD_RESUME_SCOPE: 'daily' });
  assert.equal(rotated.r.status, 0);

  const lines = readFileSync(argsLog, 'utf8').trim().split('\n');
  assert.equal(lines.length, 5);
  assert.doesNotMatch(lines[0], /--resume/);
  assert.match(lines[1], /--resume sess-1/);
  assert.doesNotMatch(lines[2], /--resume/);
  assert.doesNotMatch(lines[3], /--resume/);
  assert.doesNotMatch(lines[4], /--resume/);
});

test('daily resumeScope retries fresh on zero-turn failure but does not retry after turns > 0', (t) => {
  const dir = makeTempDir(t);
  const argsLog = join(dir, 'args.log');
  const fake = makeFakeClaude(dir, `
echo "$*" >> "${argsLog}"
case "$*" in
  *"--resume stale-sess"*)
    echo "session not found" >&2
    exit 1
    ;;
  *"--resume mid-fail"*)
    echo '{"type":"result","subtype":"error","is_error":true,"num_turns":3,"total_cost_usd":0.05,"session_id":"mid-fail"}'
    exit 1
    ;;
  *)
    echo '{"type":"result","subtype":"success","is_error":false,"num_turns":2,"total_cost_usd":0.02,"session_id":"fresh-sess"}'
    ;;
esac
`);
  const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
  const stateDir = join(dir, 'state');
  const stateFile = join(stateDir, 'claude-sessions', 'sample_job.json');
  mkdirSync(join(stateDir, 'claude-sessions'), { recursive: true });
  writeFileSync(stateFile, JSON.stringify({ date: today, model: 'sonnet', sessionId: 'stale-sess' }));

  const recovered = runAdapter(dir, fake, { JOBD_RESUME_SCOPE: 'daily', TZ: 'Asia/Tokyo' });
  assert.equal(recovered.r.status, 0);
  assert.equal(recovered.envelope.status, 'ok');
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).sessionId, 'fresh-sess');

  writeFileSync(stateFile, JSON.stringify({ date: today, model: 'sonnet', sessionId: 'mid-fail' }));
  const failed = runAdapter(dir, fake, { JOBD_RESUME_SCOPE: 'daily', TZ: 'Asia/Tokyo' });
  assert.equal(failed.r.status, 1);
  assert.equal(failed.envelope.status, 'error');
  assert.equal(existsSync(stateFile), false);

  const lines = readFileSync(argsLog, 'utf8').trim().split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /--resume stale-sess/);
  assert.doesNotMatch(lines[1], /--resume/);
  assert.match(lines[2], /--resume mid-fail/);
});
