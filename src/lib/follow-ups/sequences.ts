/**
 * Smart follow-up sequences (Feature 5).
 *
 * Two multi-step sequences that EXTEND the existing one-shot
 * price-question reminder — they never replace it. The legacy 24h
 * reminder still fires when a customer asks a price and no service
 * details were ever sent; the sequences below take over once details
 * were sent (silent) or the customer promised to come back (busy).
 *
 *   silent_after_details — the business sent service details +
 *     pricing and the customer went silent. Step 1 after 10 minutes,
 *     step 2 after 20 minutes, step 3 after 60 minutes (user order
 *     2026-12-10) — three steps total, then the sequence ends even
 *     if the customer stays silent.
 *   busy_payment_pending — the customer said they are busy, will
 *     tell us later, will pay, or will confirm in a bit (see
 *     intent.ts). Step 1 after 6 hours, step 2 after 24 more hours.
 *
 * Cadence vs the old once-per-7-days cap (eligibility.ts
 * REMINDER_COOLDOWN_MS): the cap applies per SEQUENCE START — one
 * sequence per conversation per 7 days — while the steps inside an
 * active sequence are continuations of that one reminder, not new
 * reminders. The runner enforces this: scheduling a sequence checks
 * the latest follow-up of ANY kind against the 7-day cap, and
 * chaining the next step after a send bypasses the cap check.
 *
 * Hard limits (unchanged from the existing runner): a step is SENT
 * only inside WhatsApp's 24-hour customer-service window, otherwise
 * the row is marked `queued` and the chain stops — never free-form
 * text outside the window, never a silent failure. A customer reply
 * at any point cancels the pending step (stop-on-reply, runner.ts).
 * Note what that means for the busy sequence: step 2 falls 30h
 * after the customer's message, i.e. outside the 24h window, so it
 * will queue until the ah_vision_followup_reminder template is
 * approved (still PENDING at Meta) or the customer messages again.
 *
 * Texts are professional, friendly and convincing — aimed at
 * closing the deal, never forcing the customer. They name the
 * service the customer asked about but NEVER quote a price: the
 * price was already shared in the details message, and follow-up
 * text must never invent one. Prices come only from
 * src/lib/store-prices.ts.
 */
import { lookupStorePrice, type StorePriceEntry } from '@/lib/store-prices'

export const SEQUENCE_KINDS = ['silent_after_details', 'busy_payment_pending'] as const

export type SequenceKind = (typeof SEQUENCE_KINDS)[number]

export function isSequenceKind(value: unknown): value is SequenceKind {
  return (
    typeof value === 'string' &&
    (SEQUENCE_KINDS as readonly string[]).includes(value)
  )
}

/** Delay before step 1, measured from the trigger message. */
export const SILENT_FIRST_DELAY_MS = 10 * 60 * 1000
export const BUSY_FIRST_DELAY_MS = 6 * 60 * 60 * 1000

/**
 * Gaps between consecutive steps. Silent: 10m (step 1 -> 2, fires
 * at +20m from the trigger), then 40m (step 2 -> 3, fires at +60m
 * from the trigger). Busy: one 24h gap (step 2 is the last step).
 */
export const SILENT_STEP_GAPS_MS: readonly number[] = [
  10 * 60 * 1000,
  40 * 60 * 1000,
]
export const BUSY_STEP_GAPS_MS: readonly number[] = [24 * 60 * 60 * 1000]

/** Safety cap on steps per sequence — the 24h window bounds sends anyway. */
export const MAX_SILENT_STEPS = 3
export const MAX_BUSY_STEPS = 2

/** How far back the scheduler looks for each trigger. */
export const SILENT_TRIGGER_LOOKBACK_MS = 3 * 60 * 60 * 1000
export const BUSY_TRIGGER_LOOKBACK_MS = 24 * 60 * 60 * 1000

/** A trigger whose step-1 fire time is older than this is stale (cron was down) — skip it. */
export const SEQUENCE_STALE_GRACE_MS = 60 * 60 * 1000

export function maxSteps(kind: SequenceKind): number {
  return kind === 'silent_after_details' ? MAX_SILENT_STEPS : MAX_BUSY_STEPS
}

export function firstStepDelayMs(kind: SequenceKind): number {
  return kind === 'silent_after_details' ? SILENT_FIRST_DELAY_MS : BUSY_FIRST_DELAY_MS
}

