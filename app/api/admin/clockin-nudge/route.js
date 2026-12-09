import { NextResponse } from 'next/server';
import { supabaseAdmin } from '../../../../lib/supabaseAdmin';
import { sendPushToSubscriptions } from '../../../../lib/webPush';
import { NUDGE_AFTER_MINUTES, latestStart } from '../../../../lib/missedClockin';

export const runtime = 'nodejs';

// Prevention, for the forgotten clock-in that migration 0076 exists to cure.
//
// A cure that runs weeks later is a poor second to a phone buzzing while the
// cleaner is still standing in the building - at that point the fix is one
// tap on Check In, costs nobody an approval, and leaves a real clock-in in
// the record instead of a declared one. So this sweeps for jobs that have
// started with nobody checked in and prods whoever is assigned.
//
// Driven by a quarter-hourly timer, which it spent a long time without. It
// was written for a Vercel Cron; that entry never stuck, and for months the
// only thing that ran it was an admin opening the dashboard - so on a morning
// when nobody was at a desk, nobody got prodded. Migration 0112 put the
// schedule in the database instead: pg_cron calls this route every fifteen
// minutes via pg_net, carrying the same CRON_SECRET, on infrastructure that
// is awake whether or not the office is. The dashboard still pokes it too,
// which costs nothing because jobs.clockin_nudge_sent_at makes a repeat run a
// no-op.
//
// Same two ways in as api/admin/enforce-retention: the CRON_SECRET (injected
// by Vercel for its own crons, sent from Vault by 0112's job), or an admin's
// own session.
async function isAuthorised(request) {
  const authHeader = request.headers.get('authorization') || '';
  const token = authHeader.replace('Bearer ', '');
  if (!token) return false;

  if (process.env.CRON_SECRET && token === process.env.CRON_SECRET) return true;

  const { data: { user }, error } = await supabaseAdmin.auth.getUser(token);
  if (error || !user) return false;
  const { data: profile } = await supabaseAdmin.from('profiles').select('role').eq('id', user.id).single();
  return profile?.role === 'admin';
}

// Server-side, so the hour has to be spelled out. Same reasoning as the
// formatShiftTime comment in api/notify: the server runs in UTC, and a
// notification naming the wrong hour is worse than no notification.
function formatShiftTime(value) {
  return new Date(value).toLocaleString('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Europe/London',
  });
}

async function pushToUserIds(userIds, payload) {
  if (userIds.length === 0) return 0;

  const { data: subs } = await supabaseAdmin
    .from('push_subscriptions')
    .select('endpoint, p256dh, auth')
    .in('user_id', userIds);
  if (!subs || subs.length === 0) return 0;

  const { sent, gone } = await sendPushToSubscriptions(subs, payload);
  if (gone.length > 0) {
    await supabaseAdmin.from('push_subscriptions').delete().in('endpoint', gone);
  }
  return sent;
}

