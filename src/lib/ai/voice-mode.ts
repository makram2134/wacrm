import type { SupabaseClient } from '@supabase/supabase-js'
import { isMissingTableError } from '@/lib/sales/db'
import {
  detectExplicitVoicePreference,
  isExplanatoryReply,
  type ExplicitVoicePreference,
} from './reply-voice-decision'
import {
  DEFAULT_TTS_VOICE,
  GEMINI_FEMALE_VOICE,
  GEMINI_FEMALE_VOICES,
  GEMINI_MALE_VOICES,
} from '@/lib/experience/tts'

/**
 * AI voice reply system (Feature 3, batch 8).
 *
 * Per-chat mode, set by the user on each individual chat (inbox
 * thread header / contact panel, via `/api/ai/voice-mode/[id]`).
 * Stored in `conversation_voice_settings` (fragment `frag-b.sql`).
 *
 *   - automatic (default for new chats): the reply's length /
 *     nature decides (user's rule, 2026-12-09 — see
 *     `./reply-voice-decision`): a short reply (greeting,
 *     confirmation, a single price) goes out as text, an
 *     explanatory reply (multi-sentence explanation, steps) as a
 *     voice note; an explicit customer request in the latest turn
 *     ("voice mein bolo" / "likh ke bhejo") outranks the length
 *     rule. When no reply text is available (owner-composer TTS
 *     route), automatic falls back to the old behaviour — voice
 *     note in → voice note out, text in → text out.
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
  /**
   * The generated reply text, when the caller has it (the auto-reply
   * dispatcher). In `automatic` mode only, the short-vs-explanatory
   * rule decides from it (see `./reply-voice-decision`): short →
   * text, explanatory → voice. Omitted by the owner-composer TTS
   * route, which has no reply text — then `automatic` behaves
   * exactly as before (inbound format decides).
   */
  replyText?: string | null
  /**
   * The customer's explicit format request from the latest user
   * turn (`detectExplicitVoicePreference`), when the caller
   * detected one. In `automatic` mode only, it outranks the
   * length/nature rule but never the owner's per-chat mode.
   * Per-turn only — the caller re-detects it every dispatch.
   */
  explicitPreference?: ExplicitVoicePreference | null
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
 * Precedence (highest first), per the user's rule of 2026-12-09:
 *   1. Owner's explicit per-chat mode: text_only → always text;
 *      voice_only / male / female / random → always voice, exactly
 *      as before (replyText / explicitPreference never override).
 *   2. Explicit customer request, `automatic` mode only:
 *      voice → voice, text → text.
 *   3. Length/nature rule, `automatic` mode only, when a reply
 *      text was supplied: short → text, explanatory → voice
 *      (see `./reply-voice-decision`).
 *   4. No reply text supplied (owner-composer TTS route): `automatic`
 *      behaves exactly as before — inbound format decides.
 *
 *   mode        inbound voice?  replyText        → outcome
 *   automatic   yes             (short)          → text
 *   automatic   yes             (explanatory)    → voice, account default
 *   automatic   no              (explanatory)    → voice, account default
 *   automatic   no              (short)          → text
 *   automatic   either          (not supplied)   → voice iff inbound voice
 *   male        either          anything         → voice, Fenrir
 *   female      either          anything         → voice, Aoede
 *   random      either          anything         → voice, Fenrir/Aoede
 *   text_only   either          anything         → text
 *   voice_only  either          anything         → voice, account default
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
    default: {
      if (args.explicitPreference === 'voice') {
        return { sendVoice: true, voiceName: defaultVoice }
      }
      if (args.explicitPreference === 'text') {
        return { sendVoice: false, voiceName: null }
      }
      if (args.replyText != null) {
        return isExplanatoryReply(args.replyText)
          ? { sendVoice: true, voiceName: defaultVoice }
          : { sendVoice: false, voiceName: null }
      }
      return inboundIsVoice
        ? { sendVoice: true, voiceName: defaultVoice }
        : { sendVoice: false, voiceName: null }
    }
  }
}

// Re-exported for callers that detect the preference themselves.
export { detectExplicitVoicePreference }
export type { ExplicitVoicePreference }

/**
 * Which ElevenLabs registry gender a reply needs, from the voice
 * already resolved for it (a Gemini voice name from
 * `resolveVoiceForReply` / `resolveOwnerVoiceOverride`) or the
 * per-chat mode. Pure — no DB, no network.
 *
 *   - A known Gemini voice name decides: Aoede / Kore / Sulafat →
 *     female, Fenrir / Charon → male. This is the authoritative
 *     source for `random` (the roll already happened) and for
 *     `automatic` / `voice_only` (the resolved voice is the account
 *     default).
 *   - An unknown name falls through to an explicit male / female
 *     mode, then to the account default voice's gender, then to
 *     'male' (the account default voice is Fenrir).
 */
