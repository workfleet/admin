-- "Still on site? Tap to clock out."
--
-- The web app can't see where a locked phone is, so automatic clock-out only
-- works while the job screen is open. Most forgotten clock-outs were then
-- closed by the system at the booked end - fine for pay, but a guess on the
-- record. The clock-in nudge sweep (api/admin/clockin-nudge) now also pushes
-- one reminder per open shift shortly after the cleaner's own share of it
-- should have ended. This column is what stops it sending twice.
alter table checkins
  add column if not exists clockout_reminder_sent_at timestamptz;

create index if not exists checkins_open_unreminded_idx
  on checkins(checked_in_at)
  where checked_out_at is null and clockout_reminder_sent_at is null;
