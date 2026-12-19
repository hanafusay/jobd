import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const POLL_MS = 100;
const KILL_WAIT_MS = 5_000;
const PS_TIMEOUT_MS = 5_000;

export function readProcessIdentity(pid) {
  const result = spawnSync('/bin/ps', ['-o', 'pgid=,lstart=', '-p', String(pid)], {
    env: { LC_ALL: 'C', TZ: 'UTC' },
    encoding: 'utf8',
    timeout: PS_TIMEOUT_MS,
  });
  if (result.error) throw result.error;
  const identity = result.stdout.trim();
  if (identity) return identity;
  if (result.status === 1) return null;
  throw new Error(`ps failed for pid ${pid}: ${result.stderr.trim() || result.signal}`);
}

function isGroupRunning({ pid, identity }) {
  const current = readProcessIdentity(pid);
  if (current !== null) return current === identity;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
}

export async function stopIdentifiedGroup(leader, signal, graceMs) {
  const { pid, identity } = leader;
  if (readProcessIdentity(pid) !== identity) return;
  for (const [sig, waitMs] of [[signal, graceMs], ['SIGKILL', KILL_WAIT_MS]]) {
    if (!isGroupRunning(leader)) return;
    try {
      process.kill(-pid, sig);
    } catch (err) {
      if (err.code !== 'ESRCH') console.error('[jobd] signal', sig, pid, err.message);
    }
    for (const deadline = Date.now() + waitMs; Date.now() < deadline; await sleep(POLL_MS)) {
      if (!isGroupRunning(leader)) return;
    }
  }
  throw new Error(`process group ${pid} is still running after SIGKILL`);
}
