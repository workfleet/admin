// The one definition of "hours worked" for a cleaner.
//
// The same figure drives the holiday accrual on the rota and the totals on
// the cleaner's own hours page, so the rule lives here rather than being
// rewritten per page - two pages disagreeing about someone's hours is the
// kind of bug staff notice and stop trusting the app over.
//
// A job's duration is split evenly across everyone assigned to it: a 2-hour
// job with 2 people counts as 1 hour each, not 2 hours each - unless the
// office has set that person's minutes for the job by hand
// (job_assignments.paid_minutes, 0094), in which case that is the figure.
// This must match assignment_paid_minutes() in the database exactly, which
// is what enforce_holiday_balance() and the payroll close read, or a balance
// shown here would mislead staff about what they can request.
//
// Duration comes from the job's duration_minutes rather than the
// checkin/checkout timestamps, because checkout is sometimes never recorded
// and duration_minutes is always present.
import { supabase } from './supabaseClient';
import { localDateString } from './localDate';
import { fetchAllRows } from './fetchAllRows';

export const HOLIDAY_ACCRUAL_RATE = 0.1207; // UK statutory: 5.6 weeks / 46.4 working weeks

// Knowing "am I on this job" isn't enough to split its hours - the share
// depends on how many people in total are on it, which takes a second query
// against every teammate's assignment rows for the same jobs.
//
// The ids go in batches: a long-serving cleaner has well over a thousand
// jobs, and that many ids in one request is past what the URL can carry,
// so a single .in() fails and every share falls back to "on their own".
const ASSIGNEE_COUNT_BATCH = 150;

export async function fetchAssigneeCounts(jobIds) {
  if (jobIds.length === 0) return {};
  const batches = [];
  for (let i = 0; i < jobIds.length; i += ASSIGNEE_COUNT_BATCH) {
    batches.push(jobIds.slice(i, i + ASSIGNEE_COUNT_BATCH));
  }
  const results = await Promise.all(batches.map((ids) =>
    fetchAllRows(() => supabase.from('job_assignments').select('job_id').in('job_id', ids).order('id'))));
  const counts = {};
  results.forEach(({ data }) => {
    (data || []).forEach((row) => {
      counts[row.job_id] = (counts[row.job_id] || 0) + 1;
    });
  });
  return counts;
}

// Every job one person is on, as job_assignments rows embedding the job.
// All of them, not the first thousand: PostgREST stops there without
// saying so, and with no order the rows it drops are arbitrary - next
// week's shifts disappeared from the rota of anyone past a thousand jobs.
// Rows whose job is gone come back with a null `jobs`; assignedJob() skips
// them.
export function fetchOwnAssignments(cleanerId, select) {
  return fetchAllRows(() =>
    supabase.from('job_assignments').select(select).eq('cleaner_id', cleanerId).order('id'));
}

// Everyone's all-time totals, added up by staff_hours_totals() (0121) in the
// database on the same share rule as jobShareHours() below. Use this, not a
// fetch of every assignment row, wherever a page needs a lifetime figure:
// PostgREST stops at 1000 rows without saying so, and the full history is
// well past that. Office staff get everyone; anyone else gets themselves.
export async function fetchStaffHoursTotals(cleanerId = null) {
  const { data, error } = await supabase.rpc('staff_hours_totals', cleanerId ? { p_cleaner_id: cleanerId } : {});
  return { totals: staffTotalsById(data), error };
}

// cleanerId -> { workedHours, assignmentCount, holidayApprovedHours,
// holidayPendingHours }. Numeric columns arrive from PostgREST as numbers or
// strings depending on size, so each is coerced.
export function staffTotalsById(rows) {
  const byId = {};
  (rows || []).forEach((r) => {
    byId[r.cleaner_id] = {
      workedHours: Number(r.worked_minutes || 0) / 60,
      assignmentCount: Number(r.assignment_count || 0),
      holidayApprovedHours: Number(r.holiday_approved_hours || 0),
      holidayPendingHours: Number(r.holiday_pending_hours || 0),
    };
  });
  return byId;
}

export const EMPTY_STAFF_TOTALS = { workedHours: 0, assignmentCount: 0, holidayApprovedHours: 0, holidayPendingHours: 0 };

// One cleaner's share of a single job, in hours. `job.paid_minutes` is that
// person's override for the job, if any - see assignedJob() below for how
// it gets there.
export function jobShareHours(job, assigneeCounts) {
  if (job.paid_minutes != null) return job.paid_minutes / 60;
  return (job.duration_minutes || 0) / (assigneeCounts[job.id] || 1) / 60;
}

// A job_assignments row selected as `paid_minutes, jobs(...)` for one
// cleaner, turned into the job object the functions here read - the job
// with that person's override carried on it. Null when the row has no job
// (a deleted one the embed could not follow).
export function assignedJob(row) {
  if (!row?.jobs) return null;
  return { ...row.jobs, paid_minutes: row.paid_minutes ?? null };
}

// The same rule for code that works from assignment rows directly rather
// than job objects: one row's minutes given how many people share the job.
export function assignmentMinutes(row, assigneeCounts) {
  if (row.paid_minutes != null) return row.paid_minutes;
  return (row.jobs?.duration_minutes || 0) / (assigneeCounts[row.jobs?.id] || 1);
}

// The hours a cleaner is booked for between two dates (inclusive, local
// calendar days), for filling in a holiday request: what they would have
// worked is what the holiday replaces. Only shifts still to come count -
// a day already worked is not one anyone is taking off. Rounded to the
// nearest half hour, the step the request form uses.
export function bookedHoursBetween(jobs, assigneeCounts, startDate, endDate, now = new Date()) {
  if (!startDate || !endDate || endDate < startDate) return 0;
  const total = jobs
    .filter((j) => j.status === 'scheduled' && new Date(j.scheduled_at) > now)
    .filter((j) => {
      const key = localDateString(new Date(j.scheduled_at));
      return key >= startDate && key <= endDate;
    })
    .reduce((sum, j) => sum + jobShareHours(j, assigneeCounts), 0);
  return Math.round(total * 2) / 2;
}

export function hoursWorked(jobs, assigneeCounts) {
  return jobs
    .filter((j) => j.status === 'completed')
    .reduce((sum, j) => sum + jobShareHours(j, assigneeCounts), 0);
}

// Whole hours and minutes read better than a decimal for a figure someone is
// checking against a payslip - "6h 30m", not "6.5h".
export function formatHours(hours) {
  const totalMinutes = Math.round(hours * 60);
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  if (totalMinutes === 0) return '0h'; // "0m" reads like a rounding error
  if (h === 0) return `${m}m`;
  if (m === 0) return `${h}h`;
  return `${h}h ${m}m`;
}
