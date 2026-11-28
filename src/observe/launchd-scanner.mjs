import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

export function launchAgentsDir() {
  return join(homedir(), 'Library', 'LaunchAgents');
}

function classifyLabel(label, rules = {}) {
  if (rules.selfHosted?.labels?.includes(label)) return 'self-hosted';
  if (rules.selfHosted?.prefixes?.some((p) => label.startsWith(p))) return 'self-hosted';
  if (/(?:^|\.)jobd(?:-watchdog)?$/.test(label)) return 'jobd';
  return 'third-party';
}

export function scanLaunchAgents(rules = {}) {
  const dir = launchAgentsDir();
  let files = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.plist'));
  } catch {
    return [];
  }
  return files.map((file) => {
    const label = file.replace(/\.plist$/, '');
    const xml = readFileSync(join(dir, file), 'utf8');
    return {
      label,
      path: join(dir, file),
      category: classifyLabel(label, rules),
      rawSize: xml.length,
    };
  });
}

export function launchctlList() {
  const r = spawnSync('launchctl', ['list'], { encoding: 'utf8' });
  if (r.status !== 0) return [];
  return r.stdout.split('\n').slice(1).map((line) => {
    const [pid, status, label] = line.trim().split(/\s+/);
    return { pid: pid === '-' ? null : Number(pid), status: Number(status), label };
  }).filter((x) => x.label);
}

export function mergeObserved(entries, rules) {
  const scanned = scanLaunchAgents(rules);
  const listed = launchctlList();
  const byLabel = new Map(listed.map((r) => [r.label, r]));
  return entries.map((e) => {
    if (e.source?.type !== 'launchd') return e;
    const label = e.source.label;
    const scan = scanned.find((s) => s.label === label);
    const live = byLabel.get(label);
    return {
      ...e,
      observed: {
        category: scan?.category ?? 'unknown',
        pid: live?.pid ?? null,
        status: live?.status ?? null,
        running: live?.pid != null && live.pid > 0,
      },
    };
  });
}