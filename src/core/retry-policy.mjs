const DEFAULTS = {
  firstDelaySeconds: 300,
  intervalSeconds: 1800,
  maxWindowSeconds: 10800,
  respectNextRunMargin: true,
};

export function planRetries({
  startedAtMs,
  retry = {},
  nextScheduledRunMs = null,
  timeoutSeconds = 0,
}) {
  const cfg = { ...DEFAULTS, ...retry };
  const windowEnd = startedAtMs + cfg.maxWindowSeconds * 1000;
  let deadline = windowEnd;
  if (cfg.respectNextRunMargin && nextScheduledRunMs != null) {
    const marginMs = (timeoutSeconds || 60) * 1000;
    deadline = Math.min(deadline, nextScheduledRunMs - marginMs);
  }
  const attempts = [];
  let t = startedAtMs + cfg.firstDelaySeconds * 1000;
  while (t <= deadline) {
    attempts.push(t);
    t += cfg.intervalSeconds * 1000;
  }
  return attempts;
}

export function isZeroSideEffect(run) {
  return Boolean(run.zeroSideEffect ?? run.zero_side_effect ?? run.envelope?.zeroSideEffect);
}

export function shouldRetryFailure(run, job) {
  const retry = job.retry ?? { mode: 'never' };
  if (retry.mode === 'never') return false;
  if (retry.mode === 'zero-side-effect') {
    return isZeroSideEffect(run) || run.retryable === true;
  }
  if (retry.mode === 'on-exit-codes') {
    const codes = new Set(retry.exitCodes ?? []);
    return codes.has(run.exitCode);
  }
  return false;
}

export function nextRetryAt(attempts, attemptIndex, nowMs = Date.now()) {
  if (attemptIndex >= attempts.length) return null;
  const at = attempts[attemptIndex];
  return at >= nowMs ? at : attempts.find((x) => x >= nowMs) ?? null;
}