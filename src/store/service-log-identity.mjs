import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { validateEntry } from '../core/schema.mjs';
import { getKv, setKv } from './db.mjs';
import { boundServiceLogPath, isSafeServiceId } from './log-store.mjs';
import { rebindServiceLog } from './notifications.mjs';

const ACTIVE_IDS_KEY = 'service_log_identity_ids';

function serviceIds(services) {
  return [...new Set((services ?? []).map((service) => service.id).filter(isSafeServiceId))].sort();
}

function readActiveIds(db) {
  const value = getKv(db, ACTIVE_IDS_KEY);
  if (!value || !Array.isArray(value.ids)) return null;
  return new Set(value.ids.filter(isSafeServiceId));
}

function rememberActiveIds(db, ids) {
  setKv(db, ACTIVE_IDS_KEY, { ids: [...ids].sort() });
}

export function detachPreviousServiceLog(db, stateDir, serviceId, onLogDetached) {
  if (!isSafeServiceId(serviceId)) return null;
  const dir = join(stateDir, 'logs', 'services', serviceId);
  const stamp = `${Date.now()}-${randomUUID()}`;
  const destDir = join(stateDir, 'logs', 'service-archives', serviceId, stamp);
  const previousPath = boundServiceLogPath(stateDir, serviceId);
  const archivedPath = join(destDir, 'combined.log');
  const finish = (moved) => {
    rebindServiceLog(db, serviceId, previousPath, archivedPath);
    onLogDetached?.(serviceId, archivedPath);
    return { previousPath, archivedPath, moved };
  };
  let info;
  try {
    info = lstatSync(dir);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return finish(false);
  }
  if (!info.isDirectory() || info.isSymbolicLink()) return finish(false);
  mkdirSync(join(stateDir, 'logs', 'service-archives', serviceId), { recursive: true });
  renameSync(dir, destDir);
  try {
    rebindServiceLog(db, serviceId, previousPath, archivedPath);
  } catch (err) {
    try { renameSync(destDir, dir); } catch { /* keep the archived log if the original directory cannot be restored */ }
    throw err;
  }
  onLogDetached?.(serviceId, archivedPath);
  return { previousPath, archivedPath, moved: true };
}

export function reconcileServiceLogIdentities(db, stateDir, services, onLogDetached) {
  const current = serviceIds(services);
  const known = readActiveIds(db);
  if (!known) {
    rememberActiveIds(db, current);
    return [];
  }
  const detached = [];
  for (const id of current) {
    if (!known.has(id)) detached.push(detachPreviousServiceLog(db, stateDir, id, onLogDetached));
  }
  rememberActiveIds(db, current);
  return detached;
}

function rememberServicePresent(db, services, serviceId) {
  const known = readActiveIds(db);
  const ids = new Set(known ?? serviceIds(services));
  if (isSafeServiceId(serviceId)) ids.add(serviceId);
  rememberActiveIds(db, ids);
}

function rememberServiceAbsent(db, services, serviceId) {
  const known = readActiveIds(db);
  const ids = new Set(known ?? serviceIds(services));
  ids.delete(serviceId);
  rememberActiveIds(db, ids);
}

function separateIncomingServices(db, stateDir, currentServices, incomingServices, onLogDetached) {
  const known = readActiveIds(db);
  const current = new Set(serviceIds(currentServices));
  const incoming = serviceIds(incomingServices);
  for (const id of incoming) {
    const unseen = known ? !known.has(id) : !current.has(id);
    if (unseen) detachPreviousServiceLog(db, stateDir, id, onLogDetached);
  }
  rememberActiveIds(db, incoming);
}

export function serviceLogIdentityHooks({ db, stateDir, getServices, getProfiles, createService, deleteService, reloadConfig, onLogDetached, installBeforeReload }) {
  const separateIncoming = (incoming) => {
    separateIncomingServices(db, stateDir, getServices(), incoming?.services, onLogDetached);
  };
  installBeforeReload?.(separateIncoming);
  return {
    createService(entry, opts) {
      const displacing = Boolean(entry && typeof entry === 'object' && !getServices().some((service) => service.id === entry.id));
      if (displacing) {
        validateEntry({ ...entry, kind: 'service' }, getProfiles?.() ?? {});
        detachPreviousServiceLog(db, stateDir, entry.id, onLogDetached);
        rememberServicePresent(db, getServices(), entry.id);
      }
      let created;
      try {
        created = createService(entry, opts);
      } catch (err) {
        if (displacing) rememberServiceAbsent(db, getServices(), entry.id);
        throw err;
      }
      rememberServicePresent(db, getServices(), created?.id);
      return created;
    },
    deleteService(id) {
      const result = deleteService(id);
      rememberServiceAbsent(db, getServices(), id);
      return result;
    },
    reloadConfig() {
      const result = reloadConfig((incoming) => {
        separateIncomingServices(db, stateDir, getServices(), incoming.services, onLogDetached);
      });
      if (result?.error) return result;
      rememberActiveIds(db, serviceIds(getServices()));
      return result;
    },
  };
}
