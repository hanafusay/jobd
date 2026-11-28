import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as dbStore from '../src/store/db.mjs';
import * as logs from '../src/store/log-store.mjs';
import * as notifications from '../src/store/notifications.mjs';
import { createSupervisor } from '../src/runtime/supervisor.mjs';
import { createNotifier } from '../src/notify/dispatcher.mjs';
import { createRoutes } from '../src/api/routes.mjs';
import { createConfigStore } from '../src/store/config-store.mjs';
import { detachPreviousServiceLog, reconcileServiceLogIdentities, serviceLogIdentityHooks } from '../src/store/service-log-identity.mjs';

test('service crash notification and actual supervisor log are available through API', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'jobd-service-api-'));
  const db = dbStore.openDatabase(join(stateDir, 'state.db'));
  const store = { ...dbStore, ...logs, ...notifications };
  const service = {
    id: 'example-service', enabled: true, kind: 'service',
    exec: { command: [process.execPath, '-e', 'console.log("stdout example"); console.error("stderr example"); process.exit(1)'] },
    restart: { policy: 'always', backoff: { initialSeconds: 1, maxSeconds: 10 }, crashLoopThreshold: { failures: 1, withinSeconds: 60 } },
  };
  const notifier = createNotifier({ db, stateDir, store });
  const supervisor = createSupervisor({ db, stateDir, store, getServices: () => [service], getProfiles: () => ({}), notifyFailure: notifier.notifyFailure });
  try {
    supervisor.startService(service);
    await once(supervisor.children.get(service.id), 'exit');
    const handle = createRoutes({
      getServices: () => [service],
      listNotifications: () => notifications.listNotifications(db),
      markNotificationRead: id => notifications.markNotificationRead(db, id),
      tailServiceLog: id => logs.tailLog(logs.serviceLogPath(stateDir, id), 200),
    });
    const notification = (await handle('GET', '/api/notifications')).body[0];
    assert.equal(notification.service_id, service.id);
    assert.equal(notification.job_id, null);
    assert.equal(notification.log_path, undefined);
    assert.equal((await handle('POST', `/api/notifications/${notification.id}/read`)).body.service_id, service.id);
    const response = await handle('GET', `/api/services/${service.id}/logs`);
    assert.equal(response.body.serviceId, service.id);
    assert.match(response.body.log, /stdout example/);
    assert.match(response.body.log, /stderr example/);
    assert.equal((await handle('GET', '/api/services/missing/logs')).status, 404);
    assert.equal((await handle('GET', '/api/services/%2E%2E/logs')).status, 400);
    assert.equal((await handle('GET', '/api/services/a%2Fb/logs')).status, 400);
    const deletedHandle = createRoutes({
      getServices: () => [],
      getNotification: (id) => notifications.getNotification(db, id),
      readNotificationServiceLog: (entry) => logs.readOwnedServiceLog(stateDir, entry, 200),
      tailServiceLog: (id) => logs.tailLog(logs.serviceLogPath(stateDir, id), 200),
    });
    const deletedLog = await deletedHandle('GET', `/api/notifications/${notification.id}/log`);
    assert.equal(deletedLog.status, 200);
    assert.match(deletedLog.body.log, /stdout example/);
    assert.match(deletedLog.body.log, /stderr example/);
    assert.equal((await deletedHandle('GET', `/api/services/${service.id}/logs`)).status, 404);
    db.close();
    const reopened = dbStore.openDatabase(join(stateDir, 'state.db'));
    try { assert.equal(notifications.listNotifications(reopened)[0].service_id, service.id); }
    finally { reopened.close(); }
  } finally { if (db.isOpen) db.close(); rmSync(stateDir, { recursive: true, force: true }); }
});

const serviceYaml = `- kind: service
  id: example-service
  enabled: false
  restart:
    policy: never
    minDelaySeconds: 1
    maxDelaySeconds: 5
    crashLoopThreshold:
      failures: 2
      withinSeconds: 60
  exec:
    command: ["node", "-e", "process.exit(0)"]
`;

function notificationRoutes(db, stateDir, services) {
  return createRoutes({
    getServices: () => services,
    getNotification: (id) => notifications.getNotification(db, id),
    readNotificationServiceLog: (entry) => logs.readOwnedServiceLog(stateDir, entry, 200),
    tailServiceLog: (id) => logs.tailLog(logs.serviceLogPath(stateDir, id), 200),
  });
}

test('registered service without logs returns empty content', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'jobd-empty-log-'));
  try {
    const handle = createRoutes({ getServices: () => [{ id: 'new-service' }], tailServiceLog: id => logs.tailLog(logs.serviceLogPath(stateDir, id), 200) });
    assert.deepEqual((await handle('GET', '/api/services/new-service/logs')).body, { serviceId: 'new-service', log: '' });
  } finally { rmSync(stateDir, { recursive: true, force: true }); }
});

