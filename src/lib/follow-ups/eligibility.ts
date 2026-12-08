/**
 * Pure eligibility + timing rules for auto follow-ups.
 *
 * No DB, no network — every rule here is unit-tested in
 * eligibility.test.ts. The runner (runner.ts) is the only caller
 * that touches the database; it feeds these functions the facts
 * and acts on the verdict.
 */

/** Meta's customer-service window for free-form text: 24 hours
 *  after the customer's last message. Outside it, free-form text
 *  MUST NOT be sent — the follow-up is queued instead. */
export const CUSTOMER_SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000

/** Max one reminder per conversation per 7 days. */
export const REMINDER_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000

/** How far back the scheduler looks for a price-question message. */
export const PRICE_QUESTION_LOOKBACK_MS = 48 * 60 * 60 * 1000

/** A follow-up is scheduled 24h after the customer's message. */
export const FOLLOW_UP_DELAY_MS = 24 * 60 * 60 * 1000

/** Max follow-ups scheduled / processed per cron tick. */
export const RUN_BUDGET = 50

/**
 * Pipeline stage names that mean "this conversation already has an
 * order" — a follow-up must never fire for them. Stage names are
 * user-editable in the pipeline, so the match is case-insensitive
 * and trims whitespace; the four names are the ones the Sales
 * Pipeline ships with for completed orders.
 */
export const ORDER_STAGE_NAMES = new Set([
  'order placed',
  'payment done',
  'completed',
  'won',
])

export function isOrderStageName(stageName: string | null | undefined): boolean {
  if (!stageName) return false
  return ORDER_STAGE_NAMES.has(stageName.trim().toLowerCase())
}

/** `orders` table statuses that mean an order exists (migration 069). */
export const ACTIVE_ORDER_STATUSES = new Set([
  'order_placed',
  'payment_done',
  'delivered',
])

export function isActiveOrderStatus(status: string | null | undefined): boolean {
  if (!status) return false
  return ACTIVE_ORDER_STATUSES.has(status.trim().toLowerCase())
}

/**
 * Is the 24h customer-service window still open? `lastInboundAt`
 * is the customer's most recent message; `now` defaults to Date.now()
 * (pass an explicit value in tests).
 */
export function isWithinWindow(
  lastInboundAt: Date | string | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!lastInboundAt) return false
  const at = new Date(lastInboundAt).getTime()
  if (Number.isNaN(at)) return false
  return now - at < CUSTOMER_SERVICE_WINDOW_MS
}

/**
 * Has this conversation already been reminded inside the 7-day
 * cooldown? `lastReminderAt` is the sent_at (or created_at) of the
 * most recent follow-up for the conversation, or null when there
 * has never been one.
 */
export function isRemindedRecently(
  lastReminderAt: Date | string | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!lastReminderAt) return false
  const at = new Date(lastReminderAt).getTime()
  if (Number.isNaN(at)) return false
  return now - at < REMINDER_COOLDOWN_MS
}

/** When a follow-up for a customer message should fire. */
export function scheduledFor(lastCustomerMessageAt: Date | string): Date {
  return new Date(new Date(lastCustomerMessageAt).getTime() + FOLLOW_UP_DELAY_MS)
}

export type SkipReason =
  | 'blocked'
  | 'ai_off'
  | 'has_order'
  | 'reminded_recently'
  | 'already_pending'
  | 'not_price_question'
  | 'window_expired'
  /** Sales scheduler: no related service to suggest for an upsell. */
  | 'no_upsell_suggestion'
  /** Smart sequences: the customer replied after the step was scheduled — the sequence stops. */
  | 'customer_replied'
  /** Smart sequences: the trigger is too old for step 1 to still make sense (cron was down). */
  | 'stale_trigger'

export interface EligibilityInput {
  /** contacts.is_blocked */
  isBlocked: boolean
  /** Effective per-chat AI-on (see runner.ts isAiOnForConversation). */
  aiOn: boolean
  /** A deal in an order stage, or an active row in the orders table. */
  hasOrder: boolean
  /** A pending follow-up already exists for this conversation. */
  alreadyPending: boolean
  /** A follow-up was sent for this conversation inside 7 days. */
  remindedRecently: boolean
  /** The latest customer message is a price question. */
  isPriceQuestion: boolean
}

/**
 * The single scheduling gate. Returns the first failing reason (in
 * the order the checks are cheapest to explain: safety first, then
 * business rules) or null when the conversation is eligible.
 */
export function checkEligibility(input: EligibilityInput): SkipReason | null {
  if (input.isBlocked) return 'blocked'
  if (!input.aiOn) return 'ai_off'
  if (input.hasOrder) return 'has_order'
  if (input.alreadyPending) return 'already_pending'
  if (input.remindedRecently) return 'reminded_recently'
  if (!input.isPriceQuestion) return 'not_price_question'
  return null
}

/**
 * i18n key: `FollowUps.reminder.body` — the ONE fixed English
 * reminder sent to the customer. It names only the service the
 * customer actually asked about (matched by `lookupStorePrice`);
 * when no service matched, the caller passes null and the generic
 * form is used. No price is ever quoted in the reminder.
 */
export function buildReminderText(serviceName: string | null): string {
  if (serviceName) {
    return (
      `Hi! You asked about the price of ${serviceName} yesterday — ` +
      `still interested? Reply here and we'll get your order started.`
    )
  }
  return (
    `Hi! You asked about one of our services yesterday — still ` +
    `interested? Reply here and we'll get your order started.`
  )
}
