// Monday's "your clock-in score" message to staff.
//
// Hours are paid from clock-ins, and a shift nobody tapped Check In for
// turns into a claim the office has to type in and approve (see
// lib/hoursCheckReminders.js: 33 of 34 claims in three weeks were the
// office's). So every Monday each cleaner hears how many of last week's
// shifts they actually clocked in for, on the day.
//
// Only a real tap counts. A "self-declared" check-in, the kind an approved
// "I worked this" claim or the office leaves behind, means the shift got
// paid, but nobody clocked in for it.
//
// Pure: lib/clockinScoreServer.js fetches and sends.

// The message starts with this, and the server matches on it to know it has
// already sent this week's.
export const MESSAGE_PREFIX = 'Clock-in score';

const ZONE = 'Europe/London';

function londonDateParts(date) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short',
  }).formatToParts(date);
  const get = (t) => parts.find((p) => p.type === t)?.value;
  return { y: Number(get('year')), m: Number(get('month')), d: Number(get('day')), weekday: get('weekday') };
}

export function isMondayInLondon(now = new Date()) {
  return londonDateParts(now).weekday === 'Mon';
}

// London's offset from UTC at a given instant, in minutes (0 or 60).
function londonOffsetMinutes(instant) {
  const p = londonDateParts(instant);
  const t = new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(instant);
  const [hh, mm] = t.split(':').map(Number);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, hh, mm);
  return Math.round((asUtc - Math.floor(instant.getTime() / 60000) * 60000) / 60000);
}

// Midnight London on a given calendar day, as an instant.
function londonMidnight(y, m, d) {
  const guess = new Date(Date.UTC(y, m - 1, d));
  return new Date(guess.getTime() - londonOffsetMinutes(guess) * 60000);
}

// Last week, Monday 00:00 to Monday 00:00 London, relative to `now`.
export function previousWeek(now = new Date()) {
  const p = londonDateParts(now);
  const order = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const sinceMonday = order.indexOf(p.weekday);
  const today = new Date(Date.UTC(p.y, p.m - 1, p.d));
  const thisMonday = new Date(today.getTime() - sinceMonday * 86400000);
  const lastMonday = new Date(thisMonday.getTime() - 7 * 86400000);
  const at = (d) => londonMidnight(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  return { start: at(lastMonday), end: at(thisMonday) };
}

export function weekLabel(week) {
  const fmt = (d) => d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: ZONE });
  return `${fmt(week.start)} – ${fmt(new Date(week.end.getTime() - 86400000))}`;
}

// jobs: last week's jobs with status, kind and job_assignments(cleaner_id).
// checkins: rows (job_id, cleaner_id, checked_in_at, self_declared) for them.
// outcomes: missed_shift_outcomes (job_id, cleaner_id) - the office has said
//   why that person wasn't there (off sick, client cancelled), so the shift
//   is not theirs to score.
// recipients: ids allowed a score (active, bookable, not test accounts).
//
// Returns [{ cleanerId, shifts, clockedIn }] for everyone who had a shift.
export function clockinScores({ jobs = [], checkins = [], outcomes = [], recipients = [] }) {
  const key = (jobId, cleanerId) => `${jobId}:${cleanerId}`;
  const excused = new Set(outcomes.map((o) => key(o.job_id, o.cleaner_id)));
  const tapped = new Set(
    checkins.filter((c) => c.checked_in_at && !c.self_declared).map((c) => key(c.job_id, c.cleaner_id))
  );
  const allowed = new Set(recipients);
  const byCleaner = new Map();

  for (const job of jobs) {
    if (!job || job.status === 'cancelled') continue;
    if (job.kind && job.kind !== 'clean') continue;
    for (const a of job.job_assignments || []) {
      const id = a?.cleaner_id;
      if (!id || !allowed.has(id) || excused.has(key(job.id, id))) continue;
      if (!byCleaner.has(id)) byCleaner.set(id, { cleanerId: id, shifts: 0, clockedIn: 0 });
      const row = byCleaner.get(id);
      row.shifts += 1;
      if (tapped.has(key(job.id, id))) row.clockedIn += 1;
    }
  }
  return [...byCleaner.values()];
}

export function percent({ shifts, clockedIn }) {
  return shifts > 0 ? Math.round((clockedIn / shifts) * 100) : 0;
}

function verdict(score) {
  const p = percent(score);
  if (p === 100) return 'Every shift - thank you!';
  if (p >= 80) return 'Nearly there - tap Check In when you arrive at every shift.';
  return 'Please tap Check In when you arrive - your hours are paid from it.';
}

export function scoreMessage(score, week) {
  return `${MESSAGE_PREFIX} for ${weekLabel(week)}: you clocked in for ${score.clockedIn} of ${score.shifts} shift${score.shifts === 1 ? '' : 's'} (${percent(score)}%). ${verdict(score)}`;
}

export function scorePush(score, week) {
  return {
    title: `Clock-in score: ${percent(score)}%`,
    body: `Last week (${weekLabel(week)}) you clocked in for ${score.clockedIn} of ${score.shifts} shift${score.shifts === 1 ? '' : 's'}. ${verdict(score)}`,
    tag: `clockin-score-${week.start.toISOString().slice(0, 10)}`,
    url: '/cleaner/hours',
  };
}
