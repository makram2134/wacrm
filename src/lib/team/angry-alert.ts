/**
 * Angry-customer alert (Phase 5, feature 1 — Team & Agent
 * Productivity).
 *
 * Heuristic scoring ONLY — a high score means "this thread looks
 * frustrated", never "this customer is angry". The score is surfaced
 * as an in-app badge/alert so an agent can take over; it NEVER
 * auto-replies, auto-blocks, or changes any AI state.
 *
 * Signals (each contributes points, capped so no single signal can
 * fire an alert on its own except a direct abusive word):
 *   - ALL-CAPS shouting (long letter runs in capitals)
 *   - abusive / insult words (English + Roman Urdu, small list)
 *   - frustration keywords (refund, scam, fraud, cheat, ... )
 *   - punctuation bursts (!!!, ???, repeated !/?)
 *   - message burst: many customer messages in a short window with
 *     no agent reply in between (impatience signal)
 *
 * PAYMENT GUARD: messages matching the payment-confirmation pattern
 * are EXCLUDED from scoring. A customer saying "payment kar di hai"
 * is confirming a payment, not shouting — and this module must never
 * consume, block, or stand down on payment-confirmation messages.
 * The pattern is copied verbatim from
 * src/lib/marketing/inbound-menu.ts (PAYMENT_CONFIRMATION_RE) because
 * that constant is module-private; keep the two in sync if either
 * changes. This module is a read-only observer — it never runs in
 * the webhook dispatch path.
 */

import type { SupabaseClient } from '@supabase/supabase-js'

import { isMissingTableError } from '@/lib/sales/db'

export type AngryLevel = 'low' | 'medium' | 'high'

export type AngryAlertStatus = 'open' | 'acknowledged'

export interface AngryAlert {
  id: string
  account_id: string
  contact_id: string | null
  conversation_id: string
  message_id: string | null
  score: number
  level: AngryLevel
  reasons: string[]
  status: AngryAlertStatus
  created_at: string
  acknowledged_at: string | null
  acknowledged_by: string | null
}

export interface AngryMessageInput {
  id?: string | null
  text: string | null | undefined
  created_at?: string | null
  sender_type?: string | null
}

/** One customer message plus how many customer messages arrived in the burst window. */
export interface AngryScoreInput {
  /** The message being scored (usually the latest customer message). */
  message: AngryMessageInput
  /** Customer messages in the recent window (incl. `message`). */
  recentCustomerMessages?: AngryMessageInput[]
}

/** A scored message — what the badge/alert shows. */
export interface AngryScore {
  score: number
  level: AngryLevel | 'none'
  reasons: string[]
  /** True when the message is a payment confirmation and was skipped. */
  skippedAsPaymentConfirmation: boolean
}

export const ANGRY_SCORE_ALERT_THRESHOLD = 50
export const ANGRY_SCORE_HIGH_THRESHOLD = 75

/** Burst window: this many customer messages inside it counts as impatience. */
export const ANGRY_BURST_WINDOW_MS = 5 * 60 * 1000
export const ANGRY_BURST_COUNT = 3

const ABUSIVE_WORDS: readonly string[] = [
  // English
  'idiot', 'stupid', 'dumb', 'fool', 'scammer', 'fraud', 'cheater',
  'liar', 'useless', 'pathetic', 'shame', 'bloody', 'damn', 'hell',
  // Roman Urdu (common abusive / insult words)
  'bewakoof', 'jahil', 'nalaiq', 'harami', 'kutta', 'kutti', 'ghatiya',
  'bakwas', 'lanat', 'chutiya', 'ullu', 'gadha',
]

const FRUSTRATION_WORDS: readonly string[] = [
  'refund', 'scam', 'fraud', 'cheat', 'cheated', 'cheating',
  'complaint', 'complain', 'angry', 'furious', 'disappointed',
  'worst', 'terrible', 'horrible', 'never again', 'waste',
  'dhoka', 'dhokha', 'fraud', 'refund',
]

/**
 * Copied from src/lib/marketing/inbound-menu.ts PAYMENT_CONFIRMATION_RE
 * — "payment kar di hai" / "payment bhej di" / "screenshot bhej di".
 * Keep in sync with the source; see module header.
 */
const PAYMENT_CONFIRMATION_RE =
  /\b(payment|paid|paisa|paisay|screenshot|amount)\b[\s\S]{0,40}\b(kar di(ya|a)?|bhej di(ya|a)?|de di(ya|a)?|done|ho ?ga(y|ya|i)|sent|paid)\b/i

function wordsOf(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
}

function levelFor(score: number): AngryLevel | 'none' {
  if (score >= ANGRY_SCORE_HIGH_THRESHOLD) return 'high'
  if (score >= ANGRY_SCORE_ALERT_THRESHOLD) return 'medium'
  if (score >= 25) return 'low'
  return 'none'
}

/** True when the text is a payment confirmation — never scored as anger. */
export function isPaymentConfirmationText(text: string | null | undefined): boolean {
  if (!text) return false
  return PAYMENT_CONFIRMATION_RE.test(text.trim())
}

/**
 * Score one customer message for frustration. Pure — no I/O, no
 * side effects. A payment-confirmation message always scores 0
 * and is flagged as skipped.
 */
