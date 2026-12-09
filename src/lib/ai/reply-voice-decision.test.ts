import { describe, it, expect } from 'vitest'
import {
  EXPLANATORY_REPLY_MIN_SPEAKABLE_CHARS,
  detectExplicitVoicePreference,
  hasStepListMarkers,
  isExplanatoryReply,
  speakableLength,
} from './reply-voice-decision'
import { PINNED_ON_HANDOFF_FALLBACK } from './auto-reply'

// Real reply shapes from this codebase (see the threshold comment
// in `./reply-voice-decision`): the classifier must keep every
// short one on text and send every explanatory one as voice.
const SHORT_GREETING = 'Hello!'
const SHORT_PRICE = 'Ji, Rs 150 mein mil jayega'
const SHORT_PRICE_ASK = 'Ji, TikTok 1000 Likes Rs 150, link bhej dein'
const SHORT_PRICE_CONFIRM =
  'Ji, TikTok 1000 Likes Rs 150 mein mil jayenge. Apna TikTok link bhej dein?'
const SHORT_WEBSITE_POINTER =
  'Ji, aap hamari website ko visit bhi kar sakte hain: https://ah-vision-store.vercel.app/'
const EXPLANATION =
  'Ji bilkul, order karne ke liye pehle aap apna TikTok link bhej dein, phir payment JazzCash se kar dein, uske baad hum aapka order 24 ghante ke andar complete kar denge aur aapko screenshot bhi bhej denge.'

describe('speakableLength — URLs and markdown are not spoken content', () => {
  it('counts plain text as-is', () => {
    expect(speakableLength(SHORT_GREETING)).toBe(6)
    expect(speakableLength(SHORT_PRICE_CONFIRM)).toBe(74)
  })

  it('strips a bare URL before measuring', () => {
    // The website pointer is 51 speakable chars; the raw string
    // is 87 — the URL must not push it over the threshold.
    expect(speakableLength(SHORT_WEBSITE_POINTER)).toBe(51)
    expect(speakableLength(SHORT_WEBSITE_POINTER)).toBeLessThanOrEqual(
      EXPLANATORY_REPLY_MIN_SPEAKABLE_CHARS,
    )
  })

  it('keeps the pinned fallback short (no link attached)', () => {
    // 77 speakable chars — the longest genuine short in the
    // codebase, still under the 140 threshold. The fallback
    // carries no website link (2026-12-09: the link goes out
    // only when it is relevant, never as a default sign-off).
    expect(speakableLength(PINNED_ON_HANDOFF_FALLBACK)).toBe(77)
    expect(PINNED_ON_HANDOFF_FALLBACK).not.toContain('ah-vision-store')
  })

  it('keeps markdown link text, drops the target', () => {
    expect(speakableLength('[website](https://example.com/) dekhein')).toBe(
      'website dekhein'.length,
    )
  })

  it('returns 0 for empty / non-string input', () => {
    expect(speakableLength('')).toBe(0)
    expect(speakableLength('   ')).toBe(0)
    expect(speakableLength(null as unknown as string)).toBe(0)
  })
})

describe('isExplanatoryReply — short → text, explanatory → voice', () => {
  it.each([
    ['greeting', SHORT_GREETING],
    ['single price quote', SHORT_PRICE],
    ['price quote + short ask', SHORT_PRICE_ASK],
    ['price quote + one question', SHORT_PRICE_CONFIRM],
    ['website pointer with bare URL', SHORT_WEBSITE_POINTER],
    ['pinned handoff fallback', PINNED_ON_HANDOFF_FALLBACK],
  ])('%s → text (not explanatory)', (_label, reply) => {
    expect(isExplanatoryReply(reply)).toBe(false)
  })

  it('yes/no confirmation → text', () => {
    expect(isExplanatoryReply('Ji, theek hai.')).toBe(false)
    expect(isExplanatoryReply('Yes, ho jayega.')).toBe(false)
    expect(isExplanatoryReply('Ji, shukriya!')).toBe(false)
  })

  it('multi-sentence explanation → voice', () => {
    // 204 speakable chars — a how-it-works walkthrough.
    expect(speakableLength(EXPLANATION)).toBeGreaterThan(
      EXPLANATORY_REPLY_MIN_SPEAKABLE_CHARS,
    )
    expect(isExplanatoryReply(EXPLANATION)).toBe(true)
  })

  it('step-by-step instructions → voice even when short', () => {
    expect(
      isExplanatoryReply('1. Link bhejein\n2. Payment karein\n3. Screenshot bhejein'),
    ).toBe(true)
    expect(
      isExplanatoryReply('- Pehle link bhejein\n- Phir payment karein'),
    ).toBe(true)
    expect(
      isExplanatoryReply('Step 1: apna link bhejein, Step 2: payment karein.'),
    ).toBe(true)
  })

  it('boundary: exactly at the threshold is still short, one char over is voice', () => {
    const at = 'x'.repeat(EXPLANATORY_REPLY_MIN_SPEAKABLE_CHARS)
    const over = 'x'.repeat(EXPLANATORY_REPLY_MIN_SPEAKABLE_CHARS + 1)
    expect(isExplanatoryReply(at)).toBe(false)
    expect(isExplanatoryReply(over)).toBe(true)
  })

  it('empty reply → text', () => {
    expect(isExplanatoryReply('')).toBe(false)
    expect(isExplanatoryReply('   ')).toBe(false)
  })
})

