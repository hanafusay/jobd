import YAML from 'yaml';

const KINDS = new Set(['scheduled', 'service', 'observed']);

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const RESUME_SCOPES = new Set(['daily']);
const WITH_ENV_MAP = [
  ['cwd', 'JOBD_CWD'],
  ['model', 'JOBD_MODEL'],
  ['maxTurns', 'JOBD_MAX_TURNS'],
  ['prompt', 'JOBD_PROMPT'],
  ['codexReasoningEffort', 'JOBD_CODEX_REASONING_EFFORT'],
  ['resumeScope', 'JOBD_RESUME_SCOPE'],
];

function validateExec(exec, profiles) {
  assert(exec && typeof exec === 'object', 'exec must be an object');
  const hasCommand = Array.isArray(exec.command) && exec.command.length > 0;
  const hasProfile = typeof exec.profile === 'string' && exec.profile.length > 0;
  assert(hasCommand !== hasProfile, 'exec.command and exec.profile are mutually exclusive');
  if (hasProfile) {
    assert(profiles[exec.profile], `unknown profile: ${exec.profile}`);
  }
  assert(!(exec.cwd && exec.worktree), 'exec.cwd and exec.worktree are mutually exclusive');
  if (exec.worktree) {
    assert(typeof exec.worktree.repo === 'string', 'worktree.repo required');
  }
  if (exec.envFile) {
    assert(typeof exec.envFile.path === 'string', 'envFile.path required');
  }
  if (exec.resultProtocol) {
    assert(['exit-code', 'envelope-file'].includes(exec.resultProtocol), 'invalid resultProtocol');
  }
  if (exec.with?.resumeScope !== undefined && exec.with.resumeScope !== '') {
    assert(RESUME_SCOPES.has(String(exec.with.resumeScope)), `invalid with.resumeScope: ${exec.with.resumeScope}`);
    assert(!exec.worktree, 'exec.worktree and with.resumeScope are mutually exclusive');
  }
}

const RULE_KEYS = new Set(['hour', 'minute', 'weekday', 'monthday']);

function isWeekday(value) {
  return ['daily', 'weekdays', 'weekends'].includes(value) || (Number.isInteger(value) && value >= 0 && value <= 6);
}

function validateCalendarRule(rule) {
  assert(rule?.hour !== undefined, 'calendar.hour required');
  assert(rule.minute !== undefined, 'calendar.minute required');
  if (rule.monthday !== undefined && rule.weekday !== undefined) {
    throw new Error('calendar.monthday and calendar.weekday are mutually exclusive');
  }
}

function validateSchedule(schedule) {
  assert(schedule?.type, 'schedule.type required');
  if (schedule.type === 'calendar') {
    if (schedule.rules === undefined) {
      validateCalendarRule(schedule);
      return;
    }
    assert(Array.isArray(schedule.rules) && schedule.rules.length > 0, 'calendar.rules must be a non-empty array');
    for (const key of ['hour', 'minute', 'weekday', 'monthday']) {
      assert(schedule[key] === undefined, `calendar.${key} and calendar.rules are mutually exclusive`);
    }
    for (const rule of schedule.rules) {
      validateCalendarRule(rule);
      const unknown = Object.keys(rule).filter((key) => !RULE_KEYS.has(key));
      assert(!unknown.length, `calendar.rules: unknown key ${unknown.join(', ')}`);
      assert([rule.weekday ?? []].flat().every(isWeekday), `calendar.rules: unknown weekday ${rule.weekday}`);
    }
  } else if (schedule.type === 'interval') {
    assert(Number.isFinite(schedule.everySeconds) && schedule.everySeconds > 0, 'interval.everySeconds');
  } else {
    throw new Error(`unknown schedule type: ${schedule.type}`);
  }
}

function validateScheduledJob(entry, profiles) {
  assert(entry.kind === 'scheduled', 'kind must be scheduled');
  assert(typeof entry.id === 'string', 'id required');
  validateSchedule(entry.schedule);
  assert(Number.isFinite(entry.timeoutSeconds), 'timeoutSeconds required');
  validateExec(entry.exec, profiles);
}

