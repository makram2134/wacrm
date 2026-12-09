import type { SupabaseClient } from '@supabase/supabase-js'
import type { ChatMessage } from './types'
import { aiContextMessageLimit } from './defaults'

interface DbMessage {
  sender_type: 'customer' | 'agent' | 'bot'
  content_text: string | null
}

/**
 * Fetch the last N text messages of a conversation and map them to the
 * provider-neutral chat shape. Customer messages become `user`; agent
 * and bot messages become `assistant`. Non-text messages (media,
 * templates, interactive) are excluded — they carry no text to model.
 *
 * One exception: a voice note (`audio`) whose transcript was persisted
 * onto the row's `content_text` by the auto-reply dispatcher (see
 * `persistVoiceTranscript`) IS included — without it the voice turn
 * vanishes from every later turn's context and the bot re-asks
 * "kya chahiye" for an order the customer already stated. Audio rows
 * with no transcript (never transcribed) still carry no text and are
 * dropped by the empty-content filter below, exactly as before.
 *
 * Ordered oldest-first (chronological) so the transcript reads
 * naturally and the most recent customer message lands last.
 *
 * Trailing assistant turns are trimmed so the context always ends
 * with a user message: Gemini's OpenAI-compatible endpoint rejects
 * any request whose last message is a model turn (HTTP 400
 * "Requests ending with a model turn are not supported"). That
 * happens in chats where the customer only tapped buttons and the
 * bot's own replies are the last text. When no user message remains
 * the context is empty and callers report "no messages" honestly.
 */
export async function buildConversationContext(
  db: SupabaseClient,
  conversationId: string,
  limit: number = aiContextMessageLimit(),
  /**
   * ISO timestamp anchoring the window: only turns sent at or
   * before it are returned. The deal-description route passes the
   * payment receipt's sent time here — without it the window is
   * the conversation's recent tail, which by the time the owner
   * clicks Summarize may be a LATER deal (or, as on the Dental
   * Clinic receipt in Dec 2026, three '۔' dots and untranscribed
   * voice notes, with the actual likes deal pushed out of the
   * 20-message window entirely). The receipt prompt section alone
   * cannot fix that: it tells the model WHEN the deal was
   * finalized but gives it no turns from then to read.
   */
  before?: string | null,
): Promise<ChatMessage[]> {
  let query = db
    .from('messages')
    .select('sender_type, content_text')
    .eq('conversation_id', conversationId)
    .in('content_type', ['text', 'audio'])
  if (before) {
    query = query.lte('created_at', before)
  }
  const { data, error } = await query
    .order('created_at', { ascending: false })
    .limit(limit)

  if (error) throw error

  const rows = ((data ?? []) as DbMessage[]).reverse()
  const messages: ChatMessage[] = rows
    .filter((m) => m.content_text && m.content_text.trim())
    .map((m) => ({
      role: m.sender_type === 'customer' ? 'user' : 'assistant',
      content: m.content_text!.trim(),
    }))

  // Drop trailing assistant turns so the last message is always a
  // user turn (see docstring). Interior assistant turns are kept —
  // only the ending matters to the provider.
  let end = messages.length
  while (end > 0 && messages[end - 1].role !== 'user') end--
  return messages.slice(0, end)
}
