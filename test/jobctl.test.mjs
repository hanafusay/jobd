import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createJobdServer } from '../src/api/server.mjs';

const jobctlPath = fileURLToPath(new URL('../bin/jobctl.mjs', import.meta.url));

function temporarySocket(t) {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-ctl-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'jobd.sock');
}

function jobctl(socketPath, ...args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [jobctlPath, ...args], {
      env: { ...process.env, JOBD_SOCKET: socketPath },
      timeout: 30_000,
    }, (err, stdout, stderr) => resolve({ exitCode: err ? err.code : 0, stdout, stderr }));
  });
}

test('jobctl run waits past the 10 second limit of other commands', { timeout: 60_000 }, async (t) => {
  const socketPath = temporarySocket(t);
  const handle = async (method, path) => {
    if (path.endsWith('/run-now')) await sleep(10_500);
    if (path === '/api/jobs') await new Promise(() => {});
    return { body: { request: `${method} ${path}`, result: { status: 'ok' } } };
  };
  const server = createJobdServer({ port: 0, handle, socketPath });
  server.start();
  t.after(() => {
    server.httpServer.close();
    server.udsServer.close();
  });
  await once(server.udsServer, 'listening');

  const [{ exitCode, stdout }, list] = await Promise.all([
    jobctl(socketPath, 'run', 'example'),
    jobctl(socketPath, 'list'),
  ]);
  assert.deepEqual(list, { exitCode: 1, stdout: '', stderr: 'socket timeout\n' });
  assert.equal(exitCode, 0);
  assert.deepEqual(JSON.parse(stdout.split('\r\n\r\n')[1]), {
    request: 'POST /api/jobs/example/run-now',
    result: { status: 'ok' },
  });
});

test('jobctl fails when the daemon closes the connection without a response', async (t) => {
  const socketPath = temporarySocket(t);
  const server = net.createServer((socket) => socket.once('data', () => socket.end()));
  server.listen(socketPath);
  t.after(() => server.close());
  await once(server, 'listening');

  const { exitCode, stdout, stderr } = await jobctl(socketPath, 'run', 'example');
  assert.equal(exitCode, 1);
  assert.equal(stdout, '');
  assert.match(stderr, /without a response/);
});
