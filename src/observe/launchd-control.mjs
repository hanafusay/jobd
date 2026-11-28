import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

function uid() {
  return String(process.getuid?.() ?? 501);
}

function agentPlistPath(label) {
  return join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
}

export function pauseLaunchAgent(label) {
  return spawnSync('launchctl', ['bootout', `gui/${uid()}`, agentPlistPath(label)], { encoding: 'utf8' });
}

export function resumeLaunchAgent(label) {
  return spawnSync('launchctl', ['bootstrap', `gui/${uid()}`, agentPlistPath(label)], { encoding: 'utf8' });
}

export function kickstartLaunchAgent(label) {
  return spawnSync('launchctl', ['kickstart', '-k', `gui/${uid()}/${label}`], { encoding: 'utf8' });
}

export function controlObserved(entry, action) {
  if (entry.source?.type !== 'launchd') throw new Error('not a launchd observed entry');
  if (action === 'pause' && entry.source.pausable !== false) return pauseLaunchAgent(entry.source.label);
  if (action === 'resume' && entry.source.pausable !== false) return resumeLaunchAgent(entry.source.label);
  if (action === 'restart' && entry.source.restartable) return kickstartLaunchAgent(entry.source.label);
  throw new Error(`action ${action} not permitted`);
}