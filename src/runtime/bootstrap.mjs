import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function runStartupBootstrap({ server, stateDir, supervisor, scheduler }) {
  mkdirSync(stateDir, { recursive: true });
  server.touchHeartbeat(stateDir);
  writeFileSync(join(stateDir, 'heartbeat'), `${Date.now()}\n`);
  supervisor.tick().catch((err) => console.error('[jobd] supervisor bootstrap', err));
  scheduler.tick().catch((err) => console.error('[jobd] scheduler bootstrap', err));
}