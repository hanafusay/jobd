import { advanceWatermark, failuresAfterWatermark, groupFailures } from '../core/alert-grouper.mjs';
import { appendFailure } from './local-log.mjs';
import { entryDisplayTitle } from '../core/display-title.mjs';

export function createNotifier(ctx) {
  const { db, stateDir, store } = ctx;
  const { getKv, setKv, addNotification } = store;
  const WATERMARK_KEY = 'alert_watermark';

  function notifyFailure(event) {
    try {
      const rec = {
        type: 'failure',
        jobId: event.job?.id ?? event.service?.id,
        runId: event.runId,
        atMs: Date.now(),
        detail: event.result?.stderr ?? event.result?.error_message ?? String(event.code ?? ''),
      };
      const targetTitle = entryDisplayTitle(event.job ?? event.service);
      const serviceId = event.service?.id ?? null;
      const logPath = typeof event.logPath === 'string' && event.logPath !== ''
        ? event.logPath
        : (serviceId && typeof store.boundServiceLogPath === 'function'
          ? store.boundServiceLogPath(stateDir, serviceId)
          : null);
      const notification = addNotification(db, {
        source: event.service ? 'service' : 'job',
        jobId: event.job?.id ?? null,
        targetTitle,
        serviceId,
        logPath,
        runId: event.runId ?? null,
        title: `${event.service ? 'サービス' : 'ジョブ'}失敗: ${targetTitle ?? rec.jobId}`,
        message: event.unhealthy ? 'ヘルスチェックに失敗しました。' : (rec.detail || '実行に失敗しました。'),
        createdAtMs: rec.atMs,
        dedupeKey: event.runId ? `run:${event.runId}` : null,
      });
      const wm = getKv(db, WATERMARK_KEY)?.ms ?? 0;
      setKv(db, WATERMARK_KEY, { ms: advanceWatermark(wm, [rec]) });
      try { appendFailure(stateDir, rec); } catch { /* SQLite retains the notification. */ }
      return { saved: true, notification };

    } catch (err) {
      return { saved: false, error: err.message };
    }
  }

  function evaluateAlertWatermark(failures) {
    const wm = getKv(db, WATERMARK_KEY)?.ms ?? 0;
    const fresh = failuresAfterWatermark(failures, wm);
    const groups = groupFailures(fresh);
    return { watermark: wm, fresh, groups };
  }

  return { notifyFailure, evaluateAlertWatermark };
}