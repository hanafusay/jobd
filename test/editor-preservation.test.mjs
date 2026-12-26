import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/ui/app.js', import.meta.url), 'utf8');
const context = vm.createContext({ structuredClone });
vm.runInContext(source.slice(source.indexOf('function buildPayload('), source.indexOf('async function confirmDelete(')), context);
const fields = (values) => Object.fromEntries(Object.entries(values).map(([k, v]) => [k, { value: v, initialValue: v }]));
const payload = (f, service, item) => JSON.parse(JSON.stringify(context.buildPayload(f, service, item)));
const job = {
  kind: 'scheduled', id: 'monthly-example', enabled: true,
  schedule: { type: 'calendar', monthday: 10, hour: 9, minute: 0, timezone: 'UTC' },
  timeoutSeconds: 30, resourceLock: 'sample',
  exec: { command: ['node', '-e', 'console.log("hello world")'], cwd: '/tmp', env: { EXAMPLE: '1' }, resultProtocol: 'exit-code' },
};

test('blank titles fall back to a usable label', () => {
  const start = source.indexOf('function usableText(');
  const end = source.indexOf('function primaryMetaFor(');
  const context = vm.createContext({ state: { tab: 'scheduled' } });
  vm.runInContext(source.slice(start, end), context);
  assert.equal(context.displayTitleFor({ title: '', description: '説明' }, 'job-id'), '説明');
  assert.equal(context.displayTitleFor({ title: '  ', description: '' }, 'job-id'), 'job-id');
  context.state.tab = 'runs';
  assert.equal(context.displayTitleFor({ job_display_title: '', job_title: '', job_id: 'reuse-job' }, 'reuse-job'), 'reuse-job');
  assert.equal(context.displayTitleFor({ job_display_title: '実行時の名前', job_id: 'reuse-job' }, 'reuse-job'), '実行時の名前');
});

test('unchanged monthly editor preserves all configuration and command arguments', () => {
  const f = fields({ id: job.id, description: '', weekday: '', hour: '9', minute: '0', command: job.exec.command.join(' ') });
  assert.deepEqual(payload(f, false, { ...job, harness: 'CLI', latestRun: null }), job);
  f.description.value = 'Updated description';
  assert.deepEqual(payload(f, false, job), { ...job, description: 'Updated description' });
});

test('editing a job with several schedule rules keeps every rule', () => {
  const item = { ...job, schedule: { type: 'calendar', timezone: 'UTC', rules: [{ weekday: 'weekdays', hour: 9, minute: 0 }, { weekday: [6, 0], hour: 12, minute: 0 }] } };
  const f = fields({ scheduleType: 'calendar', weekday: '', hour: '9', minute: '0', enabled: 'true' });
  f.enabled.value = 'false';
  assert.deepEqual(payload(f, false, item), { ...item, enabled: false });
});

test('explicit weekday change replaces monthday without changing timezone', () => {
  const f = fields({ weekday: '' });
  f.weekday.value = 'weekdays';
  const result = payload(f, false, job);
  assert.deepEqual(result.schedule, { type: 'calendar', weekday: 'weekdays', hour: 9, minute: 0, timezone: 'UTC' });
});

test('service edits preserve execution and health policy settings', () => {
  const service = { kind: 'service', id: 'sample-service', exec: job.exec, healthcheck: { type: 'http', url: 'http://localhost:9000', intervalSeconds: 17, onUnhealthy: 'notify' }, expose: { localUrl: 'http://localhost:9000', custom: true } };
  const f = fields({ healthUrl: service.healthcheck.url, localUrl: service.expose.localUrl, command: job.exec.command.join(' ') });
  assert.deepEqual(payload(f, true, { ...service, runtime: { state: 'running' } }), service);
  f.healthUrl.value = 'http://localhost:9001';
  const result = payload(f, true, service);
  assert.equal(result.healthcheck.intervalSeconds, 17);
  assert.equal(result.healthcheck.onUnhealthy, 'notify');
  assert.deepEqual(result.exec, service.exec);
});

test('profile prompt edits preserve other parameters and result protocol', () => {
  const item = { ...job, exec: { profile: 'example', with: { prompt: 'before', model: 'example-model', maxTurns: 7 }, resultProtocol: 'exit-code' } };
  const f = fields({ prompt: 'before' });
  f.prompt.value = 'after';
  assert.deepEqual(payload(f, false, item).exec, { ...item.exec, with: { ...item.exec.with, prompt: 'after' } });
});