test('a reused service id does not attach its log to the previous notification', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'jobd-service-reuse-'));
  const db = dbStore.openDatabase(join(stateDir, 'state.db'));
  try {
    const previousPath = logs.boundServiceLogPath(stateDir, 'example-service');
    logs.appendLog(previousPath, 'previous service log');
    writeFileSync(`${previousPath}.1`, 'rotated previous\n');
    const previous = notifications.addNotification(db, {
      source: 'service', title: 'previous', message: 'failed', serviceId: 'example-service', logPath: previousPath,
    });
    const legacy = notifications.addNotification(db, {
      source: 'service', title: 'legacy', message: 'failed', serviceId: 'example-service',
    });
    const detached = detachPreviousServiceLog(db, stateDir, 'example-service');
    logs.appendLog(previousPath, 'replacement service log');
    const replacement = notifications.addNotification(db, {
      source: 'service', title: 'replacement', message: 'failed', serviceId: 'example-service',
      logPath: logs.boundServiceLogPath(stateDir, 'example-service'),
    });
    const handle = notificationRoutes(db, stateDir, [{ id: 'example-service' }]);
    const [previousLog, legacyLog, replacementLog, currentLog] = await Promise.all([
      handle('GET', `/api/notifications/${previous.id}/log`),
      handle('GET', `/api/notifications/${legacy.id}/log`),
      handle('GET', `/api/notifications/${replacement.id}/log`),
      handle('GET', '/api/services/example-service/logs'),
    ]);
    assert.equal(previousLog.status, 200);
    assert.match(previousLog.body.log, /previous service log/);
    assert.doesNotMatch(previousLog.body.log, /replacement service log/);
    assert.match(legacyLog.body.log, /previous service log/);
    assert.doesNotMatch(legacyLog.body.log, /replacement service log/);
    assert.match(replacementLog.body.log, /replacement service log/);
    assert.doesNotMatch(replacementLog.body.log, /previous service log/);
    assert.match(currentLog.body.log, /replacement service log/);
    assert.doesNotMatch(currentLog.body.log, /previous service log/);
    assert.match(readFileSync(detached.archivedPath, 'utf8'), /previous service log/);
    assert.match(readFileSync(`${detached.archivedPath}.1`, 'utf8'), /rotated previous/);
  } finally { db.close(); rmSync(stateDir, { recursive: true, force: true }); }
});

test('notification log reads reject another service, a symlink, and an unsafe id', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'jobd-service-log-guard-'));
  const db = dbStore.openDatabase(join(stateDir, 'state.db'));
  try {
    logs.appendLog(logs.serviceLogPath(stateDir, 'other-service'), 'other secret');
    const outside = join(stateDir, 'outside-secret.txt');
    writeFileSync(outside, 'outside secret');
    mkdirSync(join(stateDir, 'logs', 'services', 'linked-service'), { recursive: true });
    symlinkSync(outside, logs.serviceLogPath(stateDir, 'linked-service'));
    const other = notifications.addNotification(db, {
      source: 'service', title: 'other', message: 'failed', serviceId: 'example-service',
      logPath: logs.serviceLogPath(stateDir, 'other-service'),
    });
    const linked = notifications.addNotification(db, {
      source: 'service', title: 'linked', message: 'failed', serviceId: 'linked-service',
      logPath: logs.serviceLogPath(stateDir, 'linked-service'),
    });
    const unsafe = notifications.addNotification(db, {
      source: 'service', title: 'unsafe', message: 'failed', serviceId: '..',
    });
    const job = notifications.addNotification(db, {
      source: 'job', title: 'job', message: 'failed', jobId: 'example-job',
    });
    const handle = notificationRoutes(db, stateDir, []);
    for (const id of [other.id, linked.id, unsafe.id, job.id, 'missing']) {
      const response = await handle('GET', `/api/notifications/${id}/log`);
      assert.equal(response.status, 404);
      assert.doesNotMatch(JSON.stringify(response.body), /secret/);
    }
    assert.equal((await handle('GET', '/api/notifications/%2E%2E/log')).status, 400);
    const outsideDir = join(stateDir, 'outside-dir');
    mkdirSync(outsideDir);
    symlinkSync(outsideDir, join(stateDir, 'logs', 'services', 'linked-dir'));
    const linkedDir = notifications.addNotification(db, {
      source: 'service', title: 'linked dir', message: 'failed', serviceId: 'linked-dir',
      logPath: logs.boundServiceLogPath(stateDir, 'linked-dir'),
    });
    const detached = detachPreviousServiceLog(db, stateDir, 'linked-dir');
    assert.equal(detached.moved, false);
    assert.equal(lstatSync(join(stateDir, 'logs', 'services', 'linked-dir')).isSymbolicLink(), true);
    logs.appendLog(logs.serviceLogPath(stateDir, 'linked-dir'), 'new through live path');
    const linkedDirLog = await handle('GET', `/api/notifications/${linkedDir.id}/log`);
    assert.equal(linkedDirLog.status, 200);
    assert.equal(linkedDirLog.body.log, '');
    assert.doesNotMatch(linkedDirLog.body.log, /new through live path/);
  } finally { db.close(); rmSync(stateDir, { recursive: true, force: true }); }
});

