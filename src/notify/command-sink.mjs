import { spawnSync } from 'node:child_process';

export function runCommandSink(spec, payload) {
  if (!spec?.command?.length) return { skipped: true };
  const body = JSON.stringify(payload);
  const r = spawnSync(spec.command[0], spec.command.slice(1), {
    input: body,
    encoding: 'utf8',
    env: process.env,
  });
  return { ok: r.status === 0, status: r.status, stderr: r.stderr };
}