/**
 * Payment-details reply (PART 2 MODULES — generic AI reply payment guard).
 *
 * The model-generated reply also promises payment details and never
 * sends them. Live example (2026-12-10 ~14:09 PKT, customer
 * "king.s bowy"): "G bilkul! WhatsApp Group Seller (500+ Requests)
 * Rs 589 mein mil jayega. Main payment details bhej raha hoon,
 * payment karke screenshot bhej dein taake aapka kaam start karwa
 * doon." — and NO account numbers were sent. This is the generic
 * model reply path, NOT the website-order path.
 *
 * This module is pure string work — no DB, no send, no model call:
 *   1. `isPaymentDetailsRequest` — the customer ASKING for payment
 *      details / an account number (deterministic hook, skips the
 *      model call entirely).
 *   2. `buildPaymentDetailsReply` — the deterministic reply with
 *      the real details, or the team-will-send line when none are
 *      configured.
 *   3. `guardPaymentPromise` — post-generation guard for a MODEL
 *      reply: a promised-but-unsent payment detail is either made
 *      true in the same message (details appended) or stripped
 *      (promise + pay ask removed, team line inserted) — the AI
 *      never promises details it did not send.
 *
 * Numbers NEVER come from here: they arrive only via the `details`
 * argument, resolved by the caller from the locked payment block
 * (`./locked-payment-block`, `extractLockedPaymentDetails`) with
 * `payment_settings` (`formatWebsiteOrderPaymentDetails`) as the
 * fallback — the same two sources the website-order reply uses.
 * Nothing in this file logs a number.
 */

import { PAYMENT_CONFIRMATION_RE } from '../marketing/inbound-menu'
import { WEBSITE_ORDER_PAYMENT_PENDING_LINE } from './website-order-reply'

// ------------------------------------------------------------------
// 1. isPaymentDetailsRequest
// ------------------------------------------------------------------

/**
 * Payment-method / payment-details cues. A bare "payment" alone is
 * deliberately NOT here — "payment?" on its own is not a request
 * for details, and matching it would hijack ordinary payment talk.
 * Every pattern needs a method name, a details/account cue, or a
 * how-to-pay ask.
 */
const PAYMENT_DETAILS_REQUEST_RES = [
  // "account number", "account no", "account num"
  /account\s*(number|no\.?|num\b)/i,
  // "account dein / bhej dein / bata dein"
  /\baccount\b[\s\S]{0,15}\b(dein|bhej|bata|send|share)\b/i,
  // "payment details", "payment detail"
  /payment\s+details?/i,
  // "payment method"
  /payment\s+methods?/i,
  // "payment kaise karun / karein", "pay kaise karun"
  /payment\s+kaise/i,
  /pay\s+kaise/i,
  /\bkaise\s+(pay|payment)\s+kar/i,
  // "how do I pay", "how to pay", "how can I pay"
  /how\s+(do\s+i|can\s+i|to)\s+pay/i,
  // "bank account"
  /bank\s+account/i,
  // "jazzcash number / details / account", "easypaisa number ..."
  /(jazz\s*cash|easy\s*paisa)\b[\s\S]{0,25}\b(account|number|no\.?|details?|method)\b/i,
]

/** A message that is just the method name ("JazzCash?") is asking
 *  for that method's details. */
const BARE_METHOD_RE = /^(jazz\s*cash|easy\s*paisa)[?!.]?$/i

/**
 * True when the customer is ASKING for payment details / an
 * account number / a payment method (Roman Urdu + English).
 *
 * False for:
 *   - payment CONFIRMATIONS — `PAYMENT_CONFIRMATION_RE` from
 *     `../marketing/inbound-menu` ("payment kar di", "screenshot
 *     bhej di", "paid", "paisa bhej diya"): those belong to the
 *     payment flow, never to this reply. Checked FIRST, so a
 *     confirmation that happens to mention details never matches.
 *   - ordinary service / price questions ("TikTok followers
 *     chahiye", "price kya hai", "too bejo group") — no
 *     payment-method/details cue.
 *   - the bare word "payment" alone.
 *
 * Never throws; an unparseable input reads as "not a request".
 */
export function isPaymentDetailsRequest(text: string): boolean {
  try {
    const trimmed = (text ?? '').trim()
    if (!trimmed) return false
    if (PAYMENT_CONFIRMATION_RE.test(trimmed)) return false
    if (BARE_METHOD_RE.test(trimmed)) return true
    return PAYMENT_DETAILS_REQUEST_RES.some((re) => re.test(trimmed))
  } catch {
    return false
  }
}

