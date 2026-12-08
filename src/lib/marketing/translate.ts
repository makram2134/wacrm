/**
 * Auto-translate broadcasts (Phase 3, feature 6) — pure builders +
 * the generateReply call.
 *
 * One offer text in, two versions out: Urdu script + Roman Urdu.
 * The model returns the two versions in clearly delimited sections
 * ([URDU] … [/URDU], [ROMAN] … [/ROMAN]) and the parser pulls them
 * apart. When the AI is unavailable the caller throws — translations
 * are never faked or guessed.
 */

import { generateReply } from '@/lib/ai/generate'
import type { AiConfig } from '@/lib/ai/types'

export interface BroadcastTranslations {
  /** The offer in Urdu script. */
  ur: string
  /** The same offer in Roman Urdu. */
  urRoman: string
}

/**
 * System prompt: translate, don't embellish — and keep any price
 * exactly as written in the source text.
 */
export function buildTranslatePrompt(text: string): string {
  return (
    'You are a translator for AH Vision WhatsApp broadcasts. ' +
    'Translate the offer below into Urdu script AND into Roman Urdu. ' +
    'Keep every price, number, service name, and link EXACTLY as written — ' +
    'never convert, round, or invent a price.\n\n' +
    'Offer:\n' +
    text +
    '\n\nReturn ONLY the two translations, in exactly this format:\n' +
    '[URDU]\n' +
    '<the offer in Urdu script>\n' +
    '[/URDU]\n' +
    '[ROMAN]\n' +
    '<the same offer in Roman Urdu>\n' +
    '[/ROMAN]\n' +
    'No intro line, no headings, no extra text outside the two sections.'
  )
}

function extractSection(raw: string, tag: string): string {
  const re = new RegExp(
    `\\[${tag}\\]\\s*([\\s\\S]*?)\\s*\\[/${tag}\\]`,
    'i',
  )
  const match = raw.match(re)
  return match ? (match[1] ?? '').trim() : ''
}

/**
 * Pull the [URDU] and [ROMAN] sections out of the model output.
 * Missing sections come back as '' — callers treat an empty side
 * as a failed translation, never as a translation.
 */
export function parseTranslations(rawText: string): BroadcastTranslations {
  return {
    ur: extractSection(rawText, 'URDU'),
    urRoman: extractSection(rawText, 'ROMAN'),
  }
}

/**
 * Translate via the account's configured AI. Throws when the
 * provider fails (AiError from generateReply) or when the model
 * output has no usable translation in either section.
 */
export async function translateBroadcast(
  config: AiConfig,
  text: string,
): Promise<BroadcastTranslations> {
  const { text: raw } = await generateReply({
    config,
    systemPrompt: buildTranslatePrompt(text),
    messages: [{ role: 'user', content: text }],
  })
  const parsed = parseTranslations(raw)
  if (!parsed.ur || !parsed.urRoman) {
    throw new Error(
      'AI translation failed: the model did not return both Urdu and Roman Urdu versions',
    )
  }
  return parsed
}
