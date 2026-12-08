// ============================================================
// Spam auto-block (feature 7).
//
// Configurable abusive-keyword list, per account. First offence
// sends ONE warning message; second offence auto-blocks the contact
// via the Meta Block Users API and logs it. Conservative by design:
// a contact is never blocked without the warning step first.
//
// Detection is TEXT-only and whole-word (see matchesSpam): the same
// Unicode-aware boundary rule the keyword automations use (issue
// #409), so a keyword like "hi" never fires on "chia".
//
// This module is dependency-free on purpose: the matcher and the
// warn-vs-block decision are pure functions, and the DB / Meta side
// effects arrive through the injected `SpamStore` / callbacks, so the
// whole flow is unit-testable without touching Meta or Supabase.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Conservative default keyword list, used only when the account has
 * no active rows in `spam_keywords`. Clearly abusive words only —
 * English + Roman Urdu, no borderline terms. Accounts manage their
 * own list through the `spam_keywords` table
 * (GET/POST/DELETE /api/moderation/keywords).
 */
export const DEFAULT_SPAM_KEYWORDS: readonly string[] = [
  // English — clearly abusive only.
  'fuck',
  'shit',
  'bitch',
  'bastard',
  'asshole',
  'motherfucker',
  // Roman Urdu — clearly abusive only.
  'chutiya',
  'bhenchod',
  'madarchod',
  'harami',
]

/**
 * First-offence warning, sent once. English default; translated
 * copies live in the i18n fragments (wacrm-i18n/spamblock-<locale>.json)
 * for the coordinator to merge into messages/*.json.
 */
export const SPAM_WARNING_TEXT =
  'Please keep this chat respectful. Abusive language is not allowed here. ' +
  'If it happens again, your number will be blocked.'

/** Letter, digit or underscore in any script — the "inside a word" test. */
const WORD_CHAR = '[\\p{L}\\p{N}_]'

/**
 * Whole-word, case-insensitive match of `text` against any of
 * `keywords`. Returns the matched keyword (as listed) or null.
 *
 * Deliberately NOT `\b`, which is defined against `[A-Za-z0-9_]`
 * and so breaks on punctuation-carrying keywords and non-Latin
 * scripts — the same reason the automation engine's `matchesWholeWord`
 * (issue #409) uses Unicode-aware lookarounds. This is what keeps
 * "hi" from firing on "chia": the "hi" inside "chia" has a word
 * character on both sides, so the lookarounds refuse it.
 */
export function matchesSpam(text: string, keywords: readonly string[]): string | null {
  if (!text) return null
  for (const raw of keywords) {
    const keyword = raw.trim()
    if (!keyword) continue
    // Keywords are account-supplied free text, so metacharacters have
    // to be literal — otherwise "(" is an unterminated group and
    // RegExp throws.
    const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const pattern = new RegExp(`(?<!${WORD_CHAR})${escaped}(?!${WORD_CHAR})`, 'iu')
    if (pattern.test(text)) return keyword
  }
  return null
}

/**
 * Pure warn-vs-block decision from the NEW offence count (i.e. after
 * incrementing). Offence 1 warns, offence 2+ blocks. The caller must
 * only ever reach 'block' for a contact that already has a recorded
 * warning — see handleInboundSpamCheck, which records the warning
 * before any block can happen.
 */
export function decideSpamAction(offenceCount: number): 'warn' | 'block' {
  return offenceCount >= 2 ? 'block' : 'warn'
}

// ============================================================
// Persistence — one row per (account, contact) in `spam_events`.
// ============================================================

export interface SpamEventRow {
  offence_count: number
  warned_at: string | null
  blocked_at: string | null
  matched_keyword: string | null
}

/**
 * Minimal store surface the handler needs. The Supabase-backed
 * implementation lives below; tests supply an in-memory fake.
 * `getActiveKeywords` returns null ONLY on a read error — the caller
 * treats that as fail-open (skip the check), while an empty list
 * means "use the built-in defaults".
 */
export interface SpamStore {
  getActiveKeywords(accountId: string): Promise<string[] | null>
  getEvent(accountId: string, contactId: string): Promise<SpamEventRow | null>
  recordEvent(
    accountId: string,
    contactId: string,
    conversationId: string,
    event: SpamEventRow,
  ): Promise<void>
  setContactBlocked(accountId: string, contactId: string): Promise<void>
}

export function createSupabaseSpamStore(db: SupabaseClient): SpamStore {
  return {
    async getActiveKeywords(accountId) {
      const { data, error } = await db
        .from('spam_keywords')
        .select('keyword')
        .eq('account_id', accountId)
        .eq('is_active', true)
      if (error) {
        console.error('[spam] keyword lookup failed:', error.message)
        return null
      }
      return (data ?? []).map((row: { keyword: string }) => row.keyword)
    },

    async getEvent(accountId, contactId) {
      const { data, error } = await db
        .from('spam_events')
        .select('offence_count, warned_at, blocked_at, matched_keyword')
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .maybeSingle()
      if (error) {
        console.error('[spam] event lookup failed:', error.message)
        return null
      }
      return (data as SpamEventRow | null) ?? null
    },

    async recordEvent(accountId, contactId, conversationId, event) {
      const { error } = await db.from('spam_events').upsert(
        {
          account_id: accountId,
          contact_id: contactId,
          conversation_id: conversationId,
          offence_count: event.offence_count,
          warned_at: event.warned_at,
          blocked_at: event.blocked_at,
          matched_keyword: event.matched_keyword,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'account_id,contact_id' },
      )
      if (error) {
        console.error('[spam] event record failed:', error.message)
      }
    },

    async setContactBlocked(accountId, contactId) {
      const { error } = await db
        .from('contacts')
        .update({ is_blocked: true })
        .eq('id', contactId)
        .eq('account_id', accountId)
      if (error) {
        console.error('[spam] contacts.is_blocked update failed:', error.message)
      }
    },
  }
}

