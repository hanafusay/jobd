import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeNextRun, describeSchedule, enumerateCalendarSlots, isDueNow } from '../src/core/schedule.mjs';
import { validateEntry } from '../src/core/schema.mjs';

const schedule = {
  type: 'calendar',
  timezone: 'Asia/Tokyo',
  rules: [
    { weekday: 'weekdays', hour: [9, 10], minute: 0 },
    { weekday: 'weekdays', hour: 22, minute: 0 },
    { weekday: [6, 0], hour: 12, minute: 0 },
  ],
};
const jst = (text) => new Date(`${text}+09:00`);
const next = (text) => computeNextRun(schedule, jst(text)).toISOString();

test('next run is the earliest slot of any rule', () => {
  assert.equal(next('2026-01-02T10:30:00'), jst('2026-01-02T22:00:00').toISOString());
  assert.equal(next('2026-01-02T22:00:00'), jst('2026-01-03T12:00:00').toISOString());
  assert.equal(next('2026-01-04T12:00:00'), jst('2026-01-05T09:00:00').toISOString());
});

test('a rule is due only on its own days', () => {
  const after = jst('2026-01-02T23:00:00').getTime();
  assert.equal(isDueNow(schedule, jst('2026-01-03T09:00:00'), after), false);
  assert.equal(isDueNow(schedule, jst('2026-01-03T12:00:00'), after), true);
});

test('overlapping rules run once', () => {
  const rule = { hour: 9, minute: 0 };
  const slots = enumerateCalendarSlots({ type: 'calendar', rules: [rule, rule] }, jst('2026-01-02T00:00:00').getTime(), jst('2026-01-02T23:00:00').getTime());
  assert.equal(slots.length, 1);
});

test('label lists every rule', () => {
  assert.equal(describeSchedule(schedule), '平日 09,10:00 ／ 平日 22:00 ／ 土・日 12:00');
});

test('rules are validated and cannot be mixed with a top-level time', () => {
  const entry = (s) => ({ kind: 'scheduled', id: 'sample', schedule: s, timeoutSeconds: 1, exec: { command: ['true'] } });
  validateEntry(entry(schedule));
  assert.throws(() => validateEntry(entry({ type: 'calendar', rules: [] })), /non-empty/);
  assert.throws(() => validateEntry(entry({ type: 'calendar', rules: [{ hour: 9 }] })), /minute required/);
  assert.throws(() => validateEntry(entry({ ...schedule, hour: 9 })), /mutually exclusive/);
  const rules = (rule) => entry({ type: 'calendar', rules: [{ hour: 9, minute: 0, ...rule }] });
  assert.throws(() => validateEntry(rules({ timezone: 'UTC' })), /unknown key timezone/);
  assert.throws(() => validateEntry(rules({ weekday: 'sunday' })), /unknown weekday/);
});

test('weekends runs on Saturday and Sunday', () => {
  const weekends = { type: 'calendar', rules: [{ weekday: 'weekends', hour: 12, minute: 0 }] };
  assert.equal(computeNextRun(weekends, jst('2026-01-02T13:00:00')).toISOString(), jst('2026-01-03T12:00:00').toISOString());
  assert.equal(computeNextRun(weekends, jst('2026-01-03T13:00:00')).toISOString(), jst('2026-01-04T12:00:00').toISOString());
  assert.equal(describeSchedule(weekends), '土日 12:00');
});