async function runNudgeSweep(request) {
  if (!(await isAuthorised(request))) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

  const now = new Date();
  const startedBefore = new Date(now.getTime() - NUDGE_AFTER_MINUTES * 60000).toISOString();

  // Only jobs still at 'scheduled'. A job at 'in_progress' has somebody
  // checked into it, and 'completed'/'missed' are both past the point where
  // a nudge helps - the second of those is what the claim path is for.
  //
  // The 24-hour floor keeps a first run (or one after an outage) from firing
  // a week of stale alerts at everyone at once. Anything older than that has
  // already been through the missed path and belongs to an admin, not a
  // notification.
  const { data: jobs } = await supabaseAdmin
    .from('jobs')
    .select('id, scheduled_at, start_window_minutes, status, clockin_nudge_sent_at, properties(address), job_assignments(cleaner_id)')
    .eq('status', 'scheduled')
    .is('clockin_nudge_sent_at', null)
    .lt('scheduled_at', startedBefore)
    .gt('scheduled_at', new Date(now.getTime() - 24 * 60 * 60000).toISOString());

  const nudged = [];
  const skipped = [];

  for (const job of jobs || []) {
    // A flexible start (0146): the Bus Station night clean is booked at
    // 23:00 but can be begun any time up to 03:00, so nobody is late until
    // the window has closed. The query above only knows the booked start.
    if (latestStart(job).getTime() + NUDGE_AFTER_MINUTES * 60000 > now.getTime()) {
      skipped.push({ id: job.id, why: 'start_window_open' });
      continue;
    }
    const cleanerIds = (job.job_assignments || []).map((a) => a.cleaner_id).filter(Boolean);

    // Nobody assigned is a rota problem, not a clock-in problem - there is
    // no one to tell, and the unassigned count on the rota already says so.
    if (cleanerIds.length === 0) { skipped.push({ id: job.id, why: 'unassigned' }); continue; }

    // Belt and braces against the status column being behind: a check-in
    // row is the thing that actually means somebody is here.
    const { count } = await supabaseAdmin
      .from('checkins')
      .select('id', { count: 'exact', head: true })
      .eq('job_id', job.id)
      .not('checked_in_at', 'is', null);
    if (count > 0) { skipped.push({ id: job.id, why: 'already_checked_in' }); continue; }

    const address = job.properties?.address || 'Your shift';

    await pushToUserIds(cleanerIds, {
      title: "You haven't clocked in",
      body: `${address} started at ${formatShiftTime(job.scheduled_at)}. Tap to check in — your hours are paid from this.`,
      tag: `clockin-missing-${job.id}`,
      url: `/cleaner/jobs/${job.id}`,
    });

    // In-app too, since push needs an opted-in subscription and not everyone
    // has one. This is the copy that survives a phone with notifications off.
    // job_id lets 0145 take the reminder down again once they clock in, so
    // it doesn't sit on their home screen reading like a missed shift.
    const bellRows = cleanerIds.map((id) => ({
      user_id: id,
      job_id: job.id,
      message: `You haven't clocked in at ${address} (${formatShiftTime(job.scheduled_at)}). Check in now, or tell the office if you've already finished.`,
    }));
    const { error: bellError } = await supabaseAdmin.from('notifications').insert(bellRows);
    // Before 0145 is run the column doesn't exist; a reminder that can't
    // clear itself still beats no reminder at all.
    if (bellError?.code === '42703' || bellError?.code === 'PGRST204') {
      await supabaseAdmin.from('notifications').insert(bellRows.map(({ job_id, ...row }) => row));
    }

    // Stamped last and unconditionally: a push that failed to deliver is not
    // a reason to send the same alert again on the next run, and this column
    // is the only thing standing between a quarter-hourly cron and a cleaner
    // being buzzed every 15 minutes all afternoon.
    await supabaseAdmin.from('jobs').update({ clockin_nudge_sent_at: now.toISOString() }).eq('id', job.id);
    nudged.push(job.id);
  }

  const clockoutReminders = await sendClockoutReminders(now);

  return NextResponse.json({ ok: true, checked: (jobs || []).length, nudged, skipped, clockoutReminders });
}

// Minutes after someone's own share of a shift should have ended before
// they're asked whether they're still there. Long enough not to nag someone
// finishing off, short enough that they're probably still nearby.
const CLOCKOUT_REMINDER_AFTER_MINUTES = 10;

// The other half: a clock-out nobody made. The web app can't follow a locked
// phone, so this is the next best thing to clocking them out - asking, once,
// shortly after their part of the shift should be done. Their part, not the
// whole booking: on a 4-hour job shared by two, each is due off after 2.
async function sendClockoutReminders(now) {
  const { data: open, error } = await supabaseAdmin
    .from('checkins')
    .select('id, job_id, cleaner_id, checked_in_at, jobs(scheduled_at, duration_minutes, properties(address), job_assignments(cleaner_id, paid_minutes))')
    .is('checked_out_at', null)
    .is('clockout_reminder_sent_at', null)
    .gt('checked_in_at', new Date(now.getTime() - 24 * 60 * 60000).toISOString());
  // Column not there until 0158 is run - skip quietly rather than break the
  // clock-in nudges this rides along with.
  if (error) return { error: error.code || error.message };

  const reminded = [];
  for (const c of open || []) {
    const job = c.jobs;
    if (!job) continue;
    const assignees = job.job_assignments || [];
    const mine = assignees.find((a) => a.cleaner_id === c.cleaner_id);
    const shareMinutes = mine?.paid_minutes ?? (job.duration_minutes || 0) / Math.max(1, assignees.length);
    const from = Math.max(new Date(c.checked_in_at).getTime(), new Date(job.scheduled_at).getTime());
    const dueAt = from + (shareMinutes + CLOCKOUT_REMINDER_AFTER_MINUTES) * 60000;
    if (now.getTime() < dueAt) continue;

    const address = job.properties?.address || 'your shift';
    await pushToUserIds([c.cleaner_id], {
      title: 'Still on site?',
      body: `You're still clocked in at ${address}. Tap to clock out if you've finished.`,
      tag: `clockout-reminder-${c.id}`,
      url: `/cleaner/jobs/${c.job_id}`,
    });
    // Push only, no bell entry: nothing takes a bell entry down again when
    // they clock out, and a leftover "you're still clocked in" reads as a
    // fault - the same trap 0145 had to fix for the clock-in nudge.
    // Stamped whatever happened to the push, so nobody is asked every 15 minutes.
    await supabaseAdmin.from('checkins').update({ clockout_reminder_sent_at: now.toISOString() }).eq('id', c.id);
    reminded.push(c.id);
  }
  return { reminded: reminded.length };
}

export async function GET(request) {
  return runNudgeSweep(request);
}

export async function POST(request) {
  return runNudgeSweep(request);
}
