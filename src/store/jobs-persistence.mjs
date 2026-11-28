import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import {
  loadJobsYaml,
  loadProfilesYaml,
  parseYaml,
  validateDocument,
  validateEntry,
} from '../core/schema.mjs';

export const DEFAULT_CREATE_FILE = 'custom.yaml';

function isENOENT(err) {
  return err?.code === 'ENOENT';
}

export function writeFileAtomic(filePath, content) {
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, content, 'utf8');
  try {
    renameSync(tmp, filePath);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* noop */ }
    throw err;
  }
}

function serializeFileEntries(entries) {
  return `${YAML.stringify(entries)}\n`;
}

export function loadJobsBundle(configDir) {
  const configPath = join(configDir, 'config.yaml');
  const profilesPath = join(configDir, 'profiles.yaml');
  const jobsDir = join(configDir, 'jobs.d');

  const config = (() => {
    let cfg = { ui: { port: 18770 }, timezone: 'Asia/Tokyo' };
    try {
      cfg = parseYaml(readFileSync(configPath, 'utf8')) ?? cfg;
    } catch (err) {
      if (!isENOENT(err)) throw err;
    }
    return cfg;
  })();

  let profiles = {};
  try {
    profiles = loadProfilesYaml(readFileSync(profilesPath, 'utf8'));
  } catch (err) {
    if (!isENOENT(err)) throw err;
  }

  const fileEntries = new Map();
  const sourceById = new Map();
  const entries = [];

  try {
    const files = readdirSync(jobsDir)
      .filter((f) => f.endsWith('.yaml') || f.endsWith('.yml'))
      .sort();
    for (const file of files) {
      const text = readFileSync(join(jobsDir, file), 'utf8');
      const doc = loadJobsYaml(text, profiles);
      fileEntries.set(file, doc.map((e) => ({ ...e })));
      for (const e of doc) {
        sourceById.set(e.id, file);
        entries.push({ ...e });
      }
    }
  } catch (err) {
    if (!isENOENT(err)) throw err;
  }

  validateDocument(entries, profiles);

  return {
    config,
    profiles,
    entries,
    jobs: entries.filter((e) => e.kind === 'scheduled'),
    services: entries.filter((e) => e.kind === 'service'),
    observed: entries.filter((e) => e.kind === 'observed'),
    sourceById,
    fileEntries,
    jobsDir,
  };
}

function allEntriesFromMaps(fileEntries) {
  const out = [];
  for (const list of fileEntries.values()) out.push(...list);
  return out;
}

function persistFile(jobsDir, filename, entries) {
  mkdirSync(jobsDir, { recursive: true });
  const path = join(jobsDir, filename);
  writeFileAtomic(path, serializeFileEntries(entries));
}

function validateGlobal(fileEntries, profiles) {
  validateDocument(allEntriesFromMaps(fileEntries), profiles);
}

export function createJobsPersistence(configDir, getProfiles) {
  let bundle = loadJobsBundle(configDir);
  let beforeReload = null;

  function reloadBundle(beforeApply) {
    const incoming = loadJobsBundle(configDir);
    const apply = beforeApply ?? beforeReload;
    apply?.(incoming);
    bundle = incoming;
    return bundle;
  }

  function profiles() {
    return getProfiles?.() ?? bundle.profiles;
  }

  function writeChangedFile(filename) {
    const list = bundle.fileEntries.get(filename) ?? [];
    validateGlobal(bundle.fileEntries, profiles());
    persistFile(bundle.jobsDir, filename, list);
  }

  function upsertEntry(entry, targetFile = null) {
    const clean = validateEntry({ ...entry }, profiles());
    const existingFile = bundle.sourceById.get(clean.id);
    if (existingFile) {
      const list = bundle.fileEntries.get(existingFile) ?? [];
      const idx = list.findIndex((e) => e.id === clean.id);
      if (idx < 0) throw new Error(`entry missing in source file: ${clean.id}`);
      list[idx] = clean;
      writeChangedFile(existingFile);
    } else {
      const file = targetFile ?? DEFAULT_CREATE_FILE;
      if (!bundle.fileEntries.has(file)) bundle.fileEntries.set(file, []);
      const list = bundle.fileEntries.get(file);
      if (list.some((e) => e.id === clean.id)) throw new Error(`duplicate id: ${clean.id}`);
      list.push(clean);
      bundle.sourceById.set(clean.id, file);
      writeChangedFile(file);
    }
    reloadBundle();
    return clean;
  }

  function createEntry(entry, targetFile = DEFAULT_CREATE_FILE) {
    if (bundle.sourceById.has(entry.id)) throw new Error(`duplicate id: ${entry.id}`);
    return upsertEntry(entry, targetFile);
  }

  function updateEntry(id, entry) {
    if (id !== entry.id) throw new Error('id mismatch');
    if (!bundle.sourceById.has(id)) throw new Error(`not found: ${id}`);
    return upsertEntry(entry);
  }

  function deleteEntry(id) {
    const file = bundle.sourceById.get(id);
    if (!file) throw new Error(`not found: ${id}`);
    const list = bundle.fileEntries.get(file) ?? [];
    const next = list.filter((e) => e.id !== id);
    if (next.length === list.length) throw new Error(`not found: ${id}`);
    bundle.fileEntries.set(file, next);
    bundle.sourceById.delete(id);
    if (next.length === 0 && file === DEFAULT_CREATE_FILE && existsSync(join(bundle.jobsDir, file))) {
      writeFileAtomic(join(bundle.jobsDir, file), '[]\n');
    } else {
      writeChangedFile(file);
    }
    reloadBundle();
    return { id, deleted: true };
  }

  function getSourceFile(id) {
    return bundle.sourceById.get(id) ?? null;
  }

  return {
    getBundle: () => bundle,
    reload: reloadBundle,
    setBeforeReload(beforeApply) { beforeReload = beforeApply; },
    createEntry,
    updateEntry,
    deleteEntry,
    getSourceFile,
  };
}