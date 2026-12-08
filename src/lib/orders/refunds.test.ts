import { describe, it, expect } from 'vitest'
import {
  createSupabaseRefundsStore,
  REFUND_MANUAL_NOTE,
  validateRefundRequest,
  type RefundRow,
  type RefundsStore,
} from './refunds'

describe('validateRefundRequest', () => {
  it('accepts a valid request', () => {
    expect(
      validateRefundRequest({
        amountRs: 100,
        amountDueRs: 300,
        hasOpenRefund: false,
        reason: 'wrong service delivered',
      })
    ).toBeNull()
  })

  it('accepts a refund equal to the full amount due', () => {
    expect(
      validateRefundRequest({
        amountRs: 300,
        amountDueRs: 300,
        hasOpenRefund: false,
      })
    ).toBeNull()
  })

  it('accepts a request with no reason (reason is optional)', () => {
    expect(
      validateRefundRequest({
        amountRs: 50,
        amountDueRs: 300,
        hasOpenRefund: false,
      })
    ).toBeNull()
  })

  it('rejects zero and negative amounts', () => {
    expect(
      validateRefundRequest({
        amountRs: 0,
        amountDueRs: 300,
        hasOpenRefund: false,
      })
    ).toMatch(/greater than Rs 0/)
    expect(
      validateRefundRequest({
        amountRs: -50,
        amountDueRs: 300,
        hasOpenRefund: false,
      })
    ).toMatch(/greater than Rs 0/)
  })

  it('rejects non-numeric amounts', () => {
    expect(
      validateRefundRequest({
        amountRs: NaN,
        amountDueRs: 300,
        hasOpenRefund: false,
      })
    ).toMatch(/valid refund amount/)
  })

  it('rejects amounts above the amount due', () => {
    expect(
      validateRefundRequest({
        amountRs: 301,
        amountDueRs: 300,
        hasOpenRefund: false,
      })
    ).toMatch(/cannot exceed the amount due/)
  })

  it('rejects a second open refund on the same order', () => {
    expect(
      validateRefundRequest({
        amountRs: 100,
        amountDueRs: 300,
        hasOpenRefund: true,
      })
    ).toMatch(/already requested/)
  })
})

describe('REFUND_MANUAL_NOTE', () => {
  it('says approving moves no money', () => {
    expect(REFUND_MANUAL_NOTE).toMatch(/Record-keeping only/)
    expect(REFUND_MANUAL_NOTE).toMatch(/no payment rail is connected/)
  })
})

// --- Supabase store: fake client -------------------------------

interface FakeTableState {
  orders: Record<string, unknown>[]
  refunds: Record<string, unknown>[]
}

type QueryOutcome = { data: unknown; error: unknown }

class FakeQuery {
  private table: string
  private state: FakeTableState
  private filters: ((row: Record<string, unknown>) => boolean)[] = []
  private insertRow: Record<string, unknown> | null = null
  private updatePatch: Record<string, unknown> | null = null
  private tableError: unknown = null

  constructor(table: string, state: FakeTableState) {
    this.table = table
    this.state = state
  }

  select() {
    return this
  }

  eq(column: string, value: unknown) {
    this.filters.push((row) => row[column] === value)
    return this
  }

  order() {
    return this
  }

  insert(row: Record<string, unknown>) {
    this.insertRow = row
    return this
  }

  update(patch: Record<string, unknown>) {
    this.updatePatch = patch
    return this
  }

  maybeSingle(): Promise<QueryOutcome> {
    return Promise.resolve(this.runSingle(true))
  }

  single(): Promise<QueryOutcome> {
    return Promise.resolve(this.runSingle(false))
  }

  /** Missing-table error to return for every refunds query. */
  failTable(error: unknown) {
    this.tableError = error
    return this
  }

  private rows(): Record<string, unknown>[] {
    return this.table === 'orders' ? this.state.orders : this.state.refunds
  }

  private runSingle(maybe: boolean): QueryOutcome {
    if (this.tableError) return { data: null, error: this.tableError }
    if (this.insertRow) {
      const row = {
        ...this.insertRow,
        id: `refund-${this.state.refunds.length + 1}`,
        requested_at: '2026-12-08T12:00:00.000Z',
        decided_at: null,
        decided_by: null,
        created_at: '2026-12-08T12:00:00.000Z',
      }
      this.state.refunds.push(row)
      return { data: row, error: null }
    }
    if (this.updatePatch) {
      const target = this.rows().find((row) =>
        this.filters.every((f) => f(row))
      )
      if (!target) return { data: null, error: { message: 'not found' } }
      Object.assign(target, this.updatePatch)
      return { data: target, error: null }
    }
    const found = this.rows().filter((row) => this.filters.every((f) => f(row)))
    if (found.length === 0) {
      return maybe
        ? { data: null, error: null }
        : { data: null, error: { message: 'not found' } }
    }
    return { data: found[0], error: null }
  }

  then(resolve: (v: QueryOutcome) => void, reject: (e: unknown) => void) {
    try {
      if (this.tableError) {
        resolve({ data: null, error: this.tableError })
        return
      }
      resolve({
        data: this.rows().filter((r) => this.filters.every((f) => f(r))),
        error: null,
      })
    } catch (e) {
      reject(e)
    }
  }
}

function createFakeSupabase(state: FakeTableState) {
  const tableErrors = new Map<string, unknown>()
  return {
    __state: state,
    failTable(table: string, error: unknown) {
      tableErrors.set(table, error)
    },
    from(table: string) {
      const q = new FakeQuery(table, state)
      const err = tableErrors.get(table)
      if (err) q.failTable(err)
      return q as never
    },
  }
}

function makeOrderRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'order-1',
    account_id: 'acc-1',
    total_rs: 300,
    discount_rs: 0,
    wallet_deducted_rs: 0,
    ...overrides,
  }
}

function seedStore(): {
  store: RefundsStore
  state: FakeTableState
  client: ReturnType<typeof createFakeSupabase>
} {
  const state: FakeTableState = {
    orders: [makeOrderRow()],
    refunds: [],
  }
  const client = createFakeSupabase(state)
  const store = createSupabaseRefundsStore(client as never)
  return { store, state, client }
}

describe('createSupabaseRefundsStore', () => {
  it('creates a requested refund within the amount due', async () => {
    const { store, state } = seedStore()
    const refund = await store.createRefund({
      accountId: 'acc-1',
      orderId: 'order-1',
      contactId: 'contact-1',
      amountRs: 100,
      reason: 'wrong service',
    })
    expect(refund.status).toBe('requested')
    expect(refund.amount_rs).toBe(100)
    expect(refund.reason).toBe('wrong service')
    expect(state.refunds).toHaveLength(1)
  })

  it('caps the amount at total - discount - wallet', async () => {
    // Discounted + wallet-paid order: due = 1000 - 100 - 150 = 750.
    const client = createFakeSupabase({
      orders: [
        makeOrderRow({
          total_rs: 1000,
          discount_rs: 100,
          wallet_deducted_rs: 150,
        }),
      ],
      refunds: [],
    })
    const store = createSupabaseRefundsStore(client as never)
    await expect(
      store.createRefund({
        accountId: 'acc-1',
        orderId: 'order-1',
        contactId: 'contact-1',
        amountRs: 751,
      })
    ).rejects.toThrow(/cannot exceed the amount due/)
  })

  it('rejects a second requested refund while one is open', async () => {
    const { store, state } = seedStore()
    state.refunds.push({
      id: 'refund-1',
      account_id: 'acc-1',
      order_id: 'order-1',
      contact_id: 'contact-1',
      amount_rs: 50,
      reason: null,
      status: 'requested',
      requested_at: '2026-12-08T11:00:00.000Z',
      decided_at: null,
      decided_by: null,
      created_at: '2026-12-08T11:00:00.000Z',
    })
    await expect(
      store.createRefund({
        accountId: 'acc-1',
        orderId: 'order-1',
        contactId: 'contact-1',
        amountRs: 50,
      })
    ).rejects.toThrow(/already requested/)
  })

  it('allows a new refund after the previous one was decided', async () => {
    const { store, state } = seedStore()
    state.refunds.push({
      id: 'refund-1',
      account_id: 'acc-1',
      order_id: 'order-1',
      contact_id: 'contact-1',
      amount_rs: 50,
      reason: null,
      status: 'rejected',
      requested_at: '2026-12-08T11:00:00.000Z',
      decided_at: '2026-12-08T11:30:00.000Z',
      decided_by: 'user-1',
      created_at: '2026-12-08T11:00:00.000Z',
    })
    const refund = await store.createRefund({
      accountId: 'acc-1',
      orderId: 'order-1',
      contactId: 'contact-1',
      amountRs: 50,
    })
    expect(refund.status).toBe('requested')
  })

  it('throws a clear error for an unknown order', async () => {
    const { store } = seedStore()
    await expect(
      store.createRefund({
        accountId: 'acc-1',
        orderId: 'order-missing',
        contactId: 'contact-1',
        amountRs: 50,
      })
    ).rejects.toThrow(/Order not found/)
  })

  it('lists refunds for an order, newest first', async () => {
    const { store, state } = seedStore()
    const row = (
      id: string,
      status: RefundRow['status']
    ): Record<string, unknown> => ({
      id,
      account_id: 'acc-1',
      order_id: 'order-1',
      contact_id: 'contact-1',
      amount_rs: 50,
      reason: null,
      status,
      requested_at: '2026-12-08T11:00:00.000Z',
      decided_at: null,
      decided_by: null,
      created_at: '2026-12-08T11:00:00.000Z',
    })
    state.refunds.push(
      row('refund-1', 'approved'),
      row('refund-2', 'requested')
    )
    const list = await store.listRefundsForOrder('order-1')
    expect(list).toHaveLength(2)
    expect(list.map((r) => r.id)).toEqual(['refund-1', 'refund-2'])
  })

  it('listRefundsForOrder returns [] when the refunds table is missing', async () => {
    const { store, client } = seedStore()
    client.failTable('refunds', {
      code: '42P01',
      message: 'relation "public.refunds" does not exist',
    })
    await expect(store.listRefundsForOrder('order-1')).resolves.toEqual([])
  })

  it('decideRefund approves and stamps decided_at + decided_by', async () => {
    const { store, state } = seedStore()
    state.refunds.push({
      id: 'refund-1',
      account_id: 'acc-1',
      order_id: 'order-1',
      contact_id: 'contact-1',
      amount_rs: 50,
      reason: null,
      status: 'requested',
      requested_at: '2026-12-08T11:00:00.000Z',
      decided_at: null,
      decided_by: null,
      created_at: '2026-12-08T11:00:00.000Z',
    })
    const decided = await store.decideRefund('refund-1', 'approved', 'user-9')
    expect(decided.status).toBe('approved')
    expect(decided.decided_by).toBe('user-9')
    expect(decided.decided_at).toBeTruthy()
  })

  it('decideRefund rejects an invalid status', async () => {
    const { store } = seedStore()
    await expect(
      store.decideRefund('refund-1', 'pending' as never, 'user-9')
    ).rejects.toThrow(/approved or rejected/)
  })
})
