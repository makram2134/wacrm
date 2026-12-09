import { describe, it, expect, vi } from 'vitest'
import { FALLBACK_PRICES } from '../store-prices'
import {
  handleMarketingMenu,
  NEUTRAL_FAQ_POINTER,
  type MarketingMenuDeps,
  type MarketingMenuStore,
} from './inbound-menu'

interface Sent {
  kind: 'text' | 'buttons' | 'list'
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  args: any
}

function createHarness(overrides: {
  store?: Partial<MarketingMenuStore>
  deps?: Partial<MarketingMenuDeps>
} = {}) {
  const sent: Sent[] = []
  const store: MarketingMenuStore = {
    findLatestOrder: vi.fn(async () => null),
    getPaymentSettings: vi.fn(async () => ({
      jazzcash_number: '03123456789',
      easypaisa_number: '03123456780',
      jazzcash_link: null,
      easypaisa_link: null,
    })),
    findFaqAnswer: vi.fn(async (_accountId: string, keyword: string) =>
      keyword === 'delivery'
        ? 'Delivery 24 hours ke andar ho jati hai.'
        : null,
    ),
    ...overrides.store,
  }
  const deps: MarketingMenuDeps = {
    db: store,
    accountId: 'account-1',
    conversationId: 'conv-1',
    contact: { id: 'contact-1' },
    to: '923123456789',
    phoneNumberId: 'pnid-1',
    accessToken: 'token-1',
    text: null,
    interactiveReplyId: null,
    isFirstInbound: false,
    sendText: async (text: string) => {
      sent.push({ kind: 'text', args: { text } })
    },
    sendButtons: async (args) => {
      sent.push({ kind: 'buttons', args })
    },
    sendList: async (args) => {
      sent.push({ kind: 'list', args })
    },
    getPrices: async () => FALLBACK_PRICES,
    ...overrides.deps,
  }
  return { sent, store, deps }
}

describe('handleMarketingMenu — skip rules', () => {
  it('skips the first inbound (Welcome Flow owns it)', async () => {
    const { sent, deps } = createHarness({
      deps: { text: 'menu', isFirstInbound: true },
    })
    expect(await handleMarketingMenu(deps)).toEqual({ consumed: false })
    expect(sent).toEqual([])
  })

  it('skips messages with no text and no interactive reply', async () => {
    const { sent, deps } = createHarness()
    expect(await handleMarketingMenu(deps)).toEqual({ consumed: false })
    expect(sent).toEqual([])
  })

  it('does not hijack greetings or normal chat', async () => {
    for (const text of [
      'hello',
      'kya haal hai bhai',
      'ok thanks',
      'tiktok',
      'price kya hai',
    ]) {
      const { sent, deps } = createHarness({ deps: { text } })
      expect(await handleMarketingMenu(deps)).toEqual({ consumed: false })
      expect(sent).toEqual([])
    }
  })

  it('ignores interactive ids that are not ours', async () => {
    const { sent, deps } = createHarness({
      deps: { interactiveReplyId: 'flow_step_3', text: 'Some option' },
    })
    expect(await handleMarketingMenu(deps)).toEqual({ consumed: false })
    expect(sent).toEqual([])
  })
})

describe('handleMarketingMenu — "menu" text', () => {
  it('sends the option list, case-insensitive and trimmed', async () => {
    for (const text of ['menu', 'MENU', '  Menu.  ']) {
      const { sent, deps } = createHarness({ deps: { text } })
      expect(await handleMarketingMenu(deps)).toEqual({ consumed: true })
      expect(sent).toHaveLength(1)
      expect(sent[0].kind).toBe('list')
      expect(sent[0].args.buttonLabel).toBe('Choose an option')
      const rowIds = sent[0].args.sections.flatMap((s: { rows: { id: string }[] }) =>
        s.rows.map((r) => r.id),
      )
      expect(rowIds).toEqual([
        'mkt_menu_prices',
        'mkt_menu_status',
        'mkt_menu_support',
        'mkt_menu_faq',
      ])
    }
  })
})

describe('handleMarketingMenu — menu rows', () => {
  it('mkt_menu_prices replies with verified services + prices', async () => {
    const { sent, deps } = createHarness({
      deps: { interactiveReplyId: 'mkt_menu_prices', text: 'Prices' },
    })
    expect(await handleMarketingMenu(deps)).toEqual({ consumed: true })
    expect(sent).toHaveLength(1)
    expect(sent[0].args.text).toContain('TikTok 1000 Likes — Rs 950')
    expect(sent[0].args.text).toContain('pricing.html')
  })

  it('mkt_menu_status shows the latest order with its status', async () => {
    const { sent, deps } = createHarness({
      deps: { interactiveReplyId: 'mkt_menu_status', text: 'My order status' },
      store: {
        findLatestOrder: async () => ({
          id: 'order-1',
          service_name: 'TikTok 1000 Likes',
          total_rs: 150,
          status: 'payment_done',
          created_at: '2026-12-08T10:00:00.000Z',
        }),
      },
    })
    expect(await handleMarketingMenu(deps)).toEqual({ consumed: true })
    expect(sent[0].args.text).toContain('TikTok 1000 Likes')
    expect(sent[0].args.text).toContain('Rs 150')
    expect(sent[0].args.text).toContain('Payment done')
  })

  it('mkt_menu_status says so when there is no order', async () => {
    const { sent, deps } = createHarness({
      deps: { interactiveReplyId: 'mkt_menu_status', text: 'My order status' },
    })
    expect(await handleMarketingMenu(deps)).toEqual({ consumed: true })
    expect(sent[0].args.text).toContain('koi open order nahi hai')
  })

  it('mkt_menu_support asks for the question (this message only)', async () => {
    const { sent, deps } = createHarness({
      deps: { interactiveReplyId: 'mkt_menu_support', text: 'Support' },
    })
    expect(await handleMarketingMenu(deps)).toEqual({ consumed: true })
    expect(sent[0].args.text).toContain('Apna sawal')
  })
})

