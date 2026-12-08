/**
 * Buying-intent lookups for the inbox badge routes (Phase 1).
 *
 * Thin DB layer over `detectBuyingIntent`: finds the latest customer
 * text message of a conversation (or several) and runs the detector
 * on it. FAIL-OPEN: any DB error — missing table/column, RLS hiccup
 * — resolves to "no intent", never throws, never 500s the caller.
 * Account scoping comes from the caller passing its RLS client
 * (`requireRole`'s supabase) and, for batch, the conversation ids it
 * already verified belong to the account.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { StorePriceEntry } from '@/lib/store-prices'
import { detectBuyingIntent, type BuyingIntentResult } from './buying-intent'

export interface BuyingIntentWithMessage extends BuyingIntentResult {
  /** Internal UUID of the message the intent was read from, or null. */
  messageId: string | null
}

export const NO_BUYING_INTENT: BuyingIntentWithMessage = {
  intent: false,
  serviceName: null,
  confidence: 'low',
  messageId: null,
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(value: string): boolean {
  return UUID_RE.test(value)
}

interface LatestMessageRow {
  id: string
  conversation_id?: string
  content_text: string | null
}

function toResult(
  row: LatestMessageRow | null,
  entries: StorePriceEntry[],
): BuyingIntentWithMessage {
  if (!row?.content_text?.trim()) return NO_BUYING_INTENT
  const detected = detectBuyingIntent(row.content_text, entries)
  return { ...detected, messageId: row.id }
}

/**
 * Buying intent for one conversation, from its latest customer text
 * message. Returns `NO_BUYING_INTENT` (messageId null) when there is
 * no customer text yet or the lookup fails.
 */
export async function getBuyingIntentForConversation(
  db: SupabaseClient,
  conversationId: string,
  entries: StorePriceEntry[],
): Promise<BuyingIntentWithMessage> {
  try {
    const { data, error } = await db
      .from('messages')
      .select('id, content_text')
      .eq('conversation_id', conversationId)
      .eq('sender_type', 'customer')
      .eq('content_type', 'text')
      .order('created_at', { ascending: false })
      .limit(1)
    if (error || !data || data.length === 0) return NO_BUYING_INTENT
    return toResult(data[0] as LatestMessageRow, entries)
  } catch {
    return NO_BUYING_INTENT
  }
}

/**
 * Buying intent for several conversations at once (inbox list
 * badges). One query, latest customer text per conversation. Every
 * requested id gets a result — `NO_BUYING_INTENT` when it has no
 * customer text or the lookup fails.
 */
export async function getBuyingIntentsForConversations(
  db: SupabaseClient,
  conversationIds: string[],
  entries: StorePriceEntry[],
): Promise<Record<string, BuyingIntentResult>> {
  const results: Record<string, BuyingIntentResult> = {}
  for (const id of conversationIds) {
    results[id] = {
      intent: false,
      serviceName: null,
      confidence: 'low',
    }
  }
  if (conversationIds.length === 0) return results
  try {
    const { data, error } = await db
      .from('messages')
      .select('id, conversation_id, content_text')
      .in('conversation_id', conversationIds)
      .eq('sender_type', 'customer')
      .eq('content_type', 'text')
      .order('created_at', { ascending: false })
    if (error || !data) return results
    const seen = new Set<string>()
    for (const row of data as LatestMessageRow[]) {
      const convId = row.conversation_id
      if (!convId || seen.has(convId)) continue
      seen.add(convId)
      const detected = detectBuyingIntent(row.content_text ?? '', entries)
      results[convId] = detected
    }
    return results
  } catch {
    return results
  }
}
