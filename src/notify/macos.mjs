import { spawnSync } from 'node:child_process';

export function notifyMacos({ title, message }) {
  const r = spawnSync('osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '--', title, message], {
    encoding: 'utf8',
  });
  return { ok: r.status === 0, stderr: r.stderr };
}