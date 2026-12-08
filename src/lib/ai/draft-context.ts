import type { SupabaseClient } from '@supabase/supabase-js'
import type { AiConfig, ChatMessage } from './types'
import { latestInboundMessage } from './query'
import { transcribeVoiceNote } from './transcribe'

/**
 * What the draft route knows about the latest inbound voice note:
 * - `'transcribed'` — the latest inbound is a voice note and its
 *   transcript was added to the draft context.
 * - `'unheard'` — the latest inbound is a voice note but it could not
 *   be transcribed (provider can't transcribe, or transcription
 *   failed); the draft falls back to the text context only.
 * - `null` — the latest inbound is not a voice note (or has text
 *   already), so no voice handling applies.
 */
export type DraftVoiceNoteState = 'transcribed' | 'unheard' | null

export interface DraftVoiceNoteResult {
  messages: ChatMessage[]
  voiceNote: DraftVoiceNoteState
}

/**
 * Whether this account can transcribe voice notes. Same rule as the
 * auto-reply bot (`./auto-reply`): only Gemini accounts transcribe
 * (the native Gemini API); other providers keep the old behaviour —
 * the voice note is simply not heard.
 */
export function canTranscribeVoiceNotes(config: AiConfig): boolean {
  return (
    config.provider === 'openai_compatible' &&
    (config.baseUrl ?? '').includes('generativelanguage.googleapis.com')
  )
}

/**
 * When the latest inbound message is a voice note, transcribe it
 * (same key/model path as auto-reply) and append the transcript as
 * the latest user turn, so the draft answers what the customer
 * actually said. Never throws and never blocks the draft: a
 * non-Gemini provider or a failed transcription falls back to the
 * text context only, with `voiceNote: 'unheard'` so the UI can tell
 * the agent the voice note could not be heard.
 */
export async function maybeTranscribeLatestVoiceNote(args: {
  db: SupabaseClient
  conversationId: string
  config: AiConfig
  messages: ChatMessage[]
}): Promise<DraftVoiceNoteResult> {
  const { db, conversationId, config, messages } = args

  const latestInbound = await latestInboundMessage(db, conversationId)
  if (
    latestInbound?.content_type !== 'audio' ||
    !latestInbound.media_url ||
    latestInbound.content_text?.trim()
  ) {
    return { messages, voiceNote: null }
  }

  if (!canTranscribeVoiceNotes(config)) {
    return { messages, voiceNote: 'unheard' }
  }

  try {
    const transcript = await transcribeVoiceNote({
      apiKey: config.apiKey,
      model: config.model,
      baseUrl: config.baseUrl,
      audioUrl: latestInbound.media_url,
      mimeType: latestInbound.media_type || 'audio/ogg',
    })
    return {
      messages: [
        ...messages,
        { role: 'user', content: `[Voice message] ${transcript}` },
      ],
      voiceNote: 'transcribed',
    }
  } catch (err) {
    console.error('[ai/draft] voice transcription failed:', err)
    return { messages, voiceNote: 'unheard' }
  }
}
