import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdirSync, writeFileSync, unlinkSync, chmodSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

const UI_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'ui');

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(data),
  });
  res.end(data);
}

function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\//, '');
  const file = join(UI_ROOT, rel);
  const rootWithSep = UI_ROOT.endsWith(sep) ? UI_ROOT : `${UI_ROOT}${sep}`;
  if (!file.startsWith(rootWithSep)) {
    res.writeHead(404); res.end('not found'); return;
  }
  if (!existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404); res.end('not found'); return;
  }
  const ext = file.endsWith('.css') ? 'text/css'
    : file.endsWith('.js') ? 'text/javascript'
      : file.endsWith('.svg') ? 'image/svg+xml'
        : 'text/html';
  res.writeHead(200, { 'content-type': `${ext}; charset=utf-8` });
  res.end(readFileSync(file));
}

function validateMutatingRequest(req, hostHeader) {
  const host = hostHeader?.split(':')[0];
  if (host !== '127.0.0.1' && host !== 'localhost') return false;
  const origin = req.headers?.origin;
  if (!origin) return req.headers?.['x-jobd-request'] === '1';
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return null;
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return null;
  return JSON.parse(text);
}

export function defaultStateDir() {
  return join(homedir(), '.local', 'state', 'jobd');
}

export function defaultSocketPath(stateDir = defaultStateDir()) {
  return join(stateDir, 'jobd.sock');
}

export function createJobdServer({ host = '127.0.0.1', port = 18770, handle, socketPath = null }) {
  const httpServer = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${host}`);
      if (url.pathname.startsWith('/api/')) {
        const mutating = req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE';
        if (mutating && !validateMutatingRequest(req, req.headers.host)) {
          json(res, 403, { error: 'forbidden' });
          return;
        }
        let body = null;
        if (mutating) {
          try {
            body = await readJsonBody(req);
          } catch {
            json(res, 400, { error: 'invalid json body' });
            return;
          }
        }
        const out = await handle(req.method, url.pathname, {
          query: Object.fromEntries(url.searchParams),
          headers: req.headers,
          body,
        });
        json(res, out.status ?? 200, out.body ?? out);
        return;
      }
      serveStatic(res, url.pathname);
    } catch (err) {
      json(res, 500, { error: err.message });
    }
  });

  let udsServer = null;
  if (socketPath) {
    mkdirSync(dirname(socketPath), { recursive: true });
    udsServer = net.createServer((socket) => {
      socket.on('error', (err) => console.error('[jobd] socket client', err.message));
      let buf = '';
      socket.on('data', async (chunk) => {
        buf += chunk.toString('utf8');
        const idx = buf.indexOf('\n\n');
        if (idx < 0) return;
        const head = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const [line, ...rest] = head.split('\n');
        const [method, path] = line.split(' ');
        const headers = Object.fromEntries(rest.filter(Boolean).map((h) => {
          const i = h.indexOf(': ');
          return i >= 0 ? [h.slice(0, i), h.slice(i + 2)] : [h, ''];
        }));
        try {
          const out = await handle(method, path, { headers });
          const payload = `HTTP/1.1 ${out.status ?? 200} OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n${JSON.stringify(out.body ?? out)}`;
          socket.end(payload);
        } catch (err) {
          socket.end(`HTTP/1.1 500 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n${JSON.stringify({ error: err.message })}`);
        }
      });
    });
    try { if (existsSync(socketPath)) unlinkSync(socketPath); } catch { /* noop */ }
    udsServer.listen(socketPath, () => {
      try { chmodSync(socketPath, 0o600); } catch { /* noop */ }
    });
  }

  function start() {
    httpServer.listen(port, host);
    return { httpServer, udsServer, host, port, socketPath };
  }

  function touchHeartbeat(stateDir) {
    const hb = join(stateDir, 'heartbeat');
    mkdirSync(dirname(hb), { recursive: true });
    writeFileSync(hb, `${Date.now()}\n`);
  }

  return { start, touchHeartbeat, httpServer, udsServer };
}