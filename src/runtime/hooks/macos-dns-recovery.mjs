import { spawnSync } from 'node:child_process';
import { lookup, resolve4 } from 'node:dns/promises';

const RATE_LIMIT_MS = 10 * 60 * 1000;

export function shouldAttemptDnsRecovery(lastRunMs, nowMs = Date.now()) {
  if (lastRunMs == null) return true;
  return nowMs - lastRunMs >= RATE_LIMIT_MS;
}

export async function probeDnsBroken(host = 'example.com') {
  try {
    await lookup(host);
    return false;
  } catch {
    try {
      await resolve4(host);
      return true;
    } catch {
      return false;
    }
  }
}

export async function runDnsRecovery({ dryRun = false } = {}) {
  const broken = await probeDnsBroken();
  if (!broken && !dryRun) return { ok: true, skipped: true, reason: 'dns-ok' };
  if (dryRun) {
    return { dryRun: true, broken, commands: ['/usr/bin/dscacheutil -flushcache', '/usr/bin/killall -HUP mDNSResponder'] };
  }
  const flush = spawnSync('/usr/bin/dscacheutil', ['-flushcache'], { encoding: 'utf8' });
  const hup = spawnSync('/usr/bin/killall', ['-HUP', 'mDNSResponder'], { encoding: 'utf8' });
  return { ok: flush.status === 0 && hup.status === 0, flush, hup, broken };
}