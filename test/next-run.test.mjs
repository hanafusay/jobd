import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeNextRun, enumerateCalendarSlots } from '../src/core/schedule.mjs';

const range = (length, step = 1) => Array.from({ length }, (_, i) => i * step);
const nextRunIso = (schedule, now) => computeNextRun({ type: 'calendar', ...schedule }, new Date(now))?.toISOString() ?? null;

test('next run is found today, this week, and beyond the next week', () => {
  const now = '2026-12-24T11:30:20+09:00';
  assert.equal(nextRunIso({ weekday: 'daily', hour: range(24), minute: range(12, 5) }, now), '2026-12-24T02:35:00.000Z');
  assert.equal(nextRunIso({ weekday: 'daily', hour: 11, minute: 30 }, now), '2026-12-25T02:30:00.000Z');
  assert.equal(nextRunIso({ weekday: 3, hour: 9, minute: 0 }, now), '2026-12-30T00:00:00.000Z');
  assert.equal(nextRunIso({ monthday: 10, hour: 9, minute: 0 }, now), '2027-01-10T00:00:00.000Z');
  assert.equal(nextRunIso({ monthday: 31, hour: 9, minute: 0 }, '2027-01-31T12:00:00+09:00'), '2027-03-31T00:00:00.000Z');
  assert.equal(nextRunIso({ monthday: 32, hour: 9, minute: 0 }, now), null);
});

test('next run equals the first slot of the whole search period across time zones and clock changes', () => {
  const schedules = [
    { weekday: 'daily', hour: [0, 12, 23], minute: [0, 59] },
    { weekday: 'weekdays', hour: 2, minute: 30 },
    { weekday: [0, 6], hour: 0, minute: 0 },
    { monthday: [1, 29], hour: 23, minute: 45 },
  ];
  const day = 24 * 60 * 60 * 1000;
  for (const timezone of ['Asia/Tokyo', 'America/New_York', 'UTC']) {
    for (const schedule of schedules.map((s) => ({ type: 'calendar', timezone, ...s }))) {
      for (const start of ['2026-10-30T00:00:00Z', '2027-03-12T00:00:00Z']) {
        for (const step of range(12)) {
          const now = Date.parse(start) + step * 7 * 60 * 60 * 1000;
          const [first] = enumerateCalendarSlots(schedule, now, now + 62 * day);
          assert.equal(computeNextRun(schedule, new Date(now)).getTime(), first, JSON.stringify({ schedule, now }));
        }
      }
    }
  }
});

test('next run of an every-minute calendar takes well under a second of CPU', () => {
  const started = process.cpuUsage();
  nextRunIso({ weekday: 'daily', hour: range(24), minute: range(60) }, '2026-12-24T11:30:00+09:00');
  const { user, system } = process.cpuUsage(started);
  assert.ok(user + system < 1_000_000, `${(user + system) / 1000}ms`);
});
