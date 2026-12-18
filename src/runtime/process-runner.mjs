import { spawn } from 'node:child_process';
import { createWriteStream, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { envelopeToRunFields, readResultEnvelope } from './result-envelope.mjs';
import { startAwakeTimer } from './awake-timer.mjs';

const MIN_ENV_KEYS = ['PATH', 'HOME', 'LANG', 'TZ', 'USER', 'SHELL', 'JOBD_RESULT_FILE'];

function parseEnvFile(path, keys) {
  const content = readFileSync(path, 'utf8');
  const out = {};
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 0) continue;
    const k = trimmed.slice(0, eq).trim();
    let v = trimmed.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!keys || keys.includes(k)) out[k] = v;
  }
  return out;
}

export function buildMinimalEnv(exec, resultFile) {
  const env = {};
  for (const k of MIN_ENV_KEYS) {
    if (process.env[k] != null) env[k] = process.env[k];
  }
  if (exec.envFile) {
    Object.assign(env, parseEnvFile(exec.envFile.path, exec.envFile.keys));
  }
  if (exec.env) Object.assign(env, exec.env);
  env.JOBD_RESULT_FILE = resultFile;
  return env;
}

function buildArgv(exec) {
  const base = exec.wrapper ? [...exec.wrapper, ...(exec.command ?? [])] : [...(exec.command ?? [])];
  if (exec.preventSleep) return ['/usr/bin/caffeinate', '-i', ...base];
  return base;
}

export function runExecSpec(exec, {
  cwd = process.cwd(),
  timeoutSeconds = null,
  stdin = null,
  dryRun = false,
  logPath = null,
} = {}) {
  if (dryRun) {
    return Promise.resolve({
      dryRun: true,
      argv: buildArgv(exec),
      cwd,
      envKeys: Object.keys(buildMinimalEnv(exec, '/tmp/jobd-result.json')),
    });
  }

  const tempDir = mkdtempSync(join(tmpdir(), 'jobd-res-'));
  const resultFile = join(tempDir, `${randomUUID()}.json`);
  const argv = buildArgv(exec);
  const env = buildMinimalEnv(exec, resultFile);
  const logStream = logPath ? createWriteStream(logPath, { flags: 'a' }) : null;

  return new Promise((resolve) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    let timedOut = false;
    let timer;
    if (timeoutSeconds != null && timeoutSeconds > 0) {
      timer = startAwakeTimer(timeoutSeconds * 1000, () => {
        timedOut = true;
        try { process.kill(-child.pid, 'SIGKILL'); } catch {
          try { child.kill('SIGKILL'); } catch { /* noop */ }
        }
      });
    }
    if (stdin) {
      child.stdin.write(stdin);
      child.stdin.end();
    } else child.stdin.end();

    const pump = (chunk, label) => {
      const s = chunk.toString();
      logStream?.write(`[${label}] ${s}`);
      return s;
    };
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += pump(c, 'out'); });
    child.stderr.on('data', (c) => { stderr += pump(c, 'err'); });
    child.on('error', (err) => {
      timer?.();
      logStream?.end();
      rmSync(tempDir, { recursive: true, force: true });
      resolve({
        pid: child.pid,
        exitCode: 127,
        signal: null,
        stdout,
        stderr: `${stderr}\n${err.message}`,
        timedOut,
        status: 'error',
        zero_side_effect: false,
      });
    });
    child.on('close', (code, signal) => {
      timer?.();
      logStream?.end();
      const envelope = exec.resultProtocol === 'envelope-file' ? readResultEnvelope(resultFile) : null;
      rmSync(tempDir, { recursive: true, force: true });
      const base = {
        pid: child.pid,
        exitCode: timedOut ? 124 : code,
        signal: timedOut ? 'TIMEOUT' : signal,
        stdout,
        stderr,
        timedOut,
      };
      if (envelope) resolve({ ...base, ...envelopeToRunFields(envelope), envelope });
      else {
        resolve({
          ...base,
          status: code === 0 && !timedOut ? 'ok' : 'error',
          zero_side_effect: false,
        });
      }
    });
  });
}

export { parseEnvFile, buildArgv };