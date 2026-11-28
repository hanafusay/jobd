import { homedir } from 'node:os';
import { join } from 'node:path';
import { validateDocument } from '../core/schema.mjs';
import { createJobsPersistence, loadJobsBundle } from './jobs-persistence.mjs';

export function defaultConfigDir() {
  return process.env.JOBD_CONFIG_DIR ?? join(homedir(), '.config', 'jobd');
}

export function loadConfig(configDir = defaultConfigDir()) {
  const bundle = loadJobsBundle(configDir);
  return {
    config: bundle.config,
    profiles: bundle.profiles,
    jobs: bundle.jobs,
    services: bundle.services,
    observed: bundle.observed,
    entries: bundle.entries,
  };
}

export function createConfigStore(configDir, db = null, kv = null) {
  const persistence = createJobsPersistence(configDir, () => snapshot.profiles);
  let snapshot = persistence.getBundle();
  const readLegacy = kv?.getKv ?? kv?.get;
  const clearLegacy = kv?.setKv ?? kv?.set;
  for (const job of snapshot.jobs) {
    if (!readLegacy?.(db, `job-paused:${job.id}`)) continue;
    persistence.updateEntry(job.id, { ...job, enabled: false });
    clearLegacy?.(db, `job-paused:${job.id}`, null);
  }
  snapshot = persistence.getBundle();


  function syncSnapshot() {
    snapshot = persistence.getBundle();
    return snapshot;
  }

  return {
    get() { return snapshot; },
    getConfig: () => snapshot.config,
    getProfiles: () => snapshot.profiles,
    setBeforeReload(beforeApply) { persistence.setBeforeReload(beforeApply); },
    reload(beforeApply) {
      try {
        persistence.reload(beforeApply);
        syncSnapshot();
        return snapshot;
      } catch (err) {
        return { error: err.message, snapshot };
      }
    },
    getJobs: () => snapshot.jobs,
    getServices: () => snapshot.services,
    getObserved: () => snapshot.observed,
    getSourceFile: (id) => persistence.getSourceFile(id),
    createJob(entry, opts = {}) {
      const out = persistence.createEntry({ ...entry, kind: 'scheduled' }, opts.targetFile);
      syncSnapshot();
      return out;
    },
    updateJob(id, entry) {
      const out = persistence.updateEntry(id, { ...entry, kind: 'scheduled' });
      syncSnapshot();
      return out;
    },
    deleteJob(id) {
      const j = snapshot.jobs.find((x) => x.id === id);
      if (!j) throw new Error('not found');
      const out = persistence.deleteEntry(id);
      syncSnapshot();
      return out;
    },
    createService(entry, opts = {}) {
      const out = persistence.createEntry({ ...entry, kind: 'service' }, opts.targetFile);
      syncSnapshot();
      return out;
    },
    updateService(id, entry) {
      const out = persistence.updateEntry(id, { ...entry, kind: 'service' });
      syncSnapshot();
      return out;
    },
    deleteService(id) {
      const s = snapshot.services.find((x) => x.id === id);
      if (!s) throw new Error('not found');
      const out = persistence.deleteEntry(id);
      syncSnapshot();
      return out;
    },
    pauseJob(id) {
      const job = snapshot.jobs.find(j => j.id === id);
      if (!job) throw new Error('not found');
      const out = persistence.updateEntry(id, { ...job, enabled: false });
      syncSnapshot();
      return out;
    },
    resumeJob(id) {
      const job = snapshot.jobs.find(j => j.id === id);
      if (!job) throw new Error('not found');
      const out = persistence.updateEntry(id, { ...job, enabled: true });
      syncSnapshot();
      return out;
    },
    validateAll() {
      validateDocument(snapshot.entries, snapshot.profiles);
      return { ok: true, count: snapshot.entries.length };
    },
  };
}