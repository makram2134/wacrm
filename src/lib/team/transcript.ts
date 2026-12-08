/**
 * Voice-note transcripts in the inbox (Phase 5, feature 2 — Team &
 * Agent Productivity).
 *
 * Where transcripts live today: NOWHERE durable. The webhook
 * transcribes a voice note inline (for the voice-ordering hook and
 * the AI auto-reply) and then discards the transcript; the only
 * stored transcript is `order_drafts.transcript`, which is scoped
 * to order drafts, not to inbox messages. So this feature gets its
 * own table, `voice_transcripts` (one row per message, unique on
 * message_id) — the Phase 5 migration fragment creates it.
 *
 * Reuse, never re-transcribe: `transcribeVoiceNoteForMessage`
 * returns the stored transcript when one exists and only calls
 * Gemini (`src/lib/ai/transcribe.ts`) when it does not. The
 * transcribe function is injected so tests never hit the network.
 *
 * Read-only observer: this never runs in the webhook dispatch path
 * and never touches payment-confirmation handling.
 */

import type { SupabaseClient } from '@supabase/supabase-js'

import type { AiConfig } from '@/lib/ai/types'
import { transcribeVoiceNote } from '@/lib/ai/transcribe'
import { isMissingTableError } from '@/lib/sales/db'

export interface VoiceTranscript {
  id: string
  account_id: string
  message_id: string
  conversation_id: string
  contact_id: string | null
  transcript: string
  source: 'gemini' | 'manual'
  created_at: string
}

export interface VoiceMessageInput {
  id: string
  conversation_id: string
  contact_id?: string | null
  content_type: string
  media_url?: string | null
  media_type?: string | null
}

export type TranscribeFn = (args: {
  apiKey: string
  model: string
  baseUrl?: string | null
  audioUrl: string
  mimeType?: string
}) => Promise<string>

export interface TranscribeVoiceNoteResult {
  transcript: string
  /** True when the transcript already existed and Gemini was not called. */
  reused: boolean
}

/** Stored transcript for one message, or null when there is none. */
export async function getTranscriptForMessage(
  db: SupabaseClient,
  accountId: string,
  messageId: string,
): Promise<VoiceTranscript | null> {
  const { data, error } = await db
    .from('voice_transcripts')
    .select('*')
    .eq('account_id', accountId)
    .eq('message_id', messageId)
    .maybeSingle()
  if (error) {
    if (isMissingTableError(error)) return null
    throw error
  }
  return (data ?? null) as VoiceTranscript | null
}

/** All stored transcripts for a conversation, keyed by message id. */
export async function listTranscriptsForConversation(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
): Promise<Map<string, VoiceTranscript>> {
  const { data, error } = await db
    .from('voice_transcripts')
    .select('*')
    .eq('account_id', accountId)
    .eq('conversation_id', conversationId)
    .order('created_at', { ascending: true })
  if (error) {
    if (isMissingTableError(error)) return new Map()
    throw error
  }
  const map = new Map<string, VoiceTranscript>()
  for (const row of (data ?? []) as VoiceTranscript[]) {
    map.set(row.message_id, row)
  }
  return map
}

/** Upsert a transcript for a message (one row per message). */
export async function saveTranscript(
  db: SupabaseClient,
  accountId: string,
  input: {
    messageId: string
    conversationId: string
    contactId?: string | null
    transcript: string
    source?: 'gemini' | 'manual'
  },
): Promise<VoiceTranscript> {
  const { data, error } = await db
    .from('voice_transcripts')
    .upsert(
      {
        account_id: accountId,
        message_id: input.messageId,
        conversation_id: input.conversationId,
        contact_id: input.contactId ?? null,
        transcript: input.transcript.trim(),
        source: input.source ?? 'gemini',
      },
      { onConflict: 'message_id' },
    )
    .select('*')
    .single()
  if (error) throw error
  return data as VoiceTranscript
}

/**
 * Transcribe a voice-note message, reusing a stored transcript when
 * one exists. Only Gemini-backed accounts can transcribe (the native
 * Gemini API has audio input; other providers do not) — other
 * providers get an explicit error, not a silent empty result.
 * Throws on a non-audio message, a missing media URL, or a
 * provider failure; the caller maps that to the UI state.
 */
export async function transcribeVoiceNoteForMessage(args: {
  db: SupabaseClient
  accountId: string
  message: VoiceMessageInput
  config: AiConfig | null
  transcribe?: TranscribeFn
}): Promise<TranscribeVoiceNoteResult> {
  const { db, accountId, message, config } = args
  const transcribe = args.transcribe ?? transcribeVoiceNote

  const existing = await getTranscriptForMessage(db, accountId, message.id)
  if (existing) {
    return { transcript: existing.transcript, reused: true }
  }

  if (message.content_type !== 'audio') {
    throw new Error('message is not a voice note')
  }
  if (!message.media_url) {
    throw new Error('voice note has no audio URL')
  }
  const isGemini =
    config?.provider === 'openai_compatible' &&
    (config.baseUrl ?? '').includes('generativelanguage.googleapis.com')
  if (!config || !isGemini) {
    throw new Error('voice transcription needs a Gemini-backed AI config')
  }

  const transcript = await transcribe({
    apiKey: config.apiKey,
    model: config.model,
    baseUrl: config.baseUrl,
    audioUrl: message.media_url,
    mimeType: message.media_type || 'audio/ogg',
  })
  await saveTranscript(db, accountId, {
    messageId: message.id,
    conversationId: message.conversation_id,
    contactId: message.contact_id ?? null,
    transcript,
    source: 'gemini',
  })
  return { transcript, reused: false }
}
