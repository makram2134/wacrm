import { describe, it, expect } from 'vitest';
import {
  buildInstallmentPlan,
  createSupabaseInstallmentsStore,
  MAX_INSTALLMENTS,
  MIN_INSTALLMENTS,
} from './installments';

describe('buildInstallmentPlan', () => {
  it('splits evenly with no remainder', () => {
    expect(
      buildInstallmentPlan({
        amountDueRs: 1000,
        count: 4,
        firstDueDate: '2026-12-10',
      })
    ).toEqual([
      { installment_no: 1, amount_rs: 250, due_date: '2026-12-10' },
      { installment_no: 2, amount_rs: 250, due_date: '2027-01-10' },
      { installment_no: 3, amount_rs: 250, due_date: '2027-02-10' },
      { installment_no: 4, amount_rs: 250, due_date: '2027-03-10' },
    ]);
  });

  it('puts the whole-rupee remainder on the last installment', () => {
    const plan = buildInstallmentPlan({ amountDueRs: 1000, count: 3 });
    expect(plan.map((p) => p.amount_rs)).toEqual([333, 333, 334]);
    expect(plan.reduce((sum, p) => sum + p.amount_rs, 0)).toBe(1000);
  });

  it('puts remainder pennies on the last installment', () => {
    const plan = buildInstallmentPlan({ amountDueRs: 1000.5, count: 3 });
    expect(plan.map((p) => p.amount_rs)).toEqual([333, 333, 334.5]);
    expect(plan.reduce((sum, p) => sum + p.amount_rs, 0)).toBe(1000.5);
  });

  it('returns null due dates when no first due date is given', () => {
    const plan = buildInstallmentPlan({ amountDueRs: 500, count: 2 });
    expect(plan.every((p) => p.due_date === null)).toBe(true);
  });

  it('clamps month-end due dates (Jan 31 -> Feb 28)', () => {
    const plan = buildInstallmentPlan({
      amountDueRs: 600,
      count: 3,
      firstDueDate: '2026-01-31',
    });
    expect(plan.map((p) => p.due_date)).toEqual([
      '2026-01-31',
      '2026-02-28',
      '2026-03-31',
    ]);
  });

  it('rejects counts outside 2..12', () => {
    expect(() =>
      buildInstallmentPlan({ amountDueRs: 500, count: MIN_INSTALLMENTS - 1 })
    ).toThrow('whole number from 2 to 12');
    expect(() =>
      buildInstallmentPlan({ amountDueRs: 500, count: MAX_INSTALLMENTS + 1 })
    ).toThrow('whole number from 2 to 12');
    expect(() =>
      buildInstallmentPlan({ amountDueRs: 500, count: 2.5 })
    ).toThrow('whole number from 2 to 12');
  });

  it('rejects a non-positive amount due', () => {
    expect(() => buildInstallmentPlan({ amountDueRs: 0, count: 2 })).toThrow(
      'amount due must be greater than 0'
    );
    expect(() => buildInstallmentPlan({ amountDueRs: -100, count: 2 })).toThrow(
      'amount due must be greater than 0'
    );
  });

  it('rejects a malformed first due date', () => {
    expect(() =>
      buildInstallmentPlan({
        amountDueRs: 500,
        count: 2,
        firstDueDate: '10 Dec 2026',
      })
    ).toThrow('first due date must be a YYYY-MM-DD date');
  });
});

// --- In-memory fake Supabase ----------------------------------

type Row = Record<string, unknown>;

interface InstallmentsState {
  rows: Row[];
  missingTable?: boolean;
}

