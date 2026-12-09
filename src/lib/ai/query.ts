import type { SupabaseClient } from '@supabase/supabase-js'
import type { ChatMessage } from './types'

export interface LatestInboundRow {
  /** Internal `messages.id` — the dispatcher persists a voice-note
   *  transcript back onto this row (see `persistVoiceTranscript` in
   *  `./auto-reply`). Null in hand-built test rows. */
  id?: string | null
  content_type: string
  content_text: string | null
  media_url: string | null
  media_type: string | null
  /** When the inbound landed — the dispatcher measures Meta's 24h
   *  customer-service window for interactive sends from it. */
  created_at?: string | null
}

/**
 * The inbound message the bot is about to answer: the one Meta just
 * delivered (`inboundMessageId`, its wamid) when the caller has it,
 * else the latest customer message in the thread. Returns the media
 * columns too, so the caller can tell a voice note (audio + media_url,
 * no text) from a typed message. Never throws — a failed lookup means
 * "no inbound found" and the caller falls back to the text context.
 */
export async function latestInboundMessage(
  db: SupabaseClient,
  conversationId: string,
  inboundMessageId?: string,
): Promise<LatestInboundRow | null> {
  const cols = 'id, content_type, content_text, media_url, media_type, created_at'
  if (inboundMessageId) {
    try {
      const { data, error } = await db
        .from('messages')
        .select(cols)
        .eq('conversation_id', conversationId)
        .eq('message_id', inboundMessageId)
        .limit(1)
      if (!error && data && data.length > 0) {
        return data[0] as LatestInboundRow
      }
    } catch {
      // Fall through to the latest-customer lookup below.
    }
  }
  try {
    const { data, error } = await db
      .from('messages')
      .select(cols)
      .eq('conversation_id', conversationId)
      .eq('sender_type', 'customer')
      .order('created_at', { ascending: false })
      .limit(1)
    if (error || !data || data.length === 0) return null
    return data[0] as LatestInboundRow
  } catch {
    return null
  }
}

/**
 * The text to retrieve knowledge against: the most recent customer
 * (`user`) turn in the conversation context. Falls back to the last
 * message of any role, then empty string. Shared by the draft route and
 * the auto-reply bot so both query the knowledge base the same way.
 */
export function latestUserMessage(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return messages[i].content
  }
  return messages.length > 0 ? messages[messages.length - 1].content : ''
}
