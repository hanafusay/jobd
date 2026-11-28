export const ServiceState = {
  STOPPED: 'stopped',
  STARTING: 'starting',
  RUNNING: 'running',
  UNHEALTHY: 'unhealthy',
  BACKOFF: 'backoff',
  CRASH_LOOP: 'crash_loop',
};

export function initialServiceState() {
  return {
    state: ServiceState.STOPPED,
    pid: null,
    startedAtMs: null,
    restartCount: 0,
    consecutiveFailures: 0,
    lastExitCode: null,
    lastHealthStatus: null,
    lastHealthCheckedAtMs: null,
    backoffUntilMs: null,
    recentFailureTimes: [],
    intentionalStop: false,
  };
}

export function recordStart(state, pid, nowMs = Date.now()) {
  return {
    ...state,
    state: ServiceState.RUNNING,
    pid,
    startedAtMs: nowMs,
    backoffUntilMs: null,
    intentionalStop: false,
  };
}

export function recordStableRunning(state, stableMs, nowMs = Date.now()) {
  if (!state.startedAtMs || nowMs - state.startedAtMs < stableMs) return state;
  return { ...state, consecutiveFailures: 0, recentFailureTimes: [] };
}

export function recordExit(state, exitCode, restart, nowMs = Date.now(), intentional = false) {
  if (intentional || (restart.policy === 'on-failure' && exitCode === 0)) {
    return {
      ...state,
      state: ServiceState.STOPPED,
      pid: null,
      lastExitCode: exitCode,
      backoffUntilMs: null,
      intentionalStop: intentional,
    };
  }
  const failures = [...(state.recentFailureTimes ?? []), nowMs].filter(
    (t) => nowMs - t <= restart.crashLoopThreshold.withinSeconds * 1000,
  );
  const consecutiveFailures = state.consecutiveFailures + 1;
  const crashLoop = failures.length >= restart.crashLoopThreshold.failures;
  const nextState = crashLoop
    ? ServiceState.CRASH_LOOP
    : restart.policy === 'never'
      ? ServiceState.STOPPED
      : ServiceState.BACKOFF;
  const delayMs = computeBackoffMs(consecutiveFailures, restart);
  return {
    ...state,
    state: nextState,
    pid: null,
    consecutiveFailures,
    lastExitCode: exitCode,
    recentFailureTimes: failures,
    backoffUntilMs: nextState === ServiceState.BACKOFF ? nowMs + delayMs : null,
    restartCount: state.restartCount + (nextState === ServiceState.BACKOFF ? 1 : 0),
    intentionalStop: false,
  };
}

export function computeBackoffMs(failures, restart) {
  const base = restart.minDelaySeconds * 1000;
  const max = restart.maxDelaySeconds * 1000;
  return Math.min(max, base * 2 ** Math.max(0, failures - 1));
}

export function recordHealth(state, healthy, nowMs = Date.now()) {
  if (healthy) {
    return {
      ...state,
      lastHealthStatus: 'healthy',
      lastHealthCheckedAtMs: nowMs,
      state: state.state === ServiceState.UNHEALTHY ? ServiceState.RUNNING : state.state,
    };
  }
  return {
    ...state,
    lastHealthStatus: 'unhealthy',
    lastHealthCheckedAtMs: nowMs,
    state: ServiceState.UNHEALTHY,
  };
}

export function shouldRestartNow(state, nowMs = Date.now()) {
  if (state.state === ServiceState.CRASH_LOOP) return false;
  if (state.intentionalStop) return false;
  if (state.state === ServiceState.BACKOFF && state.backoffUntilMs != null) {
    return nowMs >= state.backoffUntilMs;
  }
  return state.state === ServiceState.STOPPED;
}

export function serializeServiceMeta(state) {
  return {
    backoffUntilMs: state.backoffUntilMs,
    recentFailureTimes: state.recentFailureTimes,
    intentionalStop: state.intentionalStop,
  };
}

export function hydrateServiceMeta(row, meta = {}) {
  return {
    state: row.state,
    pid: row.pid,
    startedAtMs: row.started_at_ms,
    restartCount: row.restart_count,
    consecutiveFailures: row.consecutive_failures,
    lastExitCode: row.last_exit_code,
    lastHealthStatus: row.last_health_status,
    lastHealthCheckedAtMs: row.last_health_checked_at_ms,
    backoffUntilMs: meta.backoffUntilMs ?? null,
    recentFailureTimes: meta.recentFailureTimes ?? [],
    intentionalStop: meta.intentionalStop ?? false,
  };
}