test('profile to CLI keeps displayed working directory and stdin', () => {
  const item = { ...job, exec: { profile: 'example', with: { cwd: '/tmp/sample', prompt: 'input' }, resultProtocol: 'envelope-file' } };
  const f = fields({ profile: 'example', command: '', cwd: '/tmp/sample', prompt: 'input' });
  f.profile.value = '';
  f.command.value = JSON.stringify(['node', 'task.js']);
  assert.deepEqual(payload(f, false, item).exec, { command: ['node', 'task.js'], cwd: '/tmp/sample', stdin: 'input', resultProtocol: 'exit-code' });
});

test('unchanged unknown model and effort remain intact', () => {
  const item = { ...job, exec: { profile: 'custom', with: { model: 'custom-model', codexReasoningEffort: 'custom-effort', prompt: ' keep whitespace ' }, resultProtocol: 'exit-code' } };
  const f = fields({ profile: 'custom', model: 'custom-model', reasoning: 'custom-effort', prompt: ' keep whitespace ' });
  assert.deepEqual(payload(f, false, item), item);
});

test('command edits preserve whitespace, empty strings and embedded newlines', () => {
  const f = fields({ command: JSON.stringify(job.exec.command) });
  const args = ['/example path/bin', ' hello world ', '', 'line1\nline2'];
  f.command.value = JSON.stringify(args);
  assert.deepEqual(payload(f, false, job).exec.command, args);
  f.command.value = 'node file.js';
  assert.throws(() => payload(f, false, job), /JSON/);
});

test('monthly selection replaces weekday and preserves timezone', () => {
  const original = { ...job, schedule: { type: 'calendar', hour: 9, minute: 0, weekday: 'weekdays', timezone: 'UTC' } };
  const f = fields({ calendarMode: 'weekly', monthday: '1', weekday: 'weekdays' });
  f.calendarMode.value = 'monthly'; f.monthday.value = '31';
  assert.deepEqual(payload(f, false, original).schedule, { type: 'calendar', hour: 9, minute: 0, monthday: 31, timezone: 'UTC' });
  f.monthday.value = '32';
  assert.throws(() => payload(f, false, original), /1〜31/);
});

test('switching monthly to weekday removes monthly date', () => {
  const f = fields({ calendarMode: 'monthly', weekday: 'weekdays', monthday: '10' });
  f.calendarMode.value = 'weekly';
  assert.deepEqual(payload(f, false, job).schedule, { type: 'calendar', hour: 9, minute: 0, weekday: 'weekdays', timezone: 'UTC' });
});

for (const isService of [false, true]) {
  test(`title-only edit preserves description and execution (${isService ? 'service' : 'scheduled'})`, () => {
    const item = { ...job, kind: isService ? 'service' : 'scheduled', description: 'Detailed explanation\nsecond line', exec: { profile: 'example', with: { prompt: ' perform task ', model: 'custom' } } };
    const f = fields({ title: item.description, description: item.description });
    assert.deepEqual(payload(f, isService, item), item);
    f.title.value = 'Short title';
    assert.deepEqual(payload(f, isService, item), { ...item, title: 'Short title' });
    f.title.value = '   ';
    assert.throws(() => payload(f, isService, item), /タイトル/);
  });
  test(`new entries require an independent title (${isService ? 'service' : 'scheduled'})`, () => {
    const f = fields({ id: 'example', title: '', description: 'Explanation', enabled: 'true', command: '["example"]', autostart: 'false', healthUrl: '', localUrl: '', scheduleType: 'calendar', calendarMode: 'weekly', weekday: 'weekdays', hour: '9', minute: '0', profile: '', prompt: 'Instructions', cwd: '', timeoutSeconds: '60', preventSleep: 'true' });
    assert.throws(() => payload(f, isService), /タイトル/);
    f.title.value = 'Short title';
    const result = payload(f, isService);
    assert.equal(result.title, 'Short title');
    assert.equal(result.description, 'Explanation');
    if (!isService) assert.equal(result.exec.stdin, 'Instructions');
  });
}
