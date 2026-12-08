import { describe, it, expect } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import {
  checkApproval,
  createApprovalRequest,
  decideApprovalRequest,
  discountNeedsApproval,
  isApprovalKind,
  isApprovalStatus,
  listApprovalRequests,
  validateApprovalRequestInput,
} from './approvals';

type Row = Record<string, unknown>;

/**
 * Minimal in-memory PostgREST stand-in supporting the chains
 * approvals.ts drives: select/eq/order/maybeSingle,
 * insert/select/single, update/eq/select/single. A table listed in
 * `missingTables` errors as 42P01.
 */
function createFakeDb(
  tables: Record<string, Row[]>,
  missingTables: Set<string> = new Set(),
): SupabaseClient {
  let seq = 0;
  const db = {
    from(table: string) {
      const filters: ((row: Row) => boolean)[] = [];
      let orderBy: string | null = null;
      let orderAsc = true;
      let pendingInsert: Row | null = null;
      let pendingUpdate: Row | null = null;

      const missing = () =>
        missingTables.has(table)
          ? {
              data: null,
              error: {
                message: `relation "public.${table}" does not exist`,
                code: '42P01',
              },
            }
          : null;

      const builder: Record<string, unknown> = {
        select() {
          return builder;
        },
        eq(col: string, value: unknown) {
          filters.push((row) => row[col] === value);
          return builder;
        },
        order(col: string, opts: { ascending: boolean }) {
          orderBy = col;
          orderAsc = opts.ascending;
          return builder;
        },
        insert(row: Row) {
          pendingInsert = {
            ...row,
            // UUID-shaped so the lib's isUuid guards pass.
            id: `10000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`,
            created_at: new Date().toISOString(),
          };
          return builder;
        },
        update(patch: Row) {
          pendingUpdate = patch;
          return builder;
        },
        async single() {
          const miss = missing();
          if (miss) return miss;
          const rows = tables[table] ?? [];
          if (pendingInsert) {
            const row = pendingInsert;
            pendingInsert = null;
            rows.push(row);
            return { data: row, error: null };
          }
          if (pendingUpdate) {
            const patch = pendingUpdate;
            pendingUpdate = null;
            const found = rows.find((row) =>
              filters.every((fn) => fn(row)),
            );
            if (!found) return { data: null, error: { message: 'not found' } };
            Object.assign(found, patch);
            return { data: found, error: null };
          }
          const found = rows.find((row) => filters.every((fn) => fn(row)));
          return found
            ? { data: found, error: null }
            : { data: null, error: { message: 'not found' } };
        },
        async maybeSingle() {
          const miss = missing();
          if (miss) return miss;
          const rows = tables[table] ?? [];
          const found = rows.find((row) => filters.every((fn) => fn(row)));
          return { data: found ?? null, error: null };
        },
        then(
          resolve: (value: {
            data: Row[] | null;
            error: { message: string; code?: string } | null;
          }) => void,
        ) {
          const miss = missing();
          if (miss) {
            resolve(miss);
            return;
          }
          let rows = (tables[table] ?? []).filter((row) =>
            filters.every((fn) => fn(row)),
          );
          if (orderBy) {
            rows = [...rows].sort((a, b) =>
              orderAsc
                ? String(a[orderBy as string]).localeCompare(
                    String(b[orderBy as string]),
                  )
                : String(b[orderBy as string]).localeCompare(
                    String(a[orderBy as string]),
                  ),
            );
          }
          resolve({ data: rows, error: null });
        },
      };
      return builder;
    },
  };
  return db as unknown as SupabaseClient;
}

const ACCOUNT_ID = '22222222-2222-4222-8222-222222222222';
const ORDER_ID = '33333333-3333-4333-8333-333333333333';
const USER_ID = '44444444-4444-4444-8444-444444444444';

