'use client';

import { Fragment, useEffect, useRef, useState, useMemo } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { supabase } from '../../../lib/supabaseClient';
import { withoutTestAccounts } from '../../../lib/testAccounts';
import { BOOKABLE_ROLES } from '../../../lib/staffRoles';
import { claimFor, describeClockRecord, indexClaims } from '../../../lib/clockIn';
import { getSessionWithRetry } from '../../../lib/authGate';
import { notify } from '../../../lib/notify';
import { localDateString } from '../../../lib/localDate';
import { generateOccurrenceDates, MAX_OCCURRENCES, WEEKDAY_OPTIONS } from '../../../lib/recurrence';
import { describeSeriesPlan } from '../../../lib/seriesEdit';
import AddressAutocomplete from '../../components/AddressAutocomplete';
import { useConfirm } from '../../components/ConfirmProvider';
import { useToast } from '../../components/ToastProvider';
import BackButton from '../../components/BackButton';
import JobPhotoGrid from '../../components/JobPhotoGrid';
import { photoNamePrefix } from '../../../lib/photoDownload';
import { groupOverlappingJobs, assignLanes, abbreviateName } from '../../../lib/jobOverlap';
import { findTightTurnarounds, describeTurnaround } from '../../../lib/travelTime';
import { buildCleanerRows, formatHours, ROW_ORDERS, shareMinutes, UNASSIGNED_ROW_ID } from '../../../lib/rotaGrid';
import { shortAddress, nameRepeatsStreet } from '../../../lib/shortAddress';
import { certificationLine, isTraining, jobHeadline, jobSubtitle, trainerLine, trainingJobFields, TRAINING_JOB_COLUMNS } from '../../../lib/training';
import { refreshesOf } from '../../../lib/invoiceBreakdown';
import { roomMinutesFor } from '../../../lib/roomRefresh';
import { isHeldForHoursCheck, statusClass, statusLabel } from '../../../lib/homeSummary';
import CleanerWeekGrid from './CleanerWeekGrid';
import SeriesEditor from './SeriesEditor';

// Full 24hr range with scroll (CrewConnect crews run early mornings through
// overnight), defaulting the scroll position to business hours on load.
const START_HOUR = 0;
const END_HOUR = 24;
const DEFAULT_SCROLL_HOUR = 7;
// 56px an hour is the sheet's grid: a one-hour job is a block you can read
// two lines in, and the half-hour rule lands on a whole pixel.
const HOUR_HEIGHT = 56;
const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

const QUICK_DURATIONS = [30, 60, 90, 120, 180, 240];

// A completed or missed visit keeps the staff it had and can't be deleted
// (0128): pay follows the assignment, and a delete takes the check-ins with
// it. Hours are still corrected with the Hours button.
const isFinished = (job) => job.status === 'completed' || job.status === 'missed';

// Past three, a grouped clash block would grow taller than the run it
// covers and start overlapping the jobs after it. The rest are counted,
// and the count opens the block out so they can still be reached.
const MAX_CLASH_ENTRIES = 3;

// Dragging a job snaps to the same 15 minutes the manual time picker
// offers. On a touchscreen a drag has to be a deliberate press-and-hold,
// so an ordinary tap still opens the job and a swipe still scrolls.
const DRAG_SNAP_MINUTES = 15;
const DRAG_MOVE_THRESHOLD = 5;
const TOUCH_HOLD_MS = 350;
const EDGE_SCROLL_ZONE = 44;
const EDGE_SCROLL_SPEED = 10;

// Which way the week is read. Remembered per browser, so the office lands
// on the view it left rather than choosing again every morning.
const VIEW_STORAGE_KEY = 'admin-rota-view';
const VIEWS = ['cleaners', 'calendar'];
// Whether the by-cleaner sheet shows the week or one day of it.
const RANGE_STORAGE_KEY = 'admin-rota-range';
const RANGES = ['week', 'day'];
// The order the team comes down the by-cleaner sheet - A to Z, most hours
// first, or the office's own arrangement. Which of the three is a choice
// per browser; the arrangement itself is shared, on company_settings.
const ROW_ORDER_STORAGE_KEY = 'admin-rota-row-order';
// Only ids, so a stray value from storage or the database can't break the
// sort.
const idList = (value) => (Array.isArray(value) ? value.filter((id) => typeof id === 'string') : []);

// Monday is 0. Used to open the day view on today rather than on Monday.
function dayIndexOf(date) {
  return (date.getDay() + 6) % 7;
}

const HOUR_OPTIONS = Array.from({ length: 24 }, (_, h) => h);
const MINUTE_OPTIONS = [0, 15, 30, 45];

// Latest-start choices for a flexible shift (0146), in minutes after the
// booked time.
const START_WINDOW_OPTIONS = [30, 60, 120, 180, 240, 300, 360];

