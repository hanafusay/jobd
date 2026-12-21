import { randomUUID } from 'node:crypto';
import { coalesceMisfires, computeNextRun, isDueNow } from '../core/schedule.mjs';
import { planRetries, shouldRetryFailure, nextRetryAt, isZeroSideEffect } from '../core/retry-policy.mjs';
import { expandProfile } from '../core/schema.mjs';
import { entryDisplayTitle } from '../core/display-title.mjs';
import { createEphemeralWorktree } from './worktree.mjs';
import { runExecSpec } from './process-runner.mjs';
import { runDnsRecovery, shouldAttemptDnsRecovery } from './hooks/macos-dns-recovery.mjs';

export function createScheduler(ctx) {
  const {
    db,
    stateDir,
    getProfiles,
    getJobs,
    notifyFailure,
    compatBridgeDataDir = null,
    store,
  } = ctx;
  const {
    claimCursor,
    ensureSchedulerCursor,
    getCursor,
    insertRun,
    listRuns,
    releaseCursorClaim,
    updateRun,
    getKv,
    setKv,
    appendLog,
    jobLogPath,
    resolveLockPath,
    tryAcquireLock,
    acquireLockWithWait,
    heartbeatLock,
    releaseLock,
    rotateBySize,
  } = store;

  const inFlight = new Set();
  let ticking = false;

  function clearRetry(jobId) {
    setKv(db, `retry:${jobId}`, null);
  }

  const resolveProfiles = () => (typeof getProfiles === 'function' ? getProfiles() : getProfiles);

  async function executeJob(job, trigger, scheduledForMs, retryMeta = null) {
    const profiles = resolveProfiles();
    if (trigger === 'dry-run') {
      const exec = expandProfile(job.exec, profiles);
      exec.env = { ...(exec.env ?? {}), JOBD_JOB_ID: job.id, JOBD_STATE_DIR: stateDir };
      return runExecSpec(exec, { dryRun: true, cwd: exec.cwd });
    }
    if (!job.enabled) return { skipped: true, reason: 'disabled' };

    const runId = randomUUID();
    const locks = job.locks ?? [];
    const acquired = [];
    const scheduledClaim = trigger === 'scheduled' ? scheduledForMs : null;

    try {
      for (const name of locks) {
        const path = resolveLockPath(stateDir, name, compatBridgeDataDir);
        const res = trigger === 'retry'
          ? await acquireLockWithWait(path, { timeoutMs: Math.min((job.timeoutSeconds ?? 60) * 1000, 120_000) })
          : tryAcquireLock(path);
        if (!res.acquired) {
          if (trigger === 'scheduled') {
            setKv(db, `lock-wait:${job.id}`, { atMs: Date.now() + 60_000, scheduledForMs });
          }
          return { skipped: true, reason: `lock-busy:${name}` };
        }
        acquired.push({ path, token: res.token });
      }

      const exec = expandProfile(job.exec, profiles);
      exec.env = { ...(exec.env ?? {}), JOBD_JOB_ID: job.id, JOBD_STATE_DIR: stateDir };
      const wt = await createEphemeralWorktree(job.exec);
      const logPath = jobLogPath(stateDir, job.id, runId);
      const startedAt = Date.now();
      insertRun(db, {
        run_id: runId,
        job_id: job.id,
        job_title: entryDisplayTitle(job),
        trigger,
        scheduled_for_ms: scheduledForMs,
        started_at_ms: startedAt,
        finished_at_ms: null,
        duration_ms: null,
        pid: null,
        status: 'running',
        exit_code: null,
        signal: null,
        attempts: (retryMeta?.index ?? 0) + 1,
        zero_side_effect: 0,
        summary: null,
        resume_hint: null,
        warnings_json: null,
        metrics_json: null,
        error_message: null,
        log_path: logPath,
      });
      appendLog(logPath, `[${new Date().toISOString()}] dispatched${job.preventSleep ? ' (caffeinate -i)' : ''}`);
      const hb = setInterval(() => {
        for (const l of acquired) heartbeatLock(l.path, l.token);
      }, 5_000);
      let result;
      try {
        result = await runExecSpec({ ...exec, preventSleep: job.preventSleep }, {
          cwd: wt.cwd,
          timeoutSeconds: job.timeoutSeconds,
          stdin: exec.stdin,
          logPath,
        });
      } finally {
        clearInterval(hb);
        await wt.cleanup?.(result?.status !== 'ok' && result?.status !== 'warning');
      }
      rotateBySize?.(logPath);
      const finishedAt = Date.now();
      const ok = result.status === 'ok' || result.status === 'warning';
      updateRun(db, runId, {
        finished_at_ms: finishedAt,
        duration_ms: finishedAt - startedAt,
        pid: result.pid ?? null,
        status: result.status ?? (result.exitCode === 0 ? 'ok' : 'error'),
        exit_code: result.exitCode,
        signal: result.signal ?? null,
        zero_side_effect: isZeroSideEffect(result) ? 1 : 0,
        summary: result.summary ?? null,
        resume_hint: result.resume_hint ?? null,
        warnings_json: result.warnings_json ? JSON.stringify(result.warnings_json) : null,
        metrics_json: result.metrics_json ? JSON.stringify(result.metrics_json) : null,
        error_message: result.stderr?.slice(0, 4000) ?? null,
      });
      appendLog(logPath, `[${new Date().toISOString()}] finished status=${result.status} exit=${result.exitCode}`);

      if (ok) {
        clearRetry(job.id);
      } else if (retryMeta) {
        const nextIdx = retryMeta.index + 1;
        if (nextIdx >= retryMeta.attempts.length) {
          clearRetry(job.id);
          try { notifyFailure?.({ job, runId, result }); } catch { /* isolated */ }
        } else {
          setKv(db, `retry:${job.id}`, { ...retryMeta, index: nextIdx });
        }
      } else if (shouldRetryFailure(result, job)) {
        await maybeRetry(job, { ...result, run_id: runId, started_at_ms: startedAt });
      } else {
        try { notifyFailure?.({ job, runId, result }); } catch { /* isolated */ }
      }

      return { runId, result };
    } finally {
      for (const l of acquired) releaseLock(l.path, l.token);
      if (scheduledClaim != null) {
        try {
          releaseCursorClaim(db, job.id, scheduledClaim, runId);
        } catch { /* isolated */ }
      }
    }
  }

  async function maybeRetry(job, run) {
    const startedAtMs = run.started_at_ms ?? Date.now();
    const nextRun = computeNextRun(job.schedule, new Date());
    const attempts = planRetries({
      startedAtMs,
      retry: job.retry,
      nextScheduledRunMs: nextRun?.getTime() ?? null,
      timeoutSeconds: job.timeoutSeconds,
    });
    const hooks = job.preRetryHooks ?? [];
    if (hooks.includes('macos-dns-recovery')) {
      const last = getKv(db, 'dns_recovery_last_ms');
      if (shouldAttemptDnsRecovery(last)) {
        runDnsRecovery({ dryRun: false });
        setKv(db, 'dns_recovery_last_ms', Date.now());
      }
    }
    if (attempts.length > 0) {
      setKv(db, `retry:${job.id}`, { attempts, index: 0, anchorRunId: run.run_id });
    }
  }

  function dispatch(job, trigger, scheduledForMs, retryMeta) {
    const key = `${job.id}:${scheduledForMs ?? 'manual'}:${retryMeta?.index ?? 'x'}`;
    if (inFlight.has(key)) return null;
    inFlight.add(key);
    const p = executeJob(job, trigger, scheduledForMs, retryMeta).finally(() => inFlight.delete(key));
    return p;
  }

  async function tick(now = new Date()) {
    if (ticking) return [];
    ticking = true;
  try {
    const jobs = getJobs().filter((j) => j.kind === 'scheduled' && j.enabled);
    const out = [];
    const nowMs = now.getTime();

    for (const job of jobs) {
      const through = ensureSchedulerCursor(db, job.id, nowMs);
      let targets = [];

      const pending = getKv(db, `retry:${job.id}`);
      if (pending && nowMs >= (pending.attempts?.[pending.index] ?? Infinity)) {
        dispatch(job, 'retry', pending.attempts[pending.index], pending);
        continue;
      }

      const lockWait = getKv(db, `lock-wait:${job.id}`);
      if (lockWait && nowMs >= lockWait.atMs) {
        targets.push(lockWait.scheduledForMs);
        setKv(db, `lock-wait:${job.id}`, null);
      }

      if (isDueNow(job.schedule, now, through)) {
        const slot = Math.floor(nowMs / 60_000) * 60_000;
        const misfires = job.misfire === 'skip' ? [slot] : coalesceMisfires(job.schedule, through, slot);
        for (const t of misfires) if (!targets.includes(t)) targets.push(t);
      }

      for (const scheduledForMs of targets) {
        const claim = claimCursor(db, job.id, scheduledForMs);
        if (!claim.ok) continue;
        const promise = dispatch(job, 'scheduled', scheduledForMs);
        if (promise) out.push(promise);
      }
    }
    return out;
  } finally {
    ticking = false;
  }
  }

  return {
    tick,
    executeJob,
    listRuns: (opts) => listRuns(db, opts),
    inFlight,
  };
}