describe('validateApprovalRequestInput', () => {
  it('accepts a refund request with order + amount', () => {
    const result = validateApprovalRequestInput({
      kind: 'refund',
      payload: { order_id: ORDER_ID, amount_rs: 500, reason: 'damaged' },
    });
    expect(result).toEqual({
      ok: true,
      kind: 'refund',
      payload: { order_id: ORDER_ID, amount_rs: 500, reason: 'damaged' },
    });
  });

  it('accepts an order-less discount request', () => {
    const result = validateApprovalRequestInput({
      kind: 'discount',
      payload: { discount_pct: 15 },
    });
    expect(result.ok).toBe(true);
  });

  it('rejects a refund without an order id or amount', () => {
    const noOrder = validateApprovalRequestInput({
      kind: 'refund',
      payload: { amount_rs: 100 },
    });
    expect(noOrder.ok).toBe(false);
    const noAmount = validateApprovalRequestInput({
      kind: 'refund',
      payload: { order_id: ORDER_ID, amount_rs: 0 },
    });
    expect(noAmount.ok).toBe(false);
  });

  it('rejects a discount percentage outside (0, 100]', () => {
    expect(
      validateApprovalRequestInput({
        kind: 'discount',
        payload: { discount_pct: 0 },
      }).ok,
    ).toBe(false);
    expect(
      validateApprovalRequestInput({
        kind: 'discount',
        payload: { discount_pct: 101 },
      }).ok,
    ).toBe(false);
  });

  it('rejects an unknown kind and a non-object payload', () => {
    expect(validateApprovalRequestInput({ kind: 'bribe', payload: {} }).ok).toBe(
      false,
    );
    expect(
      validateApprovalRequestInput({ kind: 'refund', payload: 'nope' }).ok,
    ).toBe(false);
    expect(validateApprovalRequestInput(null).ok).toBe(false);
  });
});

describe('discountNeedsApproval', () => {
  it('needs approval only above the negotiation floor', () => {
    expect(discountNeedsApproval(10, 10)).toBe(false);
    expect(discountNeedsApproval(9, 10)).toBe(false);
    expect(discountNeedsApproval(11, 10)).toBe(true);
  });
});

describe('isApprovalKind / isApprovalStatus', () => {
  it('validates the vocabularies', () => {
    expect(isApprovalKind('refund')).toBe(true);
    expect(isApprovalKind('discount')).toBe(true);
    expect(isApprovalKind('bribe')).toBe(false);
    expect(isApprovalStatus('pending')).toBe(true);
    expect(isApprovalStatus('done')).toBe(false);
  });
});