function fakeSupabase(state: InstallmentsState) {
  function query() {
    const filters: [string, unknown][] = [];
    let op: 'select' | 'insert' | 'update' = 'select';
    let inserted: Row[] = [];
    let updates: Row = {};

    const q: Record<string, unknown> = {
      select: () => q,
      eq: (col: string, val: unknown) => {
        filters.push([col, val]);
        return q;
      },
      order: () => q,
      insert: (rows: Row[]) => {
        op = 'insert';
        inserted = rows;
        return q;
      },
      update: (row: Row) => {
        op = 'update';
        updates = row;
        return q;
      },
      maybeSingle: async () => {
        if (state.missingTable) {
          return {
            data: null,
            error: { code: '42P01', message: 'relation does not exist' },
          };
        }
        if (op === 'update') {
          const match = state.rows.find((r) =>
            filters.every(([col, val]) => r[col] === val)
          );
          if (!match) return { data: null, error: null };
          Object.assign(match, updates);
          return { data: match, error: null };
        }
        return { data: null, error: null };
      },
      then: (
        onFulfilled: (v: { data: unknown; error: unknown }) => unknown
      ) => {
        if (state.missingTable) {
          return Promise.resolve({
            data: null,
            error: { code: '42P01', message: 'relation does not exist' },
          }).then(onFulfilled);
        }
        if (op === 'insert') {
          const created = inserted.map((row, i) => ({
            ...row,
            id: `inst-${state.rows.length + i + 1}`,
            created_at: '2026-12-08T00:00:00Z',
          }));
          state.rows.push(...created);
          return Promise.resolve({ data: created, error: null }).then(
            onFulfilled
          );
        }
        const rows = state.rows
          .filter((r) => filters.every(([col, val]) => r[col] === val))
          .sort(
            (a, b) =>
              Number(a.installment_no ?? 0) - Number(b.installment_no ?? 0)
          );
        return Promise.resolve({ data: rows, error: null }).then(onFulfilled);
      },
    };
    return q;
  }

  return { from: () => query() } as never;
}

describe('createSupabaseInstallmentsStore', () => {
  it('createPlan inserts the plan and listForOrder returns it in order', async () => {
    const state: InstallmentsState = { rows: [] };
    const store = createSupabaseInstallmentsStore(fakeSupabase(state));
    const items = buildInstallmentPlan({
      amountDueRs: 1000,
      count: 3,
      firstDueDate: '2026-12-10',
    });
    const created = await store.createPlan('acc-1', 'ord-1', items);
    expect(created.map((r) => r.amount_rs)).toEqual([333, 333, 334]);
    expect(created.every((r) => r.status === 'pending')).toBe(true);
    const listed = await store.listForOrder('acc-1', 'ord-1');
    expect(listed.map((r) => r.installment_no)).toEqual([1, 2, 3]);
  });

  it('listForOrder returns [] when no plan exists', async () => {
    const state: InstallmentsState = { rows: [] };
    const store = createSupabaseInstallmentsStore(fakeSupabase(state));
    expect(await store.listForOrder('acc-1', 'ord-1')).toEqual([]);
  });

  it('markPaid flips pending -> paid and stamps paid_at', async () => {
    const state: InstallmentsState = {
      rows: [
        {
          id: 'inst-1',
          account_id: 'acc-1',
          order_id: 'ord-1',
          installment_no: 1,
          amount_rs: 500,
          due_date: null,
          status: 'pending',
          paid_at: null,
        },
      ],
    };
    const store = createSupabaseInstallmentsStore(fakeSupabase(state));
    const paid = await store.markPaid('acc-1', 'inst-1');
    expect(paid?.status).toBe('paid');
    expect(paid?.paid_at).toBeTruthy();
  });

  it('markPaid returns null for an already-paid installment', async () => {
    const state: InstallmentsState = {
      rows: [
        {
          id: 'inst-1',
          account_id: 'acc-1',
          order_id: 'ord-1',
          installment_no: 1,
          amount_rs: 500,
          due_date: null,
          status: 'paid',
          paid_at: '2026-12-08T00:00:00Z',
        },
      ],
    };
    const store = createSupabaseInstallmentsStore(fakeSupabase(state));
    expect(await store.markPaid('acc-1', 'inst-1')).toBeNull();
  });

  it('markPaid returns null for a missing installment', async () => {
    const state: InstallmentsState = { rows: [] };
    const store = createSupabaseInstallmentsStore(fakeSupabase(state));
    expect(await store.markPaid('acc-1', 'nope')).toBeNull();
  });

  it('listForOrder tolerates a missing table', async () => {
    const state: InstallmentsState = { rows: [], missingTable: true };
    const store = createSupabaseInstallmentsStore(fakeSupabase(state));
    expect(await store.listForOrder('acc-1', 'ord-1')).toEqual([]);
    expect(await store.markPaid('acc-1', 'inst-1')).toBeNull();
  });
});