// "03:00" for a 23:00 booking with a 4-hour window.
function latestStartLabel(date, hour, minute, mins) {
  const d = new Date(`${date}T${hour}:${minute}`);
  if (Number.isNaN(d.getTime())) return `${formatDuration(mins)} later`;
  return new Date(d.getTime() + mins * 60000).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

const JOB_SELECT = `id, scheduled_at, status, hours_review_needed, duration_minutes, start_window_minutes, notes, room_refreshes, series_id, property_id, ${TRAINING_JOB_COLUMNS}, properties(address, lat, lng, client_id, rooms, clients(name, room_refresh_minutes)), job_assignments(cleaner_id, paid_minutes, profiles(full_name))`;

function formatHour12(h) {
  const period = h < 12 ? 'AM' : 'PM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12} ${period}`;
}

// 15-minute steps up to 12 hours - long commercial cleans run past a standard day.
const DURATION_OPTIONS = Array.from({ length: 48 }, (_, i) => (i + 1) * 15).map((mins) => {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  let label = '';
  if (h > 0) label += `${h} hr${h > 1 ? 's' : ''} `;
  if (m > 0) label += `${m} min`;
  return { value: mins, label: label.trim() };
});

function getMonday(date) {
  const d = new Date(date);
  const day = d.getDay();
  const diff = d.getDate() - day + (day === 0 ? -6 : 1);
  d.setDate(diff);
  d.setHours(0, 0, 0, 0);
  return d;
}

function addDays(date, n) {
  const d = new Date(date);
  d.setDate(d.getDate() + n);
  return d;
}

function jobsOverlap(startA, durationA, startB, durationB) {
  const endA = new Date(startA.getTime() + durationA * 60000);
  const endB = new Date(startB.getTime() + durationB * 60000);
  return startA < endB && startB < endA;
}

function formatDuration(mins) {
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  let label = '';
  if (h > 0) label += `${h}h `;
  if (m > 0) label += `${m}m`;
  return label.trim();
}

// A block only has so much room, and a one-hour job is 56px tall. Rather
// than let the address spill out of sight, drop lines as the block gets
// shorter: an hour holds the time and the address, and the staff line only
// appears once there's a real third line to put it on.
function linesForHeight(height) {
  if (height >= 84) return 3;
  if (height >= 46) return 2;
  return 1;
}

// Under about an hour and a half the block tightens up - less padding, a
// smaller staff line - so the two lines it does carry still fit.
function isCompactHeight(height) {
  return height < 90;
}

// 24-hour, zero-padded, so times line up in a column and read the same way
// they do on the dashboard. The grid is the one place a wobbling figure is
// most obvious.
function formatClock(minutesOfDay) {
  const total = ((minutesOfDay % 1440) + 1440) % 1440;
  const h = Math.floor(total / 60);
  return `${String(h).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function minutesOfDayFor(job) {
  const d = new Date(job.scheduled_at);
  return d.getHours() * 60 + d.getMinutes();
}

function assignedNames(job) {
  return (job.job_assignments || []).map((a) => a.profiles?.full_name || 'Unknown');
}

export default function AdminRota() {
  const router = useRouter();
  const confirm = useConfirm();
  const toast = useToast();
  const [weekStart, setWeekStart] = useState(getMonday(new Date()));
  // 'cleaners' is a row per person with the days across; 'calendar' is the
  // week on the clock. The by-cleaner grid is the rota; the calendar is the
  // other way to read it. Starts the same on server and client, then reads
  // the remembered choice.
  const [view, setView] = useState('cleaners');
  // 'week' or 'day', and which day of the loaded week the day view is on.
  // Only the by-cleaner sheet has a day mode.
  const [range, setRange] = useState('week');
  const [dayIndex, setDayIndex] = useState(() => dayIndexOf(new Date()));
  // How the by-cleaner rows are ordered, and the office's own order (a list
  // of staff ids, shared by everyone) for when it has been arranged.
  const [rowOrder, setRowOrder] = useState('name');
  const [customOrder, setCustomOrder] = useState([]);
  const [settingsId, setSettingsId] = useState(null);
  // Whether this browser has picked an order before. If not, and the office
  // has arranged the team, the rota opens in that arrangement.
  const rowOrderChosen = useRef(false);
  const [jobs, setJobs] = useState([]);
  // Approved holiday and unavailability touching the week on screen, so the
  // by-cleaner sheet can show who is away before anyone tries to book them.
  const [timeOff, setTimeOff] = useState([]);
  const [cleaners, setCleaners] = useState([]);
  const [clients, setClients] = useState([]);
  const [properties, setProperties] = useState([]);
  const [templates, setTemplates] = useState([]);
  const [selectedJob, setSelectedJob] = useState(null);
  // `drag` is only what the calendar needs to paint (which column, what
  // start time); everything the pointer handlers mutate mid-gesture lives
  // in refs so a re-render can't hand them a stale gesture.
  const [drag, setDrag] = useState(null);
  const [pendingJobId, setPendingJobId] = useState(null);
  // Which overlap block has been opened out to show every job in it, and
  // which day it is on - opening one widens that column, so the grid needs
  // to know as well as the block. Only one at a time: two expanded blocks
  // can't both have the width.
  const [expanded, setExpanded] = useState(null);
  // A job id arrived in the URL and its modal hasn't been opened yet - the
  // week it belongs to has to load first.
  const [openJobId, setOpenJobId] = useState(null);
  // Starts null rather than `new Date()` so the server and the first client
  // render agree - the now-line only appears once we're on the client.
  const [now, setNow] = useState(null);

  const [showForm, setShowForm] = useState(false);
  // Which kind of thing is being booked. A training is a job (0115), so it
  // shares this whole form - the date, length, staff and repeat all mean
  // the same thing - and only swaps the client and address for what the
  // training is and where.
  const [formKind, setFormKind] = useState('clean');
  const [trainingTitle, setTrainingTitle] = useState('');
  const [trainingLocation, setTrainingLocation] = useState('');
  const [trainingTrainer, setTrainingTrainer] = useState('');
  const [trainingCertName, setTrainingCertName] = useState('');
  const [trainingCertExpiry, setTrainingCertExpiry] = useState('');
  const [clientId, setClientId] = useState('');
  const [propertyAddress, setPropertyAddress] = useState('');
  const [propertyCoords, setPropertyCoords] = useState(null);
  // ?property=<id> from a client's Rooms tab: fill the new-job form with that
  // client and address once the properties have loaded.
  const [pendingPropertyId, setPendingPropertyId] = useState(null);
  const [jobDate, setJobDate] = useState('');
  const [jobHour, setJobHour] = useState('');
  const [jobMinute, setJobMinute] = useState('00');
  const [duration, setDuration] = useState(120);
  const [useCustomDuration, setUseCustomDuration] = useState(false);
  const [formCleanerIds, setFormCleanerIds] = useState([]);
  // With two or more people on a job its hours split evenly unless the
  // office sets each person's hours here - a 10-hour job as 7 and 3. Kept as
  // typed (hours, by cleaner id); anyone not typed yet gets the even share.
  const [formSplitByHand, setFormSplitByHand] = useState(false);
  const [formHours, setFormHours] = useState({});
  const [formTemplateId, setFormTemplateId] = useState('');
  const [repeatJob, setRepeatJob] = useState(false);
  const [recurrenceType, setRecurrenceType] = useState('weekly');
  const [recurrenceInterval, setRecurrenceInterval] = useState(1);
  const [recurrenceEndMode, setRecurrenceEndMode] = useState('count');
  const [recurrenceCount, setRecurrenceCount] = useState(8);
  const [recurrenceEndDate, setRecurrenceEndDate] = useState('');
  // Null until the office ticks or unticks a day: the default follows
  // whatever date is typed in above, and stops following once touched.
  const [recurrenceWeekdays, setRecurrenceWeekdays] = useState(null);

  const weeklyDays = useMemo(() => {
    if (recurrenceWeekdays) return recurrenceWeekdays;
    if (!jobDate) return [];
    return [new Date(`${jobDate}T12:00`).getDay()];
  }, [recurrenceWeekdays, jobDate]);

  const toggleWeekday = (day) => {
    setRecurrenceWeekdays(
      weeklyDays.includes(day) ? weeklyDays.filter((d) => d !== day) : [...weeklyDays, day]
    );
  };

  // What the form as it stands would book, so the office can see "12 jobs,
  // Mon 7 Sep to Fri 16 Oct" before pressing Create rather than after.
  const recurrencePreview = useMemo(() => {
    if (!repeatJob || !jobDate || !jobHour) return null;
    if (recurrenceType === 'weekly' && weeklyDays.length === 0) return null;
    if (recurrenceEndMode === 'date' && !recurrenceEndDate) return null;
    const dates = generateOccurrenceDates(
      new Date(`${jobDate}T${jobHour}:${jobMinute}`),
      recurrenceType,
      recurrenceInterval,
      recurrenceEndMode,
      recurrenceEndMode === 'date' ? new Date(`${recurrenceEndDate}T23:59`) : null,
      recurrenceCount,
      weeklyDays
    );
    if (dates.length === 0) return null;
    const fmt = (d) => d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
    return { count: dates.length, first: fmt(dates[0]), last: fmt(dates[dates.length - 1]) };
  }, [repeatJob, jobDate, jobHour, jobMinute, recurrenceType, recurrenceInterval, recurrenceEndMode, recurrenceEndDate, recurrenceCount, weeklyDays]);

  const [jobTasks, setJobTasks] = useState([]);
  const [newTaskText, setNewTaskText] = useState('');
  const [jobCheckins, setJobCheckins] = useState([]);
  const [jobCheckinClaims, setJobCheckinClaims] = useState(() => new Map());
  const [jobPhotos, setJobPhotos] = useState([]);
  const [jobPhotoCheck, setJobPhotoCheck] = useState(null);

  const [editDate, setEditDate] = useState('');
  const [editHour, setEditHour] = useState('');
  const [editMinute, setEditMinute] = useState('00');
  const [editDuration, setEditDuration] = useState(120);
  const [editUseCustomDuration, setEditUseCustomDuration] = useState(false);
  // Flexible start (0146): how long after the booked time they may begin.
  const [editStartWindow, setEditStartWindow] = useState('');
  const [editStartWindowSeries, setEditStartWindowSeries] = useState(true);
  // The recurring series behind the open job, loaded when the office asks
  // to edit it: { series, futureJobs } - null while the editor is closed.
  const [seriesEdit, setSeriesEdit] = useState(null);
  const [editNotes, setEditNotes] = useState('');
  // Rooms refreshed on this visit, [{ room, minutes }] - they go on the
  // client's invoice as their own lines (TKR asked for this).
  const [editRefreshes, setEditRefreshes] = useState([]);
  const [editAddress, setEditAddress] = useState('');
  const [editAddressCoords, setEditAddressCoords] = useState(null);
  const [savingJob, setSavingJob] = useState(false);
  // True while Add Job is checking clashes and booking, which can take a
  // few seconds for a long series - the button says so and can't be
  // pressed twice into duplicate shifts.
  const [creatingJob, setCreatingJob] = useState(false);
  const [jobSaveError, setJobSaveError] = useState('');
  const [addCleanerSelection, setAddCleanerSelection] = useState('');
  // The one person on the open job whose hours are being typed, and the
  // figure so far (hours).
  const [hoursEditFor, setHoursEditFor] = useState(null);
  const [hoursEditValue, setHoursEditValue] = useState('');
  const [savingHours, setSavingHours] = useState(false);
  useEffect(() => { setHoursEditFor(null); }, [selectedJob?.id]);
  const [applyTemplateSelection, setApplyTemplateSelection] = useState('');

  const calendarScrollRef = useRef(null);
  const dayColRefs = useRef([]);
  const pointerSessionRef = useRef(null);
  const pointerHandlersRef = useRef({});
  const windowListenersRef = useRef(null);
  const edgeScrollRef = useRef(0);
  const edgeScrollFrameRef = useRef(null);

  useEffect(() => {
    if (calendarScrollRef.current) {
      calendarScrollRef.current.scrollTop = (DEFAULT_SCROLL_HOUR - START_HOUR) * HOUR_HEIGHT;
    }
  }, [view]);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(VIEW_STORAGE_KEY);
      if (VIEWS.includes(saved)) setView(saved);
      const savedRange = window.localStorage.getItem(RANGE_STORAGE_KEY);
      if (RANGES.includes(savedRange)) setRange(savedRange);
      const savedOrder = window.localStorage.getItem(ROW_ORDER_STORAGE_KEY);
      if (ROW_ORDERS.includes(savedOrder)) {
        setRowOrder(savedOrder);
        rowOrderChosen.current = true;
      }
    } catch {
      // Private browsing or blocked storage: the calendar is a fine default.
    }
  }, []);

  const chooseView = (next) => {
    setView(next);
    try { window.localStorage.setItem(VIEW_STORAGE_KEY, next); } catch { /* see above */ }
  };

  const chooseRange = (next) => {
    setRange(next);
    try { window.localStorage.setItem(RANGE_STORAGE_KEY, next); } catch { /* see above */ }
  };

  const chooseRowOrder = (next) => {
    setRowOrder(next);
    rowOrderChosen.current = true;
    try { window.localStorage.setItem(ROW_ORDER_STORAGE_KEY, next); } catch { /* see above */ }
  };

  // A row moved on the sheet. The list kept is the whole team in its new
  // order, plus anyone remembered from before who isn't on this list (off
  // the bookable roles for now), so their place isn't forgotten. It is
  // saved for everyone; if the save fails the sheet goes back to what is
  // stored, so nobody arranges a rota only they can see.
  // Moving someone from A to Z or Most hours starts the office order from
  // what was on screen, so the sheet switches to it.
  const reorderRows = async (ids) => {
    const before = customOrder;
    const next = [...ids, ...before.filter((id) => !ids.includes(id))];
    setCustomOrder(next);
    if (rowOrder !== 'custom') chooseRowOrder('custom');
    const { error } = settingsId
      ? await supabase.from('company_settings').update({ rota_staff_order: next }).eq('id', settingsId)
      : { error: new Error('no company_settings row') };
    if (error) {
      setCustomOrder(before);
      toast.error('Could not save the new order. Please try again.');
    }
  };

  // Day mode moves a day at a time and rolls over into the next or previous
  // week, which loads that week's jobs. Week mode moves a week at a time.
  const dayMode = view === 'cleaners' && range === 'day';
  const goToToday = () => {
    setWeekStart(getMonday(new Date()));
    setDayIndex(dayIndexOf(new Date()));
  };
  const step = (direction) => {
    if (!dayMode) { setWeekStart(addDays(weekStart, 7 * direction)); return; }
    const next = dayIndex + direction;
    if (next < 0) { setWeekStart(addDays(weekStart, -7)); setDayIndex(6); return; }
    if (next > 6) { setWeekStart(addDays(weekStart, 7)); setDayIndex(0); return; }
    setDayIndex(next);
  };

  const weekDays = useMemo(
    () => Array.from({ length: 7 }, (_, i) => addDays(weekStart, i)),
    [weekStart]
  );

  // Every address on file for the chosen client, so the office can click one
  // instead of typing it again. A property is saved the first time a job is
  // booked at it (or when it is added on the client's page), so this list
  // fills up on its own.
  const savedAddresses = useMemo(
    () => (clientId ? properties.filter((p) => p.client_id === clientId) : []),
    [properties, clientId]
  );

  const chooseSavedAddress = (p) => {
    setPropertyAddress(p.address);
    setPropertyCoords(p.lat != null && p.lng != null ? { lat: p.lat, lng: p.lng } : null);
  };

  useEffect(() => {
    if (!pendingPropertyId || properties.length === 0) return;
    const p = properties.find((x) => x.id === pendingPropertyId);
    if (p) {
      setClientId(p.client_id);
      chooseSavedAddress(p);
    }
    setPendingPropertyId(null);
  }, [pendingPropertyId, properties]);

  const chooseClient = (id) => {
    setClientId(id);
    // One address on file means there is nothing to choose between, so fill
    // it in; otherwise clear whatever the previous client had.
    const saved = properties.filter((p) => p.client_id === id);
    if (saved.length === 1) chooseSavedAddress(saved[0]);
    else { setPropertyAddress(''); setPropertyCoords(null); }
  };

  const hourSlots = useMemo(
    () => Array.from({ length: END_HOUR - START_HOUR }, (_, i) => START_HOUR + i),
    []
  );

  // Escape puts away whichever panel is open. For the form it closes without
  // clearing, so a stray keypress can't bin a half-filled job - discarding is
  // what the Cancel button is for.
  useEffect(() => {
    if (!showForm && !selectedJob && !expanded) return undefined;
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      if (selectedJob) setSelectedJob(null);
      else if (showForm) setShowForm(false);
      else setExpanded(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [showForm, selectedJob, expanded]);

  useEffect(() => {
    setNow(new Date());
    const tick = setInterval(() => setNow(new Date()), 60000);
    return () => clearInterval(tick);
  }, []);

  useEffect(() => {
    loadLookups();
  }, []);

  // A change confirmed in the Ask WorkFleet chat: reload the week so it
  // shows here without a refresh.
  const loadJobsRef = useRef(null);
  loadJobsRef.current = () => loadJobs();
  useEffect(() => {
    const onChanged = () => loadJobsRef.current?.();
    window.addEventListener('wf-rota-changed', onChanged);
    return () => window.removeEventListener('wf-rota-changed', onChanged);
  }, []);

  // Keep the week current without a reload, the same way the dashboard
  // does: every two minutes while the tab is in front, and straight away on
  // coming back to it. Before this the rota loaded once, so a cleaner who
  // checked out at 9 still showed "on site" on an office screen opened at 8
  // (Hayley, 2026-11-18). Held off while a job is open, the form is up or a
  // chip is being dragged, so nothing shifts under someone mid-edit.
  const busyRef = useRef(false);
  busyRef.current = Boolean(selectedJob || showForm || drag || savingJob || savingHours);
  useEffect(() => {
    const REFRESH_MS = 2 * 60 * 1000;
    let last = Date.now();
    const refreshIfIdle = (minAge) => {
      if (document.visibilityState !== 'visible' || busyRef.current) return;
      if (Date.now() - last < minAge) return;
      last = Date.now();
      loadJobsRef.current?.();
    };
    const timer = setInterval(() => refreshIfIdle(REFRESH_MS), 30 * 1000);
    const onVisible = () => refreshIfIdle(60 * 1000);
    document.addEventListener('visibilitychange', onVisible);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', onVisible); };
  }, []);

  // The dashboard's "+ New job" links here with the form already open, and
  // its "Assign cleaner" button links to a single job's modal. Read on mount
  // rather than via useSearchParams, which would need the page wrapped in a
  // Suspense boundary to keep prerendering.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('new') === '1') setShowForm(true);
    if (params.get('property')) setPendingPropertyId(params.get('property'));
    if (/^\d{4}-\d{2}-\d{2}$/.test(params.get('date') || '')) setJobDate(params.get('date'));

    const jobId = params.get('job');
    if (jobId) {
      setOpenJobId(jobId);
      // The job may well be in a different week from the one the rota opens
      // on - an upcoming job is usually next week - so move the calendar to
      // it rather than opening a modal over the wrong seven days.
      supabase
        .from('jobs')
        .select('scheduled_at')
        .eq('id', jobId)
        .maybeSingle()
        .then(({ data }) => {
          if (data) setWeekStart(getMonday(new Date(data.scheduled_at)));
        });
    }

    if (params.get('new') === '1' || jobId) {
      window.history.replaceState(null, '', '/admin/rota');
    }
  }, []);

  // Wait for the week to load before opening the modal - the row it needs
  // comes from `jobs`, so a deep link can't open anything until it's there.
  useEffect(() => {
    if (!openJobId) return;
    const job = jobs.find((j) => j.id === openJobId);
    if (job) {
      setSelectedJob(job);
      setOpenJobId(null);
    }
  }, [openJobId, jobs]);

  useEffect(() => {
    loadJobs();
  }, [weekStart]);

  useEffect(() => {
    if (selectedJob) loadTasks(selectedJob.id);
    else setJobTasks([]);
  }, [selectedJob?.id]);

  useEffect(() => {
    if (selectedJob) loadCheckins(selectedJob.id);
    else setJobCheckins([]);
  }, [selectedJob?.id]);

  useEffect(() => {
    if (selectedJob) loadPhotos(selectedJob.id);
    else { setJobPhotos([]); setJobPhotoCheck(null); }
  }, [selectedJob?.id]);

  useEffect(() => {
    if (!selectedJob) return;
    const d = new Date(selectedJob.scheduled_at);
    setEditDate(localDateString(d));
    setEditHour(String(d.getHours()).padStart(2, '0'));
    setEditMinute(String(d.getMinutes() - (d.getMinutes() % 15)).padStart(2, '0'));
    setEditDuration(selectedJob.duration_minutes || 120);
    setEditUseCustomDuration(!QUICK_DURATIONS.includes(selectedJob.duration_minutes));
    setEditStartWindow(selectedJob.start_window_minutes ? String(selectedJob.start_window_minutes) : '');
    setEditStartWindowSeries(true);
    setEditNotes(selectedJob.notes || '');
    setEditRefreshes(refreshesOf(selectedJob));
    setEditAddress(selectedJob.properties?.address || '');
    setEditAddressCoords(null);
    setJobSaveError('');
    setAddCleanerSelection('');
    setSeriesEdit(null);
  }, [selectedJob?.id]);

  const saveJobDetails = async () => {
    if (!selectedJob || !editDate || !editHour) return;
    setSavingJob(true);
    setJobSaveError('');

    // Once a visit has started or finished its date and time are history.
    // Dragging and the series editor already refuse to move such a job;
    // this form once didn't, and a completed visit re-dated a fortnight
    // ahead took its check-in with it and blocked the cleaner from
    // clocking in. Only a job that is still 'scheduled' can be moved.
    const refreshes = editRefreshes
      .map((r) => ({ room: r.room.trim(), minutes: Number(r.minutes) || 0, ...(r.skipped ? { skipped: true } : {}) }))
      .filter((r) => r.room);
    if (refreshes.reduce((t, r) => t + r.minutes, 0) > editDuration) {
      setSavingJob(false);
      setJobSaveError('The room refreshes add up to more than the visit is booked for. Make the visit longer to include them.');
      return;
    }

    const timeLocked = selectedJob.status !== 'scheduled';
    const previousAt = selectedJob.scheduled_at;
    const scheduledAtDate = timeLocked ? new Date(previousAt) : new Date(`${editDate}T${editHour}:${editMinute}`);

    for (const a of timeLocked ? [] : selectedJob.job_assignments || []) {
      const conflict = await findConflict(a.cleaner_id, scheduledAtDate, editDuration, selectedJob.id);
      if (conflict) {
        const proceed = await confirm(
          `${a.profiles?.full_name || 'This cleaner'} is already booked at ${conflict.properties?.address} around this time (${new Date(conflict.scheduled_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}). Save anyway?`,
          { title: 'Scheduling conflict', confirmLabel: 'Save anyway' }
        );
        if (!proceed) { setSavingJob(false); return; }
      }
      if (!(await confirmTimeOffConflict(a.cleaner_id, scheduledAtDate))) { setSavingJob(false); return; }
    }

    // Address lives on the property, not the job - editing it here updates
    // that property's record directly (same as editing it from the client
    // page), so it also corrects every other job at this same address,
    // not just this one instance.
    if (!isTraining(selectedJob) && editAddress.trim() && editAddress.trim() !== selectedJob.properties?.address) {
      const { error: addressError } = await supabase
        .from('properties')
        .update({
          address: editAddress.trim(),
          ...(editAddressCoords ? { lat: editAddressCoords.lat, lng: editAddressCoords.lng } : {}),
        })
        .eq('id', selectedJob.property_id);

      if (addressError) { setSavingJob(false); setJobSaveError('Something went wrong saving the address.'); return; }
      setProperties((prev) => prev.map((p) => (p.id === selectedJob.property_id ? { ...p, address: editAddress.trim(), ...(editAddressCoords || {}) } : p)));
    }

    const { data, error } = await supabase
      .from('jobs')
      .update({
        scheduled_at: scheduledAtDate.toISOString(),
        duration_minutes: editDuration,
        start_window_minutes: editStartWindow ? Number(editStartWindow) : null,
        notes: editNotes.trim() || null,
        ...(isTraining(selectedJob) ? {} : { room_refreshes: refreshes }),
      })
      .eq('id', selectedJob.id)
      .select(JOB_SELECT)
      .single();

    if (error) { setSavingJob(false); setJobSaveError('Something went wrong saving those changes.'); return; }

    // A night clean that can start late is the same every night, so a
    // change to the window carries on to the visits still to come in the
    // series unless the office says otherwise.
    const windowValue = editStartWindow ? Number(editStartWindow) : null;
    const windowChanged = (selectedJob.start_window_minutes || null) !== windowValue;
    let laterUpdated = [];
    if (windowChanged && selectedJob.series_id && editStartWindowSeries) {
      const { data: later, error: laterError } = await supabase
        .from('jobs')
        .update({ start_window_minutes: windowValue })
        .eq('series_id', selectedJob.series_id)
        .eq('status', 'scheduled')
        .gt('scheduled_at', data.scheduled_at)
        .select('id');
      if (laterError) toast.error('Saved this visit, but the later visits in the series could not be changed.');
      laterUpdated = (later || []).map((r) => r.id);
    }
    setSavingJob(false);

    const laterSet = new Set(laterUpdated);
    setJobs((prev) => prev.map((j) => (
      j.id === data.id ? { ...j, ...data } : laterSet.has(j.id) ? { ...j, start_window_minutes: windowValue } : j
    )));
    setSelectedJob(data);

    // Only when the time actually moved - editing just the notes or the
    // length shouldn't tell anyone their shift has been rescheduled.
    if (new Date(previousAt).getTime() !== scheduledAtDate.getTime()) {
      notifyShiftMoved(data, previousAt, scheduledAtDate.toISOString());
    }
  };

  const loadTasks = async (jobId) => {
    const { data } = await supabase
      .from('tasks')
      .select('id, description, completed')
      .eq('job_id', jobId)
      .order('completed_at', { ascending: true, nullsFirst: true });

    setJobTasks(data || []);
  };

  const loadCheckins = async (jobId) => {
    const { data } = await supabase
      .from('checkins')
      .select('id, job_id, cleaner_id, checked_in_at, checked_out_at, auto_checked_out, self_declared, closed_at_booked_end, lat, lng, profiles(full_name)')
      .eq('job_id', jobId)
      .order('checked_in_at', { ascending: true });

    setJobCheckins(data || []);

    // Only to tell an approved claim from an office-recorded one when
    // labelling a self-declared row. One job, so one small query.
    const { data: claimRows } = await supabase
      .from('missed_clockin_claims')
      .select('job_id, cleaner_id, status, raised_by_admin')
      .eq('job_id', jobId);
    setJobCheckinClaims(indexClaims(claimRows || []));
  };

  const loadPhotos = async (jobId) => {
    const { data } = await supabase
      .from('photos')
      .select('id, url, caption')
      .eq('job_id', jobId)
      .order('created_at', { ascending: false });

    // photos.url stores the job-photos storage path, not a public URL -
    // the bucket is private, so each photo needs a freshly signed URL.
    const withUrls = await Promise.all(
      (data || []).map(async (p) => {
        const { data: signed } = await supabase.storage.from('job-photos').createSignedUrl(p.url, 3600);
        return { ...p, signedUrl: signed?.signedUrl };
      })
    );

    setJobPhotos(withUrls);

    // What the check-out photo check said, if one ran (api/jobs/photo-check).
    // The most recent one is the one that mattered at the door.
    const { data: check } = await supabase
      .from('job_photo_checks')
      .select('id, result, missing_count, proceeded_anyway, created_at, photo_count')
      .eq('job_id', jobId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    setJobPhotoCheck(check || null);
  };

  const addTask = async (e) => {
    e.preventDefault();
    if (!newTaskText.trim() || !selectedJob) return;

    const { data } = await supabase
      .from('tasks')
      .insert({ job_id: selectedJob.id, description: newTaskText.trim() })
      .select('id, description, completed')
      .single();

    if (data) setJobTasks((prev) => [...prev, data]);
    setNewTaskText('');
  };

  const deleteTask = async (taskId) => {
    await supabase.from('tasks').delete().eq('id', taskId);
    setJobTasks((prev) => prev.filter((t) => t.id !== taskId));
  };

  // Always appends to whatever tasks the job already has - never clears
  // the existing list, so applying the wrong template by mistake never
  // loses work someone already did.
  const applyTemplateToJob = async () => {
    if (!applyTemplateSelection || !selectedJob) return;
    const template = templates.find((t) => t.id === applyTemplateSelection);
    if (!template || template.job_template_items.length === 0) return;

    const { data } = await supabase
      .from('tasks')
      .insert(template.job_template_items.map((item) => ({ job_id: selectedJob.id, description: item.description })))
      .select('id, description, completed');

    if (data) setJobTasks((prev) => [...prev, ...data]);
    setApplyTemplateSelection('');
  };

  const loadLookups = async () => {
    const session = await getSessionWithRetry();
    if (!session) { router.push('/'); return; }

    // Only current staff can be put on a job. Someone deactivated stays on
    // the jobs they already had (the assignment embed carries their name),
    // they just stop being offered for new ones.
    //
    // Not only cleaners: whoever does the stock take is booked on the rota
    // for it like any other visit - see lib/staffRoles.js. Anyone left out
    // here who still holds a job gets drawn as a former-staff row by
    // buildCleanerRows(), which is the wrong thing to say about someone who
    // simply isn't a cleaner.
    //
    // All five lists at once - they don't depend on each other, and asking
    // one after another made the rota wait five round trips before it could
    // draw a row.
    const [
      { data: cleanersData },
      { data: clientsData },
      { data: propertiesData },
      { data: templatesData },
      // The office's arrangement of the team. Its own query so that, if the
      // column isn't there yet, only the arranging is lost, not the rota.
      { data: settingsData },
    ] = await Promise.all([
      supabase.from('profiles').select('id, full_name').in('role', BOOKABLE_ROLES).eq('active', true).order('full_name'),
      supabase.from('clients').select('id, name').order('name'),
      supabase.from('properties').select('id, client_id, address, lat, lng'),
      supabase.from('job_templates').select('id, name, job_template_items(id, description, sort_order)').order('name'),
      supabase.from('company_settings').select('id, rota_staff_order').limit(1).maybeSingle(),
    ]);
    if (settingsData) {
      const shared = idList(settingsData.rota_staff_order);
      setSettingsId(settingsData.id);
      setCustomOrder(shared);
      if (shared.length > 0 && !rowOrderChosen.current) setRowOrder('custom');
    }

    setCleaners(withoutTestAccounts(cleanersData));
    setClients(clientsData || []);
    setProperties(propertiesData || []);
    setTemplates((templatesData || []).map((t) => ({
      ...t,
      job_template_items: (t.job_template_items || []).sort((a, b) => a.sort_order - b.sort_order),
    })));
  };

  const loadJobs = async () => {
    const rangeStart = weekStart.toISOString();
    const rangeEnd = addDays(weekStart, 7).toISOString();

    // Auto-marks overdue jobs missed/completed based on elapsed time
    // before reading, so the calendar's colours reflect reality even for
    // jobs nobody has touched since they were due.
    await supabase.rpc('reconcile_job_statuses');

    // The week's jobs and who is away, together - one wait, not two.
    const [{ data }, { data: away }] = await Promise.all([
      supabase
        .from('jobs')
        .select(JOB_SELECT)
        .gte('scheduled_at', rangeStart)
        .lt('scheduled_at', rangeEnd)
        .order('scheduled_at', { ascending: true }),
      supabase
        .from('time_off_requests')
        .select('id, cleaner_id, type, start_date, end_date')
        .eq('status', 'approved')
        .lte('start_date', localDateString(addDays(weekStart, 6)))
        .gte('end_date', localDateString(weekStart)),
    ]);

    setJobs(data || []);
    setTimeOff(away || []);
  };

  // Looks for another job already on this cleaner's schedule that overlaps
  // the given time window, so double-bookings get a warning instead of
  // silently happening. Scoped to the same calendar day for efficiency.
  const findConflict = async (cleanerId, start, durationMinutes, excludeJobId) => {
    if (!cleanerId) return null;

    const dayStart = new Date(start);
    dayStart.setHours(0, 0, 0, 0);
    const dayEnd = addDays(dayStart, 1);

    const { data } = await supabase
      .from('job_assignments')
      .select('jobs!inner(id, scheduled_at, duration_minutes, properties(address))')
      .eq('cleaner_id', cleanerId)
      .gte('jobs.scheduled_at', dayStart.toISOString())
      .lt('jobs.scheduled_at', dayEnd.toISOString());

    const candidateJobs = (data || []).map((row) => row.jobs).filter(Boolean);
    return candidateJobs.find(
      (j) => j.id !== excludeJobId && jobsOverlap(start, durationMinutes, new Date(j.scheduled_at), j.duration_minutes || 120)
    ) || null;
  };

  // Not a clash on the clock, but a gap the cleaner cannot cross in time:
  // 09:00-11:00 one side of town and 11:00 the other. Same day-window query
  // as findConflict, with the pins, then the pure check in lib/travelTime.
  // `property` is the job being placed; `excludeJobId` skips itself when an
  // existing job is being reassigned.
  const findTravelConflict = async (cleanerId, start, durationMinutes, property, excludeJobId) => {
    if (!cleanerId || !property || property.lat == null || property.lng == null) return null;

    const dayStart = new Date(start);
    dayStart.setHours(0, 0, 0, 0);
    const dayEnd = addDays(dayStart, 1);

    const { data } = await supabase
      .from('job_assignments')
      .select('jobs!inner(id, scheduled_at, duration_minutes, properties(address, lat, lng))')
      .eq('cleaner_id', cleanerId)
      .gte('jobs.scheduled_at', dayStart.toISOString())
      .lt('jobs.scheduled_at', dayEnd.toISOString());

    const name = cleaners.find((c) => c.id === cleanerId)?.full_name || 'This cleaner';
    const assignment = [{ cleaner_id: cleanerId, profiles: { full_name: name } }];
    const others = (data || [])
      .map((row) => row.jobs)
      .filter((j) => j && j.id !== excludeJobId)
      .map((j) => ({ ...j, job_assignments: assignment }));
    const candidate = {
      id: excludeJobId || 'new',
      scheduled_at: new Date(start).toISOString(),
      duration_minutes: durationMinutes,
      properties: property,
      job_assignments: assignment,
    };

    const tight = findTightTurnarounds([...others, candidate]);
    return tight.find((t) => t.from.id === candidate.id || t.to.id === candidate.id) || null;
  };

  // Separate from findConflict (double-booking against other jobs) - this
  // checks the job's date against the cleaner's own approved time off, so
  // scheduling someone during their holiday gets caught instead of only
  // being visible after the fact on their Rota.
  const findTimeOffConflict = async (cleanerId, date) => {
    if (!cleanerId) return null;
    const dateStr = localDateString(date);

    const { data } = await supabase
      .from('time_off_requests')
      .select('id, type, start_date, end_date')
      .eq('cleaner_id', cleanerId)
      .eq('status', 'approved')
      .lte('start_date', dateStr)
      .gte('end_date', dateStr);

    return (data && data[0]) || null;
  };

  const confirmTimeOffConflict = async (cleanerId, date) => {
    const conflict = await findTimeOffConflict(cleanerId, date);
    if (!conflict) return true;
    return confirm(
      `This cleaner has approved ${conflict.type === 'holiday' ? 'holiday' : 'unavailability'} covering ${new Date(conflict.start_date).toLocaleDateString()}–${new Date(conflict.end_date).toLocaleDateString()}. Schedule anyway?`,
      { title: 'Time off conflict', confirmLabel: 'Schedule anyway' }
    );
  };

  // `jobOverride` is the job as it stands right now, for a caller that has
  // just changed it (a drop that moved the day and then the cleaner) and
  // can't wait for the re-render to catch up. Returns true once the cleaner
  // is on the job, so a chain of changes knows whether to carry on.
  const addCleanerToJob = async (jobId, cleanerId, jobOverride) => {
    if (!cleanerId) return false;
    const job = jobOverride || jobs.find((j) => j.id === jobId) || selectedJob;
    if (!job) return false;

    const conflict = await findConflict(cleanerId, new Date(job.scheduled_at), job.duration_minutes || 120, jobId);
    if (conflict) {
      const proceed = await confirm(
        `This cleaner is already booked at ${conflict.properties?.address} around this time (${new Date(conflict.scheduled_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}). Assign anyway?`,
        { title: 'Scheduling conflict', confirmLabel: 'Assign anyway' }
      );
      if (!proceed) return false;
    }
    if (!(await confirmTimeOffConflict(cleanerId, new Date(job.scheduled_at)))) return false;

    const tight = await findTravelConflict(cleanerId, new Date(job.scheduled_at), job.duration_minutes || 120, job.properties, jobId);
    if (tight) {
      const proceed = await confirm(
        `${describeTurnaround(tight)} Assign anyway?`,
        { title: 'Not enough time to get there', confirmLabel: 'Assign anyway' }
      );
      if (!proceed) return false;
    }

    const { error } = await supabase.from('job_assignments').insert({ job_id: jobId, cleaner_id: cleanerId });
    if (error) { toast.error('Could not assign this cleaner.'); return false; }

    const newAssignment = { cleaner_id: cleanerId, profiles: { full_name: cleaners.find((c) => c.id === cleanerId)?.full_name } };
    const withNewAssignment = (j) => ({ ...j, job_assignments: [...(j.job_assignments || []), newAssignment] });
    setJobs((prev) => prev.map((j) => (j.id === jobId ? withNewAssignment(j) : j)));
    setSelectedJob((sj) => (sj && sj.id === jobId ? withNewAssignment(sj) : sj));

    notify({ type: 'shift_assigned', cleanerId, address: jobHeadline(job), scheduledAt: job.scheduled_at });
    return true;
  };

  // The save behind "remove", without the question. The modal's button asks
  // first; a drag onto another row has already said what it means.
  const dropCleanerFromJob = async (jobId, cleanerId) => {
    const { error } = await supabase.from('job_assignments').delete().eq('job_id', jobId).eq('cleaner_id', cleanerId);
    if (error) { toast.error('Could not remove this cleaner.'); return false; }

    const withoutAssignment = (j) => ({ ...j, job_assignments: (j.job_assignments || []).filter((a) => a.cleaner_id !== cleanerId) });
    setJobs((prev) => prev.map((j) => (j.id === jobId ? withoutAssignment(j) : j)));
    setSelectedJob((sj) => (sj && sj.id === jobId ? withoutAssignment(sj) : sj));
    return true;
  };

  // Sets one person's hours on one job, as Requests does (0094): null puts
  // them back on the even share. If payroll has already closed for the job,
  // the trigger on job_assignments carries the difference to the next run.
  const saveAssignmentHours = async (jobId, cleanerId, minutes) => {
    const { data: { session } } = await supabase.auth.getSession();
    setSavingHours(true);
    const { error } = await supabase
      .from('job_assignments')
      .update({
        paid_minutes: minutes,
        paid_minutes_reason: minutes == null ? null : 'Hours set on the rota',
        paid_minutes_set_by: minutes == null ? null : session?.user?.id ?? null,
        paid_minutes_set_at: minutes == null ? null : new Date().toISOString(),
      })
      .eq('job_id', jobId)
      .eq('cleaner_id', cleanerId);
    setSavingHours(false);
    if (error) { toast.error('Could not save those hours.'); return; }

    const withHours = (j) => ({
      ...j,
      job_assignments: (j.job_assignments || []).map((a) => (a.cleaner_id === cleanerId ? { ...a, paid_minutes: minutes } : a)),
    });
    setJobs((prev) => prev.map((j) => (j.id === jobId ? withHours(j) : j)));
    setSelectedJob((sj) => (sj && sj.id === jobId ? withHours(sj) : sj));
    setHoursEditFor(null);
    toast.success(minutes == null ? 'Back to an even split.' : `Set to ${formatHours(minutes)}h.`);
  };

  const submitAssignmentHours = (jobId, cleanerId) => {
    const hours = Number(hoursEditValue);
    if (hoursEditValue.trim() === '' || !Number.isFinite(hours) || hours < 0) {
      toast.error('Enter the hours, 0 or more.');
      return;
    }
    saveAssignmentHours(jobId, cleanerId, Math.round(hours * 60));
  };

  // Remove asks once whether it means this visit or every later one too -
  // changing who does a regular job used to mean opening each visit.
  const removeCleanerFromJob = async (jobId, cleanerId) => {
    const job = (selectedJob && selectedJob.id === jobId ? selectedJob : null) || jobs.find((j) => j.id === jobId);
    const name = cleaners.find((c) => c.id === cleanerId)?.full_name || 'this cleaner';

    if (!job) return;

    // Later visits in this job's own series, if it has one.
    let theirs = [];
    if (job.series_id) {
      const upcoming = await upcomingInSeries(job);
      if (!upcoming) return;
      theirs = upcoming.filter((j) => (j.job_assignments || []).some((a) => a.cleaner_id === cleanerId));
    }
    const later = theirs.filter((j) => j.id !== jobId);

    // Every later visit at the site they are on, linked or not. A site's
    // regular work is often several series (one per weekday) or visits
    // booked one by one, and the office thinks of all of it as "the job".
    let atSite = [];
    if (job.property_id) {
      const { data, error } = await supabase
        .from('jobs')
        .select('id, scheduled_at, job_assignments!inner(cleaner_id)')
        .eq('property_id', job.property_id)
        .eq('status', 'scheduled')
        .eq('job_assignments.cleaner_id', cleanerId)
        .gte('scheduled_at', job.scheduled_at)
        .order('scheduled_at', { ascending: true });
      if (error) { toast.error('Could not check their later visits.'); return; }
      atSite = data || [];
    }
    const siteLater = atSite.filter((j) => j.id !== jobId);

    if (later.length === 0 && siteLater.length === 0) {
      if (!(await confirm(`${name} is not on any later visits here, so this only changes this one.`, { title: `Remove ${name}?`, danger: true, confirmLabel: 'Remove' }))) return;
      await dropCleanerFromJob(jobId, cleanerId);
      return;
    }

    const plural = (n) => `${n} later visit${n === 1 ? '' : 's'}`;
    const choices = [{ label: 'Just this visit', value: 'one' }];
    const lines = [];
    // The site option covers the series too, so the series one is only
    // worth showing when it is a smaller, different choice.
    const showSeries = later.length > 0 && later.length < siteLater.length;
    if (showSeries) {
      choices.push({ label: `This visit and ${later.length} later in this series`, value: 'series', danger: true });
      lines.push(`${name} is on ${plural(later.length)} in this repeating job, up to ${whenLabel(later[later.length - 1])}, and ${plural(siteLater.length)} at this site altogether, up to ${whenLabel(siteLater[siteLater.length - 1])}.`);
    } else {
      lines.push(`${name} is also on ${plural(siteLater.length)} at this site, up to ${whenLabel(siteLater[siteLater.length - 1])}.`);
    }
    choices.push({ label: `This visit and all ${siteLater.length} later at this site`, value: 'site', danger: true });
    lines.push('Earlier and finished visits are never changed, and nobody else is taken off.');

    const choice = await confirm(lines.join('\n\n'), { title: `Remove ${name}?`, choices });
    if (!choice) return;
    if (choice === 'series') { await removeCleanerFromSeries(job, cleanerId, theirs); return; }
    if (choice === 'site') { await removeCleanerFromSeries(job, cleanerId, atSite); return; }
    await dropCleanerFromJob(jobId, cleanerId);
    toast.success(`${name} removed from this visit.`);
  };

  // Add from the job panel: on a recurring job, the same one question.
  // (Dragging onto the calendar still changes just the one visit.)
  const addCleanerFromPanel = async (job, cleanerId) => {
    if (!job || !cleanerId) return;
    const name = cleaners.find((c) => c.id === cleanerId)?.full_name || 'this cleaner';
    if (job.series_id) {
      const upcoming = await upcomingInSeries(job);
      if (!upcoming) return;
      const missing = upcoming.filter((j) => !(j.job_assignments || []).some((a) => a.cleaner_id === cleanerId));
      const later = missing.filter((j) => j.id !== job.id);
      if (later.length > 0) {
        const choice = await confirm(
          `This is a recurring job with ${later.length} later visit${later.length === 1 ? '' : 's'} ${name} is not on yet, up to ${whenLabel(later[later.length - 1])}.\n\nEarlier and finished visits are never changed.`,
          {
            title: `Add ${name}?`,
            choices: [
              { label: 'Just this visit', value: 'one' },
              { label: `This visit and all ${later.length} later ones`, value: 'series' },
            ],
          }
        );
        if (!choice) return;
        if (choice === 'series') { await addCleanerToSeries(job, cleanerId, missing); return; }
      }
    }
    await addCleanerToJob(job.id, cleanerId);
  };

  // Every visit in the series from this one on that has not started yet;
  // visits already started or finished keep their staff (0128).
  const upcomingInSeries = async (job) => {
    const { data, error } = await supabase
      .from('jobs')
      .select('id, scheduled_at, duration_minutes, job_assignments(cleaner_id)')
      .eq('series_id', job.series_id)
      .eq('status', 'scheduled')
      .gte('scheduled_at', job.scheduled_at)
      .order('scheduled_at', { ascending: true });
    if (error) { toast.error('Could not load the series.'); return null; }
    return data || [];
  };

  // `theirs`: the upcoming visits this person is on, already shown to the
  // office in the question that led here.
  const removeCleanerFromSeries = async (job, cleanerId, theirs) => {
    const name = cleaners.find((c) => c.id === cleanerId)?.full_name || 'This cleaner';
    const { error } = await supabase
      .from('job_assignments')
      .delete()
      .eq('cleaner_id', cleanerId)
      .in('job_id', theirs.map((j) => j.id));
    if (error) { toast.error('Could not remove them from the series.'); return; }

    const withoutAssignment = (j) => ({ ...j, job_assignments: (j.job_assignments || []).filter((a) => a.cleaner_id !== cleanerId) });
    setSelectedJob((sj) => (sj && sj.id === job.id ? withoutAssignment(sj) : sj));
    await loadJobs();
    toast.success(`${name} removed from ${theirs.length} visit${theirs.length === 1 ? '' : 's'}.`);
  };

  // `missing`: the upcoming visits this person is not on yet.
  const addCleanerToSeries = async (job, cleanerId, missing) => {
    const name = cleaners.find((c) => c.id === cleanerId)?.full_name || 'This cleaner';
    const property = properties.find((p) => p.id === job.property_id) || job.properties;

    // One combined warning, as creating or editing a series gives.
    let clashes = 0;
    let timeOff = 0;
    let travel = 0;
    for (const j of missing) {
      const at = new Date(j.scheduled_at);
      const mins = j.duration_minutes || 120;
      if (await findConflict(cleanerId, at, mins, j.id)) clashes++;
      if (await findTimeOffConflict(cleanerId, at)) timeOff++;
      if (await findTravelConflict(cleanerId, at, mins, property, j.id)) travel++;
    }
    const warnings = [];
    if (clashes > 0) warnings.push(`${clashes} double-booking${clashes === 1 ? '' : 's'}`);
    if (timeOff > 0) warnings.push(`${timeOff} clash${timeOff === 1 ? '' : 'es'} with approved time off`);
    if (travel > 0) warnings.push(`${travel} turnaround${travel === 1 ? '' : 's'} with no time to travel`);

    // Only asks again when there is something to warn about.
    if (warnings.length > 0) {
      const proceed = await confirm(
        `Across those ${missing.length} visits there ${clashes + timeOff + travel === 1 ? 'is' : 'are'} ${warnings.join(' and ')} for ${name}. Add them anyway?`,
        { title: 'Check before adding', confirmLabel: 'Add anyway' }
      );
      if (!proceed) return;
    }

    const { error } = await supabase
      .from('job_assignments')
      .insert(missing.map((j) => ({ job_id: j.id, cleaner_id: cleanerId })));
    if (error) { toast.error('Could not add them to the series.'); return; }

    const newAssignment = { cleaner_id: cleanerId, profiles: { full_name: name } };
    setSelectedJob((sj) => (sj && sj.id === job.id && missing.some((m) => m.id === sj.id)
      ? { ...sj, job_assignments: [...(sj.job_assignments || []), newAssignment] }
      : sj));
    await loadJobs();
    notify({ type: 'shift_assigned', cleanerId, address: jobHeadline(job), scheduledAt: missing[0].scheduled_at, count: missing.length });
    toast.success(`${name} added to ${missing.length} visit${missing.length === 1 ? '' : 's'}.`);
  };

  // Deleting asks twice. The first box says what is about to go; the
  // second is a plain "are you sure", because a whole site's visits once
  // went in a single click and nobody could say who pressed it.
  const whenLabel = (job) => new Date(job.scheduled_at).toLocaleString(undefined, {
    weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
  });

  const deleteJob = async (job) => {
    const staff = (job.job_assignments || []).map((a) => a.profiles?.full_name).filter(Boolean);
    const first = await confirm(
      `Delete the visit at ${job.properties?.address} on ${whenLabel(job)}?`
        + (staff.length > 0 ? ` ${staff.join(' and ')} ${staff.length === 1 ? 'is' : 'are'} booked on it.` : ''),
      { title: 'Delete job', danger: true, confirmLabel: 'Delete' }
    );
    if (!first) return;
    const sure = await confirm(
      'Are you sure? This visit, its tasks and any check-ins on it will be deleted for good. This cannot be undone.',
      { title: 'Delete this visit?', danger: true, confirmLabel: 'Yes, delete it' }
    );
    if (!sure) return;

    const { error } = await supabase.from('jobs').delete().eq('id', job.id);
    if (error) { toast.error('Could not delete the job.'); return; }
    setJobs((prev) => prev.filter((j) => j.id !== job.id));
    setSelectedJob(null);
    toast.success('Job deleted.');
  };

  const openSeriesEditor = async () => {
    if (!selectedJob?.series_id) return;
    const [{ data: series }, { data: future }] = await Promise.all([
      supabase
        .from('job_series')
        .select('id, property_id, recurrence_type, interval_count, weekdays, duration_minutes')
        .eq('id', selectedJob.series_id)
        .single(),
      supabase
        .from('jobs')
        .select('id, scheduled_at, status, duration_minutes')
        .eq('series_id', selectedJob.series_id)
        .gte('scheduled_at', selectedJob.scheduled_at)
        .order('scheduled_at', { ascending: true }),
    ]);
    if (!series) { toast.error('Could not load the series.'); return; }
    setSeriesEdit({ series, futureJobs: future || [] });
  };

  // Applies an edit to the series from the open job onward. The plan came
  // from lib/seriesEdit: existing jobs are moved in place so their
  // cleaners, tasks and check-ins stay put; only days that left the
  // pattern are deleted, and only days that joined it are booked - with
  // this job's cleaners and tasks copied on. Jobs that already happened,
  // or that were moved off the pattern by hand, are not touched.
  const applySeriesEdit = async (plan, form) => {
    const job = selectedJob;
    if (!job || !seriesEdit) return;
    const cleanerIds = (job.job_assignments || []).map((a) => a.cleaner_id);
    const property = properties.find((p) => p.id === job.property_id) || job.properties;

    // One combined warning across every new or moved date x cleaner, as
    // creating a series does.
    const checks = [
      ...plan.add.map((d) => ({ date: d, excludeJobId: null })),
      ...plan.move.map((m) => ({ date: m.to, excludeJobId: m.job.id })),
    ];
    let conflictCount = 0;
    let timeOffConflictCount = 0;
    let travelConflictCount = 0;
    let firstTravelConflict = null;
    for (const cid of cleanerIds) {
      for (const { date, excludeJobId } of checks) {
        if (await findConflict(cid, date, form.duration, excludeJobId)) conflictCount++;
        if (await findTimeOffConflict(cid, date)) timeOffConflictCount++;
        const tight = await findTravelConflict(cid, date, form.duration, property, excludeJobId);
        if (tight) { travelConflictCount++; firstTravelConflict = firstTravelConflict || tight; }
      }
    }
    const warnings = [];
    if (conflictCount > 0) warnings.push(`${conflictCount} double-booking${conflictCount === 1 ? '' : 's'}`);
    if (timeOffConflictCount > 0) warnings.push(`${timeOffConflictCount} clash${timeOffConflictCount === 1 ? '' : 'es'} with approved time off`);
    if (travelConflictCount > 0) {
      warnings.push(`${travelConflictCount} turnaround${travelConflictCount === 1 ? '' : 's'} with no time to travel`
        + (firstTravelConflict ? ` (e.g. ${describeTurnaround(firstTravelConflict)})` : ''));
    }

    const fmt = (d) => new Date(d).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
    const lines = [describeSeriesPlan(plan)];
    if (plan.remove.length > 0) lines.push(`Deleted for good: ${plan.remove.map((j) => fmt(j.scheduled_at)).join(', ')}.`);
    if (warnings.length > 0) lines.push(`Includes ${warnings.join(' and ')}.`);
    const proceed = await confirm(lines.join(' '), {
      title: 'Change this series',
      confirmLabel: 'Apply',
      danger: plan.remove.length > 0,
    });
    if (!proceed) return;

    const { error: seriesError } = await supabase
      .from('job_series')
      .update({
        recurrence_type: form.recurrenceType,
        interval_count: form.interval,
        weekdays: form.weekdays,
        duration_minutes: form.duration,
      })
      .eq('id', seriesEdit.series.id);
    if (seriesError) { toast.error('Could not save the series.'); return; }

    if (plan.remove.length > 0) {
      const { error } = await supabase.from('jobs').delete().in('id', plan.remove.map((j) => j.id));
      if (error) { toast.error('Could not remove the visits that left the pattern.'); return; }
    }

    // Each move is its own update so the row keeps its id. The database
    // tells every cleaner on a moved visit through the bell (0086); an
    // email per visit on top would be dozens at once, so none is sent.
    const moved = await Promise.all(plan.move.map((m) =>
      supabase.from('jobs').update({ scheduled_at: m.to.toISOString(), duration_minutes: form.duration }).eq('id', m.job.id)
    ));
    if (moved.some((r) => r.error)) toast.error('Some visits could not be moved - check the rota.');

    if (plan.add.length > 0) {
      const { data: inserted } = await supabase
        .from('jobs')
        .insert(plan.add.map((d) => ({
          // Carried from the job the editor was opened on. Without this a
          // training series would grow ordinary cleans with no address.
          ...(isTraining(job)
            ? trainingJobFields({
              title: job.training_title,
              location: job.training_location,
              trainer: job.training_trainer,
              certificationName: job.training_certification_name,
              certificationExpiry: job.training_certification_expiry,
            })
            : { property_id: job.property_id }),
          scheduled_at: d.toISOString(),
          duration_minutes: form.duration,
          start_window_minutes: job.start_window_minutes ?? null,
          series_id: job.series_id,
        })))
        .select('id, scheduled_at');

      if (inserted && inserted.length > 0) {
        if (cleanerIds.length > 0) {
          await supabase
            .from('job_assignments')
            .insert(inserted.flatMap((j) => cleanerIds.map((cid) => ({ job_id: j.id, cleaner_id: cid }))));
          cleanerIds.forEach((cid) => {
            notify({ type: 'shift_assigned', cleanerId: cid, address: jobHeadline(job), scheduledAt: inserted[0].scheduled_at, count: inserted.length });
          });
        }
        if (jobTasks.length > 0) {
          await supabase
            .from('tasks')
            .insert(inserted.flatMap((j) => jobTasks.map((t) => ({ job_id: j.id, description: t.description }))));
        }
      } else {
        toast.error('Could not book the new visits - check the rota.');
      }
    }

    await loadJobs();
    toast.success(`Series updated: ${describeSeriesPlan(plan).toLowerCase()}`);
    // The open job may have moved or gone; close rather than show stale fields.
    setSeriesEdit(null);
    setSelectedJob(null);
  };

  // Deletes this occurrence and every future one sharing the same
  // series_id - past occurrences (already happened) are left alone, and so
  // is any completed or missed one, which the database refuses to delete.
  const deleteFutureInSeries = async (job) => {
    if (!job.series_id) return;

    // Count what is about to go before asking, so the box says "14 visits,
    // Mon 21 Sep to Fri 6 Nov" rather than "this and every future job".
    const { data: future } = await supabase
      .from('jobs')
      .select('id, scheduled_at, status')
      .eq('series_id', job.series_id)
      .gte('scheduled_at', job.scheduled_at)
      .order('scheduled_at', { ascending: true });
    const doomed = (future || []).filter((j) => !isFinished(j));
    const kept = (future || []).length - doomed.length;
    if (doomed.length === 0) { toast.error('Nothing to delete - these visits are completed or missed.'); return; }
    const started = doomed.filter((j) => j.status !== 'scheduled').length;

    const first = await confirm(
      `Delete ${doomed.length} visit${doomed.length === 1 ? '' : 's'} at ${job.properties?.address}`
        + (doomed.length > 1 ? `, ${whenLabel(doomed[0])} to ${whenLabel(doomed[doomed.length - 1])}` : ` on ${whenLabel(doomed[0])}`)
        + '? Visits before this one are kept.'
        + (kept > 0 ? ` ${kept} completed or missed ${kept === 1 ? 'visit is' : 'visits are'} kept too.` : '')
        + (started > 0 ? ` ${started} of these ${started === 1 ? 'has' : 'have'} already started.` : ''),
      { title: 'Delete series', danger: true, confirmLabel: 'Delete' }
    );
    if (!first) return;
    const sure = await confirm(
      `Are you sure? ${doomed.length} visit${doomed.length === 1 ? '' : 's'} and everything on them - cleaners, tasks, check-ins - will be deleted for good. This cannot be undone.`,
      { title: `Delete ${doomed.length} visit${doomed.length === 1 ? '' : 's'}?`, danger: true, confirmLabel: `Yes, delete ${doomed.length}` }
    );
    if (!sure) return;

    const { data: deleted, error } = await supabase
      .from('jobs')
      .delete()
      .in('id', doomed.map((j) => j.id))
      .select('id');

    if (error) { toast.error('Could not delete the series.'); return; }

    const deletedIds = new Set((deleted || []).map((d) => d.id));
    setJobs((prev) => prev.filter((j) => !deletedIds.has(j.id)));
    setSelectedJob(null);
    toast.success(`${deletedIds.size} job${deletedIds.size === 1 ? '' : 's'} deleted.`);
  };

  const resetForm = () => {
    setFormKind('clean');
    setTrainingTitle('');
    setTrainingLocation('');
    setTrainingTrainer('');
    setTrainingCertName('');
    setTrainingCertExpiry('');
    setClientId('');
    setPropertyAddress('');
    setPropertyCoords(null);
    setJobDate('');
    setJobHour('');
    setJobMinute('00');
    setDuration(120);
    setUseCustomDuration(false);
    setFormCleanerIds([]);
    setFormSplitByHand(false);
    setFormHours({});
    setFormTemplateId('');
    setRepeatJob(false);
    setRecurrenceType('weekly');
    setRecurrenceInterval(1);
    setRecurrenceEndMode('count');
    setRecurrenceCount(8);
    setRecurrenceEndDate('');
    setRecurrenceWeekdays(null);
    setShowForm(false);
  };

  // The even share, in hours to two places, as the starting figure for
  // anyone whose hours have not been typed.
  const evenShareHours = formCleanerIds.length > 0 ? Math.round((duration / formCleanerIds.length / 60) * 100) / 100 : 0;
  const formHourValue = (cid) => formHours[cid] ?? String(evenShareHours);
  const formHoursTotal = formCleanerIds.reduce((sum, cid) => sum + (Number(formHourValue(cid)) || 0), 0);

  const createJob = async (e) => {
    e.preventDefault();
    if (creatingJob) return;
    setCreatingJob(true);
    try {
      await bookNewJob();
    } finally {
      setCreatingJob(false);
    }
  };

  // Says what happened either way. The form used to close silently on
  // success and on failure alike, and shifts booked for another week
  // never appeared on the one being looked at - so a booking that worked
  // looked exactly like one that hadn't.
  const bookNewJob = async () => {
    const training = formKind === 'training';
    if (training) {
      if (!trainingTitle.trim() || !jobDate || !jobHour) return;
    } else if (!clientId || !propertyAddress.trim() || !jobDate || !jobHour) return;
    if (repeatJob && recurrenceEndMode === 'date' && !recurrenceEndDate) return;
    if (repeatJob && recurrenceType === 'weekly' && weeklyDays.length === 0) return;

    // Each person's minutes when the office has split the hours by hand;
    // null means the even split, which needs nothing stored.
    let handMinutes = null;
    if (formSplitByHand && formCleanerIds.length >= 2) {
      handMinutes = {};
      for (const cid of formCleanerIds) {
        const hours = Number(formHourValue(cid));
        if (!Number.isFinite(hours) || hours < 0) {
          toast.error(`Enter the hours for ${cleaners.find((c) => c.id === cid)?.full_name || 'each cleaner'}, 0 or more.`);
          return;
        }
        handMinutes[cid] = Math.round(hours * 60);
      }
    }

    const jobTime = `${jobHour}:${jobMinute}`;
    const firstDate = new Date(`${jobDate}T${jobTime}`);

    const occurrenceDates = repeatJob
      ? generateOccurrenceDates(
          firstDate,
          recurrenceType,
          recurrenceInterval,
          recurrenceEndMode,
          recurrenceEndMode === 'date' ? new Date(`${recurrenceEndDate}T23:59`) : null,
          recurrenceCount,
          weeklyDays
        )
      : [firstDate];

    // One combined confirmation across every occurrence x assigned
    // cleaner, rather than a popup per occurrence.
    // The property this job is going on, for the travel check: an existing
    // one carries its pin; a new address carries whatever the lookup found.
    const existingProperty = training
      ? null
      : properties.find((p) => p.client_id === clientId && p.address === propertyAddress.trim());
    const targetProperty = training
      ? null
      : existingProperty || { address: propertyAddress.trim(), lat: propertyCoords?.lat ?? null, lng: propertyCoords?.lng ?? null };

    let conflictCount = 0;
    let timeOffConflictCount = 0;
    let travelConflictCount = 0;
    let firstTravelConflict = null;
    for (const cid of formCleanerIds) {
      for (const d of occurrenceDates) {
        if (await findConflict(cid, d, duration, null)) conflictCount++;
        if (await findTimeOffConflict(cid, d)) timeOffConflictCount++;
        // Nothing to measure a turnaround against without a pin, and a
        // training has no property by design.
        const tight = targetProperty ? await findTravelConflict(cid, d, duration, targetProperty, null) : null;
        if (tight) { travelConflictCount++; firstTravelConflict = firstTravelConflict || tight; }
      }
    }
    if (conflictCount > 0 || timeOffConflictCount > 0 || travelConflictCount > 0) {
      const parts = [];
      if (conflictCount > 0) parts.push(`${conflictCount} double-booking${conflictCount === 1 ? '' : 's'}`);
      if (timeOffConflictCount > 0) parts.push(`${timeOffConflictCount} clash${timeOffConflictCount === 1 ? '' : 'es'} with approved time off`);
      if (travelConflictCount > 0) {
        parts.push(`${travelConflictCount} turnaround${travelConflictCount === 1 ? '' : 's'} with no time to travel`
          + (firstTravelConflict ? ` (e.g. ${describeTurnaround(firstTravelConflict)})` : ''));
      }
      const proceed = await confirm(
        `This will create ${occurrenceDates.length} ${training ? 'training session' : 'job'}${occurrenceDates.length === 1 ? '' : 's'}, including ${parts.join(' and ')}. Create anyway?`,
        { title: 'Scheduling conflicts', confirmLabel: 'Create anyway' }
      );
      if (!proceed) return;
    }

    // Reuse the property if this exact address already exists for the
    // client; otherwise create one on the fly from what was typed/picked.
    let property = training
      ? null
      : properties.find((p) => p.client_id === clientId && p.address === propertyAddress.trim());
    if (!training && !property) {
      const { data: newProperty } = await supabase
        .from('properties')
        .insert({
          client_id: clientId,
          address: propertyAddress.trim(),
          lat: propertyCoords?.lat ?? null,
          lng: propertyCoords?.lng ?? null,
        })
        .select('id, client_id, address, lat, lng')
        .single();

      if (!newProperty) {
        toast.error('Could not save the new address, so nothing was booked. Try again.');
        return;
      }
      property = newProperty;
      setProperties((prev) => [...prev, newProperty]);
    }

    let seriesId = null;
    if (repeatJob && occurrenceDates.length > 1) {
      const { data: { session } } = await supabase.auth.getSession();
      const { data: seriesRow } = await supabase
        .from('job_series')
        .insert({
          property_id: property?.id ?? null,
          duration_minutes: duration,
          recurrence_type: recurrenceType,
          interval_count: recurrenceInterval,
          weekdays: recurrenceType === 'weekly' ? [...weeklyDays].sort((a, b) => a - b) : null,
          created_by: session.user.id,
        })
        .select('id')
        .single();
      // Without the series the shifts would go on as unlinked one-offs that
      // "Edit series" and "Delete future" can't reach, so stop here.
      if (!seriesRow) {
        toast.error('Could not set up the repeat, so nothing was booked. Try again.');
        return;
      }
      seriesId = seriesRow.id;
    }

    const { data: insertedJobs } = await supabase
      .from('jobs')
      .insert(occurrenceDates.map((d) => ({
        ...(training
          ? trainingJobFields({
            title: trainingTitle,
            location: trainingLocation,
            trainer: trainingTrainer,
            certificationName: trainingCertName,
            certificationExpiry: trainingCertExpiry,
          })
          : { property_id: property.id }),
        scheduled_at: d.toISOString(),
        duration_minutes: duration,
        series_id: seriesId,
      })))
      .select(`id, scheduled_at, status, duration_minutes, series_id, ${TRAINING_JOB_COLUMNS}, properties(address, clients(name))`);

    // Nothing booked: say so and leave the form filled in to try again.
    if (!insertedJobs || insertedJobs.length === 0) {
      if (seriesId) await supabase.from('job_series').delete().eq('id', seriesId);
      toast.error(`Could not book the ${training ? 'training' : 'shift'}${occurrenceDates.length === 1 ? '' : 's'}. Nothing was saved - try again.`);
      return;
    }

    const assignmentsByJob = {};
    let assignmentsFailed = false;
    if (formCleanerIds.length > 0) {
      const { data: { session: bookedBy } } = await supabase.auth.getSession();
      const handFields = (cid) => (handMinutes
        ? {
          paid_minutes: handMinutes[cid],
          paid_minutes_reason: 'Hours set when the job was booked',
          paid_minutes_set_by: bookedBy?.user?.id ?? null,
          paid_minutes_set_at: new Date().toISOString(),
        }
        : {});
      const { data: allAssignments, error: assignError } = await supabase
        .from('job_assignments')
        .insert(insertedJobs.flatMap((j) => formCleanerIds.map((cid) => ({ job_id: j.id, cleaner_id: cid, ...handFields(cid) }))))
        .select('job_id, cleaner_id, paid_minutes, profiles(full_name)');
      assignmentsFailed = !!assignError;

      (allAssignments || []).forEach((a) => {
        if (!assignmentsByJob[a.job_id]) assignmentsByJob[a.job_id] = [];
        assignmentsByJob[a.job_id].push(a);
      });
    }

    // Shifts booked for another week would never show on this one, so go
    // to the week of the first of them; changing week reloads the rota.
    const sorted = insertedJobs
      .map((j) => ({ ...j, job_assignments: assignmentsByJob[j.id] || [] }))
      .sort((a, b) => new Date(a.scheduled_at) - new Date(b.scheduled_at));
    const firstBooked = new Date(sorted[0].scheduled_at);
    const inWeek = sorted.filter((j) => {
      const jd = new Date(j.scheduled_at);
      return jd >= weekStart && jd < addDays(weekStart, 7);
    });
    if (inWeek.length > 0) {
      setJobs((prev) => [...prev, ...inWeek].sort((a, b) => new Date(a.scheduled_at) - new Date(b.scheduled_at)));
    } else {
      setWeekStart(getMonday(firstBooked));
      setDayIndex(dayIndexOf(firstBooked));
    }

    // One notification per cleaner for the series, not one per
    // occurrence - avoids spamming e.g. 8 "new shift" alerts at once.
    if (!assignmentsFailed) {
      const firstJob = insertedJobs[0];
      formCleanerIds.forEach((cid) => {
        notify({ type: 'shift_assigned', cleanerId: cid, address: jobHeadline(firstJob), scheduledAt: firstJob.scheduled_at, count: insertedJobs.length });
      });
    }

    const template = templates.find((t) => t.id === formTemplateId);
    if (template && template.job_template_items.length > 0) {
      await supabase.from('tasks').insert(
        insertedJobs.flatMap((j) => template.job_template_items.map((item) => ({ job_id: j.id, description: item.description })))
      );
    }

    const noun = training ? 'training session' : 'shift';
    const count = sorted.length;
    const dayLabel = (d) => d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
    const when = count === 1
      ? `${dayLabel(firstBooked)} at ${firstBooked.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
      : `${dayLabel(firstBooked)} to ${dayLabel(new Date(sorted[count - 1].scheduled_at))}`;
    const names = formCleanerIds.map((cid) => cleaners.find((c) => c.id === cid)?.full_name).filter(Boolean);
    const who = names.length === 0 ? ', with no one on yet' : ` for ${names.join(' and ')}`;
    const moved = inWeek.length === 0 ? ' - showing that week now' : '';

    if (assignmentsFailed) {
      toast.error(`${count} ${noun}${count === 1 ? '' : 's'} booked (${when}), but the cleaners could not be put on them. Add them from the rota.`);
    } else {
      toast.success(`${count} ${noun}${count === 1 ? '' : 's'} booked, ${when}${who}${moved}.`);
    }
    resetForm();
  };

  const jobPosition = (job) => {
    const d = new Date(job.scheduled_at);
    const hourFloat = d.getHours() + d.getMinutes() / 60;
    const top = Math.max(0, (hourFloat - START_HOUR) * HOUR_HEIGHT);
    const height = ((job.duration_minutes || 120) / 60) * HOUR_HEIGHT;
    return { top, height };
  };

  const minutesToTop = (minutes) => (minutes / 60 - START_HOUR) * HOUR_HEIGHT;

  const formatMinutesOfDay = (minutes) =>
    new Date(2000, 0, 1, Math.floor(minutes / 60), minutes % 60)
      .toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

  // Where a job would land if it were let go right now: the column under
  // the pointer picks the day, and the block's own grab point - not the
  // pointer - picks the time, so it drops where it looks like it will.
  const dragPositionFor = (clientX, clientY, grabOffsetY, duration) => {
    const cols = dayColRefs.current;
    if (!cols.some(Boolean)) return null;

    let dayIndex = cols.findIndex((el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return clientX >= r.left && clientX < r.right;
    });
    if (dayIndex === -1) {
      const first = cols.find(Boolean).getBoundingClientRect();
      dayIndex = clientX < first.left ? 0 : cols.length - 1;
    }

    const rect = cols[dayIndex].getBoundingClientRect();
    const rawMinutes = ((clientY - rect.top - grabOffsetY) / HOUR_HEIGHT + START_HOUR) * 60;
    const snapped = Math.round(rawMinutes / DRAG_SNAP_MINUTES) * DRAG_SNAP_MINUTES;
    // Keep at least the first hour of the job on the grid, so a job dragged
    // off the bottom doesn't vanish past midnight.
    const latestStart = (END_HOUR - START_HOUR) * 60 - Math.min(duration, 60);
    return { dayIndex, minutes: Math.min(Math.max(snapped, 0), latestStart) };
  };

  const updateDragPreview = () => {
    const session = pointerSessionRef.current;
    if (!session) return;
    const next = dragPositionFor(session.lastX, session.lastY, session.grabOffsetY, session.duration);
    if (!next) return;
    setDrag((prev) =>
      prev && prev.dayIndex === next.dayIndex && prev.minutes === next.minutes
        ? prev
        : { jobId: session.jobId, ...next }
    );
  };

  // Holding a job near the top or bottom edge keeps the calendar scrolling,
  // so a 7am job can be moved to 9pm without ever letting go of it.
  const runEdgeScroll = () => {
    const el = calendarScrollRef.current;
    if (el && edgeScrollRef.current !== 0) {
      el.scrollTop += edgeScrollRef.current;
      updateDragPreview();
    }
    edgeScrollFrameRef.current = requestAnimationFrame(runEdgeScroll);
  };

  const stopEdgeScroll = () => {
    edgeScrollRef.current = 0;
    if (edgeScrollFrameRef.current) {
      cancelAnimationFrame(edgeScrollFrameRef.current);
      edgeScrollFrameRef.current = null;
    }
  };

  const clearHoldTimer = () => {
    const session = pointerSessionRef.current;
    if (session && session.holdTimer) {
      clearTimeout(session.holdTimer);
      session.holdTimer = null;
    }
  };

  const activateDrag = () => {
    const session = pointerSessionRef.current;
    if (!session || session.active) return;
    session.active = true;
    session.holdTimer = null;
    setPendingJobId(null);
    updateDragPreview();
    edgeScrollFrameRef.current = requestAnimationFrame(runEdgeScroll);
  };

  const detachPointerListeners = () => {
    const listeners = windowListenersRef.current;
    if (!listeners) return;
    window.removeEventListener('pointermove', listeners.move);
    window.removeEventListener('pointerup', listeners.up);
    window.removeEventListener('pointercancel', listeners.up);
    windowListenersRef.current = null;
  };

  // The listeners go on the window rather than the block, because a drag
  // routinely ends over a different day column than it started in. They
  // dispatch through a ref so a mid-drag re-render can't strand them on an
  // old closure - or leave them attached once the drag is over.
  const attachPointerListeners = () => {
    detachPointerListeners();
    const move = (e) => pointerHandlersRef.current.move(e);
    const up = (e) => pointerHandlersRef.current.up(e);
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    windowListenersRef.current = { move, up };
  };

  // `anchorTop` is where the job's own slot actually starts on screen. For a
  // normal card that's the element under the pointer, but inside a grouped
  // clash block the row you grabbed sits wherever the list put it, not on
  // the job's start time - so the block passes the real edge in and the drop
  // lands where the clock says rather than where the text happens to be.
  const handleJobPointerDown = (e, job, anchorTop) => {
    if (e.button !== undefined && e.button > 0) return;

    const rect = e.currentTarget.getBoundingClientRect();
    const top = anchorTop === undefined ? rect.top : anchorTop;
    const draggable = job.status === 'scheduled';
    const session = {
      jobId: job.id,
      pointerId: e.pointerId,
      pointerType: e.pointerType,
      draggable,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      grabOffsetY: e.clientY - top,
      duration: job.duration_minutes || 120,
      active: false,
      panning: false,
      holdTimer: null,
    };
    pointerSessionRef.current = session;
    attachPointerListeners();

    if (draggable && e.pointerType !== 'mouse') {
      setPendingJobId(job.id);
      session.holdTimer = setTimeout(activateDrag, TOUCH_HOLD_MS);
    }
  };

  const handlePointerMove = (e) => {
    const session = pointerSessionRef.current;
    if (!session || e.pointerId !== session.pointerId) return;

    if (session.active) {
      if (e.cancelable) e.preventDefault();
      session.lastX = e.clientX;
      session.lastY = e.clientY;
      updateDragPreview();

      const el = calendarScrollRef.current;
      if (el) {
        const r = el.getBoundingClientRect();
        if (e.clientY < r.top + EDGE_SCROLL_ZONE) edgeScrollRef.current = -EDGE_SCROLL_SPEED;
        else if (e.clientY > r.bottom - EDGE_SCROLL_ZONE) edgeScrollRef.current = EDGE_SCROLL_SPEED;
        else edgeScrollRef.current = 0;
      }
      return;
    }

    if (
      !session.panning
      && Math.abs(e.clientX - session.startX) < DRAG_MOVE_THRESHOLD
      && Math.abs(e.clientY - session.startY) < DRAG_MOVE_THRESHOLD
    ) return;

    if (session.pointerType === 'mouse') {
      session.lastX = e.clientX;
      session.lastY = e.clientY;
      if (session.draggable) activateDrag();
      return;
    }

    // A finger that moves before the hold completes was trying to scroll.
    // Draggable blocks opt out of the browser's own touch scrolling (they
    // have to, to be draggable at all), so pan the calendar by hand for
    // those. The rest still scroll natively - panning them too would move
    // the calendar twice as far as the finger.
    session.panning = true;
    clearHoldTimer();
    setPendingJobId(null);
    if (session.draggable) {
      const el = calendarScrollRef.current;
      if (el) {
        el.scrollTop -= e.clientY - session.lastY;
        el.scrollLeft -= e.clientX - session.lastX;
      }
    }
    session.lastX = e.clientX;
    session.lastY = e.clientY;
  };

  const handlePointerUp = (e) => {
    const session = pointerSessionRef.current;
    if (!session || e.pointerId !== session.pointerId) return;

    const released = e.type === 'pointerup';
    if (released) {
      session.lastX = e.clientX;
      session.lastY = e.clientY;
    }

    clearHoldTimer();
    detachPointerListeners();
    stopEdgeScroll();
    pointerSessionRef.current = null;
    setPendingJobId(null);
    setDrag(null);

    if (session.active) {
      // A cancelled pointer (a system gesture taking over, say) leaves the
      // job where it started rather than committing a half-meant move.
      if (!released) return;
      const target = dragPositionFor(session.lastX, session.lastY, session.grabOffsetY, session.duration);
      if (target) moveJobTo(session.jobId, target.dayIndex, target.minutes);
      return;
    }

    const movedFar =
      Math.abs(session.lastX - session.startX) > DRAG_MOVE_THRESHOLD
      || Math.abs(session.lastY - session.startY) > DRAG_MOVE_THRESHOLD;
    if (released && !session.panning && !movedFar) {
      const job = jobs.find((j) => j.id === session.jobId);
      if (job) setSelectedJob(job);
    }
  };

  useEffect(() => {
    pointerHandlersRef.current = { move: handlePointerMove, up: handlePointerUp };
  });

  useEffect(() => () => {
    detachPointerListeners();
    clearHoldTimer();
    stopEdgeScroll();
  }, []);

  // Commits a dragged job to its new slot. Runs the same conflict and time
  // off checks as editing the time by hand, so a drag can't quietly create
  // a double-booking or land someone in the middle of their holiday. The
  // job row is what every cleaner's own rota reads from, so saving here is
  // what moves the shift on their side too.
  // Tells everyone on the job that its time changed. Fire-and-forget, like
  // the new-shift alert - a failed email must never undo a saved move.
  // Returns how many people were told, so the confirmation can say so.
  const notifyShiftMoved = (job, previousAt, newAt) => {
    const assignments = job.job_assignments || [];
    assignments.forEach((a) => {
      notify({
        type: 'shift_rescheduled',
        cleanerId: a.cleaner_id,
        jobId: job.id,
        address: jobHeadline(job),
        previousAt,
        scheduledAt: newAt,
      });
    });
    return assignments.length;
  };

  // Returns the saved job, or null if the move was declined or failed.
  // `ignoreCleanerId` is someone the caller is about to take off the job,
  // whose diary at the new time is therefore not worth asking about.
  const moveJobTo = async (jobId, dayIndex, minutes, { ignoreCleanerId } = {}) => {
    const job = jobs.find((j) => j.id === jobId);
    if (!job) return null;

    const newDate = new Date(weekDays[dayIndex]);
    newDate.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0);

    const previousAt = job.scheduled_at;
    if (newDate.getTime() === new Date(previousAt).getTime()) return job;

    for (const a of job.job_assignments || []) {
      if (a.cleaner_id === ignoreCleanerId) continue;
      const conflict = await findConflict(a.cleaner_id, newDate, job.duration_minutes || 120, job.id);
      if (conflict) {
        const proceed = await confirm(
          `${a.profiles?.full_name || 'This cleaner'} is already booked at ${conflict.properties?.address} around this time (${new Date(conflict.scheduled_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}). Move anyway?`,
          { title: 'Scheduling conflict', confirmLabel: 'Move anyway' }
        );
        if (!proceed) return null;
      }
      if (!(await confirmTimeOffConflict(a.cleaner_id, newDate))) return null;
    }

    // Show the new time straight away and put it back if the save fails -
    // waiting on the round trip makes the block visibly snap back first.
    setJobs((prev) => prev.map((j) => (j.id === jobId ? { ...j, scheduled_at: newDate.toISOString() } : j)));

    const { data, error } = await supabase
      .from('jobs')
      .update({ scheduled_at: newDate.toISOString() })
      .eq('id', jobId)
      .select(JOB_SELECT)
      .single();

    if (error) {
      setJobs((prev) => prev.map((j) => (j.id === jobId ? { ...j, scheduled_at: previousAt } : j)));
      toast.error('Could not move this job.');
      return null;
    }

    setJobs((prev) => prev.map((j) => (j.id === data.id ? { ...j, ...data } : j)));
    setSelectedJob((sj) => (sj && sj.id === data.id ? { ...sj, ...data } : sj));

    const told = notifyShiftMoved(data, previousAt, newDate.toISOString());
    toast.success(
      `Moved to ${newDate.toLocaleDateString(undefined, { weekday: 'short' })} ${formatMinutesOfDay(minutes)}.`
      + (told > 0 ? ` ${told} cleaner${told === 1 ? '' : 's'} notified.` : '')
    );
    return data;
  };

  // A job dropped on a cell of the by-cleaner grid. The cell says two
  // things at once - which day and whose row - and either or both may have
  // changed. The day moves first (keeping the start time), then the job
  // changes hands: the new person goes on, with the usual clash and time
  // off checks at the new date, and only then does the old one come off,
  // so a declined check leaves the job where it was.
  const handleGridDrop = async ({ jobId, fromRowId, toRowId, dayIndex }) => {
    const job = jobs.find((j) => j.id === jobId);
    if (!job || job.status !== 'scheduled') return;

    const fromCleaner = fromRowId === UNASSIGNED_ROW_ID ? null : fromRowId;
    const toCleaner = toRowId === UNASSIGNED_ROW_ID ? null : toRowId;
    const currentDay = weekDays.findIndex((d) => d.toDateString() === new Date(job.scheduled_at).toDateString());
    const sameCleaner = fromCleaner === toCleaner;
    if (dayIndex === currentDay && sameCleaner) return;

    let current = job;
    if (dayIndex !== currentDay) {
      current = await moveJobTo(jobId, dayIndex, minutesOfDayFor(job), { ignoreCleanerId: sameCleaner ? null : fromCleaner });
      if (!current) return;
    }
    if (sameCleaner) return;

    if (toCleaner) {
      const alreadyOn = (current.job_assignments || []).some((a) => a.cleaner_id === toCleaner);
      if (!alreadyOn && !(await addCleanerToJob(jobId, toCleaner, current))) return;
    }
    if (fromCleaner && !(await dropCleanerFromJob(jobId, fromCleaner))) return;

    const toName = cleaners.find((c) => c.id === toCleaner)?.full_name;
    toast.success(toName ? `Now with ${toName}.` : 'Taken off the job - it needs a cleaner.');
  };

  // The "+" in a cell: the form opens with that day and that person already
  // filled in, so booking into a gap is just the client and the time. A
  // free slot passes its start as well, rounded up to the quarter hour the
  // time picker offers.
  const startNewJob = (index, cleanerId, startMinutes) => {
    setJobDate(localDateString(weekDays[index]));
    setFormCleanerIds(cleanerId ? [cleanerId] : []);
    if (startMinutes !== undefined && startMinutes !== null) {
      const snapped = Math.min(Math.ceil(startMinutes / 15) * 15, 23 * 60 + 45);
      setJobHour(String(Math.floor(snapped / 60)).padStart(2, '0'));
      setJobMinute(String(snapped % 60).padStart(2, '0'));
    }
    setShowForm(true);
  };

  const jobsForDay = (day) =>
    jobs.filter((j) => {
      const d = new Date(j.scheduled_at);
      return d.toDateString() === day.toDateString();
    });

  const todayKey = new Date().toDateString();
  // Days already gone are drawn quieter, so the eye lands on today and
  // what is still to come. Missed jobs stay at full strength: they are
  // the part of the past that still needs someone to act on it.
  const startOfToday = new Date(new Date().setHours(0, 0, 0, 0));
  const isPastDay = (day) => day < startOfToday;
  const isCurrentWeek = weekStart.getTime() === getMonday(new Date()).getTime();
  const isOnToday = isCurrentWeek && dayIndex === dayIndexOf(new Date());

  // What an admin opens the rota to find out: is this week covered?
  const weekStats = useMemo(() => ({
    total: jobs.length,
    hours: jobs.reduce((sum, j) => sum + (j.duration_minutes || 120), 0) / 60,
    completed: jobs.filter((j) => j.status === 'completed').length,
    unassigned: jobs.filter((j) => (j.job_assignments || []).length === 0).length,
    missed: jobs.filter((j) => j.status === 'missed').length,
  }), [jobs]);

  const cleanerRows = useMemo(
    () => buildCleanerRows(jobs, cleaners, weekDays),
    [jobs, cleaners, weekDays]
  );

  // Who and where a job is: every card leads with the client's name and
  // gives the street after it. Leading with the street left the name as
  // the part that got cut off on a narrow card, so the rota read as a list
  // of addresses. `place` is the line a card leads with and `client` the
  // detail under it. When the address only repeats the client's own name
  // ("The Eagle Inn" for The Eagle) the name is said once.
  const placeParts = (job) => {
    const name = job.properties?.clients?.name;
    const street = shortAddress(job.properties?.address);
    if (!name) return { place: street || 'Unknown client', client: null };
    if (!street || nameRepeatsStreet(name, street)) return { place: name, client: null };
    return { place: name, client: street };
  };

  const jobPlaceLabel = (job) => {
    const { place, client } = placeParts(job);
    return client ? `${place} · ${client}` : place;
  };

  // Gaps this week that nobody can drive in time. Only future jobs: a tight
  // turnaround last Tuesday is history, and either happened or did not.
  const tightTurnarounds = useMemo(
    () => findTightTurnarounds(jobs.filter((j) => j.status === 'scheduled' && new Date(j.scheduled_at) > new Date())),
    [jobs]
  );
  const [showTurnarounds, setShowTurnarounds] = useState(false);

  // Vertical offset of the current-time line, or null when "now" is outside
  // the hours the grid draws (or before the clock has started on the client).
  const nowOffset = (() => {
    if (!now) return null;
    const hourFloat = now.getHours() + now.getMinutes() / 60;
    if (hourFloat < START_HOUR || hourFloat > END_HOUR) return null;
    return (hourFloat - START_HOUR) * HOUR_HEIGHT;
  })();

  const weekLabel = `${weekStart.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} – ${addDays(weekStart, 6).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })}`;
  const dayLabel = weekDays[dayIndex].toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });

  // Seven equal columns give a day about 200px, and four jobs abreast in
  // 200px is 50px a card - which is a start time and two letters of the
  // client. So an opened day takes four columns' worth of the width and the
  // other six give it up. They stay on screen and stay clickable: the week
  // is the thing being read, and losing it to see one day of it would be a
  // poor trade. Header and body share this so they can't fall out of line.
  // How much wider depends on how bad the pile-up is: three jobs abreast
  // need a third of the week, six need half of it. Floored at three so
  // opening a run is always worth the click, and capped at six so the other
  // days stay wide enough to still read as days.
  const expandedWeight = Math.min(6, Math.max(3, expanded?.lanes || 3));
  const columnTemplate = expanded
    ? `60px ${Array.from({ length: 7 }, (_, i) => (
      `minmax(0, ${i === expanded.dayIndex ? expandedWeight : 1}fr)`
    )).join(' ')}`
    : undefined;

  const availableToAdd = selectedJob
    ? cleaners.filter((c) => !(selectedJob.job_assignments || []).some((a) => a.cleaner_id === c.id))
    : [];

  // One job, drawn on the clock. `dragging` swaps the job's own start time
  // for the one under the pointer, so the block follows the drag. `layout`
  // narrows the card to one lane of an opened-out overlap, so jobs that
  // share an hour sit beside each other instead of on top.
  const renderJobCard = (job, dragging, layout) => {
    const { top, height } = jobPosition(job);
    const duration = job.duration_minutes || 120;
    const startMinutes = dragging ? drag.minutes : minutesOfDayFor(job);
    const names = assignedNames(job);
    const unassigned = names.length === 0;
    const blockHeight = Math.max(height, 34);
    const lines = linesForHeight(blockHeight);
    const isDraggable = job.status === 'scheduled';
    // A training block has no client to name, so it leads with what the
    // training is. jobHeadline also stops a job whose property has gone
    // missing from rendering 'undefined'.
    const training = isTraining(job);
    const clientName = training
      ? jobHeadline(job)
      : jobPlaceLabel(job);
    const timeLabel = `${formatClock(startMinutes)} – ${formatClock(startMinutes + duration)}`;

    // The lanes this card holds, of however many the group needs. The 5px
    // either side is the gutter an ungrouped card already leaves, kept so a
    // lane of one looks no different from an ordinary block.
    const laneStyle = layout && layout.lanes > 1
      ? {
        left: `calc(${(layout.lane / layout.lanes) * 100}% + 5px)`,
        width: `calc(${((layout.span || 1) / layout.lanes) * 100}% - 10px)`,
        right: 'auto',
      }
      : null;

    // The two states an admin is scanning for get a word as well as a
    // colour; the rest are read off the fill.
    const held = isHeldForHoursCheck(job);
    const pill = training ? 'Training' : held ? 'Hours to check' : job.status === 'completed' ? 'Completed' : unassigned ? 'Unassigned' : null;
    const staffLabel = unassigned
      ? 'Needs a cleaner'
      : job.status === 'in_progress' && !held
        ? `${names.join(', ')} · on site`
        : names.join(', ');

    return (
      <div
        key={job.id}
        className={[
          'calendar-job',
          statusClass(job),
          selectedJob?.id === job.id ? 'selected' : '',
          isDraggable ? 'draggable' : '',
          dragging ? 'dragging' : '',
          pendingJobId === job.id ? 'drag-pending' : '',
          unassigned ? 'unassigned' : '',
          isCompactHeight(blockHeight) ? 'compact' : '',
          // Three or more abreast, the padding is worth more as characters
          // of the client's name than as whitespace.
          layout && layout.lanes >= 3 ? 'is-narrow-lane' : '',
        ].filter(Boolean).join(' ')}
        style={{ top: dragging ? minutesToTop(drag.minutes) : top, height: blockHeight, ...laneStyle }}
        onPointerDown={(e) => handleJobPointerDown(e, job)}
        // Four jobs sharing an hour leave a card too narrow to read a client
        // name off, and the whole point of opening the run out is to see what
        // is in it. Hovering says in full what the card had to cut.
        title={layout
          ? `${timeLabel} · ${clientName} · ${staffLabel}${isDraggable ? ' - drag to move, or click to open' : ''}`
          : isDraggable ? 'Drag to a new day or time - press and hold first on a touchscreen' : undefined}
      >
        {lines === 1 ? (
          <div className="calendar-job-time calendar-job-oneline">
            {formatClock(startMinutes)} · {clientName}
          </div>
        ) : (
          <>
            <div className="calendar-job-time">
              {timeLabel}{job.status === 'missed' ? ' · missed' : ''}
            </div>
            <div className="calendar-job-client">{clientName}</div>
            {lines >= 3 && (
              <div className={`calendar-job-staff${unassigned ? ' is-unassigned' : ''}`}>
                {staffLabel}
              </div>
            )}
            {pill && blockHeight >= 104 && (
              <span className="wf-pill calendar-job-pill">{pill}</span>
            )}
          </>
        )}
      </div>
    );
  };

  // Jobs that share a slice of clock are drawn as one block listing each
  // start time, rather than as bars stacked on top of each other where the
  // one underneath can't be read or clicked at all. The same cleaner twice
  // over isn't a drawing problem but a mistake, so that block turns red and
  // names whose diary is clashing.
  const renderClashBlock = (group, dayIndex) => {
    const startMinutes = group.start.getHours() * 60 + group.start.getMinutes();
    const top = Math.max(0, (startMinutes / 60 - START_HOUR) * HOUR_HEIGHT);
    const span = ((group.end - group.start) / 3600000) * HOUR_HEIGHT;
    const isOpen = expanded?.id === group.id;

    // Opened out, the group stops being a list and goes back on the clock:
    // each job at its own start time, at its own length, in a lane beside
    // the ones it shares an hour with. That is the view the block was
    // standing in for - the list only exists because bars drawn straight
    // onto the clock would cover one another.
    if (isOpen) {
      const { lanes, placed } = assignLanes(group.jobs);
      return (
        <Fragment key={group.id}>
          <button
            type="button"
            className={`calendar-clash-collapse${group.doubleBooked ? ' is-double-booked' : ''}`}
            style={{ top: Math.max(0, top - 15) }}
            onClick={() => setExpanded(null)}
            title="Close these back into one block"
          >
            {group.doubleBooked
              ? `${abbreviateName(group.doubleBookedName)} · double-booked · show less`
              : `${group.jobs.length} jobs · show less`}
          </button>
          {placed.map(({ job, lane, span }) => renderJobCard(job, false, { lane, lanes, span }))}
        </Fragment>
      );
    }

    const shown = group.jobs.slice(0, MAX_CLASH_ENTRIES);
    // The clock alone can make the block shorter than the list inside it -
    // three half-hour jobs on top of each other span 30 minutes - and the
    // block clips what doesn't fit, which is no good when the thing at the
    // bottom is the button to the rest of them.
    const overflowing = group.jobs.length > MAX_CLASH_ENTRIES;
    const height = Math.max(span, (shown.length >= 3 ? 140 : 112) + (overflowing ? 18 : 0));

    return (
      <div
        key={group.id}
        className={`calendar-clash${group.doubleBooked ? ' is-double-booked' : ''}`}
        style={{ top, height }}
      >
        <div className="calendar-clash-head">
          {group.doubleBooked
            ? `${abbreviateName(group.doubleBookedName)} · double-booked`
            : `${group.jobs.length} jobs overlap`}
        </div>
        {shown.map((job) => {
          const names = assignedNames(job);
          const isDraggable = job.status === 'scheduled';
          return (
            <div
              key={job.id}
              className={[
                'calendar-clash-job',
                selectedJob?.id === job.id ? 'selected' : '',
                isDraggable ? 'draggable' : '',
                pendingJobId === job.id ? 'drag-pending' : '',
              ].filter(Boolean).join(' ')}
              onPointerDown={(e) => {
                const block = e.currentTarget.closest('.calendar-clash');
                const offsetInBlock = ((new Date(job.scheduled_at) - group.start) / 3600000) * HOUR_HEIGHT;
                handleJobPointerDown(
                  e,
                  job,
                  block ? block.getBoundingClientRect().top + offsetInBlock : undefined
                );
              }}
              title={isDraggable ? 'Drag to a new day or time - press and hold first on a touchscreen' : undefined}
            >
              <span className="calendar-clash-time">
                {formatClock(minutesOfDayFor(job))} · {names.length === 0 ? 'no one' : abbreviateName(names[0])}
              </span>
              <span className="calendar-clash-client">
                {isTraining(job) ? jobHeadline(job) : jobPlaceLabel(job)}
              </span>
            </div>
          );
        })}
        {overflowing && (
          <button
            type="button"
            className="calendar-clash-more"
            aria-expanded={false}
            onClick={() => setExpanded({ id: group.id, dayIndex, lanes: assignLanes(group.jobs).lanes })}
            title="Put every job in this overlap back on the clock"
          >
            +{group.jobs.length - shown.length} more
          </button>
        )}
      </div>
    );
  };

  return (
    <div className="page-inner">
      <BackButton />
      <div className="rota-header">
        <h1 className="rota-title">Rota</h1>
        {/* Back / the week on screen / forward are one control, because they
            do one job. Today sits beside it rather than inside, so it reads
            as a way home and not as a third arrow. */}
        <div className="rota-nav" role="group" aria-label={dayMode ? 'Change day' : 'Change week'}>
          <button type="button" className="rota-nav-btn" onClick={() => step(-1)} title={dayMode ? 'Go back a day' : 'Go back a week'} aria-label={dayMode ? 'Previous day' : 'Previous week'}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg>
          </button>
          <span className="rota-nav-label">{dayMode ? dayLabel : weekLabel}</span>
          <button type="button" className="rota-nav-btn" onClick={() => step(1)} title={dayMode ? 'Go forward a day' : 'Go forward a week'} aria-label={dayMode ? 'Next day' : 'Next week'}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>
          </button>
        </div>
        <button type="button" className="rota-pill-btn" onClick={goToToday} title={dayMode ? 'Jump back to today' : 'Jump back to this week'} disabled={dayMode ? isOnToday : isCurrentWeek}>Today</button>

        <div className="rota-actions">
          <div className="rota-seg" role="group" aria-label="How to read the week">
            <button
              type="button"
              className={`rota-seg-btn${view === 'cleaners' ? ' is-active' : ''}`}
              onClick={() => chooseView('cleaners')}
              aria-pressed={view === 'cleaners'}
              title="A row per cleaner, the days across"
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="8" r="3.5" /><path d="M5 20c1.2-3.5 4-5 7-5s5.8 1.5 7 5" /></svg>
              By cleaner
            </button>
            <button
              type="button"
              className={`rota-seg-btn${view === 'calendar' ? ' is-active' : ''}`}
              onClick={() => chooseView('calendar')}
              aria-pressed={view === 'calendar'}
              title="The week on the clock"
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></svg>
              By time
            </button>
          </div>
          {view === 'cleaners' && (
            <div className="rota-seg" role="group" aria-label="How much to show">
              <button
                type="button"
                className={`rota-seg-btn${range === 'week' ? ' is-active' : ''}`}
                onClick={() => chooseRange('week')}
                aria-pressed={range === 'week'}
                title="Seven days across"
              >
                Week
              </button>
              <button
                type="button"
                className={`rota-seg-btn${range === 'day' ? ' is-active' : ''}`}
                onClick={() => chooseRange('day')}
                aria-pressed={range === 'day'}
                title="One day, with everyone's free time"
              >
                Day
              </button>
            </div>
          )}
          {view === 'cleaners' && (
            <div className="rota-seg" role="group" aria-label="Order of the team">
              {[
                ['name', 'A–Z', 'Staff in name order'],
                ['hours', 'Most hours', 'Whoever is working the most at the top'],
                ['custom', 'Arrange', 'The office order, shared with everyone - drag the grip by a name to move someone up or down'],
              ].map(([key, label, hint]) => (
                <button
                  key={key}
                  type="button"
                  className={`rota-seg-btn${rowOrder === key ? ' is-active' : ''}`}
                  onClick={() => chooseRowOrder(key)}
                  aria-pressed={rowOrder === key}
                  title={hint}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          <button type="button" className="rota-new-btn" onClick={() => setShowForm(true)} title="Schedule a new job and assign staff to it">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>
            New job
          </button>
        </div>
      </div>

      {/* The week's figures as one line rather than five cards, so the rota
          itself starts higher up the screen. Red only when there is
          something to do about it. */}
      <div className="rota-figures">
        <span className="rota-figure"><b>{weekStats.total}</b> jobs · {weekStats.completed} done</span>
        <span className="rota-figure"><b>{Math.round(weekStats.hours * 10) / 10}</b> hours booked</span>
        <span className={`rota-figure${weekStats.unassigned > 0 ? ' is-alert' : ''}`}><b>{weekStats.unassigned}</b> need a cleaner</span>
        <span className={`rota-figure${weekStats.missed > 0 ? ' is-alert' : ''}`}><b>{weekStats.missed}</b> missed</span>
        {tightTurnarounds.length > 0 ? (
          <button type="button" className="rota-figure is-alert is-button" onClick={() => setShowTurnarounds((v) => !v)} title="Show the gaps nobody can drive in time">
            <b>{tightTurnarounds.length}</b> tight travel {tightTurnarounds.length === 1 ? 'gap' : 'gaps'}
          </button>
        ) : (
          <span className="rota-figure" title="Every gap between one cleaner's jobs leaves time to get there"><b>0</b> tight travel gaps</span>
        )}
        {view === 'cleaners' && (
          <span className="rota-key">
            <span><i className="rota-key-dot is-booked" />Booked</span>
            <span><i className="rota-key-dot is-done" />Done</span>
            <span><i className="rota-key-dot is-onsite" />On site</span>
            <span><i className="rota-key-dot is-alert" />Needs attention</span>
            <span><i className="rota-key-away" />Away</span>
            {dayMode && <span><i className="rota-key-free" />Free to book</span>}
            <span title="Each client has its own colour down the edge of their jobs, the same all week"><i className="rota-key-client" />Colour = client</span>
          </span>
        )}
      </div>

      {/* Straight-line distance stretched for roads at an urban average, plus a
          few minutes to park. An estimate - but one that is right about which
          gaps are impossible, which is the question worth asking before the
          day rather than after the late check-in. */}
      {showTurnarounds && tightTurnarounds.length > 0 && (
        <div className="card" style={{ marginBottom: 12, borderLeft: '3px solid var(--wf-overdue)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}>
            <strong style={{ fontSize: 14 }}>Not enough time to get there</strong>
            <span style={{ fontSize: 12, color: 'var(--muted)' }}>Estimated from the property pins. Tap one to open the job.</span>
          </div>
          {tightTurnarounds.map((t) => (
            <button
              key={`${t.cleanerId}-${t.from.id}-${t.to.id}`}
              type="button"
              className="task-row"
              onClick={() => setSelectedJob(t.to)}
              style={{ width: '100%', textAlign: 'left', background: 'transparent', border: 'none', borderBottom: '1px solid var(--hairline)', color: 'inherit', cursor: 'pointer', fontSize: 13, padding: '8px 0' }}
            >
              <span style={{ fontWeight: 600 }}>{new Date(t.to.scheduled_at).toLocaleDateString(undefined, { weekday: 'short' })}</span>
              {' · '}{describeTurnaround(t)}
            </button>
          ))}
        </div>
      )}

      {view === 'cleaners' ? (
        <CleanerWeekGrid
          rows={cleanerRows}
          weekDays={weekDays}
          todayKey={todayKey}
          timeOff={timeOff}
          placeParts={placeParts}
          dayIndex={dayMode ? dayIndex : null}
          rowOrder={rowOrder}
          customOrder={customOrder}
          onReorder={reorderRows}
          onOpenJob={setSelectedJob}
          onNewJob={startNewJob}
          onDropJob={handleGridDrop}
        />
      ) : (
      <div className="calendar">
        {/* The day headings live inside the scroller and stick to its top.
            Outside it they'd be a separate grid, and the scrollbar's width
            (or a sideways scroll on a phone) would pull them out of line
            with the columns underneath. */}
        <div className="calendar-scroll" ref={calendarScrollRef}>
          <div className="calendar-header" style={{ gridTemplateColumns: columnTemplate }}>
            <div className="calendar-hour-col" />
            {weekDays.map((day, i) => {
              const isToday = day.toDateString() === todayKey;
              return (
                <div
                  key={i}
                  className={[
                    'calendar-day-head',
                    isToday ? 'today' : '',
                    isPastDay(day) ? 'past' : '',
                    i > 4 ? 'weekend' : '',
                  ].filter(Boolean).join(' ')}
                >
                  <div className="calendar-day-name">{DAY_NAMES[i]}{isToday ? ' · Today' : ''}</div>
                  <div className="calendar-day-date">{day.getDate()}</div>
                </div>
              );
            })}
          </div>

          <div className="calendar-body" style={{ height: (END_HOUR - START_HOUR) * HOUR_HEIGHT, gridTemplateColumns: columnTemplate }}>
            <div className="calendar-hour-col">
              {hourSlots.map((h) => (
                <div key={h} className="calendar-hour-label" style={{ height: HOUR_HEIGHT }}>
                  <span>{formatClock(h * 60)}</span>
                </div>
              ))}
            </div>

            {weekDays.map((day, i) => {
              // A job being dragged is drawn in the column it's currently
              // over, not the one it started in, so it follows the pointer
              // across days instead of leaving a copy behind. It's drawn
              // outside the grouping too - mid-drag it no longer belongs to
              // whatever it used to clash with.
              const draggedJob = drag ? jobs.find((j) => j.id === drag.jobId) : null;
              const dayJobs = jobsForDay(day).filter((j) => !drag || j.id !== drag.jobId);
              const groups = groupOverlappingJobs(dayJobs);

              const isToday = day.toDateString() === todayKey;

              return (
              <div
                key={i}
                ref={(el) => { dayColRefs.current[i] = el; }}
                className={[
                  'calendar-day-col',
                  isToday ? 'today' : '',
                  isPastDay(day) ? 'past' : '',
                  i > 4 ? 'weekend' : '',
                  drag && drag.dayIndex === i ? 'drag-over' : '',
                ].filter(Boolean).join(' ')}
              >
                {hourSlots.map((h) => (
                  <div key={h} className="calendar-hour-line" style={{ height: HOUR_HEIGHT }} />
                ))}

                {isToday && nowOffset !== null && (
                  <div className="calendar-now" style={{ top: nowOffset }} />
                )}

                {groups.map((group) => (
                  group.jobs.length === 1 ? renderJobCard(group.jobs[0]) : renderClashBlock(group, i)
                ))}

                {draggedJob && drag.dayIndex === i && renderJobCard(draggedJob, true)}
              </div>
              );
            })}
          </div>
        </div>
      </div>
      )}

      {/* By cleaner, the key sits beside the figures at the top; this one is
          for the By time calendar, whose blocks are coloured differently. */}
      {view !== 'cleaners' && (
        <div className="calendar-legend">
          {[
            ['completed', 'Completed'],
            ['in_progress', 'On site'],
            ['scheduled', 'Scheduled'],
            ['unassigned', 'Needs a cleaner'],
            ['clash', 'Double-booked or missed'],
          ].map(([key, label]) => (
            <span key={key} className="calendar-legend-item">
              <span className={`calendar-legend-swatch ${key}`} />
              {label}
            </span>
          ))}
        </div>
      )}

      <div className="calendar-foot">
        {/* The instructions fold away: useful the first time, a wall of text
            under the rota every day after. */}
        <details className="calendar-help">
          <summary>How the rota works</summary>
        <span className="calendar-foot-hint">
          {dayMode ? (
            <>
              Each row is one cleaner&apos;s day, with the free time between their jobs drawn as
              dashed slots - press one to book that person a job starting then. Free time counts
              between 07:00 and 18:00. A job with two people on it shows on both rows. On a
              desktop, drag a job onto another row to hand it to that cleaner.
            </>
          ) : view === 'cleaners' ? (
            <>
              Each row is one cleaner&apos;s week; a job with two people on it shows on both rows.
              Point at a day and press + to book that person a job there. On a desktop, drag a
              job to another day to move it, or onto another row to hand it to that cleaner - the
              time stays the same, and the usual clash and time-off checks still run. Tight travel
              counts the gaps between one cleaner&apos;s jobs that are shorter than the drive.
              Most hours puts whoever is working the most at the top. Drag the grip beside a
              name to move that person up or down; that switches to Arrange, and everyone in the office sees
              the same arrangement.
            </>
          ) : (
            <>
              Drag a job to a new day or time. On a touchscreen, press and hold it first.
              Jobs that clash are grouped into one block with each start time listed - and
              turn red when it&apos;s the same cleaner twice over. Tight travel counts the gaps
              between one cleaner&apos;s jobs that are shorter than the drive.
            </>
          )}
        </span>
        </details>
        <span style={{ display: 'inline-flex', gap: 14 }}>
          <Link href="/admin/audit" className="calendar-foot-link">Change log &rarr;</Link>
          <Link href="/admin/rota/history" className="calendar-foot-link">Job history &rarr;</Link>
        </span>
      </div>

      {selectedJob && (
        <div className="job-modal-overlay" onClick={() => setSelectedJob(null)}>
        <div className="card job-modal" onClick={(e) => e.stopPropagation()}>
          <div className="job-modal-head">
            <div>
              <span className={`badge ${statusClass(selectedJob)}`}>{statusLabel(selectedJob)}</span>
              <h2>{jobHeadline(selectedJob)}</h2>
              <p className="job-modal-sub">
                {isTraining(selectedJob)
                  ? (jobSubtitle(selectedJob) || 'Training')
                  : selectedJob.properties?.clients?.name || 'Unknown client'}
                {' · '}
                {new Date(selectedJob.scheduled_at).toLocaleString(undefined, {
                  weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit',
                })}
                {' · '}{formatDuration(selectedJob.duration_minutes || 120)}
                {selectedJob.series_id && ' · part of a recurring series'}
              </p>
            </div>
            <button className="job-modal-close" onClick={() => setSelectedJob(null)} aria-label="Close" title="Close">×</button>
          </div>

          <div style={{ marginTop: 14 }}>
            {isTraining(selectedJob) ? (
              <div className="field">
                <label className="field-label">Training</label>
                <p style={{ fontSize: 14, margin: 0 }}>{jobHeadline(selectedJob)}</p>
                {trainerLine(selectedJob) && (
                  <p style={{ fontSize: 13, color: 'var(--muted)', margin: '2px 0 0' }}>{trainerLine(selectedJob)}</p>
                )}
                {certificationLine(selectedJob) && (
                  <p style={{ fontSize: 12, color: 'var(--muted)', margin: '4px 0 0' }}>{certificationLine(selectedJob)}</p>
                )}
              </div>
            ) : (
            <div className="field">
              <label className="field-label">Address</label>
              <AddressAutocomplete
                value={editAddress}
                onChange={setEditAddress}
                onSelect={({ address, lat, lng }) => { setEditAddress(address); setEditAddressCoords({ lat, lng }); }}
                placeholder="Start typing an address..."
              />
              <p style={{ fontSize: 12, color: 'var(--muted)', margin: '4px 0 0' }}>
                Changing this updates the address for every job at this property, not just this one.
              </p>
            </div>
            )}

            <div className="field-row" style={{ marginTop: 10 }}>
              <div className="field">
                <label className="field-label">Date</label>
                <input type="date" value={editDate} onChange={(e) => setEditDate(e.target.value)} disabled={selectedJob.status !== 'scheduled'} />
              </div>
              <div className="field">
                <label className="field-label">Time</label>
                <div style={{ display: 'flex', gap: 8 }}>
                  <select value={editHour} onChange={(e) => setEditHour(e.target.value)} disabled={selectedJob.status !== 'scheduled'} style={{ flex: 1.4, marginBottom: 0 }}>
                    {HOUR_OPTIONS.map((h) => (
                      <option key={h} value={String(h).padStart(2, '0')}>{formatHour12(h)}</option>
                    ))}
                  </select>
                  <select value={editMinute} onChange={(e) => setEditMinute(e.target.value)} disabled={selectedJob.status !== 'scheduled'} style={{ flex: 1, marginBottom: 0 }}>
                    {MINUTE_OPTIONS.map((m) => (
                      <option key={m} value={String(m).padStart(2, '0')}>:{String(m).padStart(2, '0')}</option>
                    ))}
                  </select>
                </div>
              </div>
            </div>
            {selectedJob.status !== 'scheduled' && (
              <p style={{ fontSize: 12, color: 'var(--muted)', margin: '4px 0 0' }}>
                This visit has {selectedJob.status === 'completed' ? 'finished' : 'already started'}, so its date and time can't be changed. To book another visit, add a new job.
              </p>
            )}

            <div className="field" style={{ marginTop: 10 }}>
              <label className="field-label">Duration</label>
              <div className="duration-chips">
                {QUICK_DURATIONS.map((mins) => (
                  <button
                    type="button"
                    key={mins}
                    className={`duration-chip ${!editUseCustomDuration && editDuration === mins ? 'active' : ''}`}
                    onClick={() => { setEditDuration(mins); setEditUseCustomDuration(false); }}
                  >
                    {formatDuration(mins)}
                  </button>
                ))}
                <button
                  type="button"
                  className={`duration-chip ${editUseCustomDuration ? 'active' : ''}`}
                  onClick={() => setEditUseCustomDuration(true)}
                  title="Enter a length that is not one of the presets"
                >
                  Custom
                </button>
              </div>
              {editUseCustomDuration && (
                <div className="duration-custom-select">
                  <select value={editDuration} onChange={(e) => setEditDuration(Number(e.target.value))}>
                    {DURATION_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>{opt.label}</option>
                    ))}
                  </select>
                </div>
              )}
            </div>

            {!isTraining(selectedJob) && (
              <div className="field" style={{ marginTop: 10 }}>
                <label className="field-label">Latest start</label>
                <select
                  value={editStartWindow}
                  onChange={(e) => setEditStartWindow(e.target.value)}
                  title="For shifts like a night clean that can be started any time within a window. No clock-in reminder or missed shift until the window has closed."
                >
                  <option value="">At the booked time</option>
                  {START_WINDOW_OPTIONS.map((mins) => (
                    <option key={mins} value={String(mins)}>
                      Up to {latestStartLabel(editDate, editHour, editMinute, mins)} ({formatDuration(mins)} later)
                    </option>
                  ))}
                </select>
                {editStartWindow && (
                  <p style={{ fontSize: 12, color: 'var(--muted)', margin: '4px 0 0' }}>
                    Staff can start any time up to {latestStartLabel(editDate, editHour, editMinute, Number(editStartWindow))}. No reminder to clock in, and it isn't counted as missed, until then.
                  </p>
                )}
                {selectedJob.series_id && (selectedJob.start_window_minutes || null) !== (editStartWindow ? Number(editStartWindow) : null) && (
                  <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, marginTop: 6 }}>
                    <input
                      type="checkbox"
                      checked={editStartWindowSeries}
                      onChange={(e) => setEditStartWindowSeries(e.target.checked)}
                      style={{ width: 'auto', marginBottom: 0 }}
                    />
                    Also for the later visits in this series
                  </label>
                )}
              </div>
            )}

            <div className="field" style={{ marginTop: 10 }}>
              <label className="field-label">Notes</label>
              <textarea
                value={editNotes}
                onChange={(e) => setEditNotes(e.target.value)}
                placeholder="e.g. Client wants extra attention on the windows this visit"
                rows={3}
                style={{
                  width: '100%', padding: '10px 12px', border: '1px solid var(--hairline)', borderRadius: 10,
                  background: 'var(--wf-ash)', fontSize: 14, fontFamily: 'inherit', resize: 'vertical',
                }}
              />
            </div>

            {!isTraining(selectedJob) && (
              <div className="field" style={{ marginTop: 10 }}>
                <label className="field-label">Room refreshes</label>
                {editRefreshes.map((r, i) => (
                  <div key={i} style={{ display: 'flex', gap: 8, marginBottom: 6, alignItems: 'center' }}>
                    <input
                      type="text"
                      value={r.room}
                      onChange={(e) => setEditRefreshes((prev) => prev.map((x, j) => (j === i ? { ...x, room: e.target.value } : x)))}
                      placeholder="e.g. Room 1"
                      list="rota-house-rooms"
                      style={{ flex: 1, marginBottom: 0 }}
                    />
                    {r.skipped && <span style={{ fontSize: 12, color: 'var(--wf-overdue)', whiteSpace: 'nowrap' }} title="Marked as not done on the Rooms page - not charged">not done</span>}
                    <select
                      value={r.minutes}
                      onChange={(e) => setEditRefreshes((prev) => prev.map((x, j) => (j === i ? { ...x, minutes: Number(e.target.value) } : x)))}
                      style={{ width: 'auto', marginBottom: 0 }}
                      aria-label="How long the refresh takes"
                    >
                      {DURATION_OPTIONS.slice(0, 16).map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </select>
                    <button
                      type="button"
                      className="btn-secondary"
                      onClick={() => setEditRefreshes((prev) => prev.filter((_, j) => j !== i))}
                      aria-label="Remove this room refresh"
                    >
                      Remove
                    </button>
                  </div>
                ))}
                {/* The house's own rooms (0150), offered as you type. */}
                <datalist id="rota-house-rooms">
                  {(selectedJob.properties?.rooms || []).map((room) => <option key={room} value={room} />)}
                </datalist>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setEditRefreshes((prev) => [...prev, {
                    room: '',
                    minutes: (selectedJob.properties?.rooms || []).length > 0 ? roomMinutesFor(selectedJob.properties?.clients) : 60,
                  }])}
                >
                  + Add a room refresh
                </button>
                <p style={{ fontSize: 12, color: 'var(--muted)', margin: '6px 0 0' }}>
                  The refresh time is part of this visit&apos;s length, so make the visit long enough to include it.
                  On the invoice breakdown it shows as its own line, with the room and the date.
                  {(selectedJob.properties?.rooms || []).length > 0 && <> This property&apos;s rooms are tracked on the client&apos;s <a href={`/admin/clients/${selectedJob.properties?.client_id}?tab=rooms`}>Rooms tab</a>, which can book them for you.</>}
                </p>
              </div>
            )}

            <button
              type="button"
              className="btn-primary"
              onClick={saveJobDetails}
              disabled={savingJob}
              style={{ marginTop: 10, width: '100%' }}
              title="Save the changes to this job's date, time and length"
            >
              {savingJob ? 'Saving...' : 'Save changes'}
            </button>
            {jobSaveError && <p style={{ color: 'var(--wf-overdue)', fontSize: 13, marginTop: 8 }}>{jobSaveError}</p>}
          </div>

          <div style={{ marginTop: 16 }}>
            <label>Assigned staff</label>
            {(selectedJob.job_assignments || []).length === 0 && (
              <p className="empty-state" style={{ padding: '4px 0' }}>No one assigned yet.</p>
            )}
            {(selectedJob.job_assignments || []).map((a) => {
              const share = shareMinutes(selectedJob, a.cleaner_id);
              const byHand = a.paid_minutes != null;
              if (hoursEditFor === a.cleaner_id) {
                return (
                  <div key={a.cleaner_id} className="task-row" style={{ flexWrap: 'wrap', gap: 8 }}>
                    <span style={{ fontSize: 14, flex: 1 }}>{a.profiles?.full_name || 'Unknown'}</span>
                    <input
                      type="number"
                      min="0"
                      step="0.25"
                      inputMode="decimal"
                      value={hoursEditValue}
                      onChange={(e) => setHoursEditValue(e.target.value)}
                      onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submitAssignmentHours(selectedJob.id, a.cleaner_id); } }}
                      aria-label={`Hours for ${a.profiles?.full_name || 'this person'}`}
                      style={{ width: 80, marginBottom: 0 }}
                      autoFocus
                    />
                    <span style={{ fontSize: 13, color: 'var(--muted)' }}>h</span>
                    <button className="btn-primary" disabled={savingHours} onClick={() => submitAssignmentHours(selectedJob.id, a.cleaner_id)}>Save</button>
                    {byHand && (
                      <button className="btn-secondary" disabled={savingHours} onClick={() => saveAssignmentHours(selectedJob.id, a.cleaner_id, null)} title="Go back to splitting the job's hours evenly">Even split</button>
                    )}
                    <button className="btn-secondary" disabled={savingHours} onClick={() => setHoursEditFor(null)}>Cancel</button>
                  </div>
                );
              }
              return (
                <div key={a.cleaner_id} className="task-row" style={{ justifyContent: 'space-between', gap: 8 }}>
                  <span style={{ fontSize: 14, flex: 1 }}>
                    {a.profiles?.full_name || 'Unknown'}
                    <span style={{ color: 'var(--muted)', fontSize: 13 }}>
                      {' · '}{formatHours(share)}h{byHand ? ' (set by hand)' : ''}
                    </span>
                  </span>
                  <button
                    className="btn-secondary"
                    onClick={() => { setHoursEditFor(a.cleaner_id); setHoursEditValue(String(Math.round((share / 60) * 100) / 100)); }}
                    title="Set this person's hours for this job - their rota, hours page and payroll use this instead of an even split"
                  >
                    Hours
                  </button>
                  {!isFinished(selectedJob) && (
                    <button className="btn-secondary" onClick={() => removeCleanerFromJob(selectedJob.id, a.cleaner_id)} title="Take this person off the job - they are told it has been unassigned">Remove</button>
                  )}
                </div>
              );
            })}
            {isFinished(selectedJob) && (
              <p style={{ fontSize: 12, color: 'var(--muted)', margin: '4px 0 0' }}>
                This visit is {selectedJob.status}, so the staff on it can&apos;t be changed. To correct what someone is paid for it, use Hours.
              </p>
            )}
            {!isFinished(selectedJob) && availableToAdd.length > 0 && (
              <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                <select
                  value={addCleanerSelection}
                  onChange={(e) => setAddCleanerSelection(e.target.value)}
                  style={{ flex: 1, marginBottom: 0 }}
                >
                  <option value="">Add a cleaner...</option>
                  {availableToAdd.map((c) => (
                    <option key={c.id} value={c.id}>{c.full_name || c.id}</option>
                  ))}
                </select>
                <button
                  className="btn-primary"
                  disabled={!addCleanerSelection}
                  onClick={() => { addCleanerFromPanel(selectedJob, addCleanerSelection); setAddCleanerSelection(''); }}
                  title="Put this person on the job - they get a notification about the new shift"
                >
                  Add
                </button>
              </div>
            )}
            <p style={{ fontSize: 12, color: 'var(--muted)', margin: '8px 0 0' }}>
              Remove asks whether you mean just this visit or their later visits here too.
              {selectedJob.series_id ? ' On a repeating job, Add asks the same.' : ''}
            </p>
          </div>

          {jobCheckins.length > 0 && (
            <div style={{ marginTop: 16 }}>
              <label>Check-ins</label>
              {jobCheckins.map((c) => {
                // Only flag a missing location as "unverified" when the
                // property actually has coordinates to check against -
                // otherwise geofencing was never attempted for this job.
                const propertyHasCoords = selectedJob.properties?.lat != null && selectedJob.properties?.lng != null;
                const unverified = propertyHasCoords && (c.lat == null || c.lng == null);
                return (
                  <div key={c.id} className="task-row" style={{ flexDirection: 'column', alignItems: 'stretch' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                      <span style={{ fontSize: 14 }}>{c.profiles?.full_name || 'Unknown'}</span>
                      {unverified && <span className="badge scheduled">location unverified</span>}
                    </div>
                    <span style={{ fontSize: 12.5, color: 'var(--muted)' }}>
                      Checked in {new Date(c.checked_in_at).toLocaleTimeString()}
                      {c.checked_out_at && ` – out ${new Date(c.checked_out_at).toLocaleTimeString()}`}
                    </span>
                    {(() => {
                      const how = describeClockRecord(c, claimFor(jobCheckinClaims, c));
                      if (!how) return null;
                      return (
                        <span style={{ fontSize: 12, color: 'var(--muted)', fontStyle: 'italic' }}>{how.label}</span>
                      );
                    })()}
                  </div>
                );
              })}
            </div>
          )}

          {jobPhotos.length > 0 && (
            <div style={{ marginTop: 16 }}>
              <label>Photos</label>
              <JobPhotoGrid
                photos={jobPhotos}
                namePrefix={photoNamePrefix(selectedJob.properties?.address, selectedJob.scheduled_at)}
              />
              {jobPhotoCheck?.result?.areas?.length > 0 && (
                <div style={{ marginTop: 10, fontSize: 13 }}>
                  <div style={{ fontWeight: 600, marginBottom: 4 }}>
                    Photo check at check-out
                    <span style={{ color: 'var(--muted)', fontWeight: 400 }}>
                      {' · '}{jobPhotoCheck.result.areas.length - jobPhotoCheck.missing_count} of {jobPhotoCheck.result.areas.length} areas photographed
                      {jobPhotoCheck.missing_count > 0 && jobPhotoCheck.proceeded_anyway ? ' · checked out anyway' : ''}
                    </span>
                  </div>
                  {jobPhotoCheck.result.areas.map((a) => (
                    <div key={a.area} style={{ display: 'flex', gap: 6, padding: '2px 0', color: a.covered ? 'inherit' : 'var(--wf-overdue)' }}>
                      <span aria-hidden="true" style={{ fontWeight: 700 }}>{a.covered ? '✓' : '✗'}</span>
                      <span>
                        {a.area}
                        {!a.covered && <span style={{ color: 'var(--muted)' }}> — no photo</span>}
                        {a.covered && a.note && <span style={{ color: 'var(--muted)' }}> — {a.note}</span>}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          <div style={{ marginTop: 16 }}>
            <label>To-do list</label>
            {templates.length > 0 && (
              <div style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
                <select
                  value={applyTemplateSelection}
                  onChange={(e) => setApplyTemplateSelection(e.target.value)}
                  style={{ flex: 1, marginBottom: 0 }}
                >
                  <option value="">Apply a template...</option>
                  {templates.map((t) => (
                    <option key={t.id} value={t.id}>{t.name} ({t.job_template_items.length} items)</option>
                  ))}
                </select>
                <button className="btn-secondary" disabled={!applyTemplateSelection} onClick={applyTemplateToJob} title="Copy every task from the chosen template onto this job">Apply</button>
              </div>
            )}
            {jobTasks.length === 0 && (
              <p className="empty-state" style={{ padding: '4px 0' }}>No tasks yet.</p>
            )}
            {jobTasks.map((task) => (
              <div key={task.id} className={`task-row ${task.completed ? 'done' : ''}`}>
                <span style={{ flex: 1 }}>{task.description}</span>
                <button className="btn-secondary" onClick={() => deleteTask(task.id)} title="Remove this task from the job">Remove</button>
              </div>
            ))}
            <form onSubmit={addTask} style={{ display: 'flex', gap: 8, marginTop: 10 }}>
              <input
                value={newTaskText}
                onChange={(e) => setNewTaskText(e.target.value)}
                placeholder="e.g. Vacuum reception"
                style={{ marginBottom: 0 }}
              />
              <button type="submit" className="btn-primary">Add</button>
            </form>
          </div>

          {selectedJob.series_id && (
            <div className="card" style={{ marginTop: 14, padding: '12px 14px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <div>
                  <p style={{ fontWeight: 600, margin: 0 }}>Recurring series</p>
                  <p style={{ fontSize: 12, color: 'var(--muted)', margin: '2px 0 0' }}>
                    Change the days, time, length or end date for this visit and every one after it. To change who does it, use Remove or Add under Assigned staff.
                  </p>
                </div>
                {!seriesEdit && (
                  <button className="btn-secondary" onClick={openSeriesEditor} title="Change the pattern from this visit onward - earlier visits are kept as they are">
                    Edit this + future
                  </button>
                )}
              </div>
              {seriesEdit && (
                <SeriesEditor
                  series={seriesEdit.series}
                  fromJob={selectedJob}
                  futureJobs={seriesEdit.futureJobs}
                  onSave={applySeriesEdit}
                  onCancel={() => setSeriesEdit(null)}
                />
              )}
            </div>
          )}

          {/* Deleting lives at the foot of the panel in its own bounded area.
              Sat next to Close at the top, the two read as a matching pair of
              ways to dismiss the job. */}
          {isFinished(selectedJob) ? (
            <div className="job-modal-danger">
              <div>
                <p className="job-modal-danger-title">{selectedJob.series_id ? 'Delete future visits' : 'Delete this job'}</p>
                <p className="job-modal-danger-note">
                  This visit is {selectedJob.status}, so it stays on the record and can&apos;t be deleted.
                </p>
              </div>
              {selectedJob.series_id && (
                <div className="job-modal-danger-actions">
                  <button className="btn-secondary" onClick={() => deleteFutureInSeries(selectedJob)} title="Delete every visit after this one in the recurring series - completed and missed ones are kept">
                    Delete future visits
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div className="job-modal-danger">
              <div>
                <p className="job-modal-danger-title">Delete this job</p>
                <p className="job-modal-danger-note">This cannot be undone.</p>
              </div>
              <div className="job-modal-danger-actions">
                {selectedJob.series_id && (
                  <button className="btn-secondary" onClick={() => deleteFutureInSeries(selectedJob)} title="Delete this job and every future one in the recurring series - past ones are kept">
                    Delete this + future
                  </button>
                )}
                <button className="btn-danger" onClick={() => deleteJob(selectedJob)} title="Delete just this one job - this cannot be undone">
                  Delete job
                </button>
              </div>
            </div>
          )}
        </div>
        </div>
      )}
      {showForm && (
        <div className="job-modal-overlay">
        <div className="card job-form-card job-form-modal">
          <div className="job-form-header">
            <h2>{formKind === 'training' ? 'New training' : 'New job'}</h2>
            <button className="job-modal-close" onClick={() => setShowForm(false)} type="button" aria-label="Close" title="Close - keeps what you have filled in">×</button>
          </div>

          <form onSubmit={createJob}>
            <div className="job-form-body">
              {/* Everything below the date is the same either way - who is
                  on it, how long, whether it repeats - so the two kinds
                  share one form and this only swaps the top of it. */}
              <div className="field">
                <label className="field-label">What is this?</label>
                <div className="job-kind-toggle" role="group" aria-label="What is being booked">
                  {[['clean', 'Job for a client'], ['training', 'Training']].map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      className={`job-kind-option ${formKind === value ? 'active' : ''}`}
                      aria-pressed={formKind === value}
                      onClick={() => setFormKind(value)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {formKind === 'training' ? (
                <>
                  <div className="field">
                    <label className="field-label">What the training is</label>
                    <input
                      value={trainingTitle}
                      onChange={(e) => setTrainingTitle(e.target.value)}
                      placeholder="e.g. Fire safety refresher"
                      required
                    />
                  </div>

                  <div className="field-row">
                    <div className="field">
                      <label className="field-label">Where</label>
                      <input
                        value={trainingLocation}
                        onChange={(e) => setTrainingLocation(e.target.value)}
                        placeholder="e.g. Head office"
                      />
                    </div>
                    <div className="field">
                      <label className="field-label">Who's running it</label>
                      <input
                        value={trainingTrainer}
                        onChange={(e) => setTrainingTrainer(e.target.value)}
                        placeholder="e.g. Dan Powell"
                      />
                    </div>
                  </div>

                  <div className="field-row">
                    <div className="field">
                      <label className="field-label">Certificate earned (optional)</label>
                      <input
                        value={trainingCertName}
                        onChange={(e) => setTrainingCertName(e.target.value)}
                        placeholder="e.g. Fire safety"
                      />
                    </div>
                    <div className="field">
                      <label className="field-label">Expires</label>
                      <input
                        type="date"
                        value={trainingCertExpiry}
                        onChange={(e) => setTrainingCertExpiry(e.target.value)}
                        disabled={!trainingCertName.trim()}
                      />
                    </div>
                  </div>
                  {/* Said out loud before it is booked, because it writes to
                      somebody's compliance record without being asked again. */}
                  <p className="saved-addresses-note">
                    {trainingCertName.trim()
                      ? `Everyone who checks in to this session gets "${trainingCertName.trim()}" added to their record when it finishes.`
                      : 'Name a certificate and it goes on the record of everyone who attends. Leave it blank for a toolbox talk.'}
                  </p>
                </>
              ) : (
              <>
              <div className="field">
                <label className="field-label">Client</label>
                <select
                  value={clientId}
                  onChange={(e) => chooseClient(e.target.value)}
                  required
                >
                  <option value="">Select a client</option>
                  {clients.map((c) => (
                    <option key={c.id} value={c.id}>{c.name}</option>
                  ))}
                </select>
              </div>

              <div className="field">
                <label className="field-label">Address</label>
                {clientId ? (
                  <>
                    <AddressAutocomplete
                      value={propertyAddress}
                      onChange={(text) => { setPropertyAddress(text); setPropertyCoords(null); }}
                      onSelect={({ address, lat, lng }) => { setPropertyAddress(address); setPropertyCoords({ lat, lng }); }}
                      placeholder={savedAddresses.length > 0 ? 'Pick a saved address below, or type a new one...' : 'Start typing an address...'}
                    />
                    {savedAddresses.length > 0 ? (
                      <div className="saved-addresses" role="group" aria-label="Saved addresses for this client">
                        <span className="saved-addresses-label">Saved for this client</span>
                        {savedAddresses.map((p) => {
                          const active = p.address === propertyAddress.trim();
                          return (
                            <button
                              key={p.id}
                              type="button"
                              className={`saved-address ${active ? 'active' : ''}`}
                              aria-pressed={active}
                              onClick={() => chooseSavedAddress(p)}
                              title="Use this address"
                            >
                              {p.address}
                            </button>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="saved-addresses-note">No address saved for this client yet - this one will be saved for next time.</p>
                    )}
                  </>
                ) : (
                  <input value="" disabled placeholder="Select a client first" />
                )}
              </div>

              </>
              )}

              <div className="field-row">
                <div className="field">
                  <label className="field-label">Date</label>
                  <input type="date" value={jobDate} onChange={(e) => setJobDate(e.target.value)} required />
                </div>
                <div className="field">
                  <label className="field-label">Time</label>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <select
                      value={jobHour}
                      onChange={(e) => setJobHour(e.target.value)}
                      required
                      style={{ flex: 1.4, marginBottom: 0 }}
                    >
                      <option value="">Hour</option>
                      {HOUR_OPTIONS.map((h) => (
                        <option key={h} value={String(h).padStart(2, '0')}>{formatHour12(h)}</option>
                      ))}
                    </select>
                    <select
                      value={jobMinute}
                      onChange={(e) => setJobMinute(e.target.value)}
                      style={{ flex: 1, marginBottom: 0 }}
                    >
                      {MINUTE_OPTIONS.map((m) => (
                        <option key={m} value={String(m).padStart(2, '0')}>:{String(m).padStart(2, '0')}</option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>

              <div className="field">
                <label className="field-label">Duration</label>
                <div className="duration-chips">
                  {QUICK_DURATIONS.map((mins) => (
                    <button
                      type="button"
                      key={mins}
                      className={`duration-chip ${!useCustomDuration && duration === mins ? 'active' : ''}`}
                      onClick={() => { setDuration(mins); setUseCustomDuration(false); }}
                    >
                      {formatDuration(mins)}
                    </button>
                  ))}
                  <button
                    type="button"
                    className={`duration-chip ${useCustomDuration ? 'active' : ''}`}
                    onClick={() => setUseCustomDuration(true)}
                    title="Enter a length that is not one of the presets"
                  >
                    Custom
                  </button>
                </div>

                {useCustomDuration && (
                  <div className="duration-custom-select">
                    <select value={duration} onChange={(e) => setDuration(Number(e.target.value))}>
                      {DURATION_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>{opt.label}</option>
                      ))}
                    </select>
                  </div>
                )}
              </div>

              {formKind !== 'training' && (
                <div className="field">
                  <label className="field-label">Checklist template (optional)</label>
                  <select value={formTemplateId} onChange={(e) => setFormTemplateId(e.target.value)}>
                    <option value="">No template</option>
                    {templates.map((t) => (
                      <option key={t.id} value={t.id}>{t.name} ({t.job_template_items.length} items)</option>
                    ))}
                  </select>
                </div>
              )}

              <div className="field">
                <label className="field-label">{formKind === 'training' ? 'Who is attending' : 'Cleaners'}</label>
                {cleaners.length === 0 && <p className="empty-state" style={{ padding: '4px 0' }}>No cleaners yet.</p>}
                <div className="duration-chips">
                  {cleaners.map((c) => (
                    <button
                      type="button"
                      key={c.id}
                      className={`duration-chip ${formCleanerIds.includes(c.id) ? 'active' : ''}`}
                      onClick={() => setFormCleanerIds((prev) =>
                        prev.includes(c.id) ? prev.filter((id) => id !== c.id) : [...prev, c.id]
                      )}
                    >
                      {c.full_name || c.id}
                    </button>
                  ))}
                </div>
              </div>

              {formCleanerIds.length >= 2 && (
                <div className="field">
                  <label className="field-label">Hours each</label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, textTransform: 'none', fontWeight: 500, fontSize: 14, color: 'var(--ink)' }}>
                    <input
                      type="checkbox"
                      checked={formSplitByHand}
                      onChange={(e) => { setFormSplitByHand(e.target.checked); setFormHours({}); }}
                      style={{ width: 'auto', margin: 0 }}
                    />
                    Set each person&rsquo;s hours
                  </label>
                  {!formSplitByHand ? (
                    <p style={{ fontSize: 13, color: 'var(--muted)', margin: '6px 0 0' }}>
                      Split evenly: {formatHours(duration / formCleanerIds.length)}h each.
                    </p>
                  ) : (
                    <div style={{ marginTop: 8 }}>
                      {formCleanerIds.map((cid) => (
                        <div key={cid} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                          <span style={{ flex: 1, fontSize: 14 }}>{cleaners.find((c) => c.id === cid)?.full_name || 'Unknown'}</span>
                          <input
                            type="number"
                            min="0"
                            step="0.25"
                            inputMode="decimal"
                            value={formHourValue(cid)}
                            onChange={(e) => setFormHours((prev) => ({ ...prev, [cid]: e.target.value }))}
                            aria-label={`Hours for ${cleaners.find((c) => c.id === cid)?.full_name || 'this cleaner'}`}
                            style={{ width: 90, marginBottom: 0 }}
                          />
                          <span style={{ fontSize: 13, color: 'var(--muted)' }}>h</span>
                        </div>
                      ))}
                      <p style={{
                        fontSize: 13, margin: '4px 0 0',
                        color: Math.round(formHoursTotal * 60) === duration ? 'var(--muted)' : 'var(--wf-overdue)',
                      }}>
                        Adds up to {formatHours(Math.round(formHoursTotal * 60))}h of a {formatHours(duration)}h job
                        {Math.round(formHoursTotal * 60) === duration ? '.' : ' - check this is what you meant.'}
                        {repeatJob ? ' The same hours apply to every repeat.' : ''}
                      </p>
                    </div>
                  )}
                </div>
              )}

              <div className="field">
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, textTransform: 'none', fontWeight: 500, fontSize: 14, color: 'var(--ink)' }}>
                  <input
                    type="checkbox"
                    checked={repeatJob}
                    onChange={(e) => setRepeatJob(e.target.checked)}
                    style={{ width: 'auto', margin: 0 }}
                  />
                  Repeat this job
                </label>

                {repeatJob && (
                  <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--hairline)' }}>
                    <div className="field-row">
                      <div className="field">
                        <label className="field-label">Frequency</label>
                        <select value={recurrenceType} onChange={(e) => setRecurrenceType(e.target.value)}>
                          <option value="daily">Daily</option>
                          <option value="weekly">Weekly</option>
                          <option value="monthly">Monthly</option>
                        </select>
                      </div>
                      <div className="field">
                        <label className="field-label">
                          Every {recurrenceInterval > 1 ? `${recurrenceInterval} ` : ''}
                          {recurrenceType === 'daily' ? `day${recurrenceInterval > 1 ? 's' : ''}` : recurrenceType === 'weekly' ? `week${recurrenceInterval > 1 ? 's' : ''}` : `month${recurrenceInterval > 1 ? 's' : ''}`}
                        </label>
                        <input
                          type="number"
                          min="1"
                          max="52"
                          value={recurrenceInterval}
                          onChange={(e) => setRecurrenceInterval(Math.max(1, Number(e.target.value)))}
                        />
                      </div>
                    </div>

                    {recurrenceType === 'weekly' && (
                      <div className="field">
                        <label className="field-label">On these days</label>
                        <div className="weekday-ticks">
                          {WEEKDAY_OPTIONS.map((w) => (
                            <label key={w.day} className={`weekday-tick ${weeklyDays.includes(w.day) ? 'active' : ''}`} title={w.label}>
                              <input
                                type="checkbox"
                                checked={weeklyDays.includes(w.day)}
                                onChange={() => toggleWeekday(w.day)}
                                aria-label={w.label}
                              />
                              {w.short}
                            </label>
                          ))}
                        </div>
                        {weeklyDays.length === 0 && (
                          <p style={{ fontSize: 12, color: 'var(--wf-coral)', margin: '6px 0 0' }}>Tick at least one day.</p>
                        )}
                      </div>
                    )}

                    <label className="field-label">Ends</label>
                    <div className="field-row">
                      <div className="field">
                        <select value={recurrenceEndMode} onChange={(e) => setRecurrenceEndMode(e.target.value)}>
                          <option value="count">After a number of times</option>
                          <option value="date">On a date</option>
                        </select>
                      </div>
                      <div className="field">
                        {recurrenceEndMode === 'count' ? (
                          <input
                            type="number"
                            min="1"
                            max={MAX_OCCURRENCES}
                            value={recurrenceCount}
                            onChange={(e) => setRecurrenceCount(Math.max(1, Number(e.target.value)))}
                          />
                        ) : (
                          <input
                            type="date"
                            value={recurrenceEndDate}
                            onChange={(e) => setRecurrenceEndDate(e.target.value)}
                            required={repeatJob && recurrenceEndMode === 'date'}
                          />
                        )}
                      </div>
                    </div>
                    {recurrencePreview && (
                      <p style={{ fontSize: 13, color: 'var(--ink)', margin: '0 0 6px', fontWeight: 600 }}>
                        Books {recurrencePreview.count} job{recurrencePreview.count === 1 ? '' : 's'}
                        {recurrencePreview.count > 1 ? `, ${recurrencePreview.first} to ${recurrencePreview.last}` : ` on ${recurrencePreview.first}`}.
                      </p>
                    )}
                    <p style={{ fontSize: 12, color: 'var(--muted)', margin: 0 }}>
                      Capped at {MAX_OCCURRENCES} occurrences. Each one can be moved, reassigned, or deleted individually afterwards.
                    </p>
                  </div>
                )}
              </div>
            </div>

            <div className="job-form-actions">
              <button type="button" className="btn-secondary" onClick={resetForm}>Cancel</button>
              <button type="submit" className="btn-primary" disabled={creatingJob} title="Create this job and notify anyone you have assigned to it">{creatingJob ? 'Booking…' : 'Add job'}</button>
            </div>
          </form>
        </div>
        </div>
      )}

    </div>
  );
}
