'use client';

import EmptyState from '../../components/EmptyState';
import { Calendar as EmptyIconCalendar } from 'lucide-react';
import { PageSkeleton } from '../../components/Skeleton';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { supabase } from '../../../lib/supabaseClient';
import { getSessionWithRetry } from '../../../lib/authGate';
import { notify } from '../../../lib/notify';
import { HOLIDAY_ACCRUAL_RATE, assignedJob, bookedHoursBetween, fetchAssigneeCounts, hoursWorked } from '../../../lib/hoursWorked';
import { fetchEmploymentTypes, isSubcontractor } from '../../../lib/profilePrivate';
import { isTraining, jobHeadline, jobSubtitle, TRAINING_JOB_COLUMNS } from '../../../lib/training';
import { isHeldForHoursCheck, statusClass, statusLabel } from '../../../lib/homeSummary';
import BackButton from '../../components/BackButton';

function groupByDate(jobs) {
  const groups = {};
  jobs.forEach((j) => {
    const key = new Date(j.scheduled_at).toDateString();
    if (!groups[key]) groups[key] = [];
    groups[key].push(j);
  });
  return groups;
}

function DayGroup({ date, jobs, router, dim, jobsMissingPhotos }) {
  return (
    <div style={{ marginBottom: 16 }}>
      <p style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--muted)', margin: '0 0 8px' }}>
        {new Date(date).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })}
      </p>
      {jobs.map((job) => (
        <div
          key={job.id}
          className="card"
          onClick={() => router.push(`/cleaner/jobs/${job.id}`)}
          style={{ cursor: 'pointer', opacity: dim ? 0.7 : 1 }}
        >
          <h2>{job.properties?.address}</h2>
          <p style={{ margin: '4px 0', fontSize: 14 }}>
            {new Date(job.scheduled_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
          </p>
          <span className={`badge ${statusClass(job)}`}>{statusLabel(job)}</span>
          {jobsMissingPhotos?.has(job.id) && (
            <span className="badge scheduled" style={{ marginLeft: 6 }}>📷 photos needed</span>
          )}
        </div>
      ))}
    </div>
  );
}

const EMPTY_FORM = { type: 'holiday', startDate: '', endDate: '', hours: '', hoursTouched: false, reason: '' };
function holidayHoursUsed(timeOffRequests) {
  return timeOffRequests
    .filter((t) => t.type === 'holiday' && t.status === 'approved')
    .reduce((sum, t) => sum + (t.hours || 0), 0);
}

function holidayHoursPending(timeOffRequests) {
  return timeOffRequests
    .filter((t) => t.type === 'holiday' && t.status === 'pending')
    .reduce((sum, t) => sum + (t.hours || 0), 0);
}