describe('handleMarketingMenu — FAQ buttons and answers', () => {
  it('mkt_menu_faq sends the 3 FAQ buttons', async () => {
    const { sent, deps } = createHarness({
      deps: { interactiveReplyId: 'mkt_menu_faq', text: 'FAQs' },
    })
    expect(await handleMarketingMenu(deps)).toEqual({ consumed: true })
    expect(sent).toHaveLength(1)
    expect(sent[0].kind).toBe('buttons')
    expect(sent[0].args.buttons.map((b: { id: string }) => b.id)).toEqual([
      'mkt_faq_payment',
      'mkt_faq_delivery',
      'mkt_faq_refund',
    ])
  })

  it('FAQ keywords trigger the same 3-button picker', async () => {
    for (const text of [
      'payment method kya hai?',
      'jazzcash number?',
      'delivery time kya hai',
      'refund policy?',
      'easypaisa se pay karna hai',
    ]) {
      const { sent, deps } = createHarness({ deps: { text } })
      expect(await handleMarketingMenu(deps)).toEqual({ consumed: true })
      expect(sent[0].kind).toBe('buttons')
    }
  })

  it('payment confirmations do NOT trigger the FAQ picker (AI answers)', async () => {
    for (const text of [
      'payment kar di hai',
      'Payment done, screenshot bhej di hai',
      'paisa bhej diya hai',
    ]) {
      const { sent, deps } = createHarness({ deps: { text } })
      expect(await handleMarketingMenu(deps)).toEqual({ consumed: false })
      expect(sent).toEqual([])
    }
  })

  it('mkt_faq_payment answers from payment_settings (numbers + links)', async () => {
    const { sent, deps } = createHarness({
      deps: { interactiveReplyId: 'mkt_faq_payment', text: 'Payment method' },
    })
    expect(await handleMarketingMenu(deps)).toEqual({ consumed: true })
    expect(sent[0].args.text).toContain('JazzCash: 03123456789')
    expect(sent[0].args.text).toContain('Easypaisa: 03123456780')
  })

  it('mkt_faq_payment falls back to the neutral pointer when nothing is configured', async () => {
    const { sent, deps } = createHarness({
      deps: { interactiveReplyId: 'mkt_faq_payment', text: 'Payment method' },
      store: { getPaymentSettings: async () => null },
    })
    expect(await handleMarketingMenu(deps)).toEqual({ consumed: true })
    expect(sent[0].args.text).toBe(NEUTRAL_FAQ_POINTER)
  })

  it('mkt_faq_delivery answers from ai_faq_entries when the owner wrote one', async () => {
    const { sent, deps } = createHarness({
      deps: { interactiveReplyId: 'mkt_faq_delivery', text: 'Delivery time' },
    })
    expect(await handleMarketingMenu(deps)).toEqual({ consumed: true })
    expect(sent[0].args.text).toContain('24 hours')
  })

  it('mkt_faq_delivery/refund never invent a rule — neutral pointer when no entry', async () => {
    for (const id of ['mkt_faq_delivery', 'mkt_faq_refund'] as const) {
      const { sent, deps } = createHarness({
        deps: { interactiveReplyId: id, text: id },
        store: { findFaqAnswer: async () => null },
      })
      expect(await handleMarketingMenu(deps)).toEqual({ consumed: true })
      expect(sent[0].args.text).toBe(NEUTRAL_FAQ_POINTER)
    }
  })
})

describe('handleMarketingMenu — catalog search (last, confident only)', () => {
  it('confident service mention gets prices + the order hint', async () => {
    const { sent, deps } = createHarness({
      deps: { text: 'TikTok 1000 Likes ki price kya hai?' },
    })
    expect(await handleMarketingMenu(deps)).toEqual({ consumed: true })
    expect(sent).toHaveLength(1)
    expect(sent[0].args.text).toContain('TikTok 1000 Likes — Rs 950')
    expect(sent[0].args.text).toContain("Order karne ke liye 'order' likhein")
  })

  it('ignores short text and unconfident mentions', async () => {
    for (const text of ['ok', 'tiktok', 'netflix premium chahiye']) {
      const { sent, deps } = createHarness({ deps: { text } })
      expect(await handleMarketingMenu(deps)).toEqual({ consumed: false })
      expect(sent).toEqual([])
    }
  })
})
