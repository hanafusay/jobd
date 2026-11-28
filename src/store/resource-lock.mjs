import { closeSync, openSync, mkdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const STALE_MS = 30_000;

export function defaultLockDir(stateDir) {
  return join(stateDir, 'locks');
}

export function ccSlackBridgeLeasePath(bridgeDataDir, lockName) {
  const workspaceId = lockName.startsWith('repo:') ? (lockName.slice('repo:'.length) || 'default') : lockName;
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(workspaceId)) {
    throw new Error(`invalid workspace id for lease: ${workspaceId}`);
  }
  return join(bridgeDataDir, 'workspace-leases', `${workspaceId}.lease`);
}

export function resolveLockPath(stateDir, lockName, compatBridgeDataDir = null) {
  if (compatBridgeDataDir && lockName.startsWith('repo:')) {
    return ccSlackBridgeLeasePath(compatBridgeDataDir, lockName);
  }
  const safe = lockName.replace(/[^a-zA-Z0-9:_-]/g, '_');
  return join(defaultLockDir(stateDir), `${safe}.lease`);
}

function processIsAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function readLock(path) {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'));
    return { value, mtimeMs: statSync(path).mtimeMs };
  } catch {
    return null;
  }
}

function reclaimIfSafe(path, staleMs, now) {
  const current = readLock(path);
  if (!current) return false;
  const expired = now - current.mtimeMs >= staleMs;
  if (!expired || processIsAlive(current.value.pid)) return false;
  try {
    const latest = readLock(path);
    if (!latest || latest.value.token !== current.value.token) return false;
    unlinkSync(path);
    return true;
  } catch {
    return false;
  }
}

function tryCreateLock(path, now) {
  const token = randomBytes(16).toString('hex');
  let descriptor;
  try {
    mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
    descriptor = openSync(path, 'wx', 0o600);
    writeFileSync(descriptor, JSON.stringify({ pid: process.pid, token, createdAt: now }));
    closeSync(descriptor);
    return { acquired: true, token, release: () => releaseLock(path, token) };
  } catch (error) {
    if (descriptor !== undefined) closeSync(descriptor);
    if (error.code !== 'EEXIST') throw error;
    return null;
  }
}

export function tryAcquireLock(filePath, _holder, nowMs = Date.now(), staleMs = STALE_MS) {
  const created = tryCreateLock(filePath, nowMs);
  if (created) return created;
  if (reclaimIfSafe(filePath, staleMs, nowMs)) {
    const retried = tryCreateLock(filePath, nowMs);
    if (retried) return retried;
  }
  const existing = readLock(filePath);
  return { acquired: false, holder: existing?.value?.token ?? 'unknown' };
}

export async function acquireLockWithWait(filePath, { timeoutMs = 45_000, retryMs = 50, staleMs = STALE_MS, now = () => Date.now() } = {}) {
  const deadline = now() + timeoutMs;
  while (true) {
    const res = tryAcquireLock(filePath, 'wait', now(), staleMs);
    if (res.acquired) return res;
    if (now() >= deadline) return { acquired: false, reason: 'timeout' };
    await new Promise((r) => setTimeout(r, retryMs));
  }
}

export function heartbeatLock(filePath, token, nowMs = Date.now()) {
  const current = readLock(filePath);
  if (!current || current.value.token !== token) return false;
  const t = new Date(nowMs);
  utimesSync(filePath, t, t);
  return true;
}

export function releaseLock(filePath, token) {
  const current = readLock(filePath);
  if (!current || current.value.token !== token) return false;
  unlinkSync(filePath);
  return true;
}