export default function CleanerRota() {
  const router = useRouter();
  const [jobs, setJobs] = useState([]);
  const [jobsMissingPhotos, setJobsMissingPhotos] = useState(new Set());
  const [assigneeCounts, setAssigneeCounts] = useState({});
  const [timeOff, setTimeOff] = useState([]);
  const [adjustmentHours, setAdjustmentHours] = useState(0);
  // A subcontractor (0104) accrues no holiday: no balance is shown and the
  // request form only offers 'unavailable'.
  const [subcontractor, setSubcontractor] = useState(false);
  const [loading, setLoading] = useState(true);

  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState('');

  useEffect(() => {
    load();
  }, []);

  // The hours box follows the dates: what they are booked to work on those
  // days is what the holiday stands in for. It stops following once they
  // type a figure of their own.
  const bookedHours = form.type === 'holiday' ? bookedHoursBetween(jobs, assigneeCounts, form.startDate, form.endDate) : 0;
  useEffect(() => {
    if (form.type !== 'holiday' || form.hoursTouched) return;
    setForm((f) => ({ ...f, hours: bookedHours > 0 ? String(bookedHours) : '' }));
  }, [form.type, form.startDate, form.endDate, form.hoursTouched, bookedHours]);

  const load = async () => {
    const session = await getSessionWithRetry();
    if (!session) { router.push('/'); return; }

    const [{ data: assignmentRows }, { data: timeOffData }, { data: profileData }, employmentTypes] = await Promise.all([
      supabase
        .from('job_assignments')
        .select(`paid_minutes, jobs(id, scheduled_at, status, hours_review_needed, duration_minutes, ${TRAINING_JOB_COLUMNS}, properties(address))`)
        .eq('cleaner_id', session.user.id),
      supabase
        .from('time_off_requests')
        .select('id, type, start_date, end_date, hours, reason, status, admin_note, created_at')
        .order('start_date', { ascending: false }),
      supabase.from('profile_private').select('holiday_adjustment_hours').eq('profile_id', session.user.id).maybeSingle(),
      fetchEmploymentTypes(),
    ]);

    const jobsData = (assignmentRows || [])
      .map(assignedJob)
      .filter(Boolean)
      .sort((a, b) => new Date(a.scheduled_at) - new Date(b.scheduled_at));

    const counts = await fetchAssigneeCounts(jobsData.map((j) => j.id));

    const inProgressIds = jobsData.filter((j) => j.status === 'in_progress' && !isHeldForHoursCheck(j)).map((j) => j.id);
    if (inProgressIds.length > 0) {
      const { data: photoRows } = await supabase.from('photos').select('job_id').in('job_id', inProgressIds);
      const hasPhotos = new Set((photoRows || []).map((p) => p.job_id));
      setJobsMissingPhotos(new Set(inProgressIds.filter((jid) => !hasPhotos.has(jid))));
    } else {
      setJobsMissingPhotos(new Set());
    }

    setJobs(jobsData);
    setAssigneeCounts(counts);
    setTimeOff(timeOffData || []);
    setAdjustmentHours(profileData?.holiday_adjustment_hours ?? 0);
    setSubcontractor(isSubcontractor(employmentTypes[session.user.id]));
    setLoading(false);
  };

  const submitRequest = async (e) => {
    e.preventDefault();
    setFormError('');
    if (!form.startDate || !form.endDate) return;
    if (form.endDate < form.startDate) { setFormError('End date must be on or after the start date.'); return; }

    if (form.type === 'holiday') {
      const requestedHours = Number(form.hours);
      if (!form.hours || requestedHours <= 0) { setFormError("Enter how many hours of holiday you're requesting."); return; }

      const available = hoursWorked(jobs, assigneeCounts) * HOLIDAY_ACCRUAL_RATE + adjustmentHours
        - holidayHoursUsed(timeOff) - holidayHoursPending(timeOff);
      if (requestedHours > available) {
        setFormError(`You only have ${available.toFixed(1)} hours available to request (some may already be pending approval).`);
        return;
      }
    }

    setSubmitting(true);

    const { data: { session } } = await supabase.auth.getSession();

    const { data, error } = await supabase
      .from('time_off_requests')
      .insert({
        cleaner_id: session.user.id,
        type: form.type,
        start_date: form.startDate,
        end_date: form.endDate,
        hours: form.type === 'holiday' ? Number(form.hours) : null,
        reason: form.reason.trim() || null,
      })
      .select('id, type, start_date, end_date, hours, reason, status, admin_note, created_at')
      .single();

    setSubmitting(false);

    if (error) {
      setFormError(error.message.replace(/^.*?:\s*/, ''));
      return;
    }

    if (data) {
      setTimeOff((prev) => [data, ...prev]);
      setForm(emptyForm());
      setShowForm(false);

      // Approved on arrival (0109): the office was told by the database and
      // there is nothing for the "requested" email to ask them to decide.
      if (data.status === 'approved') return;

      const { data: profile } = await supabase.from('profiles').select('full_name').eq('id', session.user.id).single();
      notify({
        type: 'time_off_requested',
        cleanerName: profile?.full_name || 'A cleaner',
        requestType: form.type,
        startDate: form.startDate,
        endDate: form.endDate,
        hours: form.type === 'holiday' ? Number(form.hours) : null,
      });
    }
  };

  if (loading) return <PageSkeleton className="container" rows={3} />;

  const emptyForm = () => ({ ...EMPTY_FORM, type: subcontractor ? 'unavailable' : 'holiday' });

  const upcoming = jobs.filter((j) => j.status === 'scheduled' || (j.status === 'in_progress' && !isHeldForHoursCheck(j)));
  const missed = jobs.filter((j) => j.status === 'missed');
  const past = jobs.filter((j) => j.status === 'completed');
  const upcomingGroups = groupByDate(upcoming);
  const missedGroups = groupByDate(missed);
  const pastGroups = groupByDate(past);

  const worked = hoursWorked(jobs, assigneeCounts);
  const accrued = worked * HOLIDAY_ACCRUAL_RATE + adjustmentHours;
  const used = holidayHoursUsed(timeOff);
  const pending = holidayHoursPending(timeOff);
  const remaining = accrued - used;
  const available = remaining - pending;

  return (
    <div className="container">
      <BackButton />
      <h1>My rota</h1>

      <div className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h2 style={{ margin: 0 }}>Time off</h2>
          <button className="btn-secondary" onClick={() => { setShowForm((s) => !s); setForm(emptyForm()); setFormError(''); }} title="Request holiday, or tell the office you are unavailable on certain days">
            {showForm ? 'Cancel' : '+ Request'}
          </button>
        </div>

        {subcontractor ? (
          <p style={{ fontSize: 13, color: 'var(--muted)', margin: '4px 0 0' }}>
            You're set up as a subcontractor, so no holiday is tracked here. Use the form to tell the office when you're unavailable.
          </p>
        ) : (
          <>
            <p style={{ fontSize: 13, color: 'var(--muted)', margin: '4px 0 0' }}>
              {available.toFixed(1)} hours available to request
            </p>
            <p style={{ fontSize: 12, color: 'var(--muted)', margin: '2px 0 0' }}>
              {accrued.toFixed(1)}h accrued at 12.07% of hours worked ({worked.toFixed(1)}h so far{adjustmentHours ? `, plus a ${adjustmentHours}h adjustment` : ''})
              {used > 0 && ` · ${used.toFixed(1)}h taken`}
              {pending > 0 && ` · ${pending.toFixed(1)}h pending approval`}
            </p>
          </>
        )}
        <p style={{ fontSize: 12.5, margin: '6px 0 0' }}>
          <Link href="/cleaner/hours" style={{ color: 'var(--brand-link)', fontWeight: 600, textDecoration: 'none' }}>
            See all your hours, month by month →
          </Link>
        </p>

        {showForm && (
          <form onSubmit={submitRequest} style={{ marginTop: 12 }}>
            {formError && (
              <p style={{ fontSize: 13, color: 'var(--wf-overdue)', background: 'rgba(216, 30, 52, 0.12)', padding: '8px 12px', borderRadius: 10, margin: '0 0 10px' }}>
                {formError}
              </p>
            )}
            <label>Type</label>
            <select value={form.type} onChange={(e) => setForm((f) => ({ ...f, type: e.target.value }))}>
              {!subcontractor && <option value="holiday">Holiday</option>}
              <option value="unavailable">Unavailable</option>
            </select>

            <div className="field-row">
              <div className="field">
                <label className="field-label">From</label>
                <input type="date" value={form.startDate} onChange={(e) => setForm((f) => ({ ...f, startDate: e.target.value }))} required />
              </div>
              <div className="field">
                <label className="field-label">To</label>
                <input type="date" value={form.endDate} onChange={(e) => setForm((f) => ({ ...f, endDate: e.target.value }))} required />
              </div>
            </div>

            {form.type === 'holiday' && (
              <>
                <label>Hours requested</label>
                <input
                  type="number"
                  min="0.5"
                  step="0.5"
                  value={form.hours}
                  onChange={(e) => setForm((f) => ({ ...f, hours: e.target.value, hoursTouched: true }))}
                  placeholder={form.startDate && form.endDate ? 'No shifts booked on those days - enter the hours' : 'Pick the dates first'}
                  required
                />
                {form.startDate && form.endDate && (
                  <p style={{ fontSize: 12, color: 'var(--muted)', margin: '-4px 0 10px' }}>
                    {bookedHours > 0
                      ? `You're booked for ${bookedHours}h on ${form.startDate === form.endDate ? 'that day' : 'those days'}${form.hoursTouched && Number(form.hours) !== bookedHours ? ' - you\'ve changed it, which is fine' : ', so that\'s filled in for you'}.`
                      : 'Nothing is on your rota for those days yet, so enter what you would normally work.'}
                  </p>
                )}
              </>
            )}

            <label>Reason (optional)</label>
            <input
              value={form.reason}
              onChange={(e) => setForm((f) => ({ ...f, reason: e.target.value }))}
              placeholder="e.g. Family holiday, medical appointment"
            />

            <button type="submit" disabled={submitting} style={{ marginTop: 8 }}>
              {submitting ? 'Sending...' : 'Submit request'}
            </button>
          </form>
        )}

        {!showForm && timeOff.length === 0 && <p className="empty-state">No time off requested.</p>}

        {!showForm && timeOff.map((t) => (
          <div key={t.id} className="task-row" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
              <div style={{ flex: 1 }}>
                <div style={{ fontSize: 13, fontWeight: 600 }}>
                  {t.type === 'holiday' ? 'Holiday' : 'Unavailable'} · {new Date(t.start_date).toLocaleDateString()} – {new Date(t.end_date).toLocaleDateString()}
                  {t.type === 'holiday' && t.hours ? ` · ${t.hours}h` : ''}
                </div>
                {t.reason && <div style={{ fontSize: 13, color: 'var(--muted)' }}>{t.reason}</div>}
              </div>
              <span className={`badge ${t.status === 'approved' ? 'completed' : t.status === 'declined' ? 'missed' : 'scheduled'}`}>{t.status}</span>
            </div>
            {t.admin_note && (
              <div style={{ fontSize: 12.5, color: 'var(--muted)', fontStyle: 'italic', marginTop: 4 }}>"{t.admin_note}"</div>
            )}
          </div>
        ))}
      </div>

      {jobs.length === 0 && <p className="empty-state">No jobs scheduled.</p>}

      {upcoming.length === 0 && (missed.length > 0 || past.length > 0) && (
        <EmptyState icon={EmptyIconCalendar} title="No upcoming jobs" body="New shifts show here as soon as the office books them." />
      )}

      {Object.entries(upcomingGroups).map(([date, dayJobs]) => (
        <DayGroup key={date} date={date} jobs={dayJobs} router={router} jobsMissingPhotos={jobsMissingPhotos} />
      ))}

      {missed.length > 0 && (
        <>
          <h2 style={{ marginTop: 24, marginBottom: 4 }}>Missed</h2>
          <p style={{ fontSize: 13, color: 'var(--muted)', margin: '0 0 12px' }}>
            {missed.length} job{missed.length === 1 ? '' : 's'} missed
          </p>
          {Object.entries(missedGroups).map(([date, dayJobs]) => (
            <DayGroup key={date} date={date} jobs={dayJobs} router={router} dim />
          ))}
        </>
      )}

      {past.length > 0 && (
        <>
          <h2 style={{ marginTop: 24, marginBottom: 4 }}>History</h2>
          <p style={{ fontSize: 13, color: 'var(--muted)', margin: '0 0 12px' }}>
            {past.length} job{past.length === 1 ? '' : 's'} completed · {worked.toFixed(1)}h worked
            {' · '}
            <Link href="/cleaner/hours" style={{ color: 'var(--brand-link)', fontWeight: 600, textDecoration: 'none' }}>
              breakdown
            </Link>
          </p>
          {Object.entries(pastGroups).map(([date, dayJobs]) => (
            <DayGroup key={date} date={date} jobs={dayJobs} router={router} dim />
          ))}
        </>
      )}
    </div>
  );
}
