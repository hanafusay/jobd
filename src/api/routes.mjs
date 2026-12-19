import { createModelCatalog } from './model-candidates.mjs';
import { computeNextRun, describeSchedule, formatNextRunRelative } from '../core/schedule.mjs';
import { storedDisplayTitle } from '../core/display-title.mjs';

const SAFE_ID = /^[A-Za-z0-9._:-]+$/;

function assertSafeId(id) {
  if (!id || id === '.' || id === '..' || !SAFE_ID.test(id)) {
    throw new Error('invalid id');
  }
}

function jobUiFields(j) {
  const exec = j.exec ?? {};
  const withParams = exec.with ?? {};
  return {
    harness: exec.profile ?? (exec.command ? 'CLI' : '—'),
    model: withParams.model ?? exec.env?.JOBD_MODEL ?? '—',
    reasoning: withParams.codexReasoningEffort ?? exec.env?.JOBD_CODEX_REASONING_EFFORT ?? '',
    promptPreview: (withParams.prompt ?? exec.stdin ?? '').slice(0, 120),
    commandPreview: Array.isArray(exec.command) ? exec.command.join(' ') : '',
  };
}

function compileRoutes(routeTable) {
  return Object.entries(routeTable).map(([key, handler]) => {
    const space = key.indexOf(' ');
    const method = key.slice(0, space);
    const pattern = key.slice(space + 1);
    if (pattern === '/*') return { method, static: true, handler };
    const paramNames = [];
    const reSource = `^${pattern.replace(/:([A-Za-z0-9_]+)/g, (_, name) => {
      paramNames.push(name);
      return '([^/]+)';
    })}$`;
    return { method, re: new RegExp(reSource), paramNames, handler };
  });
}