// ============================================================
// Inbound handler — called from the WhatsApp webhook after the
// inbound message is stored, before flow / AI dispatch.
// ============================================================

export interface SpamCheckArgs {
  store: SpamStore
  accountId: string
  contactId: string
  conversationId: string
  /** contacts.is_blocked — already-blocked contacts are skipped. */
  isBlocked: boolean
  /** Inbound customer text. Only text messages reach here. */
  text: string
  warningText?: string
  /** Sends the warning through the existing outbound send path. */
  sendWarning: (text: string) => Promise<void>
  /**
   * Blocks at Meta. Returns true ONLY when Meta actually blocked the
   * user (failed_users empty) — the local flag follows that, never
   * the other way round (same rule as /api/whatsapp/block).
   */
  blockContact: () => Promise<boolean>
}

export type SpamCheckResult =
  | {
      action: 'skipped'
      reason:
        | 'not_text'
        | 'already_blocked'
        | 'no_match'
        | 'store_error'
        | 'warning_failed'
    }
  | { action: 'warned'; offenceCount: number; matchedKeyword: string }
  | { action: 'blocked'; offenceCount: number; matchedKeyword: string }
  | {
      action: 'block_failed'
      offenceCount: number
      matchedKeyword: string
      error: string
    }

/**
 * Run the spam check for one inbound text message. Fail-open by
 * design: any error inside logs and returns a 'skipped' / 'block_failed'
 * result — the webhook then continues to flows / AI exactly as if
 * the check had never run.
 *
 * The no-block-without-warning invariant is enforced by ordering:
 * offence 1 only ever sends the warning and records `warned_at`;
 * a block is attempted only when a prior event row exists with a
 * warning on it. If the warning send itself fails, nothing is
 * recorded, so the next offence retries the warning instead of
 * jumping to a block.
 */
export async function handleInboundSpamCheck(
  args: SpamCheckArgs,
): Promise<SpamCheckResult> {
  const { store, accountId, contactId, conversationId, text } = args

  if (!text || !text.trim()) return { action: 'skipped', reason: 'not_text' }
  if (args.isBlocked) return { action: 'skipped', reason: 'already_blocked' }

  let keywords: string[] | null
  try {
    keywords = await store.getActiveKeywords(accountId)
  } catch (err) {
    console.error('[spam] keyword lookup threw:', err)
    return { action: 'skipped', reason: 'store_error' }
  }
  // Read error (e.g. migration not yet applied) — fail open.
  if (keywords === null) return { action: 'skipped', reason: 'store_error' }
  // No configured keywords — fall back to the conservative defaults.
  if (keywords.length === 0) keywords = [...DEFAULT_SPAM_KEYWORDS]

  const matchedKeyword = matchesSpam(text, keywords)
  if (!matchedKeyword) return { action: 'skipped', reason: 'no_match' }

  let existing: SpamEventRow | null
  try {
    existing = await store.getEvent(accountId, contactId)
  } catch (err) {
    console.error('[spam] event lookup threw:', err)
    return { action: 'skipped', reason: 'store_error' }
  }

  const offenceCount = (existing?.offence_count ?? 0) + 1
  const now = new Date().toISOString()
  const action = decideSpamAction(offenceCount)

  if (action === 'warn') {
    // Warning send failure must NOT record the offence: otherwise
    // the next abusive message would block a contact who never
    // actually received the warning.
    try {
      await args.sendWarning(args.warningText ?? SPAM_WARNING_TEXT)
    } catch (err) {
      console.error('[spam] warning send failed:', err)
      return { action: 'skipped', reason: 'warning_failed' }
    }
    await store.recordEvent(accountId, contactId, conversationId, {
      offence_count: offenceCount,
      warned_at: now,
      blocked_at: existing?.blocked_at ?? null,
      matched_keyword: matchedKeyword,
    })
    return { action: 'warned', offenceCount, matchedKeyword }
  }

  // Offence 2+: block at Meta first, then record locally — and only
  // set the local flag on a real Meta block (24h rule refusals land
  // in failed_users; those contacts stay unblocked and unflagged).
  let blocked = false
  try {
    blocked = await args.blockContact()
  } catch (err) {
    console.error('[spam] Meta block threw:', err)
  }
  if (!blocked) {
    await store.recordEvent(accountId, contactId, conversationId, {
      offence_count: offenceCount,
      warned_at: existing?.warned_at ?? null,
      blocked_at: existing?.blocked_at ?? null,
      matched_keyword: matchedKeyword,
    })
    return {
      action: 'block_failed',
      offenceCount,
      matchedKeyword,
      error: 'Meta did not block the user',
    }
  }

  await store.setContactBlocked(accountId, contactId)
  await store.recordEvent(accountId, contactId, conversationId, {
    offence_count: offenceCount,
    warned_at: existing?.warned_at ?? null,
    blocked_at: now,
    matched_keyword: matchedKeyword,
  })
  console.info(
    '[spam] contact auto-blocked after second offence:',
    `account=${accountId} contact=${contactId} keyword=${matchedKeyword}`,
  )
  return { action: 'blocked', offenceCount, matchedKeyword }
}
