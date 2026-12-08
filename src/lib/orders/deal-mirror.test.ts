import { describe, it, expect } from 'vitest'
import {
  mirrorOrderToDeal,
  syncOrderDealOnStatusChange,
  orderDealNote,
  type DealMirrorStore,
  type DealRow,
  type StageRow,
} from './deal-mirror'
import type { Order } from './types'

function makeOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: 'order-1',
    account_id: 'account-1',
    user_id: 'user-1',
    contact_id: 'contact-1',
    conversation_id: 'conv-1',
    service_name: 'TikTok 1000 Likes',
    service_category: 'TikTok',
    quantity: 2,
    unit_price_rs: 150,
    total_rs: 300,
    status: 'order_placed',
    discount_rs: 0,
    discount_reason: null,
    promo_code: null,
    bundle_id: null,
    payment_proof_message_id: null,
    payment_proof_at: null,
    created_at: '2026-12-08T00:00:00.000Z',
    updated_at: '2026-12-08T00:00:00.000Z',
    ...overrides,
  }
}

function createFakeStore(
  opts: { pipeline?: boolean; seedStages?: StageRow[] } = {},
): DealMirrorStore & {
  deals: Array<{ id: string; stage_id: string; status: string; notes: string; value: number }>
  stages: StageRow[]
  createdStages: string[]
} {
  const fake: DealMirrorStore & {
    deals: Array<{ id: string; stage_id: string; status: string; notes: string; value: number }>
    stages: StageRow[]
    createdStages: string[]
  } = {
    deals: [],
    stages: opts.seedStages ?? [
      { id: 'stage-new-lead', name: 'New Lead', position: 0 },
      { id: 'stage-won', name: 'Won', position: 4 },
    ],
    createdStages: [],
    async getDefaultPipeline() {
      return opts.pipeline === false ? null : { id: 'pipeline-1' }
    },
    async getStages() {
      return [...fake.stages]
    },
    async createStage(_pipelineId, stage) {
      fake.createdStages.push(stage.name)
      const row: StageRow = {
        id: `stage-${stage.name.toLowerCase().replace(/\s+/g, '-')}`,
        name: stage.name,
        position: stage.position,
      }
      fake.stages.push(row)
      return row
    },
    async getDealByNote(_accountId, note) {
      const found = fake.deals.find((d) => d.notes === note)
      return found ? { id: found.id } : null
    },
    async insertDeal(deal): Promise<DealRow> {
      const row = {
        id: `deal-${fake.deals.length + 1}`,
        stage_id: deal.stage_id,
        status: deal.status,
        notes: deal.notes,
        value: deal.value,
      }
      fake.deals.push(row)
      return { id: row.id }
    },
    async updateDeal(dealId, patch) {
      const deal = fake.deals.find((d) => d.id === dealId)
      if (!deal) throw new Error('deal not found')
      if (patch.stage_id) deal.stage_id = patch.stage_id
      if (patch.status) deal.status = patch.status
    },
  }
  return fake
}

describe('mirrorOrderToDeal', () => {
  it('creates a deal in the Order Placed stage, creating the stage first', async () => {
    const store = createFakeStore()
    const deal = await mirrorOrderToDeal(store, {
      accountId: 'account-1',
      userId: 'user-1',
      order: makeOrder(),
    })
    expect(deal).not.toBeNull()
    expect(store.createdStages).toEqual(['Order Placed'])
    expect(store.deals).toHaveLength(1)
    expect(store.deals[0]).toMatchObject({
      stage_id: 'stage-order-placed',
      status: 'open',
      notes: orderDealNote('order-1'),
      value: 300,
    })
  })

  it('reuses an existing Order Placed stage instead of creating one', async () => {
    const store = createFakeStore({
      seedStages: [
        { id: 'stage-order-placed', name: 'Order Placed', position: 5 },
      ],
    })
    await mirrorOrderToDeal(store, {
      accountId: 'account-1',
      userId: 'user-1',
      order: makeOrder(),
    })
    expect(store.createdStages).toEqual([])
    expect(store.deals[0].stage_id).toBe('stage-order-placed')
  })

  it('returns null when the account has no pipeline (orders-only fallback)', async () => {
    const store = createFakeStore({ pipeline: false })
    const deal = await mirrorOrderToDeal(store, {
      accountId: 'account-1',
      userId: 'user-1',
      order: makeOrder(),
    })
    expect(deal).toBeNull()
    expect(store.deals).toHaveLength(0)
  })

  it('does not duplicate the deal when mirroring twice', async () => {
    const store = createFakeStore()
    const order = makeOrder()
    await mirrorOrderToDeal(store, { accountId: 'account-1', userId: 'user-1', order })
    await mirrorOrderToDeal(store, { accountId: 'account-1', userId: 'user-1', order })
    expect(store.deals).toHaveLength(1)
  })
})

describe('syncOrderDealOnStatusChange', () => {
  it('moves the deal to Payment Done on confirm', async () => {
    const store = createFakeStore()
    const order = makeOrder()
    await mirrorOrderToDeal(store, { accountId: 'account-1', userId: 'user-1', order })
    const ok = await syncOrderDealOnStatusChange(store, {
      accountId: 'account-1',
      userId: 'user-1',
      order: { ...order, status: 'payment_done' },
    })
    expect(ok).toBe(true)
    expect(store.deals[0].stage_id).toBe('stage-payment-done')
    expect(store.deals[0].status).toBe('open')
  })

  it('moves the deal to Completed and marks it won on delivery', async () => {
    const store = createFakeStore()
    const order = makeOrder()
    await mirrorOrderToDeal(store, { accountId: 'account-1', userId: 'user-1', order })
    await syncOrderDealOnStatusChange(store, {
      accountId: 'account-1',
      userId: 'user-1',
      order: { ...order, status: 'delivered' },
    })
    expect(store.deals[0].stage_id).toBe('stage-completed')
    expect(store.deals[0].status).toBe('won')
  })

  it('marks the deal lost (stage unchanged) on cancel', async () => {
    const store = createFakeStore()
    const order = makeOrder()
    await mirrorOrderToDeal(store, { accountId: 'account-1', userId: 'user-1', order })
    await syncOrderDealOnStatusChange(store, {
      accountId: 'account-1',
      userId: 'user-1',
      order: { ...order, status: 'cancelled' },
    })
    expect(store.deals[0].stage_id).toBe('stage-order-placed')
    expect(store.deals[0].status).toBe('lost')
  })

  it('returns false when there is no pipeline', async () => {
    const store = createFakeStore({ pipeline: false })
    const ok = await syncOrderDealOnStatusChange(store, {
      accountId: 'account-1',
      userId: 'user-1',
      order: makeOrder({ status: 'payment_done' }),
    })
    expect(ok).toBe(false)
  })
})
