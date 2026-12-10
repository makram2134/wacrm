import { describe, it, expect } from 'vitest'
import {
  buildPaymentDetailsReply,
  guardPaymentPromise,
  isPaymentDetailsRequest,
  replyNeedsPaymentDetails,
} from './payment-details-reply'
import { WEBSITE_ORDER_PAYMENT_PENDING_LINE } from './website-order-reply'

// All numbers below are clearly fake fixtures — never real
// account numbers.
const JAZZ = '03001234567'
const EASY = '03007654321'
const DETAILS = `JazzCash: ${JAZZ}\nEasypaisa: ${EASY}`

/** The exact live model reply (2026-12-10 ~14:09 PKT, customer
 *  "king.s bowy" asked "too bejo group"): the AI promised payment
 *  details and sent no account number. */
const LIVE_EXAMPLE =
  'G bilkul! WhatsApp Group Seller (500+ Requests) Rs 589 mein mil jayega. ' +
  'Main payment details bhej raha hoon, payment karke screenshot bhej dein ' +
  'taake aapka kaam start karwa doon.'

describe('isPaymentDetailsRequest', () => {
  it.each([
    'account number dein',
    'apna account number bhej dein',
    'JazzCash account number kya hai?',
    'payment details bhej dein',
    'payment detail chahiye',
    'payment kaise karun?',
    'payment kaise karein',
    'pay kaise karein',
    'kaise pay karun',
    'payment method kya hai?',
    'bank account details?',
    'easypaisa number dein',
    'jazzcash number kya hai',
    'How do I pay?',
    'how to pay',
    'JazzCash?',
    'easypaisa',
  ])('matches an explicit payment-details request: %s', (text) => {
    expect(isPaymentDetailsRequest(text)).toBe(true)
  })

  it.each([
    // Payment confirmations belong to the payment flow, never here.
    'payment kar di, screenshot bhej di',
    'payment kar di hai',
    'paid, screenshot bhej diya',
    'paisa bhej diya hai',
    'screenshot bhej di, payment done',
    // Ordinary service / price questions.
    'TikTok followers chahiye',
    'price kya hai',
    'too bejo group',
    'TikTok 1000 likes ka rate batao',
    // The bare word "payment" alone is not a details request.
    'payment',
    'payment?',
    '',
    '   ',
  ])('does not match: %s', (text) => {
    expect(isPaymentDetailsRequest(text)).toBe(false)
  })

  it('a confirmation wins over a details mention in the same message', () => {
    expect(
      isPaymentDetailsRequest('screenshot bhej di, payment details dein'),
    ).toBe(false)
  })
})

describe('buildPaymentDetailsReply', () => {
  it('sends the details with the screenshot ask when details exist', () => {
    const reply = buildPaymentDetailsReply(DETAILS)
    expect(reply).toContain('Main aapko payment details bhej rahi hoon:')
    expect(reply).toContain(JAZZ)
    expect(reply).toContain(EASY)
    expect(reply).toContain('Payment ke baad screenshot bhej dein.')
  })

  it('sends the team line and asks for nothing payment-related without details', () => {
    const reply = buildPaymentDetailsReply(null)
    expect(reply).toContain(WEBSITE_ORDER_PAYMENT_PENDING_LINE)
    expect(reply).not.toMatch(/screenshot/i)
    expect(reply).not.toMatch(/payment kar/i)
    expect(reply).not.toMatch(/0300/)
  })

  it('treats a blank details string as no details', () => {
    expect(buildPaymentDetailsReply('   ')).toContain(
      WEBSITE_ORDER_PAYMENT_PENDING_LINE,
    )
  })
})