export function createRoutes(ctx) {
  const {
    getJobs,
    getServices,
    getObserved,
    getProfiles,
    scheduler,
    supervisor,
    reloadConfig,
    pauseJob,
    resumeJob,
    validateAll,
    getHealth,
    tailJobLog,
    getLatestRun,
    getServiceState,
    createJob,
    updateJob,
    deleteJob,
    createService,
    updateService,
    deleteService,
  } = ctx;

  const getModelCatalog = ctx.getModelCatalog ?? createModelCatalog();
  const presentNotification = (notification) => {
    const visible = { ...notification };
    delete visible.log_path;
    return {
      ...visible,
      target_display_title: storedDisplayTitle(notification.target_title, notification.job_id ?? notification.service_id),
    };
  };
  const routeTable = {
    'GET /api/notifications': async () => {
      return ctx.listNotifications().map(presentNotification);
    },
    'POST /api/notifications/:id/read': async (req) => {
      assertSafeId(req.params.id);
      const notification = ctx.markNotificationRead(req.params.id);
      return notification ? { body: presentNotification(notification) } : { status: 404, body: { error: 'not found' } };
    },
    'GET /api/notifications/:id/log': async (req) => {
      assertSafeId(req.params.id);
      const notification = ctx.getNotification?.(req.params.id);
      if (!notification?.service_id || !ctx.readNotificationServiceLog) {
        return { status: 404, body: { error: 'not found' } };
      }
      const log = await ctx.readNotificationServiceLog(notification);
      if (log == null) return { status: 404, body: { error: 'サービスログが見つかりません' } };
      return { notificationId: notification.id, serviceId: notification.service_id, log };
    },
    'GET /api/health': async () => ({ ok: true, ...getHealth() }),
    'GET /api/jobs': async () => {
      const now = new Date();
      return getJobs().map((j) => {
        const latest = getLatestRun?.(j.id);
        return {
          ...j,
          ...jobUiFields(j),
          nextRun: computeNextRun(j.schedule, now),
          nextRunLabel: formatNextRunRelative(computeNextRun(j.schedule, now), now, j.schedule?.timezone),
          scheduleLabel: describeSchedule(j.schedule),
          latestRun: latest ?? null,
        };
      });
    },
    'GET /api/services': async () => getServices().map((s) => ({
      ...s,
      ...jobUiFields(s),
      runtime: getServiceState?.(s.id) ?? null,
    })),
    'GET /api/services/:id/logs': async (req) => {
      assertSafeId(req.params.id);
      if (!getServices().some(service => service.id === req.params.id)) {
        return { status: 404, body: { error: 'not found' } };
      }
      return { serviceId: req.params.id, log: await ctx.tailServiceLog(req.params.id) };
    },
    'GET /api/observed': async () => getObserved(),
    'GET /api/profiles': async () => {
      const profiles = getProfiles();
      return Promise.all(Object.entries(profiles).map(async ([id, p]) => ({
        id,
        command: p.command ?? [],
        resultProtocol: p.resultProtocol ?? 'exit-code',
        ...await getModelCatalog(p, [...new Set(getJobs().filter(j => j.exec?.profile === id).map(j => j.exec?.with?.model).filter(Boolean))]),
      })));
    },
    'GET /api/runs': async (req) => {
      return scheduler.listRuns({ jobId: req.query?.jobId, limit: Number(req.query?.limit ?? 50) })
        .map((run) => ({
          ...run,
          job_display_title: storedDisplayTitle(run.job_title, run.job_id),
        }));
    },
    'GET /api/logs/:jobId': async (req) => {
      assertSafeId(req.params.jobId);
      const runs = scheduler.listRuns({ jobId: req.params.jobId, runId: req.query?.runId, limit: 1 });
      if (req.query?.runId && !runs.length) return { status: 404, body: { error: '実行ログが見つかりません' } };
      const log = tailJobLog ? await tailJobLog(req.params.jobId, runs) : '';
      return { jobId: req.params.jobId, log };
    },
    'POST /api/jobs/:id/run-now': async (req) => {
      assertSafeId(req.params.id);
      const job = getJobs().find((j) => j.id === req.params.id);
      if (!job) return { status: 404, body: { error: 'not found' } };
      const res = await scheduler.executeJob(job, 'manual', Date.now());
      return { status: 200, body: res };
    },
    'POST /api/jobs/:id/dry-run': async (req) => {
      assertSafeId(req.params.id);
      const job = getJobs().find((j) => j.id === req.params.id);
      if (!job) return { status: 404, body: { error: 'not found' } };
      const res = await scheduler.executeJob(job, 'dry-run', null);
      return { status: 200, body: res };
    },
    'POST /api/jobs': async (req) => {
      if (!createJob) return { status: 501, body: { error: 'not configured' } };
      if (!req.body || typeof req.body !== 'object') return { status: 400, body: { error: 'body required' } };
      try {
        const entry = createJob(req.body, { targetFile: req.body?.__targetFile });
        return { status: 201, body: entry };
      } catch (err) {
        return { status: 400, body: { error: err.message } };
      }
    },
    'PUT /api/jobs/:id': async (req) => {
      assertSafeId(req.params.id);
      if (!updateJob) return { status: 501, body: { error: 'not configured' } };
      if (!req.body || typeof req.body !== 'object') return { status: 400, body: { error: 'body required' } };
      try {
        const entry = updateJob(req.params.id, req.body);
        return { body: entry };
      } catch (err) {
        const status = err.message.includes('not found') ? 404 : 400;
        return { status, body: { error: err.message } };
      }
    },
    'DELETE /api/jobs/:id': async (req) => {
      assertSafeId(req.params.id);
      if (!deleteJob) return { status: 501, body: { error: 'not configured' } };
      try {
        return { body: deleteJob(req.params.id) };
      } catch (err) {
        return { status: err.message.includes('not found') ? 404 : 400, body: { error: err.message } };
      }
    },
    'POST /api/services': async (req) => {
      if (!createService) return { status: 501, body: { error: 'not configured' } };
      if (!req.body || typeof req.body !== 'object') return { status: 400, body: { error: 'body required' } };
      try {
        const entry = createService(req.body, { targetFile: req.body?.__targetFile });
        return { status: 201, body: entry };
      } catch (err) {
        return { status: 400, body: { error: err.message } };
      }
    },
    'PUT /api/services/:id': async (req) => {
      assertSafeId(req.params.id);
      if (!updateService) return { status: 501, body: { error: 'not configured' } };
      if (!req.body || typeof req.body !== 'object') return { status: 400, body: { error: 'body required' } };
      try {
        const entry = updateService(req.params.id, req.body);
        return { body: entry };
      } catch (err) {
        const status = err.message.includes('not found') ? 404 : 400;
        return { status, body: { error: err.message } };
      }
    },
    'DELETE /api/services/:id': async (req) => {
      assertSafeId(req.params.id);
      if (!deleteService) return { status: 501, body: { error: 'not configured' } };
      try {
        return { body: deleteService(req.params.id) };
      } catch (err) {
        return { status: err.message.includes('not found') ? 404 : 400, body: { error: err.message } };
      }
    },
    'POST /api/jobs/:id/pause': async (req) => {
      assertSafeId(req.params.id);
      return pauseJob(req.params.id);
    },
    'POST /api/jobs/:id/resume': async (req) => {
      assertSafeId(req.params.id);
      return resumeJob(req.params.id);
    },
    'POST /api/services/:id/start': async (req) => {
      assertSafeId(req.params.id);
      const svc = getServices().find((s) => s.id === req.params.id);
      if (!svc) return { status: 404, body: { error: 'not found' } };
      return { body: await supervisor.requestStart(svc) };
    },
    'POST /api/services/:id/stop': async (req) => {
      assertSafeId(req.params.id);
      const svc = getServices().find((s) => s.id === req.params.id);
      if (!svc) return { status: 404, body: { error: 'not found' } };
      return { body: supervisor.stopService(req.params.id, svc) };
    },
    'POST /api/services/:id/restart': async (req) => {
      assertSafeId(req.params.id);
      const svc = getServices().find((s) => s.id === req.params.id);
      if (!svc) return { status: 404, body: { error: 'not found' } };
      return { body: await supervisor.restartService(req.params.id, svc) };
    },
    'POST /api/observed/:id/pause': async (req) => ctx.controlObserved?.(req.params.id, 'pause'),
    'POST /api/observed/:id/resume': async (req) => ctx.controlObserved?.(req.params.id, 'resume'),
    'POST /api/reload': async () => reloadConfig(),
    'POST /api/validate': async () => validateAll(),
    'GET /*': async () => ({ static: true }),
  };

  const compiled = compileRoutes(routeTable);

  return async function handle(method, pathname, req = {}) {
    try {
      for (const route of compiled) {
        if (route.static) {
          if (pathname.startsWith('/api/')) continue;
          if (method === 'GET') return route.handler(req);
          continue;
        }
        if (route.method !== method) continue;
        const match = pathname.match(route.re);
        if (!match) continue;
        const params = {};
        route.paramNames.forEach((name, i) => {
          params[name] = decodeURIComponent(match[i + 1]);
        });
        const out = await route.handler({ ...req, params });
        if (out?.static) return out;
        return { status: out?.status ?? 200, body: out?.body ?? out };
      }
      if (method === 'GET' && pathname === '/api/logs') {
        return { status: 400, body: { error: 'jobId required' } };
      }
      return { status: 404, body: { error: 'not found' } };
    } catch (err) {
      if (err?.message === 'invalid id') {
        return { status: 400, body: { error: err.message } };
      }
      throw err;
    }
  };
}