import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SQLITE_BUSY = 5;

// The OS drops a SQLite lock when its process dies, so a crash never blocks the next start.
export function acquireDaemonLock(stateDir) {
  const lock = new DatabaseSync(join(stateDir, 'daemon.lock'), { timeout: 200 });
  try {
    lock.exec('BEGIN EXCLUSIVE');
    return lock;
  } catch (err) {
    lock.close();
    if (err.errcode === SQLITE_BUSY) return null;
    throw err;
  }
}
