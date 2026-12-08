/**
 * AI broadcast copywriter (Phase 3, feature 4) — pure builders +
 * the generateReply call.
 *
 * The agent writes a plain offer text; the model returns 5 short
 * WhatsApp offer variants (Roman Urdu/English mix, each under 300
 * characters). Prices come ONLY from the offer text — the prompt
 * forbids inventing any price, so a variant may only quote a price
 * the agent already wrote down.
 */

import { generateReply } from '@/lib/ai/generate'
import type { AiConfig } from '@/lib/ai/types'

export const COPYWRITER_MAX_VERSIONS = 5
export const COPYWRITER_MAX_CHARS = 300

/**
 * System prompt for the copywriter. The offer text itself arrives
 * as the user message; the prompt carries the format rules and the
 * never-invent-prices rule.
 */
export function buildCopywriterPrompt(offerText: string): string {
  return (
    'You are a WhatsApp marketing copywriter for AH Vision, a shop ' +
    'selling social-media growth services (TikTok/Instagram/Facebook/' +
    'YouTube followers, likes, views) and software subscriptions ' +
    '(CapCut Pro, Canva Pro).\n\n' +
    'Write exactly 5 short offer variants for this offer:\n' +
    offerText +
    '\n\nRules:\n' +
    '- Each variant is one short message, under 300 characters.\n' +
    '- Mix Roman Urdu and English the way Pakistani WhatsApp sellers do.\n' +
    '- Each variant must be different: different hook, different wording.\n' +
    '- Use ONLY prices that appear in the offer text above. NEVER invent, ' +
    'guess, or round a price. If the offer text has no price, write no price.\n' +
    '- Return the variants as a numbered list, one variant per item, ' +
    'with no intro line, no headings, and no extra text.'
  )
}

const ITEM_MARKER = /^\s*(?:\d+[.)]|\d+\s*[-–—]|[-•*])\s+(.*)$/
const INTRO_LINE = /^(here are|versions?|options?|variants?)\b.*:?\s*$/i

/**
 * Parse the model's numbered/bulleted list into variants.
 * Tolerates fewer than 5, trims empties, drops intro lines, and
 * joins continuation lines onto the current variant. When the
 * model returns no markers at all, blank lines separate variants.
 */
export function parseVersions(rawText: string): string[] {
  if (!rawText || !rawText.trim()) return []
  const lines = rawText.split('\n')

  const hasMarkers = lines.some((line) => ITEM_MARKER.test(line))
  if (!hasMarkers) {
    return rawText
      .split(/\n\s*\n/)
      .map((block) => block.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
  }

  const versions: string[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const marker = trimmed.match(ITEM_MARKER)
    if (marker) {
      const text = (marker[1] ?? '').trim()
      if (text) versions.push(text)
      continue
    }
    if (versions.length === 0 && INTRO_LINE.test(trimmed)) continue
    if (versions.length > 0) {
      versions[versions.length - 1] += ' ' + trimmed
    } else if (!INTRO_LINE.test(trimmed)) {
      versions.push(trimmed)
    }
  }
  return versions.map((v) => v.replace(/\s+/g, ' ').trim()).filter(Boolean)
}

/**
 * Generate the broadcast variants via the account's configured AI.
 * Throws whatever generateReply throws (AiError) when the provider
 * fails — callers map that to a 503/502, never a fake variant.
 */
export async function generateBroadcastVersions(
  config: AiConfig,
  offerText: string,
): Promise<string[]> {
  const { text } = await generateReply({
    config,
    systemPrompt: buildCopywriterPrompt(offerText),
    messages: [{ role: 'user', content: offerText }],
  })
  const versions = parseVersions(text)
  if (versions.length > 0) return versions.slice(0, COPYWRITER_MAX_VERSIONS)
  // Unparseable but non-empty output is still the model's words —
  // hand the whole thing back as one variant rather than dropping it.
  return text.trim() ? [text.trim()] : []
}