describe('create / list / decide', () => {
  it('creates a pending request and lists it', async () => {
    const db = createFakeDb({ approval_requests: [] });

    const created = await createApprovalRequest(db, {
      accountId: ACCOUNT_ID,
      requestedBy: USER_ID,
      kind: 'refund',
      payload: { order_id: ORDER_ID, amount_rs: 500 },
    });

    expect(created.status).toBe('pending');
    expect(created.kind).toBe('refund');

    const listed = await listApprovalRequests(db, ACCOUNT_ID);
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe(created.id);

    const pending = await listApprovalRequests(db, ACCOUNT_ID, 'pending');
    expect(pending).toHaveLength(1);
    const approved = await listApprovalRequests(db, ACCOUNT_ID, 'approved');
    expect(approved).toHaveLength(0);
  });

  it('decides a pending request and stamps who/when', async () => {
    const db = createFakeDb({ approval_requests: [] });
    const created = await createApprovalRequest(db, {
      accountId: ACCOUNT_ID,
      requestedBy: USER_ID,
      kind: 'discount',
      payload: { discount_pct: 15 },
    });

    const decided = await decideApprovalRequest(db, {
      accountId: ACCOUNT_ID,
      requestId: created.id,
      decision: 'approved',
      decidedBy: USER_ID,
    });

    expect(decided.status).toBe('approved');
    expect(decided.decided_by).toBe(USER_ID);
    expect(decided.decided_at).not.toBeNull();
  });

  it('refuses to decide an already-decided request (409)', async () => {
    const db = createFakeDb({ approval_requests: [] });
    const created = await createApprovalRequest(db, {
      accountId: ACCOUNT_ID,
      requestedBy: USER_ID,
      kind: 'refund',
      payload: { order_id: ORDER_ID, amount_rs: 100 },
    });
    await decideApprovalRequest(db, {
      accountId: ACCOUNT_ID,
      requestId: created.id,
      decision: 'rejected',
      decidedBy: USER_ID,
    });

    await expect(
      decideApprovalRequest(db, {
        accountId: ACCOUNT_ID,
        requestId: created.id,
        decision: 'approved',
        decidedBy: USER_ID,
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  it('returns 404 for a request from another account', async () => {
    const db = createFakeDb({ approval_requests: [] });
    const created = await createApprovalRequest(db, {
      accountId: ACCOUNT_ID,
      requestedBy: USER_ID,
      kind: 'refund',
      payload: { order_id: ORDER_ID, amount_rs: 100 },
    });

    await expect(
      decideApprovalRequest(db, {
        accountId: '99999999-9999-4999-8999-999999999999',
        requestId: created.id,
        decision: 'approved',
        decidedBy: USER_ID,
      }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('rejects a non-UUID request id with 400', async () => {
    const db = createFakeDb({ approval_requests: [] });
    await expect(
      decideApprovalRequest(db, {
        accountId: ACCOUNT_ID,
        requestId: 'nope',
        decision: 'approved',
        decidedBy: USER_ID,
      }),
    ).rejects.toMatchObject({ status: 400 });
  });
});

describe('checkApproval — the fail-open hook point', () => {
  it('returns approved when an approved request matches kind + order', async () => {
    const db = createFakeDb({ approval_requests: [] });
    const created = await createApprovalRequest(db, {
      accountId: ACCOUNT_ID,
      requestedBy: USER_ID,
      kind: 'refund',
      payload: { order_id: ORDER_ID, amount_rs: 500 },
    });
    await decideApprovalRequest(db, {
      accountId: ACCOUNT_ID,
      requestId: created.id,
      decision: 'approved',
      decidedBy: USER_ID,
    });

    const result = await checkApproval(db, {
      accountId: ACCOUNT_ID,
      kind: 'refund',
      orderId: ORDER_ID,
    });
    expect(result).toEqual({
      approved: true,
      approvalRequestId: created.id,
      failOpen: false,
    });
  });

  it('does not match an approval for a different order', async () => {
    const db = createFakeDb({ approval_requests: [] });
    const created = await createApprovalRequest(db, {
      accountId: ACCOUNT_ID,
      requestedBy: USER_ID,
      kind: 'refund',
      payload: { order_id: ORDER_ID, amount_rs: 500 },
    });
    await decideApprovalRequest(db, {
      accountId: ACCOUNT_ID,
      requestId: created.id,
      decision: 'approved',
      decidedBy: USER_ID,
    });

    const result = await checkApproval(db, {
      accountId: ACCOUNT_ID,
      kind: 'refund',
      orderId: '55555555-5555-4555-8555-555555555555',
    });
    expect(result.approved).toBe(false);
    expect(result.failOpen).toBe(false);
  });

  it('returns not-approved (not fail-open) when no request exists', async () => {
    const db = createFakeDb({ approval_requests: [] });
    const result = await checkApproval(db, {
      accountId: ACCOUNT_ID,
      kind: 'discount',
    });
    expect(result).toEqual({
      approved: false,
      approvalRequestId: null,
      failOpen: false,
    });
  });

  it('returns failOpen when the table does not exist — today’s behaviour survives', async () => {
    const db = createFakeDb({}, new Set(['approval_requests']));
    const result = await checkApproval(db, {
      accountId: ACCOUNT_ID,
      kind: 'refund',
      orderId: ORDER_ID,
    });
    expect(result).toEqual({
      approved: false,
      approvalRequestId: null,
      failOpen: true,
    });
  });
});
