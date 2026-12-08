import { describe, it, expect } from 'vitest';
import { applyWalletToOrder, createSupabaseWalletStore } from './wallet';

describe('applyWalletToOrder', () => {
  it('deducts the full amount due when the balance covers it', () => {
    expect(applyWalletToOrder({ balanceRs: 500, amountDueRs: 300 })).toEqual({
      deductRs: 300,
      remainingDueRs: 0,
    });
  });

  it('deducts only the balance when it is smaller than the amount due', () => {
    expect(applyWalletToOrder({ balanceRs: 120, amountDueRs: 500 })).toEqual({
      deductRs: 120,
      remainingDueRs: 380,
    });
  });

  it('deducts nothing when the balance or the amount due is zero', () => {
    expect(applyWalletToOrder({ balanceRs: 0, amountDueRs: 500 })).toEqual({
      deductRs: 0,
      remainingDueRs: 500,
    });
    expect(applyWalletToOrder({ balanceRs: 500, amountDueRs: 0 })).toEqual({
      deductRs: 0,
      remainingDueRs: 0,
    });
  });

  it('treats negative inputs as zero', () => {
    expect(applyWalletToOrder({ balanceRs: -50, amountDueRs: 100 })).toEqual({
      deductRs: 0,
      remainingDueRs: 100,
    });
  });
});

// --- In-memory fake Supabase ----------------------------------
// Holds wallet_balances as a map and wallet_transactions as an
// array; the chain supports the calls the store makes
// (select/eq/maybeSingle, insert, upsert, order, thenable await).

type Row = Record<string, unknown>;

interface WalletState {
  balances: Map<string, number>;
  transactions: Row[];
  missingTable?: string;
}

function fakeSupabase(state: WalletState) {
  function query(table: string) {
    const filters: [string, unknown][] = [];
    let op: 'select' | 'insert' | 'upsert' = 'select';
    let inserted: Row[] = [];
    let upserted: Row | null = null;

    const q: Record<string, unknown> = {
      select: () => q,
      eq: (col: string, val: unknown) => {
        filters.push([col, val]);
        return q;
      },
      order: () => q,
      insert: (rows: Row | Row[]) => {
        op = 'insert';
        inserted = Array.isArray(rows) ? rows : [rows];
        return q;
      },
      upsert: (row: Row) => {
        op = 'upsert';
        upserted = row;
        return q;
      },
      maybeSingle: async () => {
        if (state.missingTable === table) {
          return {
            data: null,
            error: { code: '42P01', message: 'relation does not exist' },
          };
        }
        if (table === 'wallet_balances') {
          const contactId = filters.find(([c]) => c === 'contact_id')?.[1];
          const key = String(contactId);
          if (!state.balances.has(key)) return { data: null, error: null };
          return { data: { balance_rs: state.balances.get(key) }, error: null };
        }
        return { data: null, error: null };
      },
      then: (
        onFulfilled: (v: { data: unknown; error: unknown }) => unknown
      ) => {
        if (state.missingTable === table) {
          return Promise.resolve({
            data: null,
            error: { code: '42P01', message: 'relation does not exist' },
          }).then(onFulfilled);
        }
        if (op === 'insert' && table === 'wallet_transactions') {
          for (const row of inserted) {
            state.transactions.push({
              ...row,
              id: `tx-${state.transactions.length + 1}`,
              created_at: '2026-12-08T00:00:00Z',
            });
          }
          return Promise.resolve({ data: null, error: null }).then(onFulfilled);
        }
        if (op === 'upsert' && table === 'wallet_balances' && upserted) {
          state.balances.set(
            String(upserted.contact_id),
            Number(upserted.balance_rs)
          );
          return Promise.resolve({ data: null, error: null }).then(onFulfilled);
        }
        if (table === 'wallet_transactions') {
          const contactId = filters.find(([c]) => c === 'contact_id')?.[1];
          const rows = state.transactions.filter(
            (t) => t.contact_id === contactId
          );
          return Promise.resolve({ data: rows, error: null }).then(onFulfilled);
        }
        return Promise.resolve({ data: [], error: null }).then(onFulfilled);
      },
    };
    return q;
  }

  return { from: (table: string) => query(table) } as never;
}

