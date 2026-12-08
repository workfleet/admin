import { describe, it, expect, vi, beforeEach } from 'vitest';

// A fake job_assignments table behind the Supabase client: honours
// .eq('cleaner_id'), .in('job_id'), .order() and .range(), and caps every
// request at 1000 rows the way PostgREST does.
const table = { rows: [], requests: [] };

vi.mock('../lib/supabaseClient', () => {
  const from = () => {
    const filters = [];
    const q = {
      select: () => q,
      eq: (col, val) => { filters.push((r) => r[col] === val); return q; },
      in: (col, vals) => { table.requests.push(vals.length); filters.push((r) => vals.includes(r[col])); return q; },
      order: () => q,
      range: (a, b) => {
        const hits = table.rows.filter((r) => filters.every((f) => f(r)));
        return Promise.resolve({ data: hits.slice(a, Math.min(b, a + 999) + 1), error: null });
      },
    };
    return q;
  };
  return { supabase: { from } };
});

const { fetchOwnAssignments, fetchAssigneeCounts } = await import('../lib/hoursWorked');

beforeEach(() => { table.rows = []; table.requests = []; });

describe('fetchOwnAssignments', () => {
  it('returns every job on someone with more than a thousand', async () => {
    // 1,500 past shifts plus next week's: the rota used to stop at 1000
    // and next week was as likely as anything to be the part left off.
    table.rows = Array.from({ length: 1503 }, (_, i) => ({ id: `a${i}`, cleaner_id: 'me', job_id: `j${i}` }));
    table.rows.push({ id: 'other', cleaner_id: 'someone-else', job_id: 'jx' });
    const { data, error } = await fetchOwnAssignments('me', 'job_id');
    expect(error).toBeNull();
    expect(data).toHaveLength(1503);
    expect(data.some((r) => r.cleaner_id !== 'me')).toBe(false);
  });
});

describe('fetchAssigneeCounts', () => {
  it('counts across many jobs without one oversized request', async () => {
    const ids = Array.from({ length: 1200 }, (_, i) => `j${i}`);
    table.rows = ids.flatMap((id, i) => (i % 2
      ? [{ id: `${id}-1`, job_id: id }, { id: `${id}-2`, job_id: id }]
      : [{ id: `${id}-1`, job_id: id }]));
    const counts = await fetchAssigneeCounts(ids);
    expect(counts.j0).toBe(1);
    expect(counts.j1).toBe(2);
    expect(counts.j1199).toBe(2);
    expect(Math.max(...table.requests)).toBeLessThanOrEqual(150);
  });
});
