import { describe, it, expect } from 'vitest';
import {
  MESSAGE_PREFIX,
  clockinScores,
  isMondayInLondon,
  percent,
  previousWeek,
  scoreMessage,
  scorePush,
} from '../lib/clockinScore';

const job = (id, cleaners, extra = {}) => ({
  id, status: 'completed', kind: 'clean', job_assignments: cleaners.map((c) => ({ cleaner_id: c })), ...extra,
});

describe('clockinScores', () => {
  it('counts only real taps, not self-declared check-ins', () => {
    const scores = clockinScores({
      jobs: [job('j1', ['a']), job('j2', ['a']), job('j3', ['a'], { status: 'missed' })],
      checkins: [
        { job_id: 'j1', cleaner_id: 'a', checked_in_at: 'x', self_declared: false },
        { job_id: 'j2', cleaner_id: 'a', checked_in_at: 'x', self_declared: true },
      ],
      recipients: ['a'],
    });
    expect(scores).toEqual([{ cleanerId: 'a', shifts: 3, clockedIn: 1 }]);
  });

  it('scores each person on a shared shift separately', () => {
    const scores = clockinScores({
      jobs: [job('j1', ['a', 'b'])],
      checkins: [{ job_id: 'j1', cleaner_id: 'b', checked_in_at: 'x' }],
      recipients: ['a', 'b'],
    });
    expect(scores).toContainEqual({ cleanerId: 'a', shifts: 1, clockedIn: 0 });
    expect(scores).toContainEqual({ cleanerId: 'b', shifts: 1, clockedIn: 1 });
  });

  it('leaves out excused shifts, training, cancelled jobs and non-recipients', () => {
    const scores = clockinScores({
      jobs: [
        job('j1', ['a']),
        job('j2', ['a'], { kind: 'training' }),
        job('j3', ['a'], { status: 'cancelled' }),
        job('j4', ['a']),
        job('j5', ['z']),
      ],
      outcomes: [{ job_id: 'j4', cleaner_id: 'a' }],
      recipients: ['a'],
    });
    expect(scores).toEqual([{ cleanerId: 'a', shifts: 1, clockedIn: 0 }]);
  });
});

describe('weeks in London time', () => {
  it('knows Monday by London date, not UTC', () => {
    // 23:30 UTC Sunday 31 May 2026 is 00:30 Monday in BST.
    expect(isMondayInLondon(new Date('2026-05-31T23:30:00Z'))).toBe(true);
    expect(isMondayInLondon(new Date('2026-12-01T08:00:00Z'))).toBe(false);
  });

  it('gives last Monday to this Monday, midnight London', () => {
    const w = previousWeek(new Date('2026-12-07T08:00:00Z'));
    expect(w.start.toISOString()).toBe('2026-11-30T00:00:00.000Z');
    expect(w.end.toISOString()).toBe('2026-12-07T00:00:00.000Z');
    const summer = previousWeek(new Date('2026-06-08T08:00:00Z'));
    expect(summer.start.toISOString()).toBe('2026-05-31T23:00:00.000Z');
  });
});

describe('messages', () => {
  const week = previousWeek(new Date('2026-12-07T08:00:00Z'));
  it('starts the bell message with the prefix the server matches on', () => {
    const m = scoreMessage({ shifts: 5, clockedIn: 4 }, week);
    expect(m.startsWith(MESSAGE_PREFIX)).toBe(true);
    expect(m).toContain('4 of 5 shifts (80%)');
    expect(m).toContain('30 Nov – 6 Dec');
  });
  it('puts the percentage in the push title', () => {
    expect(scorePush({ shifts: 1, clockedIn: 1 }, week).title).toBe('Clock-in score: 100%');
    expect(percent({ shifts: 3, clockedIn: 2 })).toBe(67);
  });
});
