import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const daemonPath = fileURLToPath(new URL('../bin/jobd.mjs', import.meta.url));

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'jobd-second-'));
  const configDir = join(root, 'config');
  const stateDir = join(root, 'state');
  mkdirSync(join(configDir, 'jobs.d'), { recursive: true });
  writeFileSync(join(configDir, 'config.yaml'), 'ui:\n  port: 0\n');
  writeFileSync(join(configDir, 'profiles.yaml'), 'profiles: {}\n');
  const cleanUp = () => rmSync(root, { recursive: true, force: true });
  return { stateDir, cleanUp, env: { ...process.env, JOBD_CONFIG_DIR: configDir, JOBD_STATE_DIR: stateDir } };
}

const runDaemon = (env, ...args) => spawnSync(process.execPath, [daemonPath, ...args], { env, encoding: 'utf8', timeout: 5_000 });

test('second daemon on the same state folder exits and leaves the running daemon reachable', { timeout: 30_000 }, async (t) => {
  const { stateDir, env, cleanUp } = setup();
  const socketPath = join(stateDir, 'jobd.sock');
  const first = spawn(process.execPath, [daemonPath], { env, stdio: 'ignore' });
  t.after(async () => {
    const exited = once(first, 'exit');
    if (first.kill('SIGKILL')) await exited;
    cleanUp();
  });
  while (!existsSync(socketPath)) {
    assert.equal(first.exitCode, null);
    await sleep(20);
  }
  const { ino } = statSync(socketPath);

  const second = runDaemon(env);
  assert.equal(second.status, 1, second.stderr);
  assert.match(second.stderr, /動作中/);

  assert.equal(statSync(socketPath).ino, ino);
  const client = net.connect(socketPath);
  client.end('GET /api/health\n\n');
  let reply = '';
  for await (const chunk of client) reply += chunk;
  assert.match(reply, /"ok":true/);
});

for (const [arg, exitCode, output] of [['--help', 0, 'stdout'], ['-h', 0, 'stdout'], ['--unknown', 2, 'stderr']]) {
  test(`jobd ${arg} prints the usage without starting`, (t) => {
    const { stateDir, env, cleanUp } = setup();
    t.after(cleanUp);
    const result = runDaemon(env, arg);
    assert.equal(result.status, exitCode, result.stderr);
    assert.match(result[output], /JOBD_STATE_DIR/);
    assert.equal(existsSync(stateDir), false);
  });
}