describe('guardPaymentPromise', () => {
  it('appends the details to the EXACT live example, in the same message', () => {
    const guarded = guardPaymentPromise(LIVE_EXAMPLE, DETAILS)
    expect(guarded).toContain(
      'G bilkul! WhatsApp Group Seller (500+ Requests) Rs 589 mein mil jayega.',
    )
    expect(guarded).toContain(JAZZ)
    expect(guarded).toContain(EASY)
    // The promise sentence stays — it is now true.
    expect(guarded).toContain('Main payment details bhej raha hoon')
  })

  it('strips the promise and the pay ask and inserts the team line when no details exist', () => {
    const guarded = guardPaymentPromise(LIVE_EXAMPLE, null)
    expect(guarded).toContain(
      'G bilkul! WhatsApp Group Seller (500+ Requests) Rs 589 mein mil jayega.',
    )
    expect(guarded).toContain(WEBSITE_ORDER_PAYMENT_PENDING_LINE)
    expect(guarded).not.toMatch(/bhej raha hoon/i)
    expect(guarded).not.toMatch(/screenshot bhej/i)
    expect(guarded).not.toMatch(/payment karke/i)
  })

  it('returns the reply unchanged when it already contains a number', () => {
    const reply =
      `G bilkul! Rs 589 mein mil jayega. Main payment details bhej raha hoon:\n` +
      `JazzCash: ${JAZZ}\nPayment ke baad screenshot bhej dein.`
    expect(guardPaymentPromise(reply, DETAILS)).toBe(reply)
  })

  it('returns the reply unchanged when a number is present even with no details to add', () => {
    const reply = `Main payment details bhej raha hoon: JazzCash ${JAZZ}.`
    expect(guardPaymentPromise(reply, null)).toBe(reply)
  })

  it('does not mistake prices for account numbers', () => {
    // Rs 589 / PKR 950 are prices, not numbers — the guard must act.
    const guarded = guardPaymentPromise(LIVE_EXAMPLE, DETAILS)
    expect(guarded).toContain(JAZZ)
    // A price range is not an account number either.
    const ranged =
      'Rs 950 - 1000 mein mil jayega. Main payment details bhej raha hoon.'
    expect(guardPaymentPromise(ranged, DETAILS)).toContain(JAZZ)
  })

  it('inserts details in the visible text before an interactive fenced block, block intact', () => {
    const fence =
      '```interactive\n{"kind": "buttons", "body": "Payment karein?", "buttons": []}\n```'
    const reply = `${LIVE_EXAMPLE}\n${fence}`
    const guarded = guardPaymentPromise(reply, DETAILS)
    expect(guarded).toContain(fence)
    expect(guarded.indexOf(JAZZ)).toBeLessThan(
      guarded.indexOf('```interactive'),
    )
    expect(guarded).toContain('Main payment details bhej raha hoon')
  })

  it('puts the team line before the fence when stripping with no details', () => {
    const fence =
      '```interactive\n{"kind": "buttons", "body": "Payment karein?", "buttons": []}\n```'
    const reply = `${LIVE_EXAMPLE}\n${fence}`
    const guarded = guardPaymentPromise(reply, null)
    expect(guarded).toContain(fence)
    expect(guarded).toContain(WEBSITE_ORDER_PAYMENT_PENDING_LINE)
    expect(
      guarded.indexOf(WEBSITE_ORDER_PAYMENT_PENDING_LINE),
    ).toBeLessThan(guarded.indexOf('```interactive'))
    expect(guarded).not.toMatch(/bhej raha hoon/i)
  })

  it('returns a reply with no promise unchanged', () => {
    const reply =
      'G bilkul! WhatsApp Group Seller (500+ Requests) Rs 589 mein mil jayega.'
    expect(guardPaymentPromise(reply, DETAILS)).toBe(reply)
    expect(guardPaymentPromise(reply, null)).toBe(reply)
  })

  it('handles the feminine promise form and the English promise form', () => {
    const urdu =
      'Main aapko payment details bhej rahi hoon, payment karke screenshot bhej dein.'
    expect(guardPaymentPromise(urdu, DETAILS)).toContain(JAZZ)
    expect(guardPaymentPromise(urdu, null)).toContain(
      WEBSITE_ORDER_PAYMENT_PENDING_LINE,
    )
    const english = "Sure! I'm sending you the payment details now."
    expect(guardPaymentPromise(english, DETAILS)).toContain(JAZZ)
    expect(guardPaymentPromise(english, null)).toContain(
      WEBSITE_ORDER_PAYMENT_PENDING_LINE,
    )
  })

  it('never throws on odd input', () => {
    expect(() => guardPaymentPromise('', DETAILS)).not.toThrow()
    expect(guardPaymentPromise('', DETAILS)).toBe('')
    expect(() => guardPaymentPromise(LIVE_EXAMPLE, null)).not.toThrow()
  })
})

describe('replyNeedsPaymentDetails', () => {
  it('is true only when a promise is present and no number is', () => {
    expect(replyNeedsPaymentDetails(LIVE_EXAMPLE)).toBe(true)
    expect(
      replyNeedsPaymentDetails(`Details: JazzCash ${JAZZ}.`),
    ).toBe(false)
    expect(
      replyNeedsPaymentDetails('G bilkul! Rs 589 mein mil jayega.'),
    ).toBe(false)
  })
})