export function scoreAngryMessage(input: AngryScoreInput): AngryScore {
  const text = (input.message.text ?? '').trim()
  const skipped = isPaymentConfirmationText(text)
  if (skipped || !text) {
    return { score: 0, level: 'none', reasons: [], skippedAsPaymentConfirmation: skipped }
  }

  let score = 0
  const reasons: string[] = []
  const words = wordsOf(text)
  const letters = text.replace(/[^A-Za-z]/g, '')

  // ALL-CAPS shouting: most letters capitalised, at least 8 letters.
  if (letters.length >= 8) {
    const caps = text.replace(/[^A-Z]/g, '').length
    if (caps / letters.length >= 0.8) {
      score += 30
      reasons.push('all_caps')
    }
  }

  // Abusive words — strongest single signal.
  const abusive = ABUSIVE_WORDS.filter((w) => words.includes(w))
  if (abusive.length > 0) {
    score += 45
    reasons.push('abusive_language')
  }

  // Frustration keywords.
  const frustrated = FRUSTRATION_WORDS.filter((w) =>
    text.toLowerCase().includes(w),
  )
  if (frustrated.length > 0) {
    score += 20
    reasons.push('frustration_keywords')
  }

  // Punctuation bursts: !!!, ???, or 4+ !/? in total.
  const bangs = (text.match(/!/g) ?? []).length
  const questions = (text.match(/\?/g) ?? []).length
  if (/!{3,}|\?{3,}/.test(text) || bangs + questions >= 4) {
    score += 15
    reasons.push('punctuation_burst')
  }

  // Burst: several customer messages in a short window.
  const recent = input.recentCustomerMessages ?? []
  if (recent.length >= ANGRY_BURST_COUNT) {
    const times = recent
      .map((m) => (m.created_at ? Date.parse(m.created_at) : NaN))
      .filter((t) => Number.isFinite(t))
      .sort((a, b) => a - b)
    const latest = times.length > 0 ? times[times.length - 1] : NaN
    const inWindow =
      times.length >= ANGRY_BURST_COUNT &&
      Number.isFinite(latest) &&
      latest - times[times.length - ANGRY_BURST_COUNT] <= ANGRY_BURST_WINDOW_MS
    if (inWindow) {
      score += 25
      reasons.push('message_burst')
    }
  }

  const capped = Math.min(100, score)
  return {
    score: capped,
    level: levelFor(capped),
    reasons,
    skippedAsPaymentConfirmation: false,
  }
}

/** True when the score is high enough to surface an alert/badge. */
export function isAngryAlert(score: AngryScore): boolean {
  return score.score >= ANGRY_SCORE_ALERT_THRESHOLD
}

// ------------------------------------------------------------
// Storage — `angry_alerts` lands with the Phase 5 migration.
// A missing table reads as "no alerts", never a 500.
// ------------------------------------------------------------

export async function listAngryAlerts(
  db: SupabaseClient,
  accountId: string,
  opts: { status?: AngryAlertStatus; conversationId?: string } = {},
): Promise<AngryAlert[]> {
  let query = db
    .from('angry_alerts')
    .select('*')
    .eq('account_id', accountId)
    .order('created_at', { ascending: false })
    .limit(100)
  if (opts.status) query = query.eq('status', opts.status)
  if (opts.conversationId) query = query.eq('conversation_id', opts.conversationId)
  const { data, error } = await query
  if (error) {
    if (isMissingTableError(error)) return []
    throw error
  }
  return (data ?? []) as AngryAlert[]
}

export async function createAngryAlert(
  db: SupabaseClient,
  accountId: string,
  input: {
    contactId?: string | null
    conversationId: string
    messageId?: string | null
    score: AngryScore
  },
): Promise<AngryAlert> {
  // Dedupe: one open alert per message. The thread re-scores the
  // latest message whenever a new one arrives, so without this the
  // same angry message would spawn an alert on every re-score.
  if (input.messageId) {
    const { data: existing } = await db
      .from('angry_alerts')
      .select('*')
      .eq('account_id', accountId)
      .eq('message_id', input.messageId)
      .eq('status', 'open')
      .maybeSingle()
    if (existing) return existing as AngryAlert
  }
  const { data, error } = await db
    .from('angry_alerts')
    .insert({
      account_id: accountId,
      contact_id: input.contactId ?? null,
      conversation_id: input.conversationId,
      message_id: input.messageId ?? null,
      score: input.score.score,
      level: input.score.level === 'none' ? 'low' : input.score.level,
      reasons: input.score.reasons,
      status: 'open',
    })
    .select('*')
    .single()
  if (error) throw error
  return data as AngryAlert
}

export async function acknowledgeAngryAlert(
  db: SupabaseClient,
  accountId: string,
  alertId: string,
  userId: string,
): Promise<AngryAlert | null> {
  const { data, error } = await db
    .from('angry_alerts')
    .update({
      status: 'acknowledged',
      acknowledged_at: new Date().toISOString(),
      acknowledged_by: userId,
    })
    .eq('id', alertId)
    .eq('account_id', accountId)
    .eq('status', 'open')
    .select('*')
    .maybeSingle()
  if (error) {
    if (isMissingTableError(error)) return null
    throw error
  }
  return (data ?? null) as AngryAlert | null
}
