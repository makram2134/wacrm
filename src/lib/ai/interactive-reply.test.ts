import { describe, it, expect } from 'vitest'
import {
  AI_INTERACTIVE_ALLOWED_IDS,
  AI_INTERACTIVE_ID_PREFIX,
  canSendInteractive,
  parseInteractiveReply,
} from './interactive-reply'

const SERVICE_CHOICE = (body = 'Kaunsi service chahiye?') =>
  `Ji zaroor! ${body}\n\n\`\`\`interactive\n${JSON.stringify({
    intent: 'service_choice',
    body,
    buttons: [
      { id: 'ai_service_tiktok', title: 'TikTok' },
      { id: 'ai_service_instagram', title: 'Instagram' },
      { id: 'ai_service_youtube', title: 'YouTube' },
    ],
  })}\n\`\`\``

describe('parseInteractiveReply', () => {
  it('returns plain text untouched when there is no block', () => {
    const out = parseInteractiveReply('Ji, TikTok 1000 Likes Rs 950 ke hain.')
    expect(out.text).toBe('Ji, TikTok 1000 Likes Rs 950 ke hain.')
    expect(out.interactive).toBeNull()
    expect(out.intent).toBeNull()
  })

  it('parses a service-choice button set and strips the block', () => {
    const out = parseInteractiveReply(SERVICE_CHOICE())
    expect(out.text).toBe('Ji zaroor! Kaunsi service chahiye?')
    expect(out.text).not.toContain('interactive')
    expect(out.intent).toBe('service_choice')
    expect(out.interactive).toEqual({
      kind: 'buttons',
      body: 'Kaunsi service chahiye?',
      buttons: [
        { id: 'ai_service_tiktok', title: 'TikTok' },
        { id: 'ai_service_instagram', title: 'Instagram' },
        { id: 'ai_service_youtube', title: 'YouTube' },
      ],
    })
  })

  it('parses order-confirm yes/no', () => {
    const out = parseInteractiveReply(
      `Order confirm kar dun?\n\n\`\`\`interactive\n${JSON.stringify({
        intent: 'order_confirm',
        body: 'Order confirm kar dun?',
        buttons: [
          { id: 'ai_order_confirm_yes', title: 'Yes' },
          { id: 'ai_order_confirm_no', title: 'No' },
        ],
      })}\n\`\`\``,
    )
    expect(out.intent).toBe('order_confirm')
    expect(out.interactive?.kind).toBe('buttons')
    if (out.interactive?.kind === 'buttons') {
      expect(out.interactive.buttons.map((b) => b.id)).toEqual([
        'ai_order_confirm_yes',
        'ai_order_confirm_no',
      ])
    }
  })

  it('parses payment-done confirmation', () => {
    const out = parseInteractiveReply(
      `Payment ho gayi?\n\n\`\`\`interactive\n${JSON.stringify({
        intent: 'payment_done',
        body: 'Payment ho gayi?',
        buttons: [
          { id: 'ai_payment_done_yes', title: 'Paid' },
          { id: 'ai_payment_done_no', title: 'Not yet' },
        ],
      })}\n\`\`\``,
    )
    expect(out.intent).toBe('payment_done')
    expect(out.interactive).not.toBeNull()
  })

  it('parses quantity options', () => {
    const out = parseInteractiveReply(
      `Kitni quantity chahiye?\n\n\`\`\`interactive\n${JSON.stringify({
        intent: 'quantity_options',
        body: 'Kitni quantity chahiye?',
        buttons: [
          { id: 'ai_quantity_1k', title: '1k' },
          { id: 'ai_quantity_5k', title: '5k' },
          { id: 'ai_quantity_10k', title: '10k' },
        ],
      })}\n\`\`\``,
    )
    expect(out.intent).toBe('quantity_options')
    expect(out.interactive).not.toBeNull()
  })

  it('parses a services list for more than 3 options', () => {
    const out = parseInteractiveReply(
      `Services dekh lein:\n\n\`\`\`interactive\n${JSON.stringify({
        intent: 'services_list',
        body: 'Services dekh lein:',
        button_label: 'Services dekhein',
        sections: [
          {
            title: 'Services',
            rows: [
              { id: 'ai_service_tiktok', title: 'TikTok' },
              { id: 'ai_service_instagram', title: 'Instagram' },
              { id: 'ai_service_youtube', title: 'YouTube' },
              { id: 'ai_service_facebook', title: 'Facebook' },
            ],
          },
        ],
      })}\n\`\`\``,
    )
    expect(out.intent).toBe('services_list')
    expect(out.interactive?.kind).toBe('list')
    if (out.interactive?.kind === 'list') {
      expect(out.interactive.sections[0].rows).toHaveLength(4)
      expect(out.interactive.button_label).toBe('Services dekhein')
    }
  })

  it('invalid JSON → null, block stripped, no raw JSON leaks', () => {
    const out = parseInteractiveReply(
      'Kaunsi service chahiye?\n\n```interactive\n{not json\n```',
    )
    expect(out.interactive).toBeNull()
    expect(out.text).toBe('Kaunsi service chahiye?')
    expect(out.text).not.toContain('{not json')
  })

  it('unknown intent → null, block stripped', () => {
    const out = parseInteractiveReply(
      `Hello\n\n\`\`\`interactive\n${JSON.stringify({
        intent: 'free_form',
        body: 'Hello',
        buttons: [{ id: 'ai_service_tiktok', title: 'TikTok' }],
      })}\n\`\`\``,
    )
    expect(out.interactive).toBeNull()
    expect(out.text).toBe('Hello')
  })

  it('non-allowlisted id → null, block stripped', () => {
    const out = parseInteractiveReply(
      `Choose\n\n\`\`\`interactive\n${JSON.stringify({
        intent: 'service_choice',
        body: 'Choose',
        buttons: [{ id: 'ai_service_whatsapp', title: 'WhatsApp' }],
      })}\n\`\`\``,
    )
    expect(out.interactive).toBeNull()
    expect(out.text).toBe('Choose')
    expect(out.text).not.toContain('ai_service_whatsapp')
  })

  it('duplicate ids → null', () => {
    const out = parseInteractiveReply(
      `Choose\n\n\`\`\`interactive\n${JSON.stringify({
        intent: 'order_confirm',
        body: 'Choose',
        buttons: [
          { id: 'ai_order_confirm_yes', title: 'Yes' },
          { id: 'ai_order_confirm_yes', title: 'Yes again' },
        ],
      })}\n\`\`\``,
    )
    expect(out.interactive).toBeNull()
    expect(out.text).toBe('Choose')
  })

  it('over-limit button title (>20 chars) → null', () => {
    const out = parseInteractiveReply(
      `Choose\n\n\`\`\`interactive\n${JSON.stringify({
        intent: 'order_confirm',
        body: 'Choose',
        buttons: [
          { id: 'ai_order_confirm_yes', title: 'Yes definitely confirm it' },
          { id: 'ai_order_confirm_no', title: 'No' },
        ],
      })}\n\`\`\``,
    )
    expect(out.interactive).toBeNull()
  })

  it('body over 1024 chars → null', () => {
    const out = parseInteractiveReply(
      `Choose\n\n\`\`\`interactive\n${JSON.stringify({
        intent: 'order_confirm',
        body: 'x'.repeat(1025),
        buttons: [{ id: 'ai_order_confirm_yes', title: 'Yes' }],
      })}\n\`\`\``,
    )
    expect(out.interactive).toBeNull()
    expect(out.text).toBe('Choose')
  })

  it('more than 3 buttons → null (Meta cap)', () => {
    const out = parseInteractiveReply(
      `Choose\n\n\`\`\`interactive\n${JSON.stringify({
        intent: 'service_choice',
        body: 'Choose',
        buttons: [
          { id: 'ai_service_tiktok', title: 'TikTok' },
          { id: 'ai_service_instagram', title: 'Instagram' },
          { id: 'ai_service_youtube', title: 'YouTube' },
          { id: 'ai_service_facebook', title: 'Facebook' },
        ],
      })}\n\`\`\``,
    )
    expect(out.interactive).toBeNull()
  })

  it('price in the body → null (prices come only from the price list)', () => {
    const out = parseInteractiveReply(
      `TikTok Likes chahiye?\n\n\`\`\`interactive\n${JSON.stringify({
        intent: 'service_choice',
        body: 'TikTok 1000 Likes sirf Rs 950 mein!',
        buttons: [{ id: 'ai_service_tiktok', title: 'TikTok' }],
      })}\n\`\`\``,
    )
    expect(out.interactive).toBeNull()
    expect(out.text).toBe('TikTok Likes chahiye?')
    expect(out.text).not.toContain('Rs 950')
  })

  it('a second block is stripped — only the first is used', () => {
    const first = JSON.stringify({
      intent: 'order_confirm',
      body: 'Order confirm kar dun?',
      buttons: [
        { id: 'ai_order_confirm_yes', title: 'Yes' },
        { id: 'ai_order_confirm_no', title: 'No' },
      ],
    })
    const second = JSON.stringify({
      intent: 'payment_done',
      body: 'Payment ho gayi?',
      buttons: [
        { id: 'ai_payment_done_yes', title: 'Paid' },
        { id: 'ai_payment_done_no', title: 'Not yet' },
      ],
    })
    const out = parseInteractiveReply(
      `Confirm?\n\n\`\`\`interactive\n${first}\n\`\`\`\n\n\`\`\`interactive\n${second}\n\`\`\``,
    )
    expect(out.intent).toBe('order_confirm')
    expect(out.interactive).not.toBeNull()
    expect(out.text).toBe('Confirm?')
    expect(out.text).not.toContain('ai_payment_done_yes')
  })

  it('block-only reply with an invalid block falls back to the block body as text', () => {
    const out = parseInteractiveReply(
      `\`\`\`interactive\n${JSON.stringify({
        intent: 'order_confirm',
        body: 'Order confirm kar dun?',
        buttons: [{ id: 'ai_made_up', title: 'Yes' }],
      })}\n\`\`\``,
    )
    expect(out.interactive).toBeNull()
    expect(out.text).toBe('Order confirm kar dun?')
  })

  it('block-only reply with invalid JSON yields empty text (never raw JSON)', () => {
    const out = parseInteractiveReply('```interactive\n{broken\n```')
    expect(out.interactive).toBeNull()
    expect(out.text).toBe('')
    expect(out.text).not.toContain('broken')
  })

  it('every allowlisted id carries the ai_ prefix', () => {
    for (const ids of Object.values(AI_INTERACTIVE_ALLOWED_IDS)) {
      for (const id of ids) {
        expect(id.startsWith(AI_INTERACTIVE_ID_PREFIX)).toBe(true)
      }
    }
  })
})

describe('canSendInteractive', () => {
  it('inside the 24h window → true', () => {
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000)
    expect(canSendInteractive(oneHourAgo)).toBe(true)
  })

  it('outside the 24h window → false', () => {
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000)
    expect(canSendInteractive(twoDaysAgo)).toBe(false)
  })

  it('missing timestamp → true (inbound just landed)', () => {
    expect(canSendInteractive(null)).toBe(true)
    expect(canSendInteractive(undefined)).toBe(true)
  })

  it('accepts an ISO string timestamp', () => {
    expect(canSendInteractive(new Date().toISOString())).toBe(true)
    expect(
      canSendInteractive(
        new Date(Date.now() - 30 * 60 * 60 * 1000).toISOString(),
      ),
    ).toBe(false)
  })
})
