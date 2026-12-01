// Sends Monday's clock-in scores (lib/clockinScore.js). Server only: it uses
// the service key.
//
// Rides on the daily 08:00 payroll-reminder cron like the other reminders,
// to stay inside the Vercel plan's cron allowance, and does nothing on any
// other day. A second run on the same Monday is a no-op: the bell rows it
// wrote are how it knows.

import { supabaseAdmin } from './supabaseAdmin';
import { sendPushToSubscriptions } from './webPush';
import { withoutTestAccounts } from './testAccounts';
import { BOOKABLE_ROLES } from './staffRoles';
import {
  MESSAGE_PREFIX,
  clockinScores,
  isMondayInLondon,
  previousWeek,
  scoreMessage,
  scorePush,
} from './clockinScore';

// Everyone's score for last week. Exported on its own so a test send to the
// office can show real numbers without messaging any staff.
export async function lastWeeksScores(now = new Date()) {
  const week = previousWeek(now);
  const { data: jobs, error } = await supabaseAdmin
    .from('jobs')
    .select('id, status, kind, scheduled_at, job_assignments(cleaner_id)')
    .gte('scheduled_at', week.start.toISOString())
    .lt('scheduled_at', week.end.toISOString());
  if (error) return { week, scores: [], error: error.message };
  if (!jobs || jobs.length === 0) return { week, scores: [] };

  const jobIds = jobs.map((j) => j.id);
  const cleanerIds = [...new Set(jobs.flatMap((j) => (j.job_assignments || []).map((a) => a.cleaner_id)).filter(Boolean))];
  if (cleanerIds.length === 0) return { week, scores: [] };

  const [{ data: checkins }, { data: outcomes }, { data: active }] = await Promise.all([
    supabaseAdmin.from('checkins').select('job_id, cleaner_id, checked_in_at, self_declared').in('job_id', jobIds),
    supabaseAdmin.from('missed_shift_outcomes').select('job_id, cleaner_id').in('job_id', jobIds),
    supabaseAdmin.from('profiles').select('id, full_name').in('id', cleanerIds).eq('active', true).in('role', BOOKABLE_ROLES),
  ]);

  const people = withoutTestAccounts(active || []);
  const names = new Map(people.map((p) => [p.id, p.full_name]));
  const scores = clockinScores({
    jobs,
    checkins: checkins || [],
    outcomes: outcomes || [],
    recipients: people.map((p) => p.id),
  }).map((s) => ({ ...s, name: names.get(s.cleanerId) || '' }));
  return { week, scores };
}

async function pushTo(userId, payload) {
  const { data: subs } = await supabaseAdmin
    .from('push_subscriptions').select('endpoint, p256dh, auth').eq('user_id', userId);
  if (!subs || subs.length === 0) return { sent: 0, gone: [] };
  return sendPushToSubscriptions(subs, payload);
}

export async function sendClockinScores(now = new Date()) {
  if (!isMondayInLondon(now)) return { sent: 0, reason: 'not_monday' };

  const { week, scores, error } = await lastWeeksScores(now);
  if (error) return { sent: 0, error };
  if (scores.length === 0) return { sent: 0, reason: 'no_shifts' };

  // Already sent this Monday? Bell rows since midnight carrying the prefix.
  const { data: told } = await supabaseAdmin
    .from('notifications').select('user_id')
    .like('message', `${MESSAGE_PREFIX}%`)
    .gte('created_at', week.end.toISOString());
  const done = new Set((told || []).map((n) => n.user_id));
  const todo = scores.filter((s) => !done.has(s.cleanerId));
  if (todo.length === 0) return { sent: 0, reason: 'already_sent' };

  // Marked pushed: the push below is the phone copy.
  const stamp = now.toISOString();
  const { error: insertError } = await supabaseAdmin.from('notifications').insert(
    todo.map((s) => ({ user_id: s.cleanerId, message: scoreMessage(s, week), pushed_at: stamp }))
  );
  if (insertError) return { sent: 0, error: insertError.message };

  let pushed = 0;
  const gone = [];
  for (const s of todo) {
    const result = await pushTo(s.cleanerId, scorePush(s, week));
    pushed += result.sent;
    gone.push(...result.gone);
  }
  if (gone.length > 0) await supabaseAdmin.from('push_subscriptions').delete().in('endpoint', gone);

  return { notified: todo.length, sent: pushed };
}
