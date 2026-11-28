import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coalesceMisfires, computeNextRun, isDueNow } from '../src/core/schedule.mjs';
import { planRetries, shouldRetryFailure } from '../src/core/retry-policy.mjs';
import { recordExit, ServiceState } from '../src/core/service-fsm.mjs';
import { validateDocument, expandProfile } from '../src/core/schema.mjs';
import { groupFailures, advanceWatermark } from '../src/core/alert-grouper.mjs';

test('calendar coalesce misfires to latest one slot', () => {
  const schedule = { type: 'calendar', weekday: 'daily', hour: 9, minute: 0 };
  const after = Date.parse('2026-11-28T08:00:00+09:00');
  const through = Date.parse('2026-11-28T18:00:00+09:00');
  const slots = coalesceMisfires(schedule, after, through);
  assert.equal(slots.length, 1);
  assert.ok(slots[0] > after);
});

test('retry window respects next schedule margin', () => {
  const startedAtMs = Date.parse('2026-11-28T07:00:00+09:00');
  const next = Date.parse('2026-11-28T09:00:00+09:00');
  const attempts = planRetries({
    startedAtMs,
    retry: { mode: 'zero-side-effect' },
    nextScheduledRunMs: next,
    timeoutSeconds: 120,
  });
  assert.ok(attempts.every((t) => t < next - 120_000));
});

test('service crash loop detection', () => {
  let s = { state: ServiceState.RUNNING, restartCount: 0, consecutiveFailures: 0, recentFailureTimes: [] };
  const restart = { policy: 'always', minDelaySeconds: 1, maxDelaySeconds: 2, crashLoopThreshold: { failures: 3, withinSeconds: 300 } };
  s = recordExit(s, 1, restart, 1000);
  s = recordExit(s, 1, restart, 1100);
  s = recordExit(s, 1, restart, 1200);
  assert.equal(s.state, ServiceState.CRASH_LOOP);
});

test('schema rejects cwd+worktree', () => {
  assert.throws(() => validateDocument([{
    kind: 'scheduled', id: 'x', enabled: true, timeoutSeconds: 10,
    schedule: { type: 'interval', everySeconds: 60 },
    exec: { command: ['true'], cwd: '/tmp', worktree: { repo: '/tmp' } },
  }]));
});

test('schema accepts a blank title and rejects a non-string title or description', () => {
  const entry = {
    kind: 'scheduled', id: 'x', enabled: true, timeoutSeconds: 10,
    schedule: { type: 'interval', everySeconds: 60 },
    exec: { command: ['true'] },
  };
  assert.equal(validateDocument([{ ...entry, title: '' }])[0].title, '');
  assert.equal(validateDocument([entry])[0].title, undefined);
  assert.throws(() => validateDocument([{ ...entry, title: { unexpected: true } }]), /title must be a string/);
  assert.throws(() => validateDocument([{ ...entry, description: 1 }]), /description must be a string/);
});

test('profile expansion replaces placeholders', () => {
  const profiles = { p: { command: ['echo', '{{msg}}'], resultProtocol: 'exit-code' } };
  const exec = expandProfile({ profile: 'p', with: { msg: 'hi' } }, profiles);
  assert.deepEqual(exec.command, ['echo', 'hi']);
});

test('alert watermark advances only on notified items', () => {
  const wm = advanceWatermark(100, [{ atMs: 120 }, { atMs: 150 }]);
  assert.equal(wm, 150);
  const grouped = groupFailures([{ atMs: 1, jobId: 'a' }, { atMs: 2, jobId: 'b' }], 1000);
  assert.equal(grouped.length, 1);
});

test('interval due check', () => {
  const schedule = { type: 'interval', everySeconds: 1200 };
  const now = new Date('2026-11-28T10:20:00+09:00');
  assert.equal(isDueNow(schedule, now, Date.parse('2026-11-28T10:00:00+09:00')), true);
  assert.ok(computeNextRun(schedule, now) instanceof Date);
});

test('zero-side-effect retry predicate', () => {
  const job = { retry: { mode: 'zero-side-effect' } };
  assert.equal(shouldRetryFailure({ zeroSideEffect: true }, job), true);
  assert.equal(shouldRetryFailure({ zeroSideEffect: false }, job), false);
});