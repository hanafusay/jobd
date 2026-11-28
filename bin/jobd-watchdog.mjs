#!/usr/bin/env node
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { notifyMacos } from '../src/notify/macos.mjs';

const stateDir = process.env.JOBD_STATE_DIR ?? join(homedir(), '.local', 'state', 'jobd');
const hbPath = join(stateDir, 'heartbeat');
const maxAgeMs = 3 * 60 * 1000;

function readHeartbeat() {
  if (!existsSync(hbPath)) return null;
  const text = readFileSync(hbPath, 'utf8').trim();
  const ts = Number(text);
  return Number.isFinite(ts) ? ts : null;
}

const ts = readHeartbeat();
const now = Date.now();
if (ts == null || now - ts > maxAgeMs) {
  notifyMacos({
    title: 'jobd watchdog',
    message: ts == null ? 'heartbeat missing' : `heartbeat stale (${Math.round((now - ts) / 1000)}s)`,
  });
  process.exit(2);
}
console.log('heartbeat ok');