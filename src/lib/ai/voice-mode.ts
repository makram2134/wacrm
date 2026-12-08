import type { SupabaseClient } from '@supabase/supabase-js'
import { isMissingTableError } from '@/lib/sales/db'
import { DEFAULT_TTS_VOICE, GEMINI_FEMALE_VOICE } from '@/lib/experience/tts'

/**
 * AI voice reply system (Feature 3, batch 8).
 *
 * Per-chat mode, set by the user on each individual chat (inbox
 * thread header / contact panel, via `/api/ai/voice-mode/[id]`).
 * Stored in `conversation_voice_settings` (fragment `frag-b.sql`).
 *
 *   - automatic (default for new chats): follow the customer's
 *     message type — voice note in → voice note out, text in → text
 *     out. This is the mode the "voice note in, voice note out"
 *     behaviour lives in.
 *   - male / female / random: always reply in voice, with that
 *     voice. Random picks male/female per reply.
 *   - text_only: never send a voice note, even to a voice message.
 *   - voice_only: always reply in voice, even to a text message.
 *
 * Language: the AI auto-detects the customer's language and replies
 * in that same language (Hindi → Hindi, English → English, Roman
 * Urdu/Hinglish → Hinglish, Urdu → Urdu) — see
 * `detectCustomerLanguage` + `buildSystemPrompt`. This SUPERSEDES
 * the old standing rule that "voice-note replies stay English"
 * (2026-12-07): that rule applied when voice replies were always
 * English by fiat; from this feature on, a voice reply follows the
 * customer's language exactly like a text reply does. The old
 * `replyInEnglish` flag in `buildSystemPrompt` is kept for other
 * callers but the auto-reply dispatcher no longer sets it.
 */

export const CHAT_VOICE_MODES = [
  'male',
  'female',
  'random',
  'text_only',
  'voice_only',
  'automatic',
] as const

export type ChatVoiceMode = (typeof CHAT_VOICE_MODES)[number]

/** New chats start here: mirror whatever the customer just sent. */
export const DEFAULT_CHAT_VOICE_MODE: ChatVoiceMode = 'automatic'

export function isChatVoiceMode(value: unknown): value is ChatVoiceMode {
  return (
    typeof value === 'string' &&
    (CHAT_VOICE_MODES as readonly string[]).includes(value)
  )
}

export interface VoiceReplyDecision {
  /** Whether the reply goes out as a voice note. */
  sendVoice: boolean
  /** Gemini prebuilt voice name when `sendVoice` is true, else null. */
  voiceName: string | null
}

export interface DecideVoiceReplyArgs {
  mode: ChatVoiceMode
  /** True when the inbound message we're answering was a voice note. */
  inboundIsVoice: boolean
  /** Voice to use when the mode doesn't pick one itself (account default). */
  defaultVoice?: string | null
  /** Test seam / per-reply randomness source. Defaults to `Math.random`. */
  random?: () => number
}

/** Pick one of the two reply voices at random (male / female). */
export function pickRandomReplyVoice(random: () => number = Math.random): string {
  return random() < 0.5 ? DEFAULT_TTS_VOICE : GEMINI_FEMALE_VOICE
}

/**
 * Decide whether this auto-reply goes out as a voice note, and with
 * which voice. Pure — no DB, no network — so the matrix is fully
 * unit-testable (see `voice-mode.test.ts`).
 *
 *   mode        inbound voice?  → outcome
 *   automatic   yes             → voice, account default voice
 *   automatic   no              → text
 *   male        either          → voice, Fenrir (deep male)
 *   female      either          → voice, Aoede (female)
 *   random      either          → voice, Fenrir or Aoede per reply
 *   text_only   either          → text
 *   voice_only  either          → voice, account default voice
 */
export function decideVoiceReply(args: DecideVoiceReplyArgs): VoiceReplyDecision {
  const { mode, inboundIsVoice } = args
  const defaultVoice = args.defaultVoice?.trim() || DEFAULT_TTS_VOICE
  const random = args.random ?? Math.random

  switch (mode) {
    case 'text_only':
      return { sendVoice: false, voiceName: null }
    case 'voice_only':
      return { sendVoice: true, voiceName: defaultVoice }
    case 'male':
      return { sendVoice: true, voiceName: DEFAULT_TTS_VOICE }
    case 'female':
      return { sendVoice: true, voiceName: GEMINI_FEMALE_VOICE }
    case 'random':
      return { sendVoice: true, voiceName: pickRandomReplyVoice(random) }
    case 'automatic':
    default:
      return inboundIsVoice
        ? { sendVoice: true, voiceName: defaultVoice }
        : { sendVoice: false, voiceName: null }
  }
}

// ============================================================
// Per-chat storage (fail-open: missing table → default 'automatic')
// ============================================================

/**
 * Load the chat's voice mode. Returns the default (`automatic`) when
 * there is no row, the table isn't applied yet, or the lookup fails
 * — the dispatcher must never lose a reply over a settings read.
 */
export async function loadChatVoiceMode(
  db: SupabaseClient,
  conversationId: string,
): Promise<ChatVoiceMode> {
  try {
    const { data, error } = await db
      .from('conversation_voice_settings')
      .select('voice_mode')
      .eq('conversation_id', conversationId)
      .maybeSingle()
    if (error || !data) return DEFAULT_CHAT_VOICE_MODE
    return isChatVoiceMode(data.voice_mode)
      ? data.voice_mode
      : DEFAULT_CHAT_VOICE_MODE
  } catch {
    return DEFAULT_CHAT_VOICE_MODE
  }
}

/**
 * Save the chat's voice mode (upsert). Returns false when the table
 * isn't applied yet or the write fails — the API route turns that
 * into an honest 503 instead of pretending the setting saved.
 */
export async function saveChatVoiceMode(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
  mode: ChatVoiceMode,
): Promise<boolean> {
  try {
    const { error } = await db.from('conversation_voice_settings').upsert(
      {
        conversation_id: conversationId,
        account_id: accountId,
        voice_mode: mode,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'conversation_id' },
    )
    if (error) {
      if (isMissingTableError(error)) return false
      console.error('[ai voice mode] save failed:', error)
      return false
    }
    return true
  } catch (err) {
    console.error('[ai voice mode] save failed:', err)
    return false
  }
}
