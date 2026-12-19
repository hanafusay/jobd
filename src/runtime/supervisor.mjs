import { spawn } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect as netConnect } from 'node:net';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import {
  initialServiceState,
  recordExit,
  recordHealth,
  recordStableRunning,
  recordStart,
  shouldRestartNow,
  serializeServiceMeta,
  hydrateServiceMeta,
} from '../core/service-fsm.mjs';
import { expandProfile } from '../core/schema.mjs';
import { buildMinimalEnv } from './process-runner.mjs';
import { readProcessIdentity, stopIdentifiedGroup } from './process-identity.mjs';

const execFileAsync = promisify(execFile);
const PROCESSES_KEY = 'service-processes';

function httpLikeHealth(url, timeoutMs) {
  return new Promise((resolve) => {
    const req = (url.startsWith('https:') ? httpsRequest : httpRequest)(url, { method: 'GET', timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 400);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}

function tcpHealth(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const sock = netConnect({ host, port, timeout: timeoutMs }, () => {
      sock.end();
      resolve(true);
    });
    sock.on('error', () => resolve(false));
    sock.on('timeout', () => { sock.destroy(); resolve(false); });
  });
}

export function createSupervisor(ctx) {
  const { db, stateDir, getProfiles, getServices, notifyFailure, store } = ctx;
  const resolveProfiles = () => (typeof getProfiles === 'function' ? getProfiles() : getProfiles);
  const { getServiceState, upsertServiceState, appendLog, ensureLogDir, serviceLogPath, getKv, setKv } = store;
  const children = new Map();
  const childLogs = new Map();
  const ownedChildren = new Map();
  const generations = new Map();
  const stopping = new Map();
  const lastHealthTick = new Map();
  const stoppingLeftovers = new Map();
  let leftovers = getKv(db, PROCESSES_KEY) ?? [];
  let ticking = false;
  let shuttingDown = false;

  function metaKey(id) { return `service-meta:${id}`; }

  function loadState(serviceId) {
    const row = getServiceState(db, serviceId);
    const meta = getKv(db, metaKey(serviceId)) ?? {};
    if (!row) return initialServiceState();
    const state = hydrateServiceMeta(row, meta);
    if (['running', 'unhealthy'].includes(row.state) && !children.has(serviceId)) {
      return { ...state, state: 'stopped', pid: null };
    }
    return state;
  }

  function persist(serviceId, state) {
    setKv(db, metaKey(serviceId), serializeServiceMeta(state));
    upsertServiceState(db, serviceId, {
      state: state.state,
      pid: state.pid,
      started_at_ms: state.startedAtMs,
      restart_count: state.restartCount,
      consecutive_failures: state.consecutiveFailures,
      last_exit_code: state.lastExitCode,
      last_health_status: state.lastHealthStatus,
      last_health_checked_at_ms: state.lastHealthCheckedAtMs,
    });
  }

  function persistProcesses() {
    const owned = [...childLogs.values()].map((binding) => binding.process).filter(Boolean);
    setKv(db, PROCESSES_KEY, [...leftovers, ...owned]);
  }

  function identifyProcess(serviceId, pid) {
    try {
      const identity = pid && readProcessIdentity(pid);
      return identity ? { serviceId, pid, identity } : null;
    } catch (err) {
      console.error('[jobd] supervisor identify', serviceId, err.message);
      return null;
    }
  }

  function stopSettings(service) {
    return { signal: service?.stop?.signal ?? 'SIGTERM', graceMs: (service?.stop?.graceSeconds ?? 10) * 1000 };
  }

  async function stopLeftover(leftover) {
    const { serviceId, pid } = leftover;
    const findService = () => getServices().find((entry) => entry.id === serviceId);
    const { signal, graceMs } = stopSettings(findService());
    try {
      await stopIdentifiedGroup(leftover, signal, graceMs);
    } catch (err) {
      console.error('[jobd] supervisor leftover', serviceId, pid, err.message);
      return;
    }
    leftovers = leftovers.filter((entry) => entry !== leftover);
    persistProcesses();
    if (!children.has(serviceId)) persist(serviceId, loadState(serviceId));
    const service = findService();
    if (service) startIfDue(service);
  }

  function stopLeftovers(targets) {
    return Promise.all(targets.map((leftover) => {
      if (!stoppingLeftovers.has(leftover)) {
        stoppingLeftovers.set(leftover, stopLeftover(leftover).finally(() => stoppingLeftovers.delete(leftover)));
      }
      return stoppingLeftovers.get(leftover);
    }));
  }

  function leftoversOf(serviceId) {
    return leftovers.filter((leftover) => leftover.serviceId === serviceId);
  }

  function startService(service) {
    if (!service.enabled || shuttingDown) return { skipped: true };
    if (leftoversOf(service.id).length > 0) return { skipped: true, reason: 'previous-process-running' };
    const exec = expandProfile(service.exec, resolveProfiles());
    const generation = generations.get(service.id) ?? 0;
    const binding = { serviceId: service.id, generation, logPath: serviceLogPath(stateDir, service.id) };
    ensureLogDir(binding.logPath.replace(/\/[^/]+$/, ''));
    const resultFile = `/tmp/jobd-svc-${service.id}.json`;
    const env = buildMinimalEnv(exec, resultFile);
    const argv = exec.command ?? [];
    const out = openSync(binding.logPath, 'a');
    const child = spawn(argv[0], argv.slice(1), {
      cwd: exec.cwd ?? process.cwd(),
      env,
      detached: true,
      stdio: ['ignore', out, out],
    });
    closeSync(out);
    child.unref();
    binding.process = identifyProcess(service.id, child.pid);
    childLogs.set(child, binding);
    const owned = ownedChildren.get(service.id) ?? new Set();
    owned.add(child);
    ownedChildren.set(service.id, owned);
    children.set(service.id, child);
    persistProcesses();
    let state = loadState(service.id);
    state = recordStart(state, child.pid);
    persist(service.id, state);
    appendLog(binding.logPath, `[${new Date().toISOString()}] started pid=${child.pid}`);

    child.on('error', (err) => {
      appendLog(binding.logPath, `[${new Date().toISOString()}] spawn error: ${err.message}`);
    });

    child.on('exit', (code, signal) => {
      const stillCurrent = children.get(service.id) === child;
      childLogs.delete(child);
      persistProcesses();
      const owned = ownedChildren.get(service.id);
      owned?.delete(child);
      if (owned?.size === 0) ownedChildren.delete(service.id);
      const stopReason = stopping.get(child);
      stopping.delete(child);
      if (!stillCurrent || (generations.get(service.id) ?? 0) !== generation) {
        if (stillCurrent) children.delete(service.id);
        if (!stopReason && (code !== 0 || signal)) notifyFailure?.({ service, code, signal, logPath: binding.logPath });
        return;
      }
      children.delete(service.id);
      state = recordExit(state, code ?? 1, service.restart, Date.now(), stopReason != null);
      if (stopReason === 'shutdown') state.intentionalStop = false;
      persist(service.id, state);
      if (state.state === 'crash_loop') notifyFailure?.({ service, code, logPath: binding.logPath });
    });
    return { pid: child.pid };
  }

  function startIfDue(service, state = loadState(service.id), now = Date.now()) {
    if (!service.autostart || currentChild(service.id) || !shouldRestartNow(state, now)) return false;
    startService(service);
    return true;
  }

  async function requestStart(service) {
    const leftover = leftoversOf(service.id);
    if (leftover.length === 0) return startService(service);
    const generation = currentGeneration(service.id);
    persist(service.id, { ...loadState(service.id), intentionalStop: false });
    await stopLeftovers(leftover);
    const current = getServices().find((entry) => entry.id === service.id);
    if (!current || currentGeneration(service.id) !== generation) return { skipped: true, reason: 'service-replaced' };
    if (loadState(service.id).intentionalStop) return { skipped: true, reason: 'stopped' };
    const child = currentChild(service.id);
    return child ? { pid: child.pid } : startService(current);
  }

  function currentGeneration(serviceId) {
    return generations.get(serviceId) ?? 0;
  }

  function currentChild(serviceId) {
    const child = children.get(serviceId);
    const binding = child && childLogs.get(child);
    if (!binding || binding.generation !== currentGeneration(serviceId)) return null;
    return child;
  }

  function retargetServiceLog(serviceId, archivedPath) {
    generations.set(serviceId, (generations.get(serviceId) ?? 0) + 1);
    persist(serviceId, initialServiceState());
    lastHealthTick.delete(serviceId);
    const livePath = serviceLogPath(stateDir, serviceId);
    for (const binding of childLogs.values()) {
      if (binding.serviceId === serviceId && binding.logPath === livePath) binding.logPath = archivedPath;
    }
  }

  async function healthCheck(service) {
    const hc = service.healthcheck;
    if (!hc) return true;
    if (hc.type === 'http') return httpLikeHealth(hc.url, hc.timeoutSeconds * 1000);
    if (hc.type === 'tcp') return tcpHealth(hc.host, hc.port, hc.timeoutSeconds * 1000);
    if (hc.type === 'command') {
      try {
        await execFileAsync(hc.command[0], hc.command.slice(1), { timeout: hc.timeoutSeconds * 1000 });
        return true;
      } catch {
        return false;
      }
    }
    return true;
  }

  function signalChild(child, sig, graceMs, reason) {
    stopping.set(child, reason);
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      let timer;
      child.once('exit', () => { clearTimeout(timer); resolve(); });
      try { process.kill(-child.pid, sig); } catch {
        try { child.kill(sig); } catch { /* noop */ }
      }
      timer = setTimeout(() => {
        try { process.kill(-child.pid, 'SIGKILL'); } catch {
          try { child.kill('SIGKILL'); } catch { /* child exit completes the stop */ }
        }
      }, graceMs).unref?.();
    });
  }

  async function stopService(serviceId, service, reason = 'user') {
    const { signal, graceMs } = stopSettings(service);
    const owned = [...(ownedChildren.get(serviceId) ?? [])];
    if (reason !== 'shutdown') {
      const state = loadState(serviceId);
      persist(serviceId, { ...state, state: 'stopped', pid: null, intentionalStop: true });
    }
    const leftover = leftoversOf(serviceId);
    if (owned.length === 0 && leftover.length === 0) return { ok: true, absent: true };
    await Promise.all([
      stopLeftovers(leftover),
      ...owned.map((child) => signalChild(child, signal, graceMs, reason)),
    ]);
    for (const child of owned) {
      if (children.get(serviceId) === child) children.delete(serviceId);
    }
    return { ok: true };
  }

  async function restartService(serviceId, service) {
    const generation = generations.get(serviceId) ?? 0;
    await stopService(serviceId, service);
    const current = getServices().find((entry) => entry.id === serviceId);
    if (!current || (generations.get(serviceId) ?? 0) !== generation) {
      return { skipped: true, reason: 'service-replaced' };
    }
    return startService(current);
  }

  async function tick(now = Date.now()) {
    if (ticking || shuttingDown) return;
    ticking = true;
    try {
      stopLeftovers(leftovers).catch((err) => console.error('[jobd] supervisor leftovers', err));
      const services = getServices().filter((s) => s.kind === 'service' && s.enabled);
      for (const entry of services) {
        const svc = getServices().find((service) => service.id === entry.id);
        if (!svc?.enabled) continue;
        let state = loadState(svc.id);
        state = recordStableRunning(state, 60_000, now);
        if (startIfDue(svc, state, now)) continue;
        const child = currentChild(svc.id);
        if (svc.healthcheck && child) {
          const interval = (svc.healthcheck.intervalSeconds ?? 60) * 1000;
          const last = lastHealthTick.get(svc.id) ?? 0;
          if (now - last < interval) continue;
          lastHealthTick.set(svc.id, now);
          const logBinding = childLogs.get(child);
          const checkedLogPath = logBinding?.logPath;
          const checkedGeneration = logBinding?.generation;
          const healthy = await healthCheck(svc);
          if (children.get(svc.id) !== child || logBinding?.logPath !== checkedLogPath || logBinding?.generation !== checkedGeneration || checkedGeneration !== currentGeneration(svc.id)) continue;
          state = recordHealth(state, healthy, now);
          persist(svc.id, state);
          if (!healthy && svc.healthcheck.onUnhealthy === 'restart') {
            await restartService(svc.id, svc);
          } else if (!healthy) {
            notifyFailure?.({ service: svc, unhealthy: true, logPath: logBinding?.logPath });
          }
        }
      }
    } finally {
      ticking = false;
    }
  }

  async function stopAll() {
    shuttingDown = true;
    const ids = new Set([...ownedChildren.keys(), ...leftovers.map((leftover) => leftover.serviceId)]);
    for (const svc of getServices()) {
      if (svc.kind === 'service') ids.add(svc.id);
    }
    for (const id of ids) {
      const service = getServices().find((entry) => entry.id === id);
      await stopService(id, service, 'shutdown');
    }
  }

  return { tick, startService, requestStart, stopService, restartService, stopAll, retargetServiceLog, children };
}