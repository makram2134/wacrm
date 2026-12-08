/**
 * One-line chat summary (Phase 5, feature 4 — Team & Agent
 * Productivity).
 *
 * Team-scoped variant of the existing per-chat summary
 * (`src/lib/ai/summary.ts` + POST /api/ai/summary/[conversationId]):
 * same `generateReply` + `buildConversationContext` pattern, but the
 * output is exactly ONE line — the gist an agent needs before
 * taking over a long chat — instead of the four-point paragraph.
 *
 * For the agent only, never sent to the customer. Grounded ONLY in
 * the conversation: the model must never invent an order, a payment,
 * or a price, and must say when something was not stated.
 */

import type { AiConfig, AiUsage, ChatMessage } from '@/lib/ai/types'
import { generateReply } from '@/lib/ai/generate'

export const TEAM_CHAT_SUMMARY_SYSTEM_PROMPT =
  'You are summarising a WhatsApp conversation between a business (assistant) and a customer (user) for a team agent who is about to take over the chat. ' +
  'Write exactly ONE line, at most 25 words, in English. ' +
  'Say what the customer wants and where the chat stands (ordered? paid? waiting for a reply?). ' +
  'Base everything ONLY on the conversation shown. Never invent an order, a payment, a price, or any fact that is not in the conversation — if something is not stated, say so. ' +
  'Do not address the customer; this summary is for the agent only. ' +
  'Output only the one line — no headings, no bullet points, no preamble.'

export interface TeamChatSummaryArgs {
  config: AiConfig
  /** Recent conversation turns, oldest first (see buildConversationContext). */
  messages: ChatMessage[]
}

export interface TeamChatSummaryResult {
  /** The one-line summary. */
  summary: string
  /** Provider token usage for the call, or null when unreported. */
  usage: AiUsage | null
}

/**
 * Generate the one-line summary. Throws AiError on provider
 * failure. Collapses any multi-line model output to its first
 * non-empty line so the contract ("one line") holds even if the
 * model pads.
 */
export async function summarizeChatOneLine({
  config,
  messages,
}: TeamChatSummaryArgs): Promise<TeamChatSummaryResult> {
  const systemPrompt =
    TEAM_CHAT_SUMMARY_SYSTEM_PROMPT +
    (config.systemPrompt?.trim()
      ? `\n\nBusiness context:\n${config.systemPrompt.trim()}`
      : '')
  const { text, usage } = await generateReply({ config, systemPrompt, messages })
  const firstLine =
    text
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? ''
  return { summary: firstLine, usage }
}

export type ValidateTeamSummaryInputResult =
  | { ok: true; conversationId: string }
  | { ok: false; errors: string[] }

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** Pure validation for the team-summary API body. */
export function validateTeamSummaryInput(
  body: unknown,
): ValidateTeamSummaryInputResult {
  if (!isRecord(body)) {
    return { ok: false, errors: ['body must be a JSON object'] }
  }
  const conversationId =
    typeof body.conversation_id === 'string'
      ? body.conversation_id.trim()
      : typeof body.conversationId === 'string'
        ? body.conversationId.trim()
        : ''
  if (!conversationId) {
    return { ok: false, errors: ['conversation_id is required'] }
  }
  return { ok: true, conversationId }
}
