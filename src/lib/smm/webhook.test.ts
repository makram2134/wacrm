import { describe, it, expect, vi } from 'vitest'
import { handleServiceLinkMessage, type SmmWebhookStore } from './webhook'
import type { ManualOrder } from './types'

function makeStore(overrides: Partial<SmmWebhookStore> = {}): SmmWebhookStore {
  return {
    findLatestPaidOrder: vi.fn(async () => ({
      id: 'order-1',
      service_name: 'TikTok Likes 1K',
    })),
    findManualOrderByOrderId: vi.fn(async () => null),
    insertManualOrder: vi.fn(async (input) => ({
      id: 'manual-1',
      account_id: input.account_id,
      order_id: input.order_id,
      contact_id: input.contact_id,
      conversation_id: input.conversation_id,
      service_name: input.service_name,
      service_link: input.service_link,
      service_type: input.service_type,
      status: 'awaiting_order_id',
      panel_order_id: null,
      last_panel_status: null,
      last_checked_at: null,
      last_progress_notified_at: null,
      completion_notified_at: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })) as SmmWebhookStore['insertManualOrder'],
    updateManualOrderLink: vi.fn(async () => undefined),
    ...overrides,
  }
}

const INPUT = {
  accountId: 'account-1',
  conversationId: 'conv-1',
  contactId: 'contact-1',
  text: 'yeh video hai https://www.tiktok.com/@user/video/1234567890 is pe likes chahiye',
}

describe('handleServiceLinkMessage', () => {
  it('creates a queue entry when a paid customer sends a service link', async () => {
    const store = makeStore()
    const entry = await handleServiceLinkMessage(store, INPUT)
    expect(entry?.status).toBe('awaiting_order_id')
    expect(entry?.service_link).toBe(
      'https://www.tiktok.com/@user/video/1234567890',
    )
    expect(entry?.service_type).toBe('tiktok_video')
    expect(entry?.order_id).toBe('order-1')
    expect(store.insertManualOrder).toHaveBeenCalledTimes(1)
  })

  it('creates nothing when the message has no link (payment confirmations included)', async () => {
    const store = makeStore()
    const entry = await handleServiceLinkMessage(store, {
      ...INPUT,
      text: 'payment kar di hai, screenshot bhej di',
    })
    expect(entry).toBeNull()
    expect(store.findLatestPaidOrder).not.toHaveBeenCalled()
    expect(store.insertManualOrder).not.toHaveBeenCalled()
  })

  it('creates nothing when no order is payment_done yet (link before payment)', async () => {
    const store = makeStore({
      findLatestPaidOrder: vi.fn(async () => null),
    })
    const entry = await handleServiceLinkMessage(store, INPUT)
    expect(entry).toBeNull()
    expect(store.insertManualOrder).not.toHaveBeenCalled()
  })

  it('updates the latest link on an existing open entry instead of duplicating', async () => {
    const existing = {
      id: 'manual-1',
      account_id: 'account-1',
      order_id: 'order-1',
      contact_id: 'contact-1',
      conversation_id: 'conv-1',
      service_name: 'TikTok Likes 1K',
      service_link: 'https://youtu.be/old',
      service_type: 'youtube_video',
      status: 'awaiting_order_id',
      panel_order_id: null,
      last_panel_status: null,
      last_checked_at: null,
      last_progress_notified_at: null,
      completion_notified_at: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    } as ManualOrder
    const store = makeStore({
      findManualOrderByOrderId: vi.fn(async () => existing),
    })
    const entry = await handleServiceLinkMessage(store, INPUT)
    expect(entry?.service_link).toBe(
      'https://www.tiktok.com/@user/video/1234567890',
    )
    expect(entry?.status).toBe('awaiting_order_id')
    expect(store.insertManualOrder).not.toHaveBeenCalled()
    expect(store.updateManualOrderLink).toHaveBeenCalledTimes(1)
  })

  it('keeps a placed entry placed when the customer re-sends a link', async () => {
    const existing = {
      id: 'manual-1',
      account_id: 'account-1',
      order_id: 'order-1',
      contact_id: 'contact-1',
      conversation_id: 'conv-1',
      service_name: 'TikTok Likes 1K',
      service_link: 'https://youtu.be/old',
      service_type: 'youtube_video',
      status: 'placed',
      panel_order_id: '555',
      last_panel_status: null,
      last_checked_at: null,
      last_progress_notified_at: null,
      completion_notified_at: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    } as ManualOrder
    const store = makeStore({
      findManualOrderByOrderId: vi.fn(async () => existing),
    })
    const entry = await handleServiceLinkMessage(store, INPUT)
    expect(entry?.status).toBe('placed')
    expect(entry?.panel_order_id).toBe('555')
    expect(store.insertManualOrder).not.toHaveBeenCalled()
  })

  it('never resurrects a terminal entry', async () => {
    const existing = {
      id: 'manual-1',
      account_id: 'account-1',
      order_id: 'order-1',
      contact_id: 'contact-1',
      conversation_id: 'conv-1',
      service_name: 'TikTok Likes 1K',
      service_link: 'https://youtu.be/old',
      service_type: 'youtube_video',
      status: 'completed',
      panel_order_id: '555',
      last_panel_status: 'Completed',
      last_checked_at: new Date().toISOString(),
      last_progress_notified_at: null,
      completion_notified_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    } as ManualOrder
    const store = makeStore({
      findManualOrderByOrderId: vi.fn(async () => existing),
    })
    const entry = await handleServiceLinkMessage(store, INPUT)
    expect(entry?.status).toBe('completed')
    expect(store.updateManualOrderLink).not.toHaveBeenCalled()
    expect(store.insertManualOrder).not.toHaveBeenCalled()
  })

  it('fails open when the store throws (missing table / DB error)', async () => {
    const store = makeStore({
      findLatestPaidOrder: vi.fn(async () => {
        throw new Error('relation "manual_orders" does not exist')
      }),
    })
    const entry = await handleServiceLinkMessage(store, INPUT)
    expect(entry).toBeNull()
  })
})
