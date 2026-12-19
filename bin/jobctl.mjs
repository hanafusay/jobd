#!/usr/bin/env node
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createConfigStore, defaultConfigDir } from '../src/store/config-store.mjs';

const socketPath = process.env.JOBD_SOCKET
  ?? join(process.env.JOBD_STATE_DIR ?? join(homedir(), '.local', 'state', 'jobd'), 'jobd.sock');

function usage() {
  console.log(`jobctl <status|list|run|dry-run|start|stop|pause|resume|logs|validate|reload> [id]`);
}

function socketRequest(method, path, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    const sock = connect(socketPath);
    const timer = timeoutMs && setTimeout(() => {
      sock.destroy();
      reject(new Error('socket timeout'));
    }, timeoutMs);
    let data = '';
    sock.on('connect', () => {
      sock.write(`${method} ${path}\n\n`);
    });
    sock.on('data', (c) => { data += c; });
    sock.on('end', () => {
      clearTimeout(timer);
      if (data) resolve(data);
      else reject(new Error('jobd closed the connection without a response'));
    });
    sock.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

const [,, cmd, id] = process.argv;
if (!cmd) { usage(); process.exit(1); }

const encId = id ? encodeURIComponent(id) : '';

try {
  if (cmd === 'validate') {
    const store = createConfigStore(process.env.JOBD_CONFIG_DIR ?? defaultConfigDir());
    const out = store.validateAll();
    console.log(JSON.stringify(out, null, 2));
    process.exit(0);
  }
  if (cmd === 'status') {
    const raw = await socketRequest('GET', '/api/health');
    console.log(raw);
    process.exit(0);
  }
  const map = {
    list: ['GET', '/api/jobs'],
    run: ['POST', `/api/jobs/${encId}/run-now`],
    'dry-run': ['POST', `/api/jobs/${encId}/dry-run`],
    pause: ['POST', `/api/jobs/${encId}/pause`],
    resume: ['POST', `/api/jobs/${encId}/resume`],
    start: ['POST', `/api/services/${encId}/start`],
    stop: ['POST', `/api/services/${encId}/stop`],
    logs: ['GET', `/api/logs/${encId}`],
    reload: ['POST', '/api/reload'],
  };
  const spec = map[cmd];
  if (!spec) { usage(); process.exit(1); }
  if (['run', 'dry-run', 'pause', 'resume', 'start', 'stop', 'logs'].includes(cmd) && !id) {
    console.error('id required');
    process.exit(1);
  }
  const raw = await socketRequest(spec[0], spec[1], cmd === 'run' ? null : undefined);
  console.log(raw);
} catch (err) {
  console.error(err.message);
  process.exit(1);
}