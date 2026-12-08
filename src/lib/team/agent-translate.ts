/**
 * Agent-side translation (Phase 5, feature 3 — Team & Agent
 * Productivity).
 *
 * Translates a CUSTOMER message into the agent's language, on
 * demand (the inbox shows a button; nothing is translated
 * automatically and nothing is ever sent to the customer).
 *
 * Reuses the account's configured provider via the existing
 * `generateReply` path (`src/lib/ai/generate.ts`) — no new provider,
 * no new key. The translation is a pure generation: the model
 * returns only the translated text.
 *
 * Prices are never part of a translation request — the input is a
 * single customer message, and the system prompt forbids adding
 * anything that was not in it.
 */

import type { AiConfig, AiUsage } from '@/lib/ai/types'
import { generateReply } from '@/lib/ai/generate'

export type AgentLanguage = 'ur' | 'en'

export const AGENT_LANGUAGES: readonly AgentLanguage[] = ['ur', 'en'] as const

const LANGUAGE_NAMES: Record<AgentLanguage, string> = {
  ur: 'Urdu',
  en: 'English',
}

export function isAgentLanguage(value: unknown): value is AgentLanguage {
  return (
    typeof value === 'string' &&
    (AGENT_LANGUAGES as readonly string[]).includes(value)
  )
}

export const TRANSLATE_SYSTEM_PROMPT =
  'You are translating a WhatsApp message from a customer for the business agent who will reply to it. ' +
  'Translate the message into the requested language. ' +
  'Output ONLY the translation — no preamble, no explanation, no quotation marks around it. ' +
  'Translate faithfully: keep names, numbers, amounts and product names exactly as written. ' +
  'Never add anything the customer did not say, and never invent a price, an order, or a payment.'

export interface TranslateArgs {
  config: AiConfig
  /** The customer's message text. */
  text: string
  targetLanguage: AgentLanguage
}

export interface TranslateResult {
  translation: string
  targetLanguage: AgentLanguage
  /** Provider token usage for the call, or null when unreported. */
  usage: AiUsage | null
}

function buildTranslateSystemPrompt(targetLanguage: AgentLanguage): string {
  return (
    `${TRANSLATE_SYSTEM_PROMPT}\n\n` +
    `Target language: ${LANGUAGE_NAMES[targetLanguage]}.`
  )
}

/** Translate one customer message. Throws AiError on provider failure. */
export async function translateCustomerMessage({
  config,
  text,
  targetLanguage,
}: TranslateArgs): Promise<TranslateResult> {
  const trimmed = text.trim()
  if (!trimmed) {
    throw new Error('message text is required')
  }
  const { text: translation, usage } = await generateReply({
    config,
    systemPrompt: buildTranslateSystemPrompt(targetLanguage),
    messages: [{ role: 'user', content: trimmed }],
  })
  return { translation: translation.trim(), targetLanguage, usage }
}

export type ValidateTranslateInputResult =
  | {
      ok: true
      input: { text: string; targetLanguage: AgentLanguage }
    }
  | { ok: false; errors: string[] }

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** Pure validation for the translate API body. */
export function validateTranslateInput(body: unknown): ValidateTranslateInputResult {
  if (!isRecord(body)) {
    return { ok: false, errors: ['body must be a JSON object'] }
  }
  const errors: string[] = []
  const text = typeof body.text === 'string' ? body.text.trim() : ''
  if (!text) errors.push('text is required')
  if (text.length > 4000) errors.push('text must be at most 4000 characters')
  const targetLanguage = body.target_language ?? body.targetLanguage
  if (!isAgentLanguage(targetLanguage)) {
    errors.push('target_language must be "ur" or "en"')
  }
  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    input: { text, targetLanguage: targetLanguage as AgentLanguage },
  }
}
