import { describe, it, expect } from 'vitest'
import {
  decideVoiceReply,
  isChatVoiceMode,
  isMissingResolvedVoiceColumnError,
  isPlausibleVoiceName,
  loadChatVoiceMode,
  loadChatVoiceSettings,
  loadLockedVoice,
  pickRandomReplyVoice,
  resolveElevenLabsGenderForMode,
  resolveVoiceForReply,
  saveChatVoiceMode,
  saveLockedVoice,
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

  // Short-vs-explanatory rule (2026-12-09): in `automatic` mode the
  // REPLY decides, not the inbound format.
  it('automatic + short reply → text even when the inbound was a voice note', () => {
    for (const replyText of [
      'Hello!',
      'Ji, TikTok 1000 Likes Rs 150 mein mil jayenge. Apna TikTok link bhej dein?',
    ]) {
      expect(
        decideVoiceReply({ mode: 'automatic', inboundIsVoice: true, replyText }),
      ).toEqual({ sendVoice: false, voiceName: null })
    }
  })

  it('automatic + explanatory reply → voice even when the inbound was text', () => {
    expect(
      decideVoiceReply({
        mode: 'automatic',
        inboundIsVoice: false,
        replyText:
          'Ji bilkul, order karne ke liye pehle aap apna TikTok link bhej dein, phir payment JazzCash se kar dein, uske baad hum aapka order 24 ghante ke andar complete kar denge aur aapko screenshot bhi bhej denge.',
      }),
    ).toEqual({ sendVoice: true, voiceName: 'Fenrir' })
  })

  it('automatic + step list → voice even when short', () => {
    expect(
      decideVoiceReply({
        mode: 'automatic',
        inboundIsVoice: false,
        replyText: '1. Link bhejein\n2. Payment karein\n3. Screenshot bhejein',
      }).sendVoice,
    ).toBe(true)
  })

  it('automatic + explicit voice request → voice even for a short reply', () => {
    expect(
      decideVoiceReply({
        mode: 'automatic',
        inboundIsVoice: false,
        replyText: 'Hello!',
        explicitPreference: 'voice',
      }),
    ).toEqual({ sendVoice: true, voiceName: 'Fenrir' })
  })

  it('automatic + explicit text request → text even for an explanatory reply', () => {
    expect(
      decideVoiceReply({
        mode: 'automatic',
        inboundIsVoice: true,
        replyText:
          'Ji bilkul, order karne ke liye pehle aap apna TikTok link bhej dein, phir payment JazzCash se kar dein, uske baad hum aapka order 24 ghante ke andar complete kar denge aur aapko screenshot bhi bhej denge.',
        explicitPreference: 'text',
      }),
    ).toEqual({ sendVoice: false, voiceName: null })
  })

  it('automatic without a reply text behaves exactly as before (composer caller)', () => {
    // The owner-composer TTS route passes no replyText, so the
    // inbound format still decides — its behaviour is identical.
    expect(
      decideVoiceReply({ mode: 'automatic', inboundIsVoice: true }),
    ).toEqual({ sendVoice: true, voiceName: 'Fenrir' })
    expect(
      decideVoiceReply({ mode: 'automatic', inboundIsVoice: false }),
    ).toEqual({ sendVoice: false, voiceName: null })
    expect(
      decideVoiceReply({
        mode: 'automatic',
        inboundIsVoice: true,
        replyText: null,
      }),
    ).toEqual({ sendVoice: true, voiceName: 'Fenrir' })
  })

  it('explicit per-chat modes ignore replyText and explicitPreference', () => {
    // Owner's mode wins outright: text_only stays text for a long
    // reply the customer asked to hear, and voice_only / male /
    // female stay voice for a short reply the customer asked to read.
    expect(
      decideVoiceReply({
        mode: 'text_only',
        inboundIsVoice: true,
        replyText:
          'Ji bilkul, order karne ke liye pehle aap apna TikTok link bhej dein, phir payment JazzCash se kar dein, uske baad hum aapka order 24 ghante ke andar complete kar denge aur aapko screenshot bhi bhej denge.',
        explicitPreference: 'voice',
      }),
    ).toEqual({ sendVoice: false, voiceName: null })
    for (const mode of ['voice_only', 'male', 'female', 'random'] as const) {
      expect(
        decideVoiceReply({
          mode,
          inboundIsVoice: false,
          replyText: 'Hello!',
          explicitPreference: 'text',
        }).sendVoice,
      ).toBe(true)
    }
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

// ============================================================
// Per-conversation voice lock (Part 4)
// ============================================================

interface VoiceSettingsRowState {
  voice_mode: string
  resolved_voice: string | null
}

const MISSING_COLUMN_ERROR = {
  code: 'PGRST204',
  message:
    'Could not find the column "conversation_voice_settings"."resolved_voice" in the schema cache.',
}

/**
 * In-memory fake for `conversation_voice_settings`, with an optional
 * missing-`resolved_voice`-column mode (migration 084 not applied).
 * `rows` is exposed so tests can assert exactly what got stored.
 */
function fakeVoiceSettingsDb(opts: {
  missingResolvedVoiceColumn?: boolean
  rows?: Map<string, VoiceSettingsRowState>
} = {}) {
  const rows =
    opts.rows ?? new Map<string, VoiceSettingsRowState>()
  const missingColumn = opts.missingResolvedVoiceColumn === true
  let selectedCols = ''
  let eqValue: unknown = null

  const chain: Record<string, unknown> = {}
  chain.from = () => chain
  chain.select = (cols: string) => {
    selectedCols = cols
    return chain
  }
  chain.eq = (_col: string, value: unknown) => {
    eqValue = value
    return chain
  }
  chain.maybeSingle = () => {
    if (missingColumn && selectedCols.includes('resolved_voice')) {
      return Promise.resolve({ data: null, error: MISSING_COLUMN_ERROR })
    }
    const row = rows.get(String(eqValue))
    if (!row) return Promise.resolve({ data: null, error: null })
    const data: Record<string, unknown> = {}
    for (const col of selectedCols.split(',').map((c) => c.trim())) {
      data[col] = (row as unknown as Record<string, unknown>)[col] ?? null
    }
    return Promise.resolve({ data, error: null })
  }
  chain.upsert = (payload: Record<string, unknown>) => {
    if (missingColumn && 'resolved_voice' in payload) {
      return Promise.resolve({ error: MISSING_COLUMN_ERROR })
    }
    const id = String(payload.conversation_id)
    const prev = rows.get(id) ?? {
      voice_mode: 'automatic',
      resolved_voice: null,
    }
    rows.set(id, {
      voice_mode: (payload.voice_mode as string) ?? prev.voice_mode,
      resolved_voice:
        'resolved_voice' in payload
          ? (payload.resolved_voice as string | null)
          : prev.resolved_voice,
    })
    return Promise.resolve({ error: null })
  }
  return { db: chain as unknown as SupabaseClient, rows }
}

describe('loadChatVoiceSettings — one query for mode + lock', () => {
  it('returns the stored mode and the locked voice together', async () => {
    const { db, rows } = fakeVoiceSettingsDb()
    rows.set('conv-1', { voice_mode: 'female', resolved_voice: 'Aoede' })
    await expect(loadChatVoiceSettings(db, 'conv-1')).resolves.toEqual({
      mode: 'female',
      lockedVoice: 'Aoede',
    })
  })

  it('returns automatic + null when there is no row', async () => {
    const { db } = fakeVoiceSettingsDb()
    await expect(loadChatVoiceSettings(db, 'conv-1')).resolves.toEqual({
      mode: 'automatic',
      lockedVoice: null,
    })
  })

  it('falls back to a mode-only read when resolved_voice is not applied yet', async () => {
    const { db, rows } = fakeVoiceSettingsDb({
      missingResolvedVoiceColumn: true,
    })
    rows.set('conv-1', { voice_mode: 'female', resolved_voice: 'Aoede' })
    await expect(loadChatVoiceSettings(db, 'conv-1')).resolves.toEqual({
      mode: 'female',
      lockedVoice: null,
    })
  })
})

describe('resolveVoiceForReply — voice locked per conversation', () => {
  it('random rolls ONCE per conversation, never per reply', async () => {
    const { db, rows } = fakeVoiceSettingsDb()
    const first = await resolveVoiceForReply(db, 'acct', 'conv', {
      mode: 'random',
      inboundIsVoice: true,
      random: () => 0.1,
    })
    expect(first).toEqual({ sendVoice: true, voiceName: 'Fenrir' })
    expect(rows.get('conv')?.resolved_voice).toBe('Fenrir')
    // A second reply rolls the other way — the lock still wins.
    const second = await resolveVoiceForReply(db, 'acct', 'conv', {
      mode: 'random',
      inboundIsVoice: true,
      random: () => 0.9,
    })
    expect(second).toEqual({ sendVoice: true, voiceName: 'Fenrir' })
    expect(rows.get('conv')?.resolved_voice).toBe('Fenrir')
  })

  it('male / female stay the same voice across replies', async () => {
    const { db, rows } = fakeVoiceSettingsDb()
    for (const mode of ['male', 'female'] as const) {
      const expected = mode === 'male' ? 'Fenrir' : 'Aoede'
      const first = await resolveVoiceForReply(db, 'acct', `conv-${mode}`, {
        mode,
        inboundIsVoice: false,
      })
      const second = await resolveVoiceForReply(db, 'acct', `conv-${mode}`, {
        mode,
        inboundIsVoice: true,
      })
      expect(first.voiceName).toBe(expected)
      expect(second.voiceName).toBe(expected)
      expect(rows.get(`conv-${mode}`)?.resolved_voice).toBe(expected)
    }
  })

  it('automatic locks after its first voice reply; text turns do not lock', async () => {
    const { db, rows } = fakeVoiceSettingsDb()
    // Text-only turns: no voice out, no lock written.
    const text = await resolveVoiceForReply(db, 'acct', 'conv', {
      mode: 'automatic',
      inboundIsVoice: false,
      defaultVoice: 'Charon',
    })
    expect(text).toEqual({ sendVoice: false, voiceName: null })
    expect(rows.has('conv')).toBe(false)

    // First voice reply locks the account default voice.
    const firstVoice = await resolveVoiceForReply(db, 'acct', 'conv', {
      mode: 'automatic',
      inboundIsVoice: true,
      defaultVoice: 'Charon',
    })
    expect(firstVoice).toEqual({ sendVoice: true, voiceName: 'Charon' })
    expect(rows.get('conv')?.resolved_voice).toBe('Charon')

    // The account default changes mid-conversation — the lock stays.
    const secondVoice = await resolveVoiceForReply(db, 'acct', 'conv', {
      mode: 'automatic',
      inboundIsVoice: true,
      defaultVoice: 'Kore',
    })
    expect(secondVoice).toEqual({ sendVoice: true, voiceName: 'Charon' })

    // A later text turn still sends text (the lock only fixes the
    // voice NAME, never the sendVoice decision).
    const laterText = await resolveVoiceForReply(db, 'acct', 'conv', {
      mode: 'automatic',
      inboundIsVoice: false,
      defaultVoice: 'Kore',
    })
    expect(laterText).toEqual({ sendVoice: false, voiceName: null })
    expect(rows.get('conv')?.resolved_voice).toBe('Charon')
  })

  it('automatic short replies do not lock; explanatory replies lock like voice turns', async () => {
    const { db, rows } = fakeVoiceSettingsDb()
    // Short reply to a voice note: text out, no lock written — the
    // first voice reply still resolves fresh afterwards.
    const short = await resolveVoiceForReply(db, 'acct', 'conv', {
      mode: 'automatic',
      inboundIsVoice: true,
      replyText: 'Ji, TikTok 1000 Likes Rs 150 mein mil jayenge.',
      defaultVoice: 'Charon',
    })
    expect(short).toEqual({ sendVoice: false, voiceName: null })
    expect(rows.has('conv')).toBe(false)

    // Explanatory reply to a TEXT message: voice out, locks Charon.
    const explanatory = await resolveVoiceForReply(db, 'acct', 'conv', {
      mode: 'automatic',
      inboundIsVoice: false,
      replyText:
        'Ji bilkul, order karne ke liye pehle aap apna TikTok link bhej dein, phir payment JazzCash se kar dein, uske baad hum aapka order 24 ghante ke andar complete kar denge aur aapko screenshot bhi bhej denge.',
      defaultVoice: 'Charon',
    })
    expect(explanatory).toEqual({ sendVoice: true, voiceName: 'Charon' })
    expect(rows.get('conv')?.resolved_voice).toBe('Charon')
  })

  it('voice_only locks the account default voice on its first reply', async () => {
    const { db, rows } = fakeVoiceSettingsDb()
    const first = await resolveVoiceForReply(db, 'acct', 'conv', {
      mode: 'voice_only',
      inboundIsVoice: false,
      defaultVoice: 'Charon',
    })
    expect(first).toEqual({ sendVoice: true, voiceName: 'Charon' })
    const second = await resolveVoiceForReply(db, 'acct', 'conv', {
      mode: 'voice_only',
      inboundIsVoice: true,
      defaultVoice: 'Aoede',
    })
    expect(second).toEqual({ sendVoice: true, voiceName: 'Charon' })
    expect(rows.get('conv')?.resolved_voice).toBe('Charon')
  })

  it('text_only never locks a voice', async () => {
    const { db, rows } = fakeVoiceSettingsDb()
    const decision = await resolveVoiceForReply(db, 'acct', 'conv', {
      mode: 'text_only',
      inboundIsVoice: true,
    })
    expect(decision).toEqual({ sendVoice: false, voiceName: null })
    expect(rows.has('conv')).toBe(false)
  })

  it('changing the mode clears the lock so it re-resolves under the new mode', async () => {
    const { db, rows } = fakeVoiceSettingsDb()
    expect(
      await saveChatVoiceMode(db, 'acct', 'conv', 'random'),
    ).toBe(true)
    const locked = await resolveVoiceForReply(db, 'acct', 'conv', {
      mode: 'random',
      inboundIsVoice: true,
      random: () => 0.1,
    })
    expect(locked.voiceName).toBe('Fenrir')
    expect(rows.get('conv')).toEqual({
      voice_mode: 'random',
      resolved_voice: 'Fenrir',
    })

    // Owner switches to female: the lock is cleared with the save.
    expect(
      await saveChatVoiceMode(db, 'acct', 'conv', 'female'),
    ).toBe(true)
    expect(rows.get('conv')).toEqual({
      voice_mode: 'female',
      resolved_voice: null,
    })
    const after = await resolveVoiceForReply(db, 'acct', 'conv', {
      mode: 'female',
      inboundIsVoice: true,
    })
    expect(after).toEqual({ sendVoice: true, voiceName: 'Aoede' })
  })

  it('saving the SAME mode does not clear the lock', async () => {
    const { db, rows } = fakeVoiceSettingsDb()
    await saveChatVoiceMode(db, 'acct', 'conv', 'male')
    await resolveVoiceForReply(db, 'acct', 'conv', {
      mode: 'male',
      inboundIsVoice: true,
    })
    expect(rows.get('conv')?.resolved_voice).toBe('Fenrir')
    expect(await saveChatVoiceMode(db, 'acct', 'conv', 'male')).toBe(true)
    expect(rows.get('conv')?.resolved_voice).toBe('Fenrir')
  })
})

describe('voice lock — missing-column fail-open (migration 084 pending)', () => {
  it('loadLockedVoice returns null and the resolver behaves exactly as today', async () => {
    const { db } = fakeVoiceSettingsDb({ missingResolvedVoiceColumn: true })
    expect(await loadLockedVoice(db, 'conv')).toBeNull()
    // No lock can be read or stored, so random rolls per reply again
    // — the pre-lock behaviour, with no throw and no lost reply.
    const first = await resolveVoiceForReply(db, 'acct', 'conv', {
      mode: 'random',
      inboundIsVoice: true,
      random: () => 0.1,
    })
    const second = await resolveVoiceForReply(db, 'acct', 'conv', {
      mode: 'random',
      inboundIsVoice: true,
      random: () => 0.9,
    })
    expect(first).toEqual({ sendVoice: true, voiceName: 'Fenrir' })
    expect(second).toEqual({ sendVoice: true, voiceName: 'Aoede' })
  })

  it('saveChatVoiceMode still saves the mode when the column is missing', async () => {
    const { db, rows } = fakeVoiceSettingsDb({
      missingResolvedVoiceColumn: true,
    })
    // A mode change would normally clear the lock in the same upsert;
    // without the column the save retries without it and succeeds.
    expect(await saveChatVoiceMode(db, 'acct', 'conv', 'male')).toBe(true)
    expect(rows.get('conv')?.voice_mode).toBe('male')
  })

  it('saveLockedVoice returns false (never throws) when the column is missing', async () => {
    const { db } = fakeVoiceSettingsDb({ missingResolvedVoiceColumn: true })
    expect(await saveLockedVoice(db, 'acct', 'conv', 'Fenrir')).toBe(false)
  })

  it('helpers recognise the missing-column error shapes', () => {
    expect(isMissingResolvedVoiceColumnError(MISSING_COLUMN_ERROR)).toBe(true)
    expect(
      isMissingResolvedVoiceColumnError({
        code: '42703',
        message: 'column "resolved_voice" does not exist',
      }),
    ).toBe(true)
    expect(
      isMissingResolvedVoiceColumnError({ code: '42P01', message: 'x' }),
    ).toBe(false)
    expect(isPlausibleVoiceName('Fenrir')).toBe(true)
    expect(isPlausibleVoiceName('Aoede')).toBe(true)
    expect(isPlausibleVoiceName('')).toBe(false)
    expect(isPlausibleVoiceName('bad name!')).toBe(false)
    expect(isPlausibleVoiceName(null)).toBe(false)
  })
})

describe('resolveElevenLabsGenderForMode', () => {
  it('maps known female Gemini voices to female', () => {
    for (const voiceName of ['Aoede', 'Kore', 'Sulafat']) {
      expect(resolveElevenLabsGenderForMode({ voiceName })).toBe('female')
    }
  })

  it('maps known male Gemini voices to male', () => {
    for (const voiceName of ['Fenrir', 'Charon']) {
      expect(resolveElevenLabsGenderForMode({ voiceName })).toBe('male')
    }
  })

  it('uses the mode when the voice name is unknown', () => {
    expect(
      resolveElevenLabsGenderForMode({
        voiceName: 'SomeClone',
        mode: 'female',
      }),
    ).toBe('female')
    expect(
      resolveElevenLabsGenderForMode({ voiceName: 'SomeClone', mode: 'male' }),
    ).toBe('male')
  })

  it('uses the resolved voice for random / automatic (the roll already happened)', () => {
    expect(
      resolveElevenLabsGenderForMode({ voiceName: 'Aoede', mode: 'random' }),
    ).toBe('female')
    expect(
      resolveElevenLabsGenderForMode({ voiceName: 'Fenrir', mode: 'random' }),
    ).toBe('male')
    expect(
      resolveElevenLabsGenderForMode({
        voiceName: 'Aoede',
        mode: 'automatic',
      }),
    ).toBe('female')
  })

  it('falls back to the account default voice gender, then male', () => {
    expect(
      resolveElevenLabsGenderForMode({
        mode: 'voice_only',
        defaultVoice: 'Charon',
      }),
    ).toBe('male')
    expect(
      resolveElevenLabsGenderForMode({
        mode: 'voice_only',
        defaultVoice: 'Kore',
      }),
    ).toBe('female')
    expect(resolveElevenLabsGenderForMode({})).toBe('male')
    expect(
      resolveElevenLabsGenderForMode({ voiceName: 'SomeClone' }),
    ).toBe('male')
  })
})

describe('resolveVoiceForReply — preloaded lock passthrough (Worker B speed audit)', () => {
  it('a passed lock wins without touching the database at all', async () => {
    // A db that throws on any access: with a passed lock the
    // resolver must neither load nor store anything.
    const throwingDb = new Proxy(
      {},
      {
        get: () => {
          throw new Error('db must not be touched')
        },
      },
    ) as unknown as SupabaseClient
    await expect(
      resolveVoiceForReply(throwingDb, 'acct', 'conv', {
        mode: 'random',
        inboundIsVoice: true,
        random: () => 0.9, // would roll Aoede — the lock still wins
      }, { lockedVoice: 'Fenrir' }),
    ).resolves.toEqual({ sendVoice: true, voiceName: 'Fenrir' })
  })

  it('a passed null lock resolves fresh and stores the result', async () => {
    const { db, rows } = fakeVoiceSettingsDb()
    const first = await resolveVoiceForReply(
      db,
      'acct',
      'conv',
      { mode: 'random', inboundIsVoice: true, random: () => 0.1 },
      { lockedVoice: null },
    )
    expect(first).toEqual({ sendVoice: true, voiceName: 'Fenrir' })
    expect(rows.get('conv')?.resolved_voice).toBe('Fenrir')
  })

  it('a passed lock of the opposite gender to an explicit mode is stale and re-resolves', async () => {
    const { db, rows } = fakeVoiceSettingsDb()
    const decision = await resolveVoiceForReply(
      db,
      'acct',
      'conv',
      { mode: 'male', inboundIsVoice: true },
      { lockedVoice: 'Aoede' },
    )
    expect(decision).toEqual({ sendVoice: true, voiceName: 'Fenrir' })
    expect(rows.get('conv')?.resolved_voice).toBe('Fenrir')
  })

  it('the mirror case: female mode + a stale Fenrir lock re-resolves to Aoede', async () => {
    const { db, rows } = fakeVoiceSettingsDb()
    const decision = await resolveVoiceForReply(
      db,
      'acct',
      'conv',
      { mode: 'female', inboundIsVoice: true },
      { lockedVoice: 'Fenrir' },
    )
    expect(decision).toEqual({ sendVoice: true, voiceName: 'Aoede' })
    expect(rows.get('conv')?.resolved_voice).toBe('Aoede')
  })

  it('an implausible passed lock reads as no lock', async () => {
    const { db, rows } = fakeVoiceSettingsDb()
    const decision = await resolveVoiceForReply(
      db,
      'acct',
      'conv',
      { mode: 'female', inboundIsVoice: true },
      { lockedVoice: 'not a voice!!!' },
    )
    expect(decision).toEqual({ sendVoice: true, voiceName: 'Aoede' })
    expect(rows.get('conv')?.resolved_voice).toBe('Aoede')
  })

  it('undefined opts still load the lock fresh (old behaviour)', async () => {
    const { db, rows } = fakeVoiceSettingsDb()
    rows.set('conv', { voice_mode: 'female', resolved_voice: 'Aoede' })
    await expect(
      resolveVoiceForReply(db, 'acct', 'conv', {
        mode: 'random',
        inboundIsVoice: true,
        random: () => 0.1, // would roll Fenrir — the stored lock wins
      }),
    ).resolves.toEqual({ sendVoice: true, voiceName: 'Aoede' })
  })
})
