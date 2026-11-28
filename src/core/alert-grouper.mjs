/**
 * Group concurrent failures and evaluate watermark advancement only after successful notify.
 */
export function groupFailures(failures, windowMs = 5 * 60_000) {
  if (failures.length === 0) return [];
  const sorted = [...failures].sort((a, b) => a.atMs - b.atMs);
  const groups = [];
  let cur = [sorted[0]];
  for (let i = 1; i < sorted.length; i++) {
    const f = sorted[i];
    if (f.atMs - cur[cur.length - 1].atMs <= windowMs) cur.push(f);
    else {
      groups.push(cur);
      cur = [f];
    }
  }
  groups.push(cur);
  return groups;
}

export function failuresAfterWatermark(failures, watermarkMs) {
  return failures.filter((f) => f.atMs > watermarkMs);
}

export function advanceWatermark(currentWatermarkMs, notifiedFailures) {
  if (notifiedFailures.length === 0) return currentWatermarkMs;
  const maxAt = Math.max(...notifiedFailures.map((f) => f.atMs));
  return Math.max(currentWatermarkMs, maxAt);
}

export function summarizeGroup(group) {
  const ids = [...new Set(group.map((g) => g.jobId ?? g.id))];
  return {
    count: group.length,
    jobIds: ids,
    firstAtMs: group[0].atMs,
    lastAtMs: group[group.length - 1].atMs,
    message: ids.length === 1
      ? `${ids[0]} failed ${group.length} time(s)`
      : `${group.length} failures across ${ids.length} jobs`,
  };
}