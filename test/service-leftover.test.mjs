import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { openDatabase, setKv, upsertServiceState } from '../src/store/db.mjs';

const daemonPath = fileURLToPath(new URL('../bin/jobd.mjs', import.meta.url));
const IGNORE_SIGTERM = `process.on('SIGTERM', () => {});`;

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(check, message) {
  for (const deadline = Date.now() + 15_000; Date.now() < deadline; await sleep(20)) {
    if (await check()) return;
  }
  assert.fail(message);
}

function setup(t, { code = '', graceSeconds = 1, wrapped = false, otherServices = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'jobd-leftover-'));
  const configDir = join(root, 'config');
  const stateDir = join(root, 'state');
  const pidFile = join(root, 'pids');
  const socketPath = join(stateDir, 'jobd.sock');
  mkdirSync(join(configDir, 'jobs.d'), { recursive: true });
  writeFileSync(join(configDir, 'config.yaml'), 'ui:\n  port: 0\n');
  writeFileSync(join(configDir, 'profiles.yaml'), 'profiles: {}\n');
  const command = [
    process.execPath, '-e',
    `${code} require('fs').appendFileSync(process.argv[1], process.pid + '\\n'); setInterval(() => {}, 1000)`,
    pidFile,
  ];
  writeFileSync(join(configDir, 'jobs.d', 'services.yaml'), JSON.stringify([{
    kind: 'service', id: 'web', title: 'web', description: 'web', enabled: true, autostart: true,
    restart: { policy: 'always', minDelaySeconds: 1, maxDelaySeconds: 2, crashLoopThreshold: { failures: 3, withinSeconds: 60 } },
    stop: { signal: 'SIGTERM', graceSeconds },
    exec: { command: wrapped ? ['/bin/sh', '-c', '"$@" & wait', 'sh', ...command] : command },
  }, ...otherServices]));

  const started = () => (existsSync(pidFile) ? readFileSync(pidFile, 'utf8').trim().split('\n').map(Number) : []);
  let daemon;
  const boot = async () => {
    rmSync(socketPath, { force: true });
    daemon = spawn(process.execPath, [daemonPath], {
      env: { ...process.env, JOBD_CONFIG_DIR: configDir, JOBD_STATE_DIR: stateDir },
      stdio: 'ignore',
    });
    await until(() => existsSync(socketPath), 'daemon did not start');
  };
  const crash = async () => {
    const exited = once(daemon, 'exit');
    daemon.kill('SIGKILL');
    await exited;
  };
  const request = async (method, path) => {
    const client = net.connect(socketPath);
    client.write(`${method} ${path}\n\n`);
    let data = '';
    for await (const chunk of client) data += chunk;
    return JSON.parse(data.slice(data.indexOf('\r\n\r\n') + 4));
  };
  t.after(async () => {
    if (daemon) await crash();
    for (const pid of started().filter(isAlive)) process.kill(pid, 'SIGKILL');
    rmSync(root, { recursive: true, force: true });
  });
  return {
    stateDir, boot, crash, request, started,
    running: () => started().filter(isAlive),
    runtime: async (id = 'web') => (await request('GET', '/api/services')).find((service) => service.id === id).runtime,
  };
}

test('restarted daemon replaces the service process a crashed daemon left running', { timeout: 60_000 }, async (t) => {
  const jobd = setup(t);
  await jobd.boot();
  await until(() => jobd.running().length === 1, 'service did not start');
  const [leftover] = jobd.running();
  await jobd.crash();
  assert.equal(isAlive(leftover), true);

  await jobd.boot();
  await until(() => jobd.started().length === 2, 'service did not start again');
  const [current] = jobd.running();
  assert.deepEqual(jobd.running(), [jobd.started()[1]]);
  assert.equal((await jobd.runtime()).pid, current);

  await jobd.request('POST', '/api/services/web/restart');
  await until(() => jobd.started().length === 3, 'service did not restart');
  assert.deepEqual(jobd.running(), [jobd.started()[2]]);

  await jobd.request('POST', '/api/services/web/stop');
  await until(() => jobd.running().length === 0, 'service did not stop');
});

test('start request does not run a second process while the leftover is still stopping', { timeout: 60_000 }, async (t) => {
  const jobd = setup(t, { code: IGNORE_SIGTERM });
  await jobd.boot();
  await until(() => jobd.running().length === 1, 'service did not start');
  const [leftover] = jobd.running();
  await jobd.crash();

  await jobd.boot();
  const { pid } = await jobd.request('POST', '/api/services/web/start');
  assert.equal(isAlive(leftover), false);
  await until(() => jobd.started().length === 2, 'service did not start again');
  assert.deepEqual(jobd.running(), [pid]);
});

