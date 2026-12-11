import { describe, it, expect, vi } from 'vitest'
import { FALLBACK_PRICES } from '../store-prices'
import {
  detectVoiceOrder,
  extractVoiceOrderQuantity,
  handleVoiceOrderTranscript,
  VOICE_ORDER_PAYMENT_CONFIRMATION_RE,
  type VoiceOrderingStore,
} from './voice-ordering'

describe('detectVoiceOrder', () => {
  it('detects an order for a known service', () => {
    const result = detectVoiceOrder(
      'Mujhe TikTok 1000 Likes order karna hai',
      FALLBACK_PRICES,
    )
    expect(result.isOrder).toBe(true)
    expect(result.reason).toBe('matched')
    expect(result.items[0].service_name).toBe('TikTok 1000 Likes')
    // Verified price only — Rs 950, never invented.
    expect(result.items[0].unit_price_rs).toBe(950)
    expect(result.items[0].total_rs).toBe(950)
    expect(result.items[0].quantity).toBe(1)
  })

  it('flags a multi-tier service so the agent picks the tier at confirm (synthetic tiers)', () => {
    // TikTok 1000 Followers collapsed to a single Rs 2499 tier on
    // 2026-12-11, so the multi-tier flag is pinned synthetically.
    const tiered = [
      { category: 'TikTok', name: 'TikTok 1000 Followers', prices: [2000, 2499] },
    ]
    const result = detectVoiceOrder(
      'I want to order TikTok 1000 Followers',
      tiered,
    )
    expect(result.isOrder).toBe(true)
    expect(result.items[0].price_tier_choice_needed).toBe(true)
    expect(result.items[0].unit_price_rs).toBe(2000) // lowest verified tier
  })

  it('needs no tier choice for TikTok 1000 Followers at Rs 2499', () => {
    const result = detectVoiceOrder(
      'I want to order TikTok 1000 Followers',
      FALLBACK_PRICES,
    )
    expect(result.isOrder).toBe(true)
    expect(result.items[0].price_tier_choice_needed).toBe(false)
    expect(result.items[0].unit_price_rs).toBe(2499)
  })

  it('NEVER consumes a payment confirmation', () => {
    for (const transcript of [
      'payment kar di hai, screenshot bhej diya',
      'paisa bhej diya, amount paid',
      'screenshot bhej di, payment done ho gaya',
    ]) {
      const result = detectVoiceOrder(transcript, FALLBACK_PRICES)
      expect(result.isOrder).toBe(false)
      expect(result.reason).toBe('payment_confirmation')
    }
    // The guard regex itself matches the inbound-menu wording.
    expect(
      VOICE_ORDER_PAYMENT_CONFIRMATION_RE.test('payment kar di hai'),
    ).toBe(true)
  })

  it('ignores a service mention with no order verb (a price question)', () => {
    const result = detectVoiceOrder(
      'TikTok 1000 Likes ki price kya hai?',
      FALLBACK_PRICES,
    )
    expect(result.isOrder).toBe(false)
    expect(result.reason).toBe('no_order_verb')
  })

  it('ignores an order verb for an unknown service', () => {
    const result = detectVoiceOrder(
      'I want to order Netflix premium please',
      FALLBACK_PRICES,
    )
    expect(result.isOrder).toBe(false)
    expect(result.reason).toBe('unknown_service')
  })

  it('ignores empty transcripts', () => {
    expect(detectVoiceOrder('   ', FALLBACK_PRICES).isOrder).toBe(false)
  })
})

describe('extractVoiceOrderQuantity', () => {
  it('defaults to 1', () => {
    expect(extractVoiceOrderQuantity('TikTok 1000 Likes order karo')).toBe(1)
  })

  it('reads an explicit multiplier without mistaking the service size', () => {
    expect(extractVoiceOrderQuantity('2x TikTok 1000 Likes order karo')).toBe(2)
    // "1000" in the service name is NOT a quantity.
    expect(extractVoiceOrderQuantity('TikTok 1000 Likes order karo')).toBe(1)
  })
})

function fakeStore(openDraft: { id: string } | null = null): {
  store: VoiceOrderingStore
  created: unknown[]
} {
  const created: unknown[] = []
  const store: VoiceOrderingStore = {
    findOpenDraft: vi.fn(async () => openDraft),
    createDraft: vi.fn(async (input) => {
      created.push(input)
      return { id: 'draft-1' }
    }),
  }
  return { store, created }
}

describe('handleVoiceOrderTranscript', () => {
  it('creates a draft for an order voice note', async () => {
    const { store, created } = fakeStore()
    const result = await handleVoiceOrderTranscript({
      db: store,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      transcript: 'Mujhe TikTok 1000 Likes order karna hai',
      getPrices: async () => FALLBACK_PRICES,
    })
    expect(result).toEqual({ created: true, draftId: 'draft-1' })
    expect(created).toHaveLength(1)
  })

  it('creates NO draft for a payment confirmation', async () => {
    const { store, created } = fakeStore()
    const result = await handleVoiceOrderTranscript({
      db: store,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      transcript: 'payment kar di hai, screenshot bhej diya',
      getPrices: async () => FALLBACK_PRICES,
    })
    expect(result).toEqual({ created: false, reason: 'payment_confirmation' })
    expect(created).toHaveLength(0)
  })

  it('does not duplicate an open draft for the same service', async () => {
    const { store, created } = fakeStore({ id: 'draft-0' })
    const result = await handleVoiceOrderTranscript({
      db: store,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      transcript: 'Mujhe TikTok 1000 Likes order karna hai',
      getPrices: async () => FALLBACK_PRICES,
    })
    expect(result).toEqual({ created: false, reason: 'duplicate_open_draft' })
    expect(created).toHaveLength(0)
  })

  it('never throws — a store failure reports instead', async () => {
    const store: VoiceOrderingStore = {
      findOpenDraft: async () => {
        throw new Error('db down')
      },
      createDraft: async () => null,
    }
    const result = await handleVoiceOrderTranscript({
      db: store,
      accountId: 'acct-1',
      conversationId: 'conv-1',
      contactId: 'contact-1',
      transcript: 'Mujhe TikTok 1000 Likes order karna hai',
      getPrices: async () => FALLBACK_PRICES,
    })
    expect(result).toEqual({ created: false, reason: 'draft_store_failed' })
  })
})
