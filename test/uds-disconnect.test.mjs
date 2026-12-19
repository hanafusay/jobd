import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const daemonPath = fileURLToPath(new URL('../bin/jobd.mjs', import.meta.url));

async function request(socketPath, path) {
  const client = net.connect(socketPath);
  client.end(`GET ${path}\n\n`);
  let data = '';
  for await (const chunk of client) data += chunk;
  return data;
}

test('daemon survives a socket client that disconnects before the response', { timeout: 60_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'jobd-uds-'));
  const configDir = join(root, 'config');
  const stateDir = join(root, 'state');
  const socketPath = join(stateDir, 'jobd.sock');
  mkdirSync(join(configDir, 'jobs.d'), { recursive: true });
  writeFileSync(join(configDir, 'config.yaml'), 'ui:\n  port: 0\n');
  writeFileSync(join(configDir, 'profiles.yaml'), 'profiles: {}\n');

  const daemon = spawn(process.execPath, [daemonPath], {
    env: { ...process.env, JOBD_CONFIG_DIR: configDir, JOBD_STATE_DIR: stateDir },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const closed = once(daemon, 'close');
  let stderr = '';
  daemon.stderr.on('data', (chunk) => { stderr += chunk; });
  t.after(async () => {
    daemon.kill('SIGKILL');
    await closed;
    rmSync(root, { recursive: true, force: true });
  });
  while (!existsSync(socketPath)) {
    assert.equal(daemon.exitCode, null, stderr);
    await sleep(20);
  }

  daemon.kill('SIGSTOP');
  const client = net.connect(socketPath);
  await once(client, 'connect');
  await new Promise((resolve) => client.write('GET /api/jobs\n\n', resolve));
  client.destroy();
  await once(client, 'close');
  daemon.kill('SIGCONT');

  const response = await Promise.race([
    request(socketPath, '/api/health').catch((err) => err.message),
    closed.then(() => 'daemon exited'),
  ]);
  assert.match(response, /"ok":true/, stderr);
});
