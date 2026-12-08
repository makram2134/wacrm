import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RefundRow } from '@/lib/orders/refunds';

const h = vi.hoisted(() => ({
  order: null as { id: string; contact_id: string } | null,
  refunds: [] as RefundRow[],
  createRefund: vi.fn(),
  decideRefund: vi.fn(),
  listRefundsForOrder: vi.fn(),
}));

vi.mock('next/server', () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}));

vi.mock('@/lib/auth/account', () => ({
  requireRole: async () => ({
    accountId: 'acc-1',
    userId: 'user-1',
    role: 'agent',
    supabase: {
      from: () => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              maybeSingle: async () =>
                h.order
                  ? { data: h.order, error: null }
                  : { data: null, error: null },
            }),
          }),
        }),
      }),
    },
  }),
  toErrorResponse: (err: unknown) => ({
    body: { error: err instanceof Error ? err.message : 'error' },
    status: 500,
  }),
}));

vi.mock('@/lib/orders/refunds', () => ({
  REFUND_MANUAL_NOTE:
    'Record-keeping only — send the refund manually; no payment rail is connected.',
  createSupabaseRefundsStore: () => ({
    createRefund: h.createRefund,
    listRefundsForOrder: h.listRefundsForOrder,
    decideRefund: h.decideRefund,
  }),
}));

import { POST, PATCH } from './route';

function makeRefund(overrides: Partial<RefundRow> = {}): RefundRow {
  return {
    id: 'refund-1',
    account_id: 'acc-1',
    order_id: 'order-1',
    contact_id: 'contact-1',
    amount_rs: 100,
    reason: 'wrong service',
    status: 'requested',
    requested_at: '2026-12-08T11:00:00.000Z',
    decided_at: null,
    decided_by: null,
    created_at: '2026-12-08T11:00:00.000Z',
    ...overrides,
  };
}

function requestWith(body: unknown): Request {
  return { json: async () => body } as Request;
}

const params = Promise.resolve({ id: 'order-1' });

describe('POST /api/orders/[id]/refund', () => {
  beforeEach(() => {
    h.order = { id: 'order-1', contact_id: 'contact-1' };
    h.refunds = [];
    h.createRefund.mockReset();
    h.decideRefund.mockReset();
    h.listRefundsForOrder.mockReset();
  });

  it('creates a requested refund and says approving moves no money', async () => {
    const refund = makeRefund();
    h.createRefund.mockResolvedValue(refund);
    const res = await POST(
      requestWith({ amount_rs: 100, reason: 'wrong service' }),
      { params }
    );
    expect(res.status).toBe(201);
    const body = res.body as unknown as { refund: RefundRow; note: string };
    expect(body.refund).toEqual(refund);
    expect(body.note).toMatch(/Record-keeping only/);
    expect(h.createRefund).toHaveBeenCalledWith({
      accountId: 'acc-1',
      orderId: 'order-1',
      contactId: 'contact-1',
      amountRs: 100,
      reason: 'wrong service',
    });
  });

  it('returns 404 when the order does not exist', async () => {
    h.order = null;
    const res = await POST(requestWith({ amount_rs: 100 }), { params });
    expect(res.status).toBe(404);
    expect(h.createRefund).not.toHaveBeenCalled();
  });

  it('returns 400 when amount_rs is not a number', async () => {
    const res = await POST(requestWith({ amount_rs: '100' }), { params });
    expect(res.status).toBe(400);
    expect(h.createRefund).not.toHaveBeenCalled();
  });

  it('returns 400 with the store validation message', async () => {
    h.createRefund.mockRejectedValue(
      new Error('Refund amount cannot exceed the amount due (Rs 300).')
    );
    const res = await POST(requestWith({ amount_rs: 500 }), { params });
    expect(res.status).toBe(400);
    const body = res.body as unknown as { error: string };
    expect(body.error).toMatch(/cannot exceed the amount due/);
  });
});

describe('PATCH /api/orders/[id]/refund', () => {
  beforeEach(() => {
    h.order = { id: 'order-1', contact_id: 'contact-1' };
    h.refunds = [makeRefund()];
    h.createRefund.mockReset();
    h.decideRefund.mockReset();
    h.listRefundsForOrder.mockReset();
    h.listRefundsForOrder.mockImplementation(async () => [...h.refunds]);
  });

  it('approves the refund and stamps the decider', async () => {
    const decided = makeRefund({
      status: 'approved',
      decided_at: '2026-12-08T12:00:00.000Z',
      decided_by: 'user-1',
    });
    h.decideRefund.mockResolvedValue(decided);
    const res = await PATCH(
      requestWith({ refund_id: 'refund-1', status: 'approved' }),
      { params }
    );
    expect(res.status).toBe(200);
    const body = res.body as unknown as { refund: RefundRow; note: string };
    expect(body.refund.status).toBe('approved');
    expect(body.refund.decided_by).toBe('user-1');
    expect(body.note).toMatch(/Record-keeping only/);
    expect(h.decideRefund).toHaveBeenCalledWith(
      'refund-1',
      'approved',
      'user-1'
    );
  });

  it('returns 400 for an invalid status', async () => {
    const res = await PATCH(
      requestWith({ refund_id: 'refund-1', status: 'pending' }),
      { params }
    );
    expect(res.status).toBe(400);
    expect(h.decideRefund).not.toHaveBeenCalled();
  });

  it('returns 404 when the refund is not on this order', async () => {
    const res = await PATCH(
      requestWith({ refund_id: 'refund-other', status: 'approved' }),
      { params }
    );
    expect(res.status).toBe(404);
    expect(h.decideRefund).not.toHaveBeenCalled();
  });

  it('returns 400 when the refund was already decided', async () => {
    h.refunds = [makeRefund({ status: 'rejected' })];
    const res = await PATCH(
      requestWith({ refund_id: 'refund-1', status: 'approved' }),
      { params }
    );
    expect(res.status).toBe(400);
    expect(h.decideRefund).not.toHaveBeenCalled();
  });

  it('returns 404 when the order does not exist', async () => {
    h.order = null;
    const res = await PATCH(
      requestWith({ refund_id: 'refund-1', status: 'approved' }),
      { params }
    );
    expect(res.status).toBe(404);
    expect(h.decideRefund).not.toHaveBeenCalled();
  });
});