// ------------------------------------------------------------------
// 2. buildPaymentDetailsReply
// ------------------------------------------------------------------

/**
 * The deterministic payment-details reply. Same intro shape as
 * `buildWebsiteOrderReply` in `./website-order-reply`.
 *
 * With details: the intro, the details block exactly as passed in,
 * and the screenshot ask — the customer now HAS something to pay
 * to, so the ask is honest. Without details (null / blank): the
 * shared team-will-send line and nothing payment-related — never
 * ask the customer to pay with no details to pay to (that
 * contradiction was the live bug). No account number is ever
 * hardcoded here; numbers arrive only via `details`.
 */
export function buildPaymentDetailsReply(details: string | null): string {
  const trimmed = details?.trim() ? details.trim() : null
  if (!trimmed) {
    return `${WEBSITE_ORDER_PAYMENT_PENDING_LINE} Shukriya!`
  }
  return (
    `Main aapko payment details bhej rahi hoon:\n${trimmed}\n` +
    'Payment ke baad screenshot bhej dein.'
  )
}

// ------------------------------------------------------------------
// 3. guardPaymentPromise
// ------------------------------------------------------------------

/** The model promising to send payment details / an account number. */
const PAYMENT_PROMISE_RES = [
  // "payment details bhej raha/rahi hoon", "payment detail bhej dein"
  /payment\s+details?\s+bhej/i,
  // "account number bhej raha hoon"
  /account\s+number\s+bhej/i,
  // "sending you the payment details", "I'll send the payment details"
  /(send|share|sending|sharing)\s+(you\s+)?(the\s+)?payment\s+details?/i,
  // "send you the account number"
  /(send|share)\s+(you\s+)?(the\s+)?account\s+number/i,
]

/** "details bhej raha hoon" — a promise only in a payment context. */
const DETAILS_SEND_RE = /details?\s+bhej\s+rah[ai]/i
const PAYMENT_CONTEXT_RE = /payment|jazz\s*cash|easy\s*paisa|account|bank/i

/** The model asking the customer to pay + send the screenshot. */
const PAY_ASK_CLAUSE_RE =
  /payment\s+(kar\s*ke|karke|ke\s*baad)[\s\S]{0,40}screenshot|screenshot\s+bhej/i

function hasPaymentPromise(replyText: string): boolean {
  if (PAYMENT_PROMISE_RES.some((re) => re.test(replyText))) return true
  return (
    DETAILS_SEND_RE.test(replyText) && PAYMENT_CONTEXT_RE.test(replyText)
  )
}

/**
 * Does the reply already contain an account number? Any digit
 * sequence (dashes / spaces allowed) with >= 7 digits counts —
 * with one guard: the longest digit run must be >= 5, so a price
 * range like "Rs 950 - 1000" (runs of 3 and 4) is never mistaken
 * for an account number, while real numbers ("03001234567",
 * "0300 1234567", "0300-1234567", "0586-111111111") always count.
 * Prices like Rs 589 / PKR 950 (<= 4 digits) never count. A
 * YYYY-MM-DD date is skipped. Erring toward "no number" is the
 * safe direction: the guard then appends the real details, which
 * only duplicates numbers — while a false "number present" would
 * leave a broken promise standing.
 */
const ACCOUNT_NUMBER_CANDIDATE_RE = /[0-9][0-9\- ]*[0-9]/g
const DATE_RE = /^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/

function replyHasAccountNumber(replyText: string): boolean {
  const candidates = replyText.match(ACCOUNT_NUMBER_CANDIDATE_RE) ?? []
  return candidates.some((candidate) => {
    if (DATE_RE.test(candidate.trim())) return false
    const digits = candidate.replace(/[^0-9]/g, '')
    if (digits.length < 7) return false
    const longestRun = candidate
      .split(/[\- ]+/)
      .reduce((max, run) => Math.max(max, run.length), 0)
    return longestRun >= 5
  })
}

/**
 * True when the guard would act on this reply: the model promised
 * payment details and no account number is present. Wiring support
 * for `dispatchInboundToAiReply` — lets the caller resolve the real
 * details (locked block / payment_settings) ONLY when the guard
 * needs them, instead of adding a DB read to every model reply.
 */
