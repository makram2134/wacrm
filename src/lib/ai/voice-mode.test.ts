import { describe, it, expect } from 'vitest'
import {
  decideVoiceReply,
  isChatVoiceMode,
  loadChatVoiceMode,
  pickRandomReplyVoice,
  DEFAULT_CHAT_VOICE_MODE,
  type ChatVoiceMode,
} from './voice-mode'
import { DEFAULT_TTS_VOICE, GEMINI_FEMALE_VOICE } from '@/lib/experience/tts'
import type { SupabaseClient } from '@supabase/supabase-js'

describe('decideVoiceReply — decision matrix', () => {
  it.each([
    // [mode, inboundIsVoice, expected sendVoice]
    ['male', true, true],
    ['male', false, true],
    ['female', true, true],
    ['female', false, true],
    ['random', true, true],
    ['random', false, true],
    ['text_only', true, false],
    ['text_only', false, false],
    ['voice_only', true, true],
    ['voice_only', false, true],
    ['automatic', true, true],
    ['automatic', false, false],
  ] as [ChatVoiceMode, boolean, boolean][])(
    '%s with inbound voice=%s → sendVoice=%s',
    (mode, inboundIsVoice, sendVoice) => {
      expect(decideVoiceReply({ mode, inboundIsVoice }).sendVoice).toBe(
        sendVoice,
      )
    },
  )

  it('male uses Fenrir, female uses Aoede', () => {
    expect(
      decideVoiceReply({ mode: 'male', inboundIsVoice: false }).voiceName,
    ).toBe(DEFAULT_TTS_VOICE)
    expect(decideVoiceReply({ mode: 'male', inboundIsVoice: false }).voiceName).toBe(
      'Fenrir',
    )
    expect(
      decideVoiceReply({ mode: 'female', inboundIsVoice: false }).voiceName,
    ).toBe(GEMINI_FEMALE_VOICE)
    expect(decideVoiceReply({ mode: 'female', inboundIsVoice: false }).voiceName).toBe(
      'Aoede',
    )
  })

  it('text_only never picks a voice', () => {
    expect(
      decideVoiceReply({ mode: 'text_only', inboundIsVoice: true }).voiceName,
    ).toBeNull()
  })

  it('random picks per reply (both voices reachable)', () => {
    const picked = new Set([
      pickRandomReplyVoice(() => 0.1),
      pickRandomReplyVoice(() => 0.9),
    ])
    expect(picked).toEqual(new Set(['Fenrir', 'Aoede']))
  })

  it('automatic with a voice note uses the account default voice', () => {
    expect(
      decideVoiceReply({
        mode: 'automatic',
        inboundIsVoice: true,
        defaultVoice: 'Charon',
      }).voiceName,
    ).toBe('Charon')
    expect(
      decideVoiceReply({ mode: 'automatic', inboundIsVoice: true }).voiceName,
    ).toBe('Fenrir')
  })

  it('defaults to Automatic for new chats', () => {
    expect(DEFAULT_CHAT_VOICE_MODE).toBe('automatic')
    expect(isChatVoiceMode('automatic')).toBe(true)
    expect(isChatVoiceMode('bogus')).toBe(false)
    expect(isChatVoiceMode(null)).toBe(false)
  })
})

describe('loadChatVoiceMode — fail-open', () => {
  function dbReturning(row: { voice_mode: string } | null, error: unknown = null) {
    const chain: Record<string, unknown> = {}
    chain.from = () => chain
    chain.select = () => chain
    chain.eq = () => chain
    chain.maybeSingle = () => Promise.resolve({ data: row, error })
    return chain as unknown as SupabaseClient
  }

  it('returns the stored mode', async () => {
    expect(
      await loadChatVoiceMode(dbReturning({ voice_mode: 'female' }), 'conv'),
    ).toBe('female')
  })

  it('returns automatic when there is no row', async () => {
    expect(await loadChatVoiceMode(dbReturning(null), 'conv')).toBe('automatic')
  })

  it('returns automatic on a lookup error (missing table)', async () => {
    const db = dbReturning(null, { code: '42P01', message: 'does not exist' })
    expect(await loadChatVoiceMode(db, 'conv')).toBe('automatic')
  })

  it('returns automatic for an unknown stored value', async () => {
    expect(
      await loadChatVoiceMode(dbReturning({ voice_mode: 'weird' }), 'conv'),
    ).toBe('automatic')
  })
})