describe('createSupabaseWalletStore', () => {
  it('topUp adds credit and records a topup transaction', async () => {
    const state: WalletState = { balances: new Map(), transactions: [] };
    const store = createSupabaseWalletStore(fakeSupabase(state));
    const next = await store.topUp('acc-1', 'c-1', 250, 'cash received');
    expect(next).toBe(250);
    expect(state.balances.get('c-1')).toBe(250);
    expect(state.transactions).toHaveLength(1);
    expect(state.transactions[0]).toMatchObject({
      type: 'topup',
      amount_rs: 250,
      note: 'cash received',
    });
  });

  it('deduct spends credit, records the order and lowers the balance', async () => {
    const state: WalletState = {
      balances: new Map([['c-1', 500]]),
      transactions: [],
    };
    const store = createSupabaseWalletStore(fakeSupabase(state));
    const next = await store.deduct('acc-1', 'c-1', 200, 'ord-1');
    expect(next).toBe(300);
    expect(state.balances.get('c-1')).toBe(300);
    expect(state.transactions[0]).toMatchObject({
      type: 'deduction',
      amount_rs: 200,
      order_id: 'ord-1',
    });
  });

  it('deduct refuses when the balance is too low and writes nothing', async () => {
    const state: WalletState = {
      balances: new Map([['c-1', 100]]),
      transactions: [],
    };
    const store = createSupabaseWalletStore(fakeSupabase(state));
    await expect(store.deduct('acc-1', 'c-1', 150)).rejects.toThrow(
      'insufficient wallet balance'
    );
    expect(state.balances.get('c-1')).toBe(100);
    expect(state.transactions).toHaveLength(0);
  });

  it('adjust sets an absolute balance and records the delta', async () => {
    const state: WalletState = {
      balances: new Map([['c-1', 500]]),
      transactions: [],
    };
    const store = createSupabaseWalletStore(fakeSupabase(state));
    const next = await store.adjust('acc-1', 'c-1', 350, 'correction');
    expect(next).toBe(350);
    expect(state.balances.get('c-1')).toBe(350);
    expect(state.transactions[0]).toMatchObject({
      type: 'adjustment',
      amount_rs: 150,
      note: 'correction',
    });
  });

  it('adjust to the current balance writes no transaction', async () => {
    const state: WalletState = {
      balances: new Map([['c-1', 500]]),
      transactions: [],
    };
    const store = createSupabaseWalletStore(fakeSupabase(state));
    expect(await store.adjust('acc-1', 'c-1', 500)).toBe(500);
    expect(state.transactions).toHaveLength(0);
  });

  it('adjust upward records the positive delta', async () => {
    const state: WalletState = {
      balances: new Map([['c-1', 100]]),
      transactions: [],
    };
    const store = createSupabaseWalletStore(fakeSupabase(state));
    expect(await store.adjust('acc-1', 'c-1', 400)).toBe(400);
    expect(state.transactions[0]).toMatchObject({
      type: 'adjustment',
      amount_rs: 300,
    });
  });

  it('rejects non-positive top-up and deduction amounts', async () => {
    const state: WalletState = { balances: new Map(), transactions: [] };
    const store = createSupabaseWalletStore(fakeSupabase(state));
    await expect(store.topUp('acc-1', 'c-1', 0)).rejects.toThrow(
      'greater than 0'
    );
    await expect(store.deduct('acc-1', 'c-1', -10)).rejects.toThrow(
      'greater than 0'
    );
    await expect(store.adjust('acc-1', 'c-1', -1)).rejects.toThrow(
      '0 or greater'
    );
  });

  it('reads tolerate a missing table: balance 0, no transactions', async () => {
    const state: WalletState = {
      balances: new Map(),
      transactions: [],
      missingTable: 'wallet_balances',
    };
    const store = createSupabaseWalletStore(fakeSupabase(state));
    expect(await store.getBalance('acc-1', 'c-1')).toBe(0);
    const missingTx: WalletState = {
      balances: new Map(),
      transactions: [],
      missingTable: 'wallet_transactions',
    };
    const store2 = createSupabaseWalletStore(fakeSupabase(missingTx));
    expect(await store2.listTransactions('acc-1', 'c-1')).toEqual([]);
  });

  it('listTransactions returns the contact ledger newest first', async () => {
    const state: WalletState = {
      balances: new Map(),
      transactions: [
        { id: 'tx-1', contact_id: 'c-1', type: 'topup', amount_rs: 100 },
        { id: 'tx-2', contact_id: 'c-2', type: 'topup', amount_rs: 50 },
        { id: 'tx-3', contact_id: 'c-1', type: 'deduction', amount_rs: 40 },
      ],
    };
    const store = createSupabaseWalletStore(fakeSupabase(state));
    const rows = await store.listTransactions('acc-1', 'c-1');
    expect(rows.map((r) => r.id)).toEqual(['tx-1', 'tx-3']);
  });
});
