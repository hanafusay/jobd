function mapWeekday(weekday) {
  if (weekday === false) return 'daily';
  if (weekday === true || weekday === undefined) return 'weekdays';
  return weekday;
}

export function routinesSourceSchedules(skills) {
  const out = [];
  for (const [skillName, skill] of Object.entries(skills)) {
    if (skill.suspended) continue;
    for (const sched of skill.schedules ?? []) {
      if (sched.suspended) continue;
      const jobdSchedule = {
        type: 'calendar',
        timezone: 'Asia/Tokyo',
        hour: sched.hour,
        minute: sched.minute,
      };
      if (sched.monthday != null) jobdSchedule.monthday = sched.monthday;
      else jobdSchedule.weekday = mapWeekday(sched.weekday);
      out.push({ id: `${skillName}:${sched.label ?? 'default'}`, jobdSchedule, sched, skill });
    }
  }
  return out;
}

export function matchesRoutinesSourceSchedule(job, src) {
  return JSON.stringify(job.schedule) === JSON.stringify(src.jobdSchedule)
    && (job.timeoutSeconds === (src.sched.timeoutMinutes ?? src.skill.timeoutMinutes ?? 15) * 60);
}