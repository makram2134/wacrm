import { describe, it, expect } from 'vitest'
import {
  assignLabels,
  buildLabelPromptInput,
  classifyLabelsWithAi,
  detectServiceCategories,
  diffLabels,
  type LabelClassificationInput,
} from './classify'
import { FALLBACK_PRICES } from '@/lib/store-prices'

function input(over: Partial<LabelClassificationInput> = {}): LabelClassificationInput {
  return {
    messageTexts: [],
    deliveredOrders: 0,
    totalOrders: 0,
    hasUnpaidOrder: false,
    entries: FALLBACK_PRICES,
    ...over,
  }
}

describe('detectServiceCategories', () => {
  it('detects the platform of a matched store service', () => {
    expect(
      detectServiceCategories(['TikTok 1K Likes ki price kya hai?'], FALLBACK_PRICES),
    ).toEqual(new Set(['TikTok']))
    expect(
      detectServiceCategories(['YouTube 1000 subscribers chahiye'], FALLBACK_PRICES),
    ).toEqual(new Set(['YouTube']))
  })

  it('detects a bare category word', () => {
    expect(detectServiceCategories(['mujhe instagram chahiye'], FALLBACK_PRICES)).toEqual(
      new Set(['Instagram']),
    )
  })

  it('collects several platforms across the conversation', () => {
    expect(
      detectServiceCategories(
        ['tiktok followers chahiye', 'aur youtube subscribers bhi'],
        FALLBACK_PRICES,
      ),
    ).toEqual(new Set(['TikTok', 'YouTube']))
  })

  it('ignores unrelated chat', () => {
    expect(detectServiceCategories(['hello, thanks', 'ok'], FALLBACK_PRICES)).toEqual(
      new Set(),
    )
  })
})

describe('assignLabels', () => {
  it('labels a TikTok price question as TikTok + interested', () => {
    expect(
      assignLabels(
        input({ messageTexts: ['TikTok 1K Likes ki price kya hai?'] }),
      ),
    ).toEqual(['tiktok_customer', 'interested_customer'])
  })

  it('labels two platforms as both + multi-service', () => {
    expect(
      assignLabels(
        input({
          messageTexts: [
            'TikTok 1000 followers chahiye',
            'Instagram 1000 likes bhi bata dein',
          ],
        }),
      ),
    ).toEqual([
      'tiktok_customer',
      'instagram_customer',
      'multi_service_customer',
      'interested_customer',
    ])
  })

  it('labels an unpaid order as payment pending (and keeps the platform)', () => {
    expect(
      assignLabels(
        input({
          messageTexts: ['TikTok 1K Likes ka order place kiya'],
          hasUnpaidOrder: true,
          totalOrders: 1,
        }),
      ),
    ).toContain('payment_pending')
  })

  it('labels a pay-later promise as payment pending', () => {
    expect(
      assignLabels(
        input({ messageTexts: ['TikTok likes chahiye', 'main payment karta hoon'] }),
      ),
    ).toContain('payment_pending')
  })

  it('does NOT label a payment confirmation as payment pending', () => {
    expect(
      assignLabels(
        input({
          messageTexts: ['TikTok 1K Likes chahiye', 'payment kar diya hai, screenshot bhej diya'],
        }),
      ),
    ).not.toContain('payment_pending')
  })

  it('labels delivered orders as deal completed, twice as repeat', () => {
    expect(assignLabels(input({ deliveredOrders: 1, totalOrders: 1 }))).toEqual([
      'deal_completed',
    ])
    expect(assignLabels(input({ deliveredOrders: 2, totalOrders: 2 }))).toEqual([
      'deal_completed',
      'repeat_customer',
    ])
  })

  it('labels nothing for an empty conversation with no orders', () => {
    expect(assignLabels(input())).toEqual([])
  })
})

describe('diffLabels', () => {
  it('adds missing and removes stale labels only', () => {
    expect(
      diffLabels(
        ['tiktok_customer', 'payment_pending'],
        ['tiktok_customer', 'interested_customer'],
      ),
    ).toEqual({ toAdd: ['interested_customer'], toRemove: ['payment_pending'] })
  })

  it('is empty when nothing changed', () => {
    expect(diffLabels(['deal_completed'], ['deal_completed'])).toEqual({
      toAdd: [],
      toRemove: [],
    })
  })
})

describe('classifyLabelsWithAi', () => {
  it('uses the AI keys when the model answers clean JSON', async () => {
    const labels = await classifyLabelsWithAi(
      async () => '["youtube_customer", "interested_customer"]',
      input({ messageTexts: ['YouTube subscribers chahiye'] }),
    )
    expect(labels).toEqual(['youtube_customer', 'interested_customer'])
  })

  it('falls back to the rules when the model fails or rambles', async () => {
    const failing = await classifyLabelsWithAi(
      async () => {
        throw new Error('model down')
      },
      input({ messageTexts: ['TikTok 1K Likes ki price kya hai?'] }),
    )
    expect(failing).toEqual(['tiktok_customer', 'interested_customer'])

    const rambling = await classifyLabelsWithAi(
      async () => 'Sure! This customer seems interested in TikTok.',
      input({ messageTexts: ['TikTok 1K Likes ki price kya hai?'] }),
    )
    expect(rambling).toEqual(['tiktok_customer', 'interested_customer'])
  })

  it('never drops order-fact labels the AI omitted', async () => {
    const labels = await classifyLabelsWithAi(
      async () => '["tiktok_customer"]',
      input({ deliveredOrders: 2, totalOrders: 2, hasUnpaidOrder: true }),
    )
    expect(labels).toContain('payment_pending')
    expect(labels).toContain('deal_completed')
    expect(labels).toContain('repeat_customer')
  })

  it('builds a prompt input from the transcript + order facts', () => {
    const prompt = buildLabelPromptInput(
      input({
        messageTexts: ['TikTok likes chahiye', 'payment karta hoon'],
        totalOrders: 1,
        hasUnpaidOrder: true,
      }),
    )
    expect(prompt).toContain('TikTok likes chahiye')
    expect(prompt).toContain('unpaid order: yes')
  })
})
