#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { enumerateCalendarSlots } from '../src/core/schedule.mjs';
import { loadJobsYaml } from '../src/core/schema.mjs';
import { matchesRoutinesSourceSchedule, routinesSourceSchedules } from './import-cc-slack-bridge-helpers.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log('Usage: import-cc-slack-bridge.mjs <routines.json> [out.yaml]');
  process.exit(0);
}

const bridgeRoutines = process.argv[2];
if (!bridgeRoutines) throw new Error('routines.json input path required');
const outPath = process.argv[3] ?? join(repoRoot, 'fixtures', 'assistant-routines.yaml');
const ASSISTANT = process.env.LOCAL_WORK ?? process.cwd();

const VALIDATION_PROFILES = {
  'claude-skill': {
    command: ['node', join(repoRoot, 'adapters/run-claude.mjs')],
    resultProtocol: 'envelope-file',
  },
  'codex-skill': {
    command: ['node', join(repoRoot, 'adapters/run-codex.mjs')],
    resultProtocol: 'envelope-file',
  },
};

function mapWeekday(weekday) {
  if (weekday === false) return 'daily';
  if (weekday === true || weekday === undefined) return 'weekdays';
  return weekday;
}

function inferLocks(skill) {
  const cwd = skill.cwd || '';
  const repo = skill.worktree?.repo || '';
  if (cwd.includes('Repositories/assistant') || repo.includes('Repositories/assistant')) return ['repo:assistant'];
  return undefined;
}

function skillToJobs(skillName, skill) {
  if (skill.suspended) return [];
  const jobs = [];
  for (const sched of skill.schedules ?? []) {
    if (sched.suspended) continue;
    const engine = sched.engine ?? skill.engine ?? 'claude';
    const profile = engine === 'codex' ? 'codex-skill' : 'claude-skill';
    const timeoutMinutes = sched.timeoutMinutes ?? skill.timeoutMinutes ?? 15;
    const schedule = { type: 'calendar', timezone: 'Asia/Tokyo', hour: sched.hour, minute: sched.minute };
    if (sched.monthday != null) schedule.monthday = sched.monthday;
    else schedule.weekday = mapWeekday(sched.weekday);

    const exec = {
      profile,
      with: {
        prompt: sched.prompt ?? '',
        model: engine === 'codex'
          ? (sched.codexModel ?? skill.codexModel ?? 'gpt-5.4')
          : (sched.claudeModel ?? skill.claudeModel ?? 'sonnet'),
        maxTurns: String(sched.maxTurns ?? skill.maxTurns ?? 80),
        codexReasoningEffort: sched.codexReasoningEffort ?? skill.codexReasoningEffort ?? '',
        cwd: skill.cwd ?? ASSISTANT,
      },
      resultProtocol: 'envelope-file',
    };
    if (skill.worktree) exec.worktree = skill.worktree;
    else if (skill.cwd) exec.cwd = skill.cwd;

    const job = {
      kind: 'scheduled',
      id: `${skillName}:${sched.label ?? 'default'}`,
      group: 'assistant',
      description: skill.description ?? skillName,
      enabled: true,
      schedule,
      timeoutSeconds: timeoutMinutes * 60,
      preventSleep: true,
      retry: { mode: 'zero-side-effect' },
      preRetryHooks: ['macos-dns-recovery'],
      exec,
    };
    const locks = inferLocks(skill);
    if (locks) job.locks = locks;
    jobs.push(job);
  }
  return jobs;
}

const raw = JSON.parse(readFileSync(bridgeRoutines, 'utf8'));
const skills = raw.skills ?? raw;
const jobs = [];
for (const [name, skill] of Object.entries(skills)) jobs.push(...skillToJobs(name, skill));

const yamlBody = `# generated from cc-slack-bridge/routines.json\n# jobs: ${jobs.length}\n${YAML.stringify(jobs)}`;
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, yamlBody);

const validated = loadJobsYaml(yamlBody, VALIDATION_PROFILES);
if (validated.length !== jobs.length) throw new Error('validation dropped jobs');

const horizonMs = 90 * 24 * 60 * 60 * 1000;
const start = Date.now() - horizonMs;
const end = Date.now();
const sourceSchedules = routinesSourceSchedules(skills);
if (sourceSchedules.length !== jobs.length) throw new Error('active schedule count mismatch');

for (const src of sourceSchedules) {
  const job = jobs.find((j) => j.id === src.id);
  if (!job) throw new Error(`missing imported job ${src.id}`);
  if (!matchesRoutinesSourceSchedule(job, src)) throw new Error(`schedule mismatch ${src.id}`);
  const importedSlots = enumerateCalendarSlots(job.schedule, start, end);
  const sourceSlots = enumerateCalendarSlots(src.jobdSchedule, start, end);
  if (importedSlots.length !== sourceSlots.length) {
    throw new Error(`slot count mismatch ${src.id}: imported=${importedSlots.length} source=${sourceSlots.length}`);
  }
}

console.log(JSON.stringify({ outPath, jobs: jobs.length, validated: validated.length, slotsChecked: sourceSchedules.length }, null, 2));