describe('hasStepListMarkers', () => {
  it('matches numbered and bulleted lists', () => {
    expect(hasStepListMarkers('1. Pehle ye karein')).toBe(true)
    expect(hasStepListMarkers('Do this:\n2) phir ye')).toBe(true)
    expect(hasStepListMarkers('- pehle\n- phir')).toBe(true)
    expect(hasStepListMarkers('• pehle')).toBe(true)
  })

  it('does not fire on plain sentences or hyphenated words', () => {
    expect(hasStepListMarkers('Ji, theek hai.')).toBe(false)
    expect(hasStepListMarkers('well-known service hai.')).toBe(false)
    expect(hasStepListMarkers('Rs 150 mein mil jayega.')).toBe(false)
  })
})

describe('detectExplicitVoicePreference — latest user turn only', () => {
  it.each([
    ['voice mein bolo', 'voice'],
    ['voice note bhejo', 'voice'],
    ['voice pe baat karo', 'voice'],
    ['please send me a voice note', 'voice'],
    ['awaz mein bolo', 'voice'],
    ['awaaz mein samjhao', 'voice'],
    ['bol ke batao', 'voice'],
    ['bol kar samjhao', 'voice'],
    ['audio mein bhejo', 'voice'],
    ['آواز میں بولیں', 'voice'],
  ] as [string, 'voice'][])(`"%s" → voice`, (turn, expected) => {
    expect(detectExplicitVoicePreference(turn)).toBe(expected)
  })

  it.each([
    ['text mein bhejo', 'text'],
    ['likh ke bhejo', 'text'],
    ['likh dein please', 'text'],
    ['type karo', 'text'],
    ['type kar ke bhejo', 'text'],
    ['please text me', 'text'],
    ['لکھ کر بھیجیں', 'text'],
    ['ٹیکسٹ میں بھیجیں', 'text'],
  ] as [string, 'text'][])(`"%s" → text`, (turn, expected) => {
    expect(detectExplicitVoicePreference(turn)).toBe(expected)
  })

  it('returns null when the turn asks for no format', () => {
    expect(detectExplicitVoicePreference('TikTok likes ki price kya hai')).toBeNull()
    expect(detectExplicitVoicePreference('mujhe TikTok 1000 Likes lena hai')).toBeNull()
    expect(detectExplicitVoicePreference('')).toBeNull()
  })

  it('does NOT fire on the "[Voice message]" transcript prefix', () => {
    // The dispatcher prefixes transcribed voice notes with this
    // marker — it is the system's word, not the customer's, and it
    // contains "Voice". A transcript with no format request is null.
    expect(
      detectExplicitVoicePreference('[Voice message] mujhe TikTok likes lena hai'),
    ).toBeNull()
    // …but a real request inside the transcript still counts.
    expect(
      detectExplicitVoicePreference('[Voice message] voice mein bolo, price kya hai'),
    ).toBe('voice')
  })

  it('when both appear, the LAST instruction wins', () => {
    expect(
      detectExplicitVoicePreference('voice mein mat bhejo, text mein likh do'),
    ).toBe('text')
    expect(
      detectExplicitVoicePreference('text mat karo, voice mein bolo'),
    ).toBe('voice')
  })
})
