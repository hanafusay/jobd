const DAY_MS = 24 * 60 * 60 * 1000;
const WIDENING_SEARCH_DAYS = [1, 8, 62];
const WEEKDAY_LABELS_JA = { 1: '月', 2: '火', 3: '水', 4: '木', 5: '金', 6: '土', 0: '日' };

function toArray(v) {
  return Array.isArray(v) ? v : [v];
}

const formatters = new Map();

function formatterFor(timeZone) {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      hour12: false, weekday: 'short',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

function tzParts(d, timeZone = 'Asia/Tokyo') {
  const map = {};
  for (const p of formatterFor(timeZone).formatToParts(d)) map[p.type] = p.value;
  const weekdayMap = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 0 };
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: map.hour === '24' ? 0 : Number(map.hour),
    minute: Number(map.minute),
    weekday: weekdayMap[map.weekday],
  };
}

function zonedTimeMs({ year, month, day, hour, minute }, timeZone) {
  let guess = Date.UTC(year, month - 1, day, hour, minute);
  for (let i = 0; i < 3; i++) {
    const p = tzParts(new Date(guess), timeZone);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    const want = Date.UTC(year, month - 1, day, hour, minute);
    guess += want - asUtc;
  }
  return guess;
}

function matchesWeekday(weekday, w) {
  if (weekday === undefined || weekday === 'daily') return true;
  if (weekday === 'weekdays') return w >= 1 && w <= 5;
  if (typeof weekday === 'number') return weekday === w;
  if (Array.isArray(weekday)) return weekday.includes(w);
  return false;
}

function rulesOf(schedule) {
  return schedule.rules ?? [schedule];
}

function dayMatches(schedule, parts) {
  if (schedule.monthday !== undefined) return toArray(schedule.monthday).includes(parts.day);
  return matchesWeekday(schedule.weekday, parts.weekday);
}

export function enumerateCalendarSlots(schedule, afterMs, throughMs, timeZone = schedule.timezone ?? 'Asia/Tokyo') {
  if (schedule.type === 'interval') {
    const every = schedule.everySeconds * 1000;
    const slots = [];
    let t = Math.floor(afterMs / every) * every + every;
    while (t <= throughMs) {
      if (t > afterMs) slots.push(t);
      t += every;
    }
    return slots;
  }
  const slots = new Set();
  const end = throughMs + DAY_MS;
  for (const rule of rulesOf(schedule)) {
    const hours = toArray(rule.hour);
    const minutes = toArray(rule.minute);
    let cursor = new Date(afterMs);
    while (cursor.getTime() <= end) {
      const parts = tzParts(cursor, timeZone);
      if (dayMatches(rule, parts)) {
        for (const hour of hours) {
          for (const minute of minutes) {
            const ms = zonedTimeMs({ year: parts.year, month: parts.month, day: parts.day, hour, minute }, timeZone);
            if (ms > afterMs && ms <= throughMs) slots.add(ms);
          }
        }
      }
      cursor = new Date(cursor.getTime() + DAY_MS);
    }
  }
  return [...slots].sort((a, b) => a - b);
}

function findCalendarMinute(schedule, after, through, reverse, timeZone) {
  const slots = enumerateCalendarSlots(schedule, after, through, timeZone);
  if (slots.length === 0) return null;
  return reverse ? slots[slots.length - 1] : slots[0];
}

export function computeNextRun(schedule, now = new Date()) {
  if (schedule.type === 'interval') {
    const every = schedule.everySeconds * 1000;
    const base = Math.floor(now.getTime() / every) * every;
    const next = base + every;
    if (schedule.runOnStartup && now.getTime() - base < 1000) return new Date(now.getTime());
    return new Date(next);
  }
  const tz = schedule.timezone ?? 'Asia/Tokyo';
  const minute = Math.floor(now.getTime() / 60_000) * 60_000;
  for (const days of WIDENING_SEARCH_DAYS) {
    const nextMs = findCalendarMinute(schedule, minute, minute + days * DAY_MS, false, tz);
    if (nextMs !== null) return new Date(nextMs);
  }
  return null;
}

export function latestScheduledMinute(schedule, after, through) {
  const tz = schedule.timezone ?? 'Asia/Tokyo';
  return findCalendarMinute(schedule, after, through, true, tz);
}

export function coalesceMisfires(schedule, after, through) {
  if (schedule.type === 'interval') {
    const slots = enumerateCalendarSlots(schedule, after, through);
    return slots.length ? [slots[slots.length - 1]] : [];
  }
  const latest = latestScheduledMinute(schedule, after, through);
  return latest === null ? [] : [latest];
}

export function describeSchedule(schedule) {
  if (schedule.type === 'interval') {
    const mins = Math.round(schedule.everySeconds / 60);
    return mins >= 60 ? `${Math.round(mins / 60)}時間間隔` : `${mins}分間隔`;
  }
  return rulesOf(schedule).map(describeRule).join(' ／ ');
}

function describeRule(schedule) {
  const wPart = schedule.weekday === 'weekdays' ? '平日'
    : schedule.weekday === 'daily' ? '毎日'
      : schedule.weekday === undefined ? '毎日'
        : Array.isArray(schedule.weekday)
          ? schedule.weekday.map((w) => WEEKDAY_LABELS_JA[w]).join('・')
          : `${WEEKDAY_LABELS_JA[schedule.weekday]}曜`;
  const h = toArray(schedule.hour).map((x) => String(x).padStart(2, '0')).join(',');
  const m = toArray(schedule.minute).map((x) => String(x).padStart(2, '0')).join(',');
  if (schedule.monthday !== undefined) {
    return `毎月${toArray(schedule.monthday).join(',')}日 ${h}:${m}`;
  }
  return `${wPart} ${h}:${m}`;
}

export function formatNextRunRelative(next, now = new Date(), timeZone = 'Asia/Tokyo') {
  if (!next) return '—';
  const np = tzParts(next, timeZone);
  const ip = tzParts(now, timeZone);
  const nowDate = new Date(Date.UTC(ip.year, ip.month - 1, ip.day));
  const nextDate = new Date(Date.UTC(np.year, np.month - 1, np.day));
  const diffDays = Math.round((nextDate - nowDate) / (24 * 60 * 60 * 1000));
  const hm = `${String(np.hour).padStart(2, '0')}:${String(np.minute).padStart(2, '0')}`;
  if (diffDays === 0) return `今日 ${hm}`;
  if (diffDays === 1) return `明日 ${hm}`;
  if (diffDays >= 2 && diffDays <= 7) {
    const jsDay = new Date(nextDate).getUTCDay();
    const labels = ['日', '月', '火', '水', '木', '金', '土'];
    return `${np.month}月${np.day}日(${labels[jsDay]}) ${hm}`;
  }
  return `${np.month}月${np.day}日 ${hm}`;
}

export function isDueNow(schedule, now = new Date(), lastThroughMs = 0) {
  if (schedule.type === 'interval') {
    const every = schedule.everySeconds * 1000;
    const slot = Math.floor(now.getTime() / every) * every;
    return slot > lastThroughMs && now.getTime() >= slot;
  }
  const tz = schedule.timezone ?? 'Asia/Tokyo';
  const minute = Math.floor(now.getTime() / 60_000) * 60_000;
  const match = findCalendarMinute(schedule, lastThroughMs, minute + 60_000, false, tz);
  return match !== null && match <= now.getTime();
}