test('creating or reloading the same service id detaches only a displaced log', async () => {
  const configDir = mkdtempSync(join(tmpdir(), 'jobd-service-id-cfg-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'jobd-service-id-state-'));
  const db = dbStore.openDatabase(join(stateDir, 'state.db'));
  try {
    mkdirSync(join(configDir, 'jobs.d'), { recursive: true });
    writeFileSync(join(configDir, 'config.yaml'), 'ui:\n  port: 0\n');
    writeFileSync(join(configDir, 'profiles.yaml'), 'profiles: {}\n');
    writeFileSync(join(configDir, 'jobs.d', 'services.yaml'), '[]\n');
    const cfg = createConfigStore(configDir);
    const hooks = serviceLogIdentityHooks({
      db,
      stateDir,
      getServices: () => cfg.getServices(),
      createService: (entry, opts) => cfg.createService(entry, opts),
      reloadConfig: (beforeApply) => cfg.reload(beforeApply),
    });
    const livePath = logs.serviceLogPath(stateDir, 'example-service');
    logs.appendLog(livePath, 'left by deleted service');
    const notification = notifications.addNotification(db, {
      source: 'service', title: 'old', message: 'failed', serviceId: 'example-service', logPath: livePath,
    });
    const service = {
      id: 'example-service', kind: 'service', enabled: false,
      restart: { policy: 'never', minDelaySeconds: 1, maxDelaySeconds: 5, crashLoopThreshold: { failures: 2, withinSeconds: 60 } },
      exec: { command: ['node', '-e', 'process.exit(0)'] },
    };
    assert.throws(() => hooks.createService({ id: 'example-service', kind: 'service' }), /restart\.policy/);
    assert.match(logs.tailLog(livePath, 20), /left by deleted service/);
    hooks.createService(service);
    logs.appendLog(livePath, 'new service log');
    const handle = notificationRoutes(db, stateDir, cfg.getServices());
    const response = await handle('GET', `/api/notifications/${notification.id}/log`);
    assert.match(response.body.log, /left by deleted service/);
    assert.doesNotMatch(response.body.log, /new service log/);
    assert.throws(() => hooks.createService(service), /duplicate id/);
    assert.match(logs.tailLog(livePath, 20), /new service log/);
  } finally { db.close(); rmSync(configDir, { recursive: true, force: true }); rmSync(stateDir, { recursive: true, force: true }); }
});

test('reload keeps the current service log and detaches it when that id returns', async () => {
  const configDir = mkdtempSync(join(tmpdir(), 'jobd-service-reload-cfg-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'jobd-service-reload-state-'));
  const db = dbStore.openDatabase(join(stateDir, 'state.db'));
  try {
    mkdirSync(join(configDir, 'jobs.d'), { recursive: true });
    writeFileSync(join(configDir, 'config.yaml'), 'ui:\n  port: 0\n');
    writeFileSync(join(configDir, 'profiles.yaml'), 'profiles: {}\n');
    const serviceFile = join(configDir, 'jobs.d', 'services.yaml');
    writeFileSync(serviceFile, serviceYaml);
    const cfg = createConfigStore(configDir);
    const hooks = serviceLogIdentityHooks({
      db,
      stateDir,
      getServices: () => cfg.getServices(),
      createService: (entry, opts) => cfg.createService(entry, opts),
      reloadConfig: (beforeApply) => cfg.reload(beforeApply),
    });
    const livePath = logs.serviceLogPath(stateDir, 'example-service');
    logs.appendLog(livePath, 'current service log');
    const notification = notifications.addNotification(db, {
      source: 'service', title: 'current', message: 'failed', serviceId: 'example-service',
    });
    hooks.reloadConfig();
    assert.match(logs.tailLog(livePath, 20), /current service log/);
    writeFileSync(serviceFile, '[]\n');
    hooks.reloadConfig();
    assert.match(logs.tailLog(livePath, 20), /current service log/);
    writeFileSync(serviceFile, serviceYaml);
    hooks.reloadConfig();
    logs.appendLog(livePath, 'returned service log');
    const handle = notificationRoutes(db, stateDir, []);
    const response = await handle('GET', `/api/notifications/${notification.id}/log`);
    assert.equal(response.status, 200);
    assert.match(response.body.log, /current service log/);
    assert.doesNotMatch(response.body.log, /returned service log/);
  } finally { db.close(); rmSync(configDir, { recursive: true, force: true }); rmSync(stateDir, { recursive: true, force: true }); }
});

const jobYaml = `- kind: scheduled
  id: example-job
  description: before
  enabled: false
  schedule: { type: interval, everySeconds: 3600 }
  timeoutSeconds: 30
  exec:
    command: ["node", "-e", "process.exit(0)"]
`;

function restoredServiceFixture() {
  const configDir = mkdtempSync(join(tmpdir(), 'jobd-crud-reload-cfg-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'jobd-crud-reload-state-'));
  const db = dbStore.openDatabase(join(stateDir, 'state.db'));
  mkdirSync(join(configDir, 'jobs.d'), { recursive: true });
  writeFileSync(join(configDir, 'config.yaml'), 'ui:\n  port: 0\n');
  writeFileSync(join(configDir, 'profiles.yaml'), 'profiles: {}\n');
  writeFileSync(join(configDir, 'jobs.d', 'job.yaml'), jobYaml);
  writeFileSync(join(configDir, 'jobs.d', 'services.yaml'), serviceYaml);
  const cfg = createConfigStore(configDir);
  const hooks = serviceLogIdentityHooks({
    db, stateDir,
    getServices: () => cfg.getServices(),
    createService: (entry, opts) => cfg.createService(entry, opts),
    deleteService: (id) => cfg.deleteService(id),
    reloadConfig: (beforeApply) => cfg.reload(beforeApply),
    installBeforeReload: (beforeApply) => cfg.setBeforeReload(beforeApply),
  });
  hooks.deleteService('example-service');
  writeFileSync(join(configDir, 'jobs.d', 'services.yaml'), serviceYaml);
  const livePath = logs.serviceLogPath(stateDir, 'example-service');
  logs.appendLog(livePath, 'previous service log');
  const notification = notifications.addNotification(db, {
    source: 'service', title: 'previous', message: 'failed', serviceId: 'example-service', logPath: livePath,
  });
  const job = cfg.getJobs()[0];
  return { configDir, stateDir, db, cfg, livePath, notification, job };
}

test('updating another entry separates a service restored in the config files', async () => {
  const fixture = restoredServiceFixture();
  const { configDir, stateDir, db, cfg, livePath, notification, job } = fixture;
  try {
    cfg.updateJob(job.id, { ...job, description: 'after' });
    assert.equal(cfg.getServices().some((service) => service.id === 'example-service'), true);
    logs.appendLog(livePath, 'current generation log');
    const updated = cfg.getJobs()[0];
    cfg.updateJob(updated.id, { ...updated, description: 'again' });
    assert.match(logs.tailLog(livePath, 20), /current generation log/);
    const response = await notificationRoutes(db, stateDir, cfg.getServices())('GET', `/api/notifications/${notification.id}/log`);
    assert.match(response.body.log, /previous service log/);
    assert.doesNotMatch(response.body.log, /current generation log/);
  } finally { db.close(); rmSync(configDir, { recursive: true, force: true }); rmSync(stateDir, { recursive: true, force: true }); }
});

test('a failed separation during entry update does not publish the restored service', async () => {
  const fixture = restoredServiceFixture();
  const { configDir, stateDir, db, cfg, livePath, notification, job } = fixture;
  try {
    writeFileSync(join(stateDir, 'logs', 'service-archives'), 'blocked');
    assert.throws(() => cfg.updateJob(job.id, { ...job, description: 'after' }), /ENOTDIR|EEXIST/);
    assert.equal(cfg.getServices().some((service) => service.id === 'example-service'), false);
    assert.match(logs.tailLog(livePath, 20), /previous service log/);
    assert.match(logs.readOwnedServiceLog(stateDir, notifications.getNotification(db, notification.id)), /previous service log/);
    rmSync(join(stateDir, 'logs', 'service-archives'));
    const blocked = cfg.getJobs()[0];
    cfg.updateJob(blocked.id, { ...blocked, description: 'recovered' });
    logs.appendLog(livePath, 'after recovery');
    assert.match(logs.readOwnedServiceLog(stateDir, notifications.getNotification(db, notification.id)), /previous service log/);
    assert.doesNotMatch(logs.readOwnedServiceLog(stateDir, notifications.getNotification(db, notification.id)), /after recovery/);
  } finally { db.close(); rmSync(configDir, { recursive: true, force: true }); rmSync(stateDir, { recursive: true, force: true }); }
});

test('a service removed by an entry update is separated when the same id returns', async () => {
  const configDir = mkdtempSync(join(tmpdir(), 'jobd-crud-readd-cfg-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'jobd-crud-readd-state-'));
  const db = dbStore.openDatabase(join(stateDir, 'state.db'));
  try {
    mkdirSync(join(configDir, 'jobs.d'), { recursive: true });
    writeFileSync(join(configDir, 'config.yaml'), 'ui:\n  port: 0\n');
    writeFileSync(join(configDir, 'profiles.yaml'), 'profiles: {}\n');
    writeFileSync(join(configDir, 'jobs.d', 'job.yaml'), jobYaml);
    const serviceFile = join(configDir, 'jobs.d', 'services.yaml');
    writeFileSync(serviceFile, serviceYaml);
    const cfg = createConfigStore(configDir);
    serviceLogIdentityHooks({
      db, stateDir,
      getServices: () => cfg.getServices(),
      reloadConfig: (beforeApply) => cfg.reload(beforeApply),
      installBeforeReload: (beforeApply) => cfg.setBeforeReload(beforeApply),
    });
    reconcileServiceLogIdentities(db, stateDir, cfg.getServices());
    const livePath = logs.serviceLogPath(stateDir, 'example-service');
    logs.appendLog(livePath, 'previous service log');
    const notification = notifications.addNotification(db, {
      source: 'service', title: 'previous', message: 'failed', serviceId: 'example-service', logPath: livePath,
    });
    writeFileSync(serviceFile, '[]\n');
    const job = cfg.getJobs()[0];
    cfg.updateJob(job.id, { ...job, description: 'service removed' });
    assert.equal(cfg.getServices().some((service) => service.id === 'example-service'), false);
    writeFileSync(serviceFile, serviceYaml);
    const removed = cfg.getJobs()[0];
    cfg.updateJob(removed.id, { ...removed, description: 'service returned' });
    logs.appendLog(livePath, 'returned service log');
    const response = await notificationRoutes(db, stateDir, cfg.getServices())('GET', `/api/notifications/${notification.id}/log`);
    assert.match(response.body.log, /previous service log/);
    assert.doesNotMatch(response.body.log, /returned service log/);
  } finally { db.close(); rmSync(configDir, { recursive: true, force: true }); rmSync(stateDir, { recursive: true, force: true }); }
});

test('notification screen reads a service log through the notification', () => {
  const source = readFileSync(new URL('../src/ui/app.js', import.meta.url), 'utf8');
  const daemon = readFileSync(new URL('../bin/jobd.mjs', import.meta.url), 'utf8');
  assert.match(source, /state\.tab === 'notifications' && item\.service_id/);
  assert.match(source, /\/api\/notifications\/\$\{encodeURIComponent\(item\.id\)\}\/log/);
  assert.match(source, /\/api\/services\/\$\{encodeURIComponent\(id\)\}\/logs/);
  assert.match(daemon, /serviceLogIdentityHooks/);
  assert.match(daemon, /reconcileServiceLogIdentities/);
  assert.match(daemon, /installBeforeReload/);
});

test('a missing previous log directory still keeps the old notification off the new log', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'jobd-service-no-dir-'));
  const db = dbStore.openDatabase(join(stateDir, 'state.db'));
  try {
    const livePath = logs.boundServiceLogPath(stateDir, 'example-service');
    const previous = notifications.addNotification(db, {
      source: 'service', title: 'previous', message: 'failed', serviceId: 'example-service', logPath: livePath,
    });
    const legacy = notifications.addNotification(db, {
      source: 'service', title: 'legacy', message: 'failed', serviceId: 'example-service',
    });
    const detached = detachPreviousServiceLog(db, stateDir, 'example-service');
    assert.equal(detached.moved, false);
    logs.appendLog(livePath, 'replacement service log');
    const replacement = notifications.addNotification(db, {
      source: 'service', title: 'replacement', message: 'failed', serviceId: 'example-service', logPath: livePath,
    });
    const handle = notificationRoutes(db, stateDir, [{ id: 'example-service' }]);
    const [previousLog, legacyLog, replacementLog] = await Promise.all([
      handle('GET', `/api/notifications/${previous.id}/log`),
      handle('GET', `/api/notifications/${legacy.id}/log`),
      handle('GET', `/api/notifications/${replacement.id}/log`),
    ]);
    assert.equal(previousLog.status, 200);
    assert.equal(previousLog.body.log, '');
    assert.equal(legacyLog.body.log, '');
    assert.match(replacementLog.body.log, /replacement service log/);
  } finally { db.close(); rmSync(stateDir, { recursive: true, force: true }); }
});

test('restoring a deleted service id at startup does not give its notifications the new log', async () => {
  const configDir = mkdtempSync(join(tmpdir(), 'jobd-service-restart-cfg-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'jobd-service-restart-state-'));
  const db = dbStore.openDatabase(join(stateDir, 'state.db'));
  try {
    mkdirSync(join(configDir, 'jobs.d'), { recursive: true });
    writeFileSync(join(configDir, 'config.yaml'), 'ui:\n  port: 0\n');
    writeFileSync(join(configDir, 'profiles.yaml'), 'profiles: {}\n');
    const serviceFile = join(configDir, 'jobs.d', 'services.yaml');
    writeFileSync(serviceFile, serviceYaml);
    const running = createConfigStore(configDir);
    const hooks = serviceLogIdentityHooks({
      db,
      stateDir,
      getServices: () => running.getServices(),
      createService: (entry, opts) => running.createService(entry, opts),
      deleteService: (id) => running.deleteService(id),
      reloadConfig: (beforeApply) => running.reload(beforeApply),
    });
    reconcileServiceLogIdentities(db, stateDir, running.getServices());
    const livePath = logs.serviceLogPath(stateDir, 'example-service');
    const previous = notifications.addNotification(db, {
      source: 'service', title: 'previous', message: 'failed', serviceId: 'example-service', logPath: livePath,
    });
    const legacy = notifications.addNotification(db, {
      source: 'service', title: 'legacy', message: 'failed', serviceId: 'example-service',
    });
    hooks.deleteService('example-service');
    writeFileSync(serviceFile, serviceYaml);
    const restarted = createConfigStore(configDir);
    reconcileServiceLogIdentities(db, stateDir, restarted.getServices());
    logs.appendLog(livePath, 'restarted service log');
    const handle = notificationRoutes(db, stateDir, restarted.getServices());
    const [previousLog, legacyLog, currentLog] = await Promise.all([
      handle('GET', `/api/notifications/${previous.id}/log`),
      handle('GET', `/api/notifications/${legacy.id}/log`),
      handle('GET', '/api/services/example-service/logs'),
    ]);
    assert.equal(previousLog.body.log, '');
    assert.equal(legacyLog.body.log, '');
    assert.match(currentLog.body.log, /restarted service log/);
    assert.doesNotMatch(previousLog.body.log, /restarted service log/);
    assert.doesNotMatch(legacyLog.body.log, /restarted service log/);
  } finally { db.close(); rmSync(configDir, { recursive: true, force: true }); rmSync(stateDir, { recursive: true, force: true }); }
});

test('startup keeps the log for a service that is still configured', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'jobd-service-adopt-'));
  const db = dbStore.openDatabase(join(stateDir, 'state.db'));
  try {
    const service = { id: 'example-service' };
    reconcileServiceLogIdentities(db, stateDir, [service]);
    const livePath = logs.serviceLogPath(stateDir, service.id);
    logs.appendLog(livePath, 'still this service');
    const notification = notifications.addNotification(db, {
      source: 'service', title: 'current', message: 'failed', serviceId: service.id,
    });
    reconcileServiceLogIdentities(db, stateDir, [service]);
    logs.appendLog(livePath, 'later line');
    const handle = notificationRoutes(db, stateDir, [service]);
    const response = await handle('GET', `/api/notifications/${notification.id}/log`);
    assert.match(response.body.log, /still this service/);
    assert.match(response.body.log, /later line/);
  } finally { db.close(); rmSync(stateDir, { recursive: true, force: true }); }
});

test('archive failure leaves a recreated service unpublished for create and reload', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-archive-failure-'));
  const configDir = join(dir, 'config');
  const stateDir = join(dir, 'state');
  mkdirSync(stateDir);
  mkdirSync(join(configDir, 'jobs.d'), { recursive: true });
  const db = dbStore.openDatabase(join(stateDir, 'state.db'));
  try {
    const cfg = createConfigStore(configDir);
    const hooks = serviceLogIdentityHooks({
      db, stateDir, getServices: () => cfg.getServices(),
      createService: (entry) => cfg.createService(entry),
      reloadConfig: (beforeApply) => cfg.reload(beforeApply),
    });
    reconcileServiceLogIdentities(db, stateDir, []);
    const livePath = logs.serviceLogPath(stateDir, 'example-service');
    logs.appendLog(livePath, 'original generation');
    const notification = notifications.addNotification(db, {
      source: 'service', title: 'old', message: 'failed', serviceId: 'example-service', logPath: livePath,
    });
    writeFileSync(join(stateDir, 'logs', 'service-archives'), 'blocks archive directory');
    const service = {
      id: 'example-service', kind: 'service', enabled: true,
      restart: { policy: 'never', minDelaySeconds: 1, maxDelaySeconds: 5, crashLoopThreshold: { failures: 1, withinSeconds: 60 } },
      exec: { command: [process.execPath, '-e', 'process.exit(0)'] },
    };
    assert.throws(() => hooks.createService(service), /ENOTDIR|EEXIST/);
    assert.deepEqual(cfg.getServices(), []);
    assert.deepEqual(createConfigStore(configDir).getServices(), []);
    writeFileSync(join(configDir, 'jobs.d', 'services.yaml'), serviceYaml);
    assert.match(hooks.reloadConfig().error, /ENOTDIR|EEXIST/);
    assert.deepEqual(cfg.getServices(), []);
    assert.match(logs.readOwnedServiceLog(stateDir, notifications.getNotification(db, notification.id)), /original generation/);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a replaced process reports its archived log after the new process starts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-old-process-'));
  const configDir = join(dir, 'config');
  const stateDir = join(dir, 'state');
  mkdirSync(stateDir);
  const db = dbStore.openDatabase(join(stateDir, 'state.db'));
  const store = { ...dbStore, ...logs, ...notifications };
  const cfg = createConfigStore(configDir);
  const notifier = createNotifier({ db, stateDir, store });
  const supervisor = createSupervisor({ db, stateDir, store, getServices: () => cfg.getServices(), getProfiles: () => ({}), notifyFailure: notifier.notifyFailure });
  const hooks = serviceLogIdentityHooks({
    db, stateDir, getServices: () => cfg.getServices(),
    createService: (entry) => cfg.createService(entry),
    deleteService: (id) => cfg.deleteService(id),
    onLogDetached: (id, path) => supervisor.retargetServiceLog(id, path),
  });
  const service = {
    id: 'example-service', kind: 'service', enabled: true,
    restart: { policy: 'never', minDelaySeconds: 1, maxDelaySeconds: 5, crashLoopThreshold: { failures: 1, withinSeconds: 60 } },
    stop: { graceSeconds: 1 },
    exec: { command: [process.execPath, '-e', 'console.log("old process output"); setInterval(() => {}, 1000)'] },
  };
  let oldChild;
  try {
    hooks.createService(service);
    supervisor.startService(service);
    oldChild = supervisor.children.get(service.id);
    const livePath = logs.serviceLogPath(stateDir, service.id);
    const waitLog = async (text) => {
      for (let n = 0; n < 100; n++) {
        if (logs.tailLog(livePath).includes(text)) return;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.fail(`missing process output: ${text}`);
    };
    await waitLog('old process output');
    hooks.deleteService(service.id);
    const replacement = { ...service, exec: { command: [process.execPath, '-e', 'console.log("new process output"); setInterval(() => {}, 1000)'] } };
    hooks.createService(replacement);
    supervisor.startService(replacement);
    await waitLog('new process output');
    const oldExit = once(oldChild, 'exit');
    oldChild.kill('SIGTERM');
    await oldExit;
    const notification = notifications.listNotifications(db)[0];
    assert.ok(notification);
    const response = await notificationRoutes(db, stateDir, cfg.getServices())('GET', `/api/notifications/${notification.id}/log`);
    assert.match(response.body.log, /old process output/);
    assert.doesNotMatch(response.body.log, /new process output/);
    assert.match(logs.tailLog(livePath), /new process output/);
    assert.doesNotMatch(logs.tailLog(livePath), /old process output/);
  } finally {
    if (oldChild && oldChild.exitCode === null && oldChild.signalCode === null) {
      const exited = once(oldChild, 'exit');
      oldChild.kill('SIGKILL');
      await exited;
    }
    await supervisor.stopAll();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a health check that finishes after its process exits cannot notify for the replacement', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-stale-health-'));
  const stateDir = join(dir, 'state');
  mkdirSync(stateDir);
  const db = dbStore.openDatabase(join(stateDir, 'state.db'));
  const cfg = createConfigStore(join(dir, 'config'));
  let receiveRequest;
  const requested = new Promise(resolve => { receiveRequest = resolve; });
  const server = createServer((req, res) => receiveRequest(res));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const events = [];
  const supervisor = createSupervisor({
    db, stateDir, store: { ...dbStore, ...logs }, getServices: () => cfg.getServices(), getProfiles: () => ({}),
    notifyFailure: (event) => events.push(event),
  });
  const hooks = serviceLogIdentityHooks({
    db, stateDir, getServices: () => cfg.getServices(),
    createService: (entry) => cfg.createService(entry),
    deleteService: (id) => cfg.deleteService(id),
    onLogDetached: (id, path) => supervisor.retargetServiceLog(id, path),
  });
  const service = {
    id: 'example-service', kind: 'service', enabled: true,
    restart: { policy: 'never', minDelaySeconds: 1, maxDelaySeconds: 5, crashLoopThreshold: { failures: 1, withinSeconds: 60 } },
    stop: { graceSeconds: 1 },
    healthcheck: { type: 'http', url: `http://127.0.0.1:${server.address().port}`, timeoutSeconds: 5, intervalSeconds: 1 },
    exec: { command: [process.execPath, '-e', 'setInterval(() => {}, 1000)'] },
  };
  let tick;
  try {
    hooks.createService(service);
    supervisor.startService(service);
    const oldChild = supervisor.children.get(service.id);
    tick = supervisor.tick();
    const response = await requested;
    const exited = once(oldChild, 'exit');
    oldChild.kill('SIGTERM');
    await exited;
    hooks.deleteService(service.id);
    hooks.createService(service);
    supervisor.startService(service);
    const notificationsBefore = events.length;
    response.writeHead(503);
    response.end();
    await tick;
    assert.equal(events.length, notificationsBefore);
    assert.equal(events.filter(event => event.unhealthy).length, 0);
    assert.equal(dbStore.getServiceState(db, service.id).state, 'running');
  } finally {
    server.closeAllConnections();
    await tick;
    await supervisor.stopAll();
    await new Promise(resolve => server.close(resolve));
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a surviving old process is not the recreated service during health checks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-stale-generation-health-'));
  const stateDir = join(dir, 'state');
  mkdirSync(stateDir);
  const db = dbStore.openDatabase(join(stateDir, 'state.db'));
  const cfg = createConfigStore(join(dir, 'config'));
  const events = [];
  const supervisor = createSupervisor({
    db, stateDir, store: { ...dbStore, ...logs }, getServices: () => cfg.getServices(), getProfiles: () => ({}),
    notifyFailure: (event) => events.push(event),
  });
  const hooks = serviceLogIdentityHooks({
    db, stateDir, getServices: () => cfg.getServices(),
    createService: (entry) => cfg.createService(entry),
    deleteService: (id) => cfg.deleteService(id),
    onLogDetached: (id, path) => supervisor.retargetServiceLog(id, path),
  });
  const started = join(dir, 'started');
  const base = {
    id: 'example-service', kind: 'service', enabled: true, autostart: true,
    restart: { policy: 'never', minDelaySeconds: 1, maxDelaySeconds: 5, crashLoopThreshold: { failures: 1, withinSeconds: 60 } },
    stop: { graceSeconds: 1 },
  };
  const oldService = {
    ...base,
    exec: { command: [process.execPath, '-e', 'setInterval(() => {}, 1000)'] },
  };
  const newService = {
    ...base,
    healthcheck: { type: 'command', command: [process.execPath, '-e', 'process.exit(1)'], timeoutSeconds: 1, intervalSeconds: 1, onUnhealthy: 'notify' },
    exec: { command: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(started)}, 'new'); setInterval(() => {}, 1000)`] },
  };
  let oldChild;
  try {
    hooks.createService(oldService);
    supervisor.startService(oldService);
    oldChild = supervisor.children.get(oldService.id);
    hooks.deleteService(oldService.id);
    hooks.createService(newService);
    await supervisor.tick();
    for (let n = 0; n < 100 && !existsSync(started); n++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(existsSync(started), true);
    assert.notEqual(supervisor.children.get(oldService.id), oldChild);
    assert.equal(dbStore.getServiceState(db, oldService.id).state, 'running');
    assert.equal(events.filter(event => event.unhealthy).length, 0);
    assert.equal(oldChild.exitCode, null);
  } finally {
    if (oldChild && oldChild.exitCode === null && oldChild.signalCode === null) {
      const exited = once(oldChild, 'exit');
      oldChild.kill('SIGKILL');
      await exited;
    }
    await supervisor.stopAll();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stop reaches the previous process after the new generation starts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-stop-owned-'));
  const stateDir = join(dir, 'state');
  mkdirSync(stateDir);
  const db = dbStore.openDatabase(join(stateDir, 'state.db'));
  const cfg = createConfigStore(join(dir, 'config'));
  const supervisor = createSupervisor({ db, stateDir, store: { ...dbStore, ...logs }, getServices: () => cfg.getServices(), getProfiles: () => ({}) });
  const hooks = serviceLogIdentityHooks({
    db, stateDir, getServices: () => cfg.getServices(),
    createService: (entry) => cfg.createService(entry),
    deleteService: (id) => cfg.deleteService(id),
    onLogDetached: (id, path) => supervisor.retargetServiceLog(id, path),
  });
  const started = join(dir, 'started');
  const base = {
    id: 'example-service', kind: 'service', enabled: true, autostart: true,
    restart: { policy: 'never', minDelaySeconds: 1, maxDelaySeconds: 5, crashLoopThreshold: { failures: 1, withinSeconds: 60 } },
    stop: { graceSeconds: 1 },
  };
  let oldChild;
  try {
    hooks.createService({ ...base, exec: { command: [process.execPath, '-e', 'setInterval(() => {}, 1000)'] } });
    supervisor.startService(cfg.getServices()[0]);
    oldChild = supervisor.children.get(base.id);
    hooks.deleteService(base.id);
    hooks.createService({
      ...base,
      exec: { command: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(started)}, 'new'); setInterval(() => {}, 1000)`] },
    });
    await supervisor.tick();
    for (let n = 0; n < 100 && !existsSync(started); n++) await new Promise(resolve => setTimeout(resolve, 10));
    const newChild = supervisor.children.get(base.id);
    assert.notEqual(newChild, oldChild);
    assert.equal(oldChild.exitCode, null);
    await supervisor.stopAll();
    assert.ok(oldChild.exitCode !== null || oldChild.signalCode !== null);
    assert.ok(newChild.exitCode !== null || newChild.signalCode !== null);
  } finally {
    if (oldChild && oldChild.exitCode === null && oldChild.signalCode === null) {
      const exited = once(oldChild, 'exit');
      oldChild.kill('SIGKILL');
      await exited;
    }
    await supervisor.stopAll();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stop before the replacement tick keeps the new generation stopped', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jobd-stop-before-tick-'));
  const stateDir = join(dir, 'state');
  mkdirSync(stateDir);
  const db = dbStore.openDatabase(join(stateDir, 'state.db'));
  const cfg = createConfigStore(join(dir, 'config'));
  const supervisor = createSupervisor({ db, stateDir, store: { ...dbStore, ...logs }, getServices: () => cfg.getServices(), getProfiles: () => ({}) });
  const hooks = serviceLogIdentityHooks({
    db, stateDir, getServices: () => cfg.getServices(),
    createService: (entry) => cfg.createService(entry),
    deleteService: (id) => cfg.deleteService(id),
    onLogDetached: (id, path) => supervisor.retargetServiceLog(id, path),
  });
  const started = join(dir, 'started');
  const service = {
    id: 'example-service', kind: 'service', enabled: true, autostart: true,
    restart: { policy: 'never', minDelaySeconds: 1, maxDelaySeconds: 5, crashLoopThreshold: { failures: 1, withinSeconds: 60 } },
    stop: { graceSeconds: 1 },
    exec: { command: [process.execPath, '-e', 'setInterval(() => {}, 1000)'] },
  };
  let oldChild;
  try {
    hooks.createService(service);
    supervisor.startService(service);
    oldChild = supervisor.children.get(service.id);
    hooks.deleteService(service.id);
    hooks.createService({
      ...service,
      exec: { command: [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(started)}, 'new'); setInterval(() => {}, 1000)`] },
    });
    await supervisor.stopService(service.id, cfg.getServices()[0]);
    await supervisor.tick();
    assert.equal(existsSync(started), false);
    assert.equal(supervisor.children.has(service.id), false);
    assert.equal(dbStore.getKv(db, 'service-meta:example-service').intentionalStop, true);
    assert.ok(oldChild.exitCode !== null || oldChild.signalCode !== null);
  } finally {
    if (oldChild && oldChild.exitCode === null && oldChild.signalCode === null) {
      const exited = once(oldChild, 'exit');
      oldChild.kill('SIGKILL');
      await exited;
    }
    await supervisor.stopAll();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const trigger of ['manual', 'health']) for (const enabled of [false, true]) {
  test(`${trigger} restart preserves replacement autostart=${enabled} during stop`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'jobd-restart-replace-'));
    const stateDir = join(dir, 'state');
    mkdirSync(stateDir);
    const db = dbStore.openDatabase(join(stateDir, 'state.db'));
    const cfg = createConfigStore(join(dir, 'config'));
    const supervisor = createSupervisor({ db, stateDir, store: { ...dbStore, ...logs }, getServices: () => cfg.getServices(), getProfiles: () => ({}) });
    const hooks = serviceLogIdentityHooks({
      db, stateDir, getServices: () => cfg.getServices(),
      createService: (entry) => cfg.createService(entry), deleteService: (id) => cfg.deleteService(id),
      onLogDetached: (id, path) => supervisor.retargetServiceLog(id, path),
    });
    const started = join(dir, 'started');
    const stopping = join(dir, 'stopping');
    const release = join(dir, 'release');
    const service = {
      id: 'example-service', kind: 'service', enabled: true,
      restart: { policy: 'never', minDelaySeconds: 1, maxDelaySeconds: 5, crashLoopThreshold: { failures: 1, withinSeconds: 60 } },
      stop: { graceSeconds: 3 },
      healthcheck: { type: 'command', command: [process.execPath, '-e', 'process.exit(1)'], timeoutSeconds: 1, onUnhealthy: 'restart' },
      exec: { command: [process.execPath, '-e', `const fs = require('fs'); process.on('SIGTERM', () => fs.writeFileSync(${JSON.stringify(stopping)}, 'stopping')); fs.appendFileSync(${JSON.stringify(started)}, 'old\\n'); setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) process.exit(0); }, 10);`] },
    };
    const waitFile = async (file) => {
      for (let n = 0; n < 150; n++) {
        if (existsSync(file)) return;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.fail(`missing marker: ${file}`);
    };
    let restart;
    try {
      hooks.createService(service);
      supervisor.startService(service);
      await waitFile(started);
      const handle = createRoutes({ getServices: () => cfg.getServices(), supervisor });
      restart = trigger === 'manual'
        ? handle('POST', '/api/services/example-service/restart')
        : supervisor.tick();
      await waitFile(stopping);
      hooks.deleteService(service.id);
      hooks.createService({ ...service, enabled, autostart: true, healthcheck: undefined, exec: { command: [process.execPath, '-e', 'setInterval(() => {}, 1000)'] } });
      writeFileSync(release, 'exit');
      await restart;
      assert.equal(readFileSync(started, 'utf8'), 'old\n');
      assert.equal(supervisor.children.has(service.id), false);
      assert.equal(cfg.getServices()[0].enabled, enabled);
      await supervisor.tick();
      assert.equal(supervisor.children.has(service.id), enabled);
      assert.equal(readFileSync(started, 'utf8'), 'old\n');
    } finally {
      writeFileSync(release, 'exit');
      await restart;
      await supervisor.stopAll();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
