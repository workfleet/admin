-- Staff who always work with a helper who isn't on the rota.
--
-- Natasha cleans with her partner, who isn't staff and isn't put on the rota
-- (Jess, 2026-12-01). Two people finish a visit in about half the booked time,
-- so every one of her visits was being held back as a short shift - left
-- showing "in progress" all day and waiting for the office to confirm hours
-- that were never in doubt. Their clocked time now counts double against the
-- booking, so a normal pair visit completes on its own; a genuinely short one
-- is still held.
--
-- Office-only: profile_private is admin-write, so staff can't set it.

alter table profile_private
  add column if not exists works_in_pair boolean not null default false;

update profile_private set works_in_pair = true
where profile_id in (select id from profiles where full_name ilike 'natasha crocker');

create or replace function sync_job_status_from_checkins() returns trigger as $$
declare
  target_job_id uuid := coalesce(new.job_id, old.job_id);
  assigned_count int;
  checked_in_count int;
  checked_out_count int;
  clocked_minutes numeric;
  booked_minutes numeric;
  job_address text;
begin
  select count(*) into assigned_count from job_assignments where job_id = target_job_id;
  select count(*) into checked_in_count from checkins where job_id = target_job_id and checked_in_at is not null;
  select count(*) into checked_out_count from checkins where job_id = target_job_id and checked_out_at is not null;

  if assigned_count > 0 and checked_out_count >= assigned_count then
    -- Everyone is off site. Before this counts as a completed shift, does the
    -- clock agree it was one?
    -- Someone who always works with a helper who isn't on the rota (Natasha
    -- and her partner) gets twice the done in the same time, so their clock
    -- counts double against the booking.
    select coalesce(sum(extract(epoch from (c.checked_out_at - c.checked_in_at)) / 60
             * case when coalesce(pp.works_in_pair, false) then 2 else 1 end), 0)
      into clocked_minutes
    from checkins c
    left join profile_private pp on pp.profile_id = c.cleaner_id
    where c.job_id = target_job_id and c.checked_in_at is not null and c.checked_out_at is not null;

    select coalesce(duration_minutes, 120) into booked_minutes from jobs where id = target_job_id;

    if booked_minutes > 0 and clocked_minutes < booked_minutes * short_shift_ratio() then
      -- Held, not completed. The job stays workable, which is the other half
      -- of the fix: a cleaner who tapped Check Out by mistake can get back in
      -- rather than being locked out of their own shift.
      update jobs set hours_review_needed = true
      where id = target_job_id and hours_review_needed = false;

      -- Only when this row is the one that raised the flag. FOUND is false on
      -- a job already flagged, which is what keeps a second cleaner checking
      -- out of the same short job from sending the alert twice.
      if found then
        select pr.address into job_address
        from jobs j join properties pr on pr.id = j.property_id
        where j.id = target_job_id;

        insert into notifications (user_id, message)
        select id,
          'A shift at ' || coalesce(job_address, 'a property') || ' clocked '
          || round(clocked_minutes) || ' min of ' || round(booked_minutes)
          || ' booked - confirm the hours before payroll'
        from profiles where role in ('admin', 'supervisor');
      end if;

      return new;
    end if;

    update jobs set status = 'completed' where id = target_job_id and status <> 'completed';
  elsif checked_in_count > 0 then
    update jobs set status = 'in_progress' where id = target_job_id and status in ('scheduled', 'missed');
  end if;

  return new;
end;
$$ language plpgsql security definer;

-- Her visits already held for an hours check that now pass: complete them.
-- Only jobs where every assignee has clocked out and the doubled time clears
-- the bar; anything else stays with the office.
with held as (
  select j.id, j.duration_minutes,
    (select count(*) from job_assignments ja where ja.job_id = j.id) as assigned,
    (select count(*) from checkins c where c.job_id = j.id and c.checked_out_at is not null) as out_count,
    (select coalesce(sum(extract(epoch from (c.checked_out_at - c.checked_in_at)) / 60
        * case when coalesce(pp.works_in_pair, false) then 2 else 1 end), 0)
       from checkins c left join profile_private pp on pp.profile_id = c.cleaner_id
       where c.job_id = j.id and c.checked_out_at is not null) as clocked
  from jobs j
  where j.status = 'in_progress' and j.hours_review_needed
    and exists (select 1 from checkins c join profile_private pp on pp.profile_id = c.cleaner_id
                where c.job_id = j.id and pp.works_in_pair)
)
update jobs set status = 'completed', hours_review_needed = false
from held
where jobs.id = held.id and held.assigned > 0 and held.out_count >= held.assigned
  and held.clocked >= coalesce(held.duration_minutes, 120) * short_shift_ratio();