/** Delay between step `currentStep` and `currentStep + 1` (1-based). */
export function nextStepDelayMs(kind: SequenceKind, currentStep: number): number {
  const gaps = kind === 'silent_after_details' ? SILENT_STEP_GAPS_MS : BUSY_STEP_GAPS_MS
  const idx = Math.min(currentStep - 1, gaps.length - 1)
  return gaps[idx]
}

export function hasNextStep(kind: SequenceKind, currentStep: number): boolean {
  return currentStep < maxSteps(kind)
}

/** Step times from the trigger, for display / debugging. */
export function stepFireTimesMs(kind: SequenceKind): number[] {
  const times: number[] = [firstStepDelayMs(kind)]
  for (let step = 2; step <= maxSteps(kind); step++) {
    times.push(times[times.length - 1] + nextStepDelayMs(kind, step - 1))
  }
  return times
}

function servicePhrase(serviceName: string | null): string {
  return serviceName ? `${serviceName} ki` : 'service ki'
}

/**
 * The text for one sequence step. Names the service when known,
 * never quotes a price. Tone follows the owner's example: "Sir,
 * humne aapke saath service ki complete details share kar di
 * hain. Agar aap interested hain toh hum aapka order process kar
 * sakte hain. InshaAllah, aapko best service provide karenge..."
 */
export function buildSequenceText(
  kind: SequenceKind,
  step: number,
  serviceName: string | null,
): string {
  if (kind === 'busy_payment_pending') {
    if (step <= 1) {
      return (
        `Sir, aap ne bataya tha ke aap busy hain / payment confirm karenge — ` +
        `koi jaldi nahi hai. Jab time mile to reply kar dein, hum aapka order ` +
        `process kar denge. Shukriya!`
      )
    }
    return (
      `Sir, bas halka sa reminder — jab aap free hon to payment confirm kar dein ` +
      `ya koi sawal ho to pooch lein. Hum aapki madad ke liye yahin hain. Shukriya!`
    )
  }
  // silent_after_details
  if (step <= 1) {
    return (
      `Sir, humne aapke saath ${servicePhrase(serviceName)} complete details share kar di hain. ` +
      `Agar aap interested hain toh hum aapka order process kar sakte hain. ` +
      `InshaAllah, aapko best service provide karenge. Reply karein to order start kar dete hain!`
    )
  }
  if (step === 2) {
    return (
      `Sir, bas ye confirm karna tha — kya aap ${servicePhrase(serviceName)} order proceed karna chahte hain? ` +
      `Koi bhi sawal ho to yahin pooch lein, hum hazir hain.`
    )
  }
  if (step === 3) {
    return (
      `Sir, aapka ${servicePhrase(serviceName)} order abhi bhi pending hai — jab bhi ready hon, reply kar dein, ` +
      `hum foran process kar denge. Koi pressure nahi, bas aapki sahulat ke liye yaad dila rahe hain. Shukriya!`
    )
  }
  return (
    `Sir, ${servicePhrase(serviceName)} order abhi bhi aapke liye open hai. ` +
    `Jab bhi order karna ho ya kisi aur service ke baare mein poochna ho to bata dein — hum yahin hain. Shukriya!`
  )
}

/**
 * Did the business just send service details + pricing? The message
 * must name a real store service AND carry a rupee figure ("Rs 150").
 * A bare service mention without a price is not details-sent.
 */
export function isDetailsMessage(text: string, entries: StorePriceEntry[]): boolean {
  if (!text || !text.trim()) return false
  if (!lookupStorePrice(entries, text)) return false
  return /\brs\.?\s*\d/i.test(text)
}

/** Bare service-category words — for context checks, never for prices. */
const CATEGORY_WORDS: RegExp[] = [
  /\btiktok\b/,
  /\byoutube\b/,
  /\binstagram\b/,
  /\bfacebook\b/,
  /\bfb\b/,
]

function hasPriceIntentWord(text: string): boolean {
  return /\b(price|rate|cost|kitn[aeiou]|kya hai|how much)\b/.test(text.toLowerCase())
}

/**
 * Does this message show the conversation is about a real store
 * service (a matched service, a price question, or a bare category
 * word)? Used to make sure a "busy" message is answered in a
 * service context — a random "busy hoon" in an unrelated support
 * chat must not start a sales sequence.
 */
export function messageHasServiceContext(text: string, entries: StorePriceEntry[]): boolean {
  if (!text || !text.trim()) return false
  if (lookupStorePrice(entries, text)) return true
  if (hasPriceIntentWord(text)) return true
  const lower = text.toLowerCase()
  return CATEGORY_WORDS.some((p) => p.test(lower))
}
