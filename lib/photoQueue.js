// Job photos that survive having no signal.
//
// The clock queue (lib/clockQueue.js) fixed the half of this that costs money.
// This is the half that costs evidence: a photo is what settles a complaint
// about whether a room was done, and the moment it can be taken is the moment
// the cleaner is standing in front of the mess. If that upload fails they are
// already driving to the next job, and it is gone.
//
// IndexedDB rather than localStorage, which is the whole reason this was the
// harder half. localStorage stores strings, so a photo would have to be
// base64'd - a third bigger, synchronous on the main thread, and against a
// quota measured in single-digit megabytes that a couple of photos would
// exhaust. IndexedDB stores the Blob as a Blob, off-thread, with room to work
// in.
//
// The rule from the clock queue carries over: what is stored is the moment
// the photo was TAKEN. A photo is evidence about a time as much as a place,
// and one filed under when the signal came back is evidence about nothing.

const DB_NAME = 'wf-photo-queue';
const DB_VERSION = 1;
const STORE = 'pending';

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') return reject(new Error('no indexedDB'));
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'id' });
        // Photos are flushed oldest first, so a job's set arrives in the
        // order it was shot rather than scrambled.
        store.createIndex('takenAt', 'takenAt');
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('indexedDB open failed'));
  });
}

// Every call is wrapped: private browsing, a full disk and a browser with
// storage disabled all throw rather than returning empty, and none of them is
// a reason to stop somebody working.
async function withStore(mode, run) {
  let db;
  try {
    db = await openDb();
  } catch {
    return null;
  }
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const result = run(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(result?.__value ?? result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } catch {
    return null;
  } finally {
    db.close();
  }
}

// The storage path is decided here, at the moment the photo is taken, not
// when it uploads. Same reasoning as the clock queue's client-generated ids:
// a replay writes to the same path and inserts the same row, so a flush that
// half-succeeded cannot produce the photo twice. It also keeps the name
// carrying the time it was taken, which is what somebody scrolling a job's
// photos is reading them by.
export function makePhotoPath(jobId, takenAt, originalName) {
  const stamp = new Date(takenAt).toISOString().replace(/[:.]/g, '-');
  const suffix = Math.random().toString(36).slice(2, 8);
  // Extension goes first, then everything that is not plainly safe. Dots are
  // not on the allowed list: sanitising before stripping left "../" as ".."
  // in the key, which is a traversal-shaped string in a path even though the
  // slashes were already gone. Capped because some cameras name a file after
  // the entire album it came from.
  const safe = (originalName || 'photo')
    .replace(/\.[^.]+$/, '')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 40) || 'photo';
  return `${jobId}/${stamp}-${suffix}-${safe}.jpg`;
}

// How long one photo upload may take before it is treated as failed. One bar
// of signal does not make a request fail, it makes it hang - with no limit
// the button sat on "Sending" for as long as the cleaner was willing to wait,
// and the queue never got the photo. 1600px at 0.75 is a few hundred KB.
export const UPLOAD_TIMEOUT_MS = 25 * 1000;

// Resolves to whatever the promise does, or to { error } once ms has passed.
// The request is not cancelled - supabase-js storage takes no abort signal -
// so a slow one can still land afterwards. Every write here is to a path
// fixed when the photo was taken, so that only ever duplicates work, never
// the photo.
export function withTimeout(promise, ms = UPLOAD_TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ error: new Error('timed out') }), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// True when an upload failed only because the file is already there - a
// replay of one that landed before its photos row could be written, or one
// that timed out and landed anyway. Cleaners may add job photos but not
// overwrite them (0003 has no update policy), so an upsert replay failed RLS
// on every retry, and since the flusher stops at the first failure, one such
// photo held back every photo queued after it, for good.
export function isAlreadyUploaded(error) {
  if (!error) return false;
  if (error.status === 409 || String(error.statusCode) === '409') return true;
  return /already exists|duplicate/i.test(error.message || '');
}

// The job page and the flusher talk through these. Before, a photo queued
// while the phone had signal - the upload was just slow, or the token was
// refreshing after the phone woke - sat there until the flusher's next timer,
// up to a minute later, under a banner telling somebody with full bars to go
// and find signal. Now the page announces it and the flusher picks it up
// straight away; the flusher announces what it sent so the page can swap the
// dimmed "waiting" tile for the real one.
export const PHOTO_QUEUED_EVENT = 'wf:photo-queued';
export const PHOTOS_SENT_EVENT = 'wf:photos-sent';

export function announce(eventName) {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new Event(eventName));
}

// How long to wait before the next try, after `failures` tries in a row have
// left photos behind. Quick at first, because the usual cause with signal is
// one slow request, not a dead connection; backing off to the minute the
// flusher always used once it plainly is the connection.
export const RETRY_DELAYS_MS = [5 * 1000, 10 * 1000, 20 * 1000, 40 * 1000, 60 * 1000];

export function nextRetryDelay(failures) {
  const i = Math.max(0, Math.min(failures, RETRY_DELAYS_MS.length - 1));
  return RETRY_DELAYS_MS[i];
}

export async function queuePhoto({ jobId, blob, path, takenAt, caption }) {
  const entry = { id: path, jobId, blob, path, takenAt, caption: caption || null, queuedAt: new Date().toISOString() };
  const ok = await withStore('readwrite', (store) => { store.put(entry); return true; });
  return ok ? entry : null;
}

export async function pendingPhotos(jobId) {
  const all = await withStore('readonly', (store) => {
    const out = [];
    const request = store.openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      out.push(cursor.value);
      cursor.continue();
    };
    return { __value: out };
  });
  const list = all || [];
  const filtered = jobId ? list.filter((p) => p.jobId === jobId) : list;
  return filtered.sort((a, b) => new Date(a.takenAt) - new Date(b.takenAt));
}

// A photo that failed goes to the back of the line. The flusher stops after
// two failures in a row (that's usually the connection), so before this two
// photos that could never send - a job taken off them, a blob the phone lost -
// sat at the front for good and held back every photo behind them. Staff saw
// "34 photos will keep trying to send" on full wifi.
export async function markPhotoFailed(id, at = new Date().toISOString()) {
  await withStore('readwrite', (store) => {
    const req = store.get(id);
    req.onsuccess = () => {
      const entry = req.result;
      if (entry) store.put({ ...entry, lastFailedAt: at, attempts: (entry.attempts || 0) + 1 });
    };
    return true;
  });
}

// Never-failed photos first, oldest taken first; then the failed ones, the
// one that failed longest ago first.
export function sendOrder(list) {
  return [...list].sort((a, b) => {
    if (!a.lastFailedAt !== !b.lastFailedAt) return a.lastFailedAt ? 1 : -1;
    if (a.lastFailedAt) return new Date(a.lastFailedAt) - new Date(b.lastFailedAt);
    return new Date(a.takenAt) - new Date(b.takenAt);
  });
}

export async function removePhoto(id) {
  await withStore('readwrite', (store) => { store.delete(id); return true; });
}

export async function pendingPhotoCount() {
  return (await pendingPhotos()).length;
}
