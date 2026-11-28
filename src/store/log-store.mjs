import { appendFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, dirname, relative, resolve, sep } from 'node:path';

const SAFE_SERVICE_ID = /^[A-Za-z0-9._:-]+$/;
const ARCHIVE_STAMP = /^[0-9]+-[0-9a-f-]{36}$/i;

export function isSafeServiceId(id) {
  return typeof id === 'string' && id !== '.' && id !== '..' && SAFE_SERVICE_ID.test(id);
}

export function ensureLogDir(dir) {
  mkdirSync(dir, { recursive: true });
}

export function appendLog(logPath, line) {
  ensureLogDir(join(logPath, '..'));
  appendFileSync(logPath, `${line}\n`, 'utf8');
}

export function tailLog(logPath, maxLines = 200) {
  try {
    const text = readFileSync(logPath, 'utf8');
    const lines = text.trimEnd().split('\n');
    return lines.slice(-maxLines).join('\n');
  } catch {
    return '';
  }
}

export function rotateBySize(logPath, maxBytes = 5 * 1024 * 1024, keep = 3) {
  try {
    const st = statSync(logPath);
    if (st.size < maxBytes) return;
    for (let i = keep; i >= 1; i--) {
      const src = i === 1 ? logPath : `${logPath}.${i - 1}`;
      const dst = `${logPath}.${i}`;
      try {
        renameSync(src, dst);
      } catch {
        /* missing generation */
      }
    }
    writeFileSync(logPath, '', 'utf8');
  } catch {
    /* no file yet */
  }
}

export function rotateOldLogs(dir, maxAgeDays = 30) {
  ensureLogDir(dir);
  const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    try {
      if (statSync(p).mtimeMs < cutoff) renameSync(p, `${p}.old`);
    } catch {
      /* skip */
    }
  }
}

export function jobLogPath(stateDir, jobId, runId) {
  return join(stateDir, 'logs', 'jobs', jobId, `${runId}.log`);
}

export function serviceLogPath(stateDir, serviceId, stream = 'combined.log') {
  return join(stateDir, 'logs', 'services', serviceId, stream);
}

export function boundServiceLogPath(stateDir, serviceId) {
  if (!isSafeServiceId(serviceId)) return null;
  return serviceLogPath(stateDir, serviceId);
}

function isInside(root, target) {
  const rel = relative(resolve(root), resolve(target));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function pathStaysInRoot(root, target) {
  const resolvedRoot = resolve(root);
  const resolvedTarget = resolve(target);
  if (!isInside(resolvedRoot, resolvedTarget)) return false;
  let current = resolvedTarget;
  while (current !== resolvedRoot) {
    try {
      if (lstatSync(current).isSymbolicLink()) return false;
    } catch (err) {
      if (err.code !== 'ENOENT') return false;
    }
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
  return true;
}

export function ownedServiceLogFile(stateDir, notification) {
  const serviceId = notification?.service_id;
  if (!isSafeServiceId(serviceId)) return null;
  const stored = typeof notification.log_path === 'string' && notification.log_path !== ''
    ? notification.log_path
    : serviceLogPath(stateDir, serviceId);
  const live = serviceLogPath(stateDir, serviceId);
  if (resolve(stored) === resolve(live)) return live;
  const archiveRoot = join(stateDir, 'logs', 'service-archives', serviceId);
  const resolved = resolve(stored);
  if (!isInside(archiveRoot, resolved)) return null;
  const parts = relative(archiveRoot, resolved).split(sep);
  if (parts.length !== 2 || !ARCHIVE_STAMP.test(parts[0]) || parts[1] !== 'combined.log') return null;
  return resolved;
}

export function readOwnedServiceLog(stateDir, notification, maxLines = 200) {
  const file = ownedServiceLogFile(stateDir, notification);
  if (!file || !pathStaysInRoot(join(stateDir, 'logs'), file)) return null;
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.isSymbolicLink()) return null;
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    return null;
  }
  return tailLog(file, maxLines);
}