export function replyNeedsPaymentDetails(replyText: string): boolean {
  try {
    if (!replyText) return false
    return hasPaymentPromise(replyText) && !replyHasAccountNumber(replyText)
  } catch {
    return false
  }
}

/**
 * Insert `block` into the reply before any ```interactive fenced
 * block, so the details / team line land in the visible text and
 * the fence stays intact for `parseInteractiveReply`. With no
 * fence, appends at the end.
 */
function insertBeforeInteractive(replyText: string, block: string): string {
  const fenceIndex = replyText.indexOf('```interactive')
  const insertAt =
    fenceIndex === -1 ? replyText.indexOf('```') : fenceIndex
  if (insertAt === -1) return `${replyText.trimEnd()}\n${block}`
  const before = replyText.slice(0, insertAt).trimEnd()
  const after = replyText.slice(insertAt)
  return `${before}\n${block}\n${after}`
}

/**
 * Drop every sentence / comma-clause that promises payment details
 * or asks the customer to pay + send the screenshot. The ``` fence
 * (if any) is split off first and never touched — an interactive
 * block's JSON must never be clause-stripped. Limitation, by
 * design: a promise woven mid-sentence with "aur" and no comma
 * ("... mil jayega aur main payment details bhej raha hoon") drops
 * that whole sentence rather than the clause — losing one sentence
 * beats leaving a broken promise.
 */
function stripPromiseAndPayAsk(replyText: string): string {
  const fenceAt = replyText.indexOf('```')
  const visible = fenceAt === -1 ? replyText : replyText.slice(0, fenceAt)
  const fence = fenceAt === -1 ? '' : replyText.slice(fenceAt)
  const sentences = visible.split(/(?<=[.!?…])\s+/)
  const kept: string[] = []
  for (const sentence of sentences) {
    const clauses = sentence.split(/,\s*/)
    const keptClauses = clauses.filter(
      (clause) =>
        !PAYMENT_PROMISE_RES.some((re) => re.test(clause)) &&
        !(DETAILS_SEND_RE.test(clause) && PAYMENT_CONTEXT_RE.test(clause)) &&
        !PAY_ASK_CLAUSE_RE.test(clause),
    )
    const rebuilt = keptClauses.join(', ').replace(/\s{2,}/g, ' ').trim()
    if (rebuilt) kept.push(rebuilt)
  }
  let text = kept.join(' ').replace(/\s{2,}/g, ' ').trim()
  if (text && !/[.!?…]$/.test(text)) text += '.'
  return fence ? `${text}\n${fence}`.trim() : text
}

/**
 * Post-generation guard for a MODEL reply.
 *
 *   - No promise, or an account number already present → the reply
 *     is returned UNCHANGED.
 *   - Promise present + no number + details available → the
 *     details are appended to the reply (before any ```interactive
 *     fence, else at the end), so the promise becomes true in the
 *     same message.
 *   - Promise present + no number + NO details → the promise clause
 *     AND any "payment karke screenshot bhej dein" ask are stripped
 *     and the team-will-send line is inserted instead — never let
 *     the AI promise details it did not send.
 *
 * Pure string function: never throws (any failure returns the
 * reply unchanged), never logs, never sends anything.
 */
export function guardPaymentPromise(
  replyText: string,
  details: string | null,
): string {
  try {
    if (!replyText) return replyText
    if (!hasPaymentPromise(replyText)) return replyText
    if (replyHasAccountNumber(replyText)) return replyText
    const trimmedDetails = details?.trim() ? details.trim() : null
    if (trimmedDetails) {
      return insertBeforeInteractive(replyText, trimmedDetails)
    }
    const stripped = stripPromiseAndPayAsk(replyText)
    if (!stripped) return WEBSITE_ORDER_PAYMENT_PENDING_LINE
    // stripPromiseAndPayAsk keeps a trailing fence (if any) — the
    // team line belongs in the visible text, before it.
    const fenceAt = stripped.indexOf('```')
    const visible = fenceAt === -1 ? stripped : stripped.slice(0, fenceAt)
    const fence = fenceAt === -1 ? '' : stripped.slice(fenceAt)
    const visibleTrimmed = visible.trim()
    const withTeam = visibleTrimmed
      ? `${visibleTrimmed} ${WEBSITE_ORDER_PAYMENT_PENDING_LINE}`
      : WEBSITE_ORDER_PAYMENT_PENDING_LINE
    return fence ? `${withTeam}\n${fence}` : withTeam
  } catch {
    return replyText
  }
}
