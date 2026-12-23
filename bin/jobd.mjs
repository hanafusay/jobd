#!/usr/bin/env node
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { addNotification, getNotification, listNotifications, markNotificationRead } from '../src/store/notifications.mjs';
import { reconcileServiceLogIdentities, serviceLogIdentityHooks } from '../src/store/service-log-identity.mjs';
import { acquireDaemonLock } from '../src/store/daemon-lock.mjs';
import * as dbApi from '../src/store/db.mjs';
import * as logStore from '../src/store/log-store.mjs';
import * as resourceLock from '../src/store/resource-lock.mjs';
import { backfillTargetTitles } from '../src/store/title-backfill.mjs';
import { createScheduler } from '../src/runtime/scheduler.mjs';
import { createSupervisor } from '../src/runtime/supervisor.mjs';
import { createNotifier } from '../src/notify/dispatcher.mjs';
import { createConfigStore, defaultConfigDir } from '../src/store/config-store.mjs';
import { runStartupBootstrap } from '../src/runtime/bootstrap.mjs';
import { createRoutes } from '../src/api/routes.mjs';
import { createJobdServer, defaultSocketPath, defaultStateDir } from '../src/api/server.mjs';
import { mergeObserved } from '../src/observe/launchd-scanner.mjs';
import { controlObserved } from '../src/observe/launchd-control.mjs';

const USAGE = `jobd: ジョブと常駐サービスを動かすdaemonを起動する。引数は受け取らない。

環境変数:
  JOBD_CONFIG_DIR  設定の場所（既定: ~/.config/jobd）
  JOBD_STATE_DIR   状態とソケットの場所（既定: ~/.local/state/jobd）

動いているdaemonの操作には bin/jobctl.mjs を使う。`;

const args = process.argv.slice(2);
if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
  console.log(USAGE);
  process.exit(0);
}
if (args.length) {
  console.error(`知らない引数: ${args.join(' ')}\n\n${USAGE}`);
  process.exit(2);
}

const configDir = process.env.JOBD_CONFIG_DIR ?? defaultConfigDir();
const stateDir = process.env.JOBD_STATE_DIR ?? defaultStateDir();
mkdirSync(stateDir, { recursive: true });

const daemonLock = acquireDaemonLock(stateDir);
if (!daemonLock) {
  console.error(`[jobd] ${stateDir} を使うjobdが動作中のため、起動しない。`);
  process.exit(1);
}

const store = { ...dbApi, ...logStore, ...resourceLock, addNotification };
const db = dbApi.openDatabase(join(stateDir, 'state.db'));
const configStore = createConfigStore(configDir, db, store);
const backfillConfiguredTargetTitles = () => backfillTargetTitles(db, {
  jobs: configStore.getJobs(),
  services: configStore.getServices(),
});
backfillConfiguredTargetTitles();

let supervisor;
const retargetDetachedServiceLog = (serviceId, archivedPath) => supervisor?.retargetServiceLog(serviceId, archivedPath);
const serviceLogs = serviceLogIdentityHooks({
  db,
  stateDir,
  getServices: () => configStore.getServices(),
  getProfiles: () => configStore.getProfiles(),
  createService: (entry, opts) => configStore.createService(entry, opts),
  deleteService: (id) => configStore.deleteService(id),
  reloadConfig: (beforeApply) => configStore.reload(beforeApply),
  onLogDetached: retargetDetachedServiceLog,
  installBeforeReload: (beforeApply) => configStore.setBeforeReload(beforeApply),
});

const notifier = createNotifier({
  db,
  stateDir,
  config: () => configStore.getConfig(),
  store,
});

const getObserved = () => mergeObserved(configStore.getObserved(), configStore.getConfig().observe ?? {});

const scheduler = createScheduler({
  db,
  stateDir,
  getProfiles: () => configStore.getProfiles(),
  getJobs: () => configStore.getJobs(),
  notifyFailure: notifier.notifyFailure,
  compatBridgeDataDir: process.env.JOBD_BRIDGE_DATA_DIR ?? null,
  store,
});

supervisor = createSupervisor({
  db,
  stateDir,
  getProfiles: () => configStore.getProfiles(),
  getServices: () => configStore.getServices(),
  notifyFailure: notifier.notifyFailure,
  store,
});

reconcileServiceLogIdentities(db, stateDir, configStore.getServices(), retargetDetachedServiceLog);

const startedAt = Date.now();
const port = configStore.getConfig().ui?.port ?? 18770;

const handle = createRoutes({
  listNotifications: () => listNotifications(db),
  markNotificationRead: (id) => markNotificationRead(db, id),
  getNotification: (id) => getNotification(db, id),
  readNotificationServiceLog: (notification) => logStore.readOwnedServiceLog(stateDir, notification, 200),
  getJobs: () => configStore.getJobs(),
  getServices: () => configStore.getServices(),
  getObserved,
  getProfiles: () => configStore.getProfiles(),
  scheduler,
  supervisor,
  reloadConfig: () => {
    const result = serviceLogs.reloadConfig();
    backfillConfiguredTargetTitles();
    return result;
  },
  pauseJob: (id) => configStore.pauseJob(id),
  resumeJob: (id) => configStore.resumeJob(id),
  createJob: (body, opts) => configStore.createJob(body, opts),
  updateJob: (id, body) => configStore.updateJob(id, body),
  deleteJob: (id) => configStore.deleteJob(id),
  createService: (body, opts) => serviceLogs.createService(body, opts),
  updateService: (id, body) => configStore.updateService(id, body),
  deleteService: (id) => serviceLogs.deleteService(id),
  validateAll: () => configStore.validateAll(),
  getHealth: () => ({ stateDir, configDir, port, uptimeMs: Date.now() - startedAt }),
  getLatestRun: (jobId) => scheduler.listRuns({ jobId, limit: 1 })[0] ?? null,
  getServiceState: (id) => dbApi.getServiceState(db, id),
  tailServiceLog: (id) => logStore.tailLog(logStore.serviceLogPath(stateDir, id), 200),
  tailJobLog: async (jobId, runs) => {
    const list = runs?.length ? runs : scheduler.listRuns({ jobId, limit: 1 });
    const logPath = list[0]?.log_path;
    return logPath ? logStore.tailLog(logPath, 200) : '';
  },
  controlObserved: (id, action) => {
    const entry = getObserved().find((o) => o.id === id);
    if (!entry) return { status: 404, body: { error: 'not found' } };
    return { body: controlObserved(entry, action) };
  },
});

const server = createJobdServer({ port, handle, socketPath: defaultSocketPath(stateDir) });
server.start();

server.httpServer.once('listening', () => {
  dbApi.recoverInterruptedRuns(db);
  runStartupBootstrap({ server, stateDir, supervisor, scheduler });
});

const schedulerTimer = setInterval(() => {
  scheduler.tick().catch((err) => console.error('[jobd] scheduler', err));
}, 60_000);
const supervisorTimer = setInterval(() => {
  supervisor.tick().catch((err) => console.error('[jobd] supervisor', err));
}, 15_000);
const heartbeatTimer = setInterval(() => {
  server.touchHeartbeat(stateDir);
  writeFileSync(join(stateDir, 'heartbeat'), `${Date.now()}\n`);
}, 60_000);

async function shutdown() {
  clearInterval(schedulerTimer);
  clearInterval(supervisorTimer);
  clearInterval(heartbeatTimer);
  await supervisor.stopAll();
  daemonLock.close();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

console.log(`[jobd] listening on 127.0.0.1:${port}`);
