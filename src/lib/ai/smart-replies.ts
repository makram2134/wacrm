/**
 * Smart replies (Phase 1 — AI Sales Engine).
 *
 * Agent-side only: builds the prompt that asks the model for exactly
 * 3 short reply suggestions for the agent to pick from, edit and send
 * — this module never sends anything to the customer. Pure functions
 * so the prompt shape and the output parsing are unit-testable.
 */
import type { ChatMessage } from './types'

export interface SmartReplyPromptArgs {
  /** The customer's latest message (the one being answered). */
  latestCustomerMessage: string
  /** Recent turns, oldest first, for context. */
  recentMessages: ChatMessage[]
  /**
   * Verified context the model may quote prices from (e.g. the
   * verified price-list section). Prices may come ONLY from here —
   * never invented.
   */
  serviceContext?: string
}

/**
 * Prompt asking the model for exactly 3 short agent-side reply
 * suggestions: concise, WhatsApp-suitable, in the customer's
 * language, prices only from the provided context, no invented
 * facts. The model must answer with one suggestion per line and
 * nothing else.
 */
export function buildSmartReplyPrompt(args: SmartReplyPromptArgs): string {
  const { latestCustomerMessage, recentMessages, serviceContext } = args
  const transcript = recentMessages
    .map((m) => `${m.role === 'user' ? 'Customer' : 'Agent'}: ${m.content}`)
    .join('\n')
  const lines = [
    'Suggest exactly 3 short replies the business agent could send next on WhatsApp. ' +
      'Each suggestion must be concise (one or two short sentences), friendly, and in the same language the customer is writing in. ' +
      'Base every suggestion only on the conversation below and the verified context — never invent facts, prices, availability, order numbers, or promises.',
    serviceContext && serviceContext.trim()
      ? `Verified context (prices may come ONLY from here):\n${serviceContext.trim()}`
      : null,
    `Recent conversation:\n${transcript || `Customer: ${latestCustomerMessage}`}`,
    `The customer's latest message is: "${latestCustomerMessage}"`,
    'Output exactly 3 suggestions, one per line, numbered 1. 2. 3. — no preamble, no explanation, nothing else.',
  ]
  return lines.filter((l): l is string => l !== null).join('\n\n')
}

/**
 * Parse the model's output into at most 3 suggestions: split lines,
 * strip numbering/bullets, drop empties, cap at 3. If parsing yields
 * fewer than 3, return what exists — never pad with invented text.
 */
export function parseSmartReplies(raw: string): string[] {
  if (!raw || !raw.trim()) return []
  const suggestions: string[] = []
  for (const line of raw.split('\n')) {
    const cleaned = line
      .replace(/^\s*(?:\d+[.)]\s*|[-*•]\s*)/, '')
      .trim()
    if (cleaned) suggestions.push(cleaned)
    if (suggestions.length >= 3) break
  }
  return suggestions
}