export function resolveElevenLabsGenderForMode(args: {
  voiceName?: string | null
  mode?: ChatVoiceMode | null
  defaultVoice?: string | null
}): 'male' | 'female' {
  const genderOfName = (
    name: string | null | undefined,
  ): 'male' | 'female' | null => {
    if (!name) return null
    if ((GEMINI_FEMALE_VOICES as readonly string[]).includes(name)) {
      return 'female'
    }
    if ((GEMINI_MALE_VOICES as readonly string[]).includes(name)) {
      return 'male'
    }
    return null
  }
  return (
    genderOfName(args.voiceName) ??
    (args.mode === 'female'
      ? 'female'
      : args.mode === 'male'
        ? 'male'
        : null) ??
    genderOfName(args.defaultVoice) ??
    'male'
  )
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
 * Load the chat's voice mode AND its locked resolved voice in one
 * query (same row, same table). Used by the owner-composer TTS route
 * so resolving the reply voice costs one round trip, not two.
 * Fail-open: a missing table/row reads as the default mode with no
 * lock, and a missing `resolved_voice` column (migration 084 not
 * applied yet) falls back to a mode-only read — the caller then
 * resolves fresh, i.e. today's behaviour. Never throws.
 */
export async function loadChatVoiceSettings(
  db: SupabaseClient,
  conversationId: string,
): Promise<{ mode: ChatVoiceMode; lockedVoice: string | null }> {
  try {
    const { data, error } = await db
      .from('conversation_voice_settings')
      .select('voice_mode, resolved_voice')
      .eq('conversation_id', conversationId)
      .maybeSingle()
    if (!error && data) {
      return {
        mode: isChatVoiceMode(data.voice_mode)
          ? data.voice_mode
          : DEFAULT_CHAT_VOICE_MODE,
        lockedVoice: isPlausibleVoiceName(data.resolved_voice)
          ? data.resolved_voice
          : null,
      }
    }
    if (error && isMissingResolvedVoiceColumnError(error)) {
      const mode = await loadChatVoiceMode(db, conversationId)
      return { mode, lockedVoice: null }
    }
    return { mode: DEFAULT_CHAT_VOICE_MODE, lockedVoice: null }
  } catch {
    return { mode: DEFAULT_CHAT_VOICE_MODE, lockedVoice: null }
  }
}

/**
 * Save the chat's voice mode (upsert). Returns false when the table
 * isn't applied yet or the write fails — the API route turns that
 * into an honest 503 instead of pretending the setting saved.
 *
 * Changing the mode CLEARS the locked resolved voice (see
 * `resolveVoiceForReply`): the next voice reply re-resolves under the
 * new mode instead of keeping the old mode's voice. The clear rides
 * in the same upsert as the mode save, so the two can never drift
 * apart; when the `resolved_voice` column isn't applied yet
 * (migration 084 pending) the upsert is retried without it, so the
 * mode save itself never fails over the new column.
 */
export async function saveChatVoiceMode(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
  mode: ChatVoiceMode,
): Promise<boolean> {
  try {
    // Best-effort read: a missing row reads back as the default
    // ('automatic'), and clearing a lock that never existed is a
    // no-op — either way the comparison below is correct.
    const currentMode = await loadChatVoiceMode(db, conversationId)
    const modeChanged = currentMode !== mode
    const payload: Record<string, unknown> = {
      conversation_id: conversationId,
      account_id: accountId,
      voice_mode: mode,
      updated_at: new Date().toISOString(),
    }
    if (modeChanged) payload.resolved_voice = null
    const { error } = await db.from('conversation_voice_settings').upsert(
      payload,
      { onConflict: 'conversation_id' },
    )
    if (error) {
      if (isMissingResolvedVoiceColumnError(error) && modeChanged) {
        // Column not applied yet — retry the mode save alone. The
        // lock cannot exist without its column, so nothing is lost.
        delete payload.resolved_voice
        const retry = await db
          .from('conversation_voice_settings')
          .upsert(payload, { onConflict: 'conversation_id' })
        if (retry.error) {
          if (isMissingTableError(retry.error)) return false
          console.error('[ai voice mode] save failed:', retry.error)
          return false
        }
        return true
      }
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

// ============================================================
// Locked resolved voice (Part 4): one voice per conversation
// ============================================================

/** Gemini prebuilt voice names are short ASCII identifiers (same
 *  shape `resolveTtsVoice` accepts). Anything else stored in the
 *  lock column is ignored, never sent to TTS. */
export function isPlausibleVoiceName(value: unknown): value is string {
  return (
    typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value)
  )
}

/**
 * True when a Supabase/PostgREST error means "the `resolved_voice`
 * column does not exist yet" — PostgREST's schema-cache miss
 * (PGRST204), Postgres' undefined-column (42703), or a message
 * naming the column. The lock column lands with migration 084,
 * which may not be applied yet when the code ships; every lock
 * read/write treats that as "no lock", never an error.
 */
export function isMissingResolvedVoiceColumnError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { code?: unknown; message?: unknown }
  if (err.code === '42703' || err.code === 'PGRST204') return true
  return (
    typeof err.message === 'string' &&
    err.message.includes('resolved_voice') &&
    (err.message.includes('does not exist') ||
      err.message.includes('Could not find the column'))
  )
}

/**
 * Load the conversation's locked voice (migration 084's
 * `resolved_voice` column). Returns null when there is no row, no
 * lock is stored, the table/column isn't applied yet, or the lookup
 * fails — the caller then resolves fresh, i.e. today's behaviour.
 * Never throws.
 */
export async function loadLockedVoice(
  db: SupabaseClient,
  conversationId: string,
): Promise<string | null> {
  try {
    const { data, error } = await db
      .from('conversation_voice_settings')
      .select('resolved_voice')
      .eq('conversation_id', conversationId)
      .maybeSingle()
    if (error || !data) return null
    return isPlausibleVoiceName(data.resolved_voice)
      ? data.resolved_voice
      : null
  } catch {
    return null
  }
}

/**
 * Store (or clear, with `null`) the conversation's locked voice.
 * Upsert: a conversation with no settings row yet gets one (voice
 * mode defaults to 'automatic', which is what a missing row reads
 * back as anyway). Returns false when the column/table isn't applied
 * yet or the write fails — the caller ignores the result, so a
 * failed lock store never costs the customer their reply. Never
 * throws.
 */
export async function saveLockedVoice(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
  voice: string | null,
): Promise<boolean> {
  try {
    const { error } = await db.from('conversation_voice_settings').upsert(
      {
        conversation_id: conversationId,
        account_id: accountId,
        resolved_voice: voice,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'conversation_id' },
    )
    if (error) return false
    return true
  } catch {
    return false
  }
}

/**
 * Resolve the voice for THIS reply, honouring the per-conversation
 * lock (Part 4).
 *
 *   - Text replies never lock a voice: `automatic` answering a text
 *     message returns `sendVoice: false` without reading or writing
 *     the lock, so a text-only exchange leaves the first voice reply
 *     free to resolve fresh.
 *   - A stored lock wins: the same voice every reply for the whole
 *     conversation, whichever mode resolved it. `random` therefore
 *     rolls ONCE (on the first voice reply) instead of per reply,
 *     and `automatic` keeps its first voice even if the account's
 *     default voice setting changes mid-conversation.
 *   - No lock yet: resolve exactly like `decideVoiceReply` (male →
 *     Fenrir, female → Aoede, random → one roll, automatic /
 *     voice_only → account default voice) and STORE the result, so
 *     the next reply reuses it. A failed store (column not applied
 *     yet) is ignored — the reply still goes out with the resolved
 *     voice, i.e. today's behaviour.
 *   - Belt-and-braces: a lock naming a known voice of the OPPOSITE
 *     gender to an explicit male/female mode is treated as stale
 *     (e.g. the mode was changed through a path that bypassed the
 *     clear in `saveChatVoiceMode`) and re-resolved.
 *
 * `decideVoiceReply` stays the pure sendVoice matrix; only the voice
 * NAME comes from the lock.
 */
export interface ResolveVoiceForReplyOptions {
  /**
   * Lock already loaded by the caller (Worker B speed audit) —
   * e.g. `loadChatVoiceSettings`, which reads the mode AND the lock
   * in one query. `undefined` (the default) loads the lock fresh
   * here, exactly as before; a value (voice name or null) is used
   * as-is, so the voice path costs no second round trip to
   * `conversation_voice_settings`. An implausible name reads as
   * "no lock", exactly like `loadLockedVoice` treats one. The
   * stale-opposite-gender check below still applies to a passed
   * lock, and the store on first voice reply still happens here.
   */
  lockedVoice?: string | null
}

export async function resolveVoiceForReply(
  db: SupabaseClient,
  accountId: string,
  conversationId: string,
  args: DecideVoiceReplyArgs,
  opts: ResolveVoiceForReplyOptions = {},
): Promise<VoiceReplyDecision> {
  const decision = decideVoiceReply(args)
  if (!decision.sendVoice || !decision.voiceName) return decision

  const locked =
    opts.lockedVoice !== undefined
      ? isPlausibleVoiceName(opts.lockedVoice)
        ? opts.lockedVoice
        : null
      : await loadLockedVoice(db, conversationId)
  if (locked) {
    const staleOppositeGender =
      (args.mode === 'male' &&
        (GEMINI_FEMALE_VOICES as readonly string[]).includes(locked)) ||
      (args.mode === 'female' &&
        (GEMINI_MALE_VOICES as readonly string[]).includes(locked))
    if (!staleOppositeGender) {
      return { sendVoice: true, voiceName: locked }
    }
  }

  // First voice reply under this mode — lock the resolved voice.
  // Best-effort: never let a lock write cost the reply.
  await saveLockedVoice(
    db,
    accountId,
    conversationId,
    decision.voiceName,
  ).catch(() => false)
  return decision
}