function validateService(entry, profiles) {
  assert(entry.kind === 'service', 'kind must be service');
  assert(typeof entry.id === 'string', 'id required');
  const restart = entry.restart;
  assert(restart?.policy, 'restart.policy required');
  assert(['always', 'on-failure', 'never'].includes(restart.policy), 'invalid restart.policy');
  assert(Number.isFinite(restart.minDelaySeconds), 'restart.minDelaySeconds required');
  assert(Number.isFinite(restart.maxDelaySeconds), 'restart.maxDelaySeconds required');
  assert(restart.crashLoopThreshold?.failures && restart.crashLoopThreshold?.withinSeconds, 'restart.crashLoopThreshold required');
  validateExec(entry.exec, profiles);
  if (entry.schedule) throw new Error('service must not have schedule');
}

function validateObserved(entry) {
  assert(entry.kind === 'observed', 'kind must be observed');
  assert(typeof entry.id === 'string', 'id required');
  assert(entry.source?.type, 'source.type required');
}

function validateOptionalText(entry, field) {
  if (entry[field] == null) return;
  assert(typeof entry[field] === 'string', `${field} must be a string`);
}

export function parseYaml(text) {
  return YAML.parse(text);
}

export function validateEntry(entry, profiles = {}) {
  assert(KINDS.has(entry.kind), `unknown kind: ${entry.kind}`);
  if (entry.kind === 'scheduled') validateScheduledJob(entry, profiles);
  else if (entry.kind === 'service') validateService(entry, profiles);
  else validateObserved(entry);
  validateOptionalText(entry, 'title');
  validateOptionalText(entry, 'description');
  return entry;
}

export function validateDocument(doc, profiles = {}) {
  const entries = Array.isArray(doc) ? doc : doc?.entries ?? [];
  assert(Array.isArray(entries), 'document must be an array or { entries: [] }');
  const ids = new Set();
  for (const e of entries) {
    validateEntry(e, profiles);
    assert(!ids.has(e.id), `duplicate id: ${e.id}`);
    ids.add(e.id);
  }
  return entries;
}

export function expandProfile(exec, profiles) {
  if (!exec.profile) return { ...exec };
  const profile = profiles[exec.profile];
  if (!profile) throw new Error(`unknown profile: ${exec.profile}`);
  const withParams = exec.with ?? {};
  const command = [...(profile.command ?? [])];
  for (const [k, v] of Object.entries(withParams)) {
    const placeholder = `{{${k}}}`;
    let replaced = false;
    for (let i = 0; i < command.length; i++) {
      if (String(command[i]).includes(placeholder)) {
        command[i] = String(command[i]).replaceAll(placeholder, String(v));
        replaced = true;
      }
    }
  }
  if (withParams.resumeScope !== undefined && withParams.resumeScope !== '') {
    assert(RESUME_SCOPES.has(String(withParams.resumeScope)), `invalid with.resumeScope: ${withParams.resumeScope}`);
  }
  const withEnv = {};
  for (const [param, envKey] of WITH_ENV_MAP) {
    if (withParams[param]) withEnv[envKey] = String(withParams[param]);
  }
  const merged = {
    ...profile,
    ...exec,
    command,
    stdin: withParams.prompt != null ? String(withParams.prompt) : (exec.stdin ?? profile.stdin),
    env: {
      ...(profile.env ?? {}),
      ...(exec.env ?? {}),
      ...withEnv,
    },
    resultProtocol: exec.resultProtocol ?? profile.resultProtocol ?? 'exit-code',
  };
  delete merged.profile;
  delete merged.with;
  return merged;
}

export function loadProfilesYaml(text) {
  const doc = parseYaml(text) ?? {};
  return doc.profiles ?? doc;
}

export function loadJobsYaml(text, profiles = {}) {
  return validateDocument(parseYaml(text), profiles);
}