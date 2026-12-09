import { describe, it, expect } from 'vitest';
import { sendOrder } from '../lib/photoQueue';

describe('sendOrder', () => {
  it('puts photos that failed behind ones that have not', () => {
    const q = [
      { id: 'bad1', takenAt: '2026-12-09T08:00:00Z', lastFailedAt: '2026-12-09T09:00:00Z' },
      { id: 'bad2', takenAt: '2026-12-09T08:01:00Z', lastFailedAt: '2026-12-09T08:30:00Z' },
      { id: 'b', takenAt: '2026-12-09T08:05:00Z' },
      { id: 'a', takenAt: '2026-12-09T08:02:00Z' },
    ];
    expect(sendOrder(q).map((p) => p.id)).toEqual(['a', 'b', 'bad2', 'bad1']);
  });
});