test('service the user was stopping when the daemon crashed ends up stopped', { timeout: 60_000 }, async (t) => {
  const jobd = setup(t, { code: IGNORE_SIGTERM });
  await jobd.boot();
  await until(() => jobd.running().length === 1, 'service did not start');
  await jobd.request('POST', '/api/services/web/stop');
  await jobd.crash();
  assert.equal(jobd.running().length, 1);

  await jobd.boot();
  await until(() => jobd.running().length === 0, 'leftover survived');
  assert.equal(jobd.started().length, 1);
  assert.equal((await jobd.runtime()).state, 'stopped');
});

test('start requested while a stopped service is still exiting after a crash runs the service', { timeout: 60_000 }, async (t) => {
  const jobd = setup(t, { code: IGNORE_SIGTERM });
  await jobd.boot();
  await until(() => jobd.running().length === 1, 'service did not start');
  await jobd.request('POST', '/api/services/web/stop');
  await jobd.crash();

  await jobd.boot();
  await jobd.request('POST', '/api/services/web/start');
  await until(() => jobd.started().length === 2, 'requested start was lost');
  assert.deepEqual(jobd.running(), [jobd.started()[1]]);
});

test('leftover worker that outlives its wrapper is stopped before the service starts again', { timeout: 60_000 }, async (t) => {
  const jobd = setup(t, { code: IGNORE_SIGTERM, wrapped: true });
  await jobd.boot();
  await until(() => jobd.running().length === 1, 'service did not start');
  await jobd.crash();

  await jobd.boot();
  await until(() => jobd.started().length === 2, 'service did not start again');
  assert.deepEqual(jobd.running(), [jobd.started()[1]]);
});

test('slow leftover does not delay other services', { timeout: 60_000 }, async (t) => {
  const other = {
    kind: 'service', id: 'other', title: 'other', description: 'other', enabled: true, autostart: true,
    restart: { policy: 'always', minDelaySeconds: 1, maxDelaySeconds: 2, crashLoopThreshold: { failures: 3, withinSeconds: 60 } },
    stop: { signal: 'SIGTERM', graceSeconds: 1 },
    exec: { command: ['/bin/sleep', '600'] },
  };
  const jobd = setup(t, { code: IGNORE_SIGTERM, graceSeconds: 10, otherServices: [other] });
  let otherPid;
  t.after(() => { if (isAlive(otherPid)) process.kill(otherPid, 'SIGKILL'); });
  await jobd.boot();
  await until(() => jobd.running().length === 1, 'service did not start');
  const leftover = jobd.running();
  const before = (await jobd.runtime('other')).pid;
  otherPid = before;
  await jobd.crash();

  await jobd.boot();
  await until(async () => {
    const { state, pid } = await jobd.runtime('other');
    if (state !== 'running' || pid === before) return false;
    otherPid = pid;
    return true;
  }, 'other service did not start again');
  assert.equal(isAlive(before), false);
  assert.deepEqual(jobd.running(), leftover);
});

test('service that was unhealthy when the daemon crashed starts again', { timeout: 60_000 }, async (t) => {
  const jobd = setup(t);
  const db = openDatabase(join(jobd.stateDir, 'state.db'));
  upsertServiceState(db, 'web', {
    state: 'unhealthy', pid: null, started_at_ms: 1, restart_count: 0, consecutive_failures: 0,
    last_exit_code: null, last_health_status: 'unhealthy', last_health_checked_at_ms: 1,
  });
  db.close();
  await jobd.boot();
  await until(() => jobd.running().length === 1, 'unhealthy service did not start');
});

test('unrelated process that reuses a recorded pid is left alone', { timeout: 60_000 }, async (t) => {
  const jobd = setup(t);
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  t.after(() => unrelated.kill('SIGKILL'));
  const db = openDatabase(join(jobd.stateDir, 'state.db'));
  upsertServiceState(db, 'web', {
    state: 'running', pid: unrelated.pid, started_at_ms: 1, restart_count: 0, consecutive_failures: 0,
    last_exit_code: null, last_health_status: null, last_health_checked_at_ms: null,
  });
  setKv(db, 'service-processes', [
    { serviceId: 'web', pid: unrelated.pid, identity: `${unrelated.pid} Thu Jan  1 00:00:00 1970` },
  ]);
  db.close();

  await jobd.boot();
  await until(() => jobd.running().length === 1, 'service did not start');
  assert.equal(isAlive(unrelated.pid), true);
  assert.equal(unrelated.signalCode, null);
});
