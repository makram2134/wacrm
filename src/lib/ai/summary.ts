import type { AiConfig, AiUsage, ChatMessage } from './types'
import { generateReply } from './generate'
import { generateReplyWithPool } from './key-pool'
import type { SupabaseClient } from '@supabase/supabase-js'

/**
 * Per-chat AI summary (2026-12-08) — for the agent only, never sent
 * to the customer.
 *
 * The owner opens a chat AI has been handling and wants the gist
 * before taking over: what the customer wants, whether they ordered,
 * whether they paid, and what to say next. One short paragraph in
 * English, grounded ONLY in this conversation — the model must never
 * invent an order, a payment, or a price, and must say when
 * something was not stated.
 *
 * Deliberately NOT the auto-reply/draft prompt: there is no handoff
 * sentinel here (the summary is not a reply), and no knowledge-base
 * retrieval — the summary is about this conversation, and KB
 * excerpts would only invite the model to pad it with business
 * facts the customer never mentioned. The account's business context
 * (system prompt) is appended so the model knows what the business
 * sells when it judges "did they order?".
 */
export const SUMMARY_SYSTEM_PROMPT =
  'You are summarising a WhatsApp conversation between a business (assistant) and a customer (user) for the business owner, so the owner can take over the chat. ' +
  'Write exactly one short paragraph in English. ' +
  'Cover, in this order: (1) what the customer wants; (2) whether they have placed an order — yes or no, and what they ordered if yes; (3) whether they have sent payment — yes or no, and how much if the amount is stated; (4) what the owner should say or do next to handle this customer. ' +
  'Base everything ONLY on the conversation shown. Never invent an order, a payment, a price, or any fact that is not in the conversation — if something is not stated, say so. ' +
  'Do not address the customer; this summary is for the owner only. ' +
  'Output only the paragraph — no headings, no bullet points, no preamble.'

export interface SummarizeArgs {
  config: AiConfig
  /** Recent conversation turns, oldest first (see buildConversationContext). */
  messages: ChatMessage[]
  /**
   * Pool fallback (Feature 2, batch 8): when both are given, the
   * summary runs through the shared key pool (retry on 429/quota
   * with the next key). Omitted → the primary key only, as before.
   */
  db?: SupabaseClient | null
  accountId?: string
}

export interface SummaryResult {
  /** The one-paragraph summary. */
  summary: string
  /** Provider token usage for the call, or null when unreported. */
  usage: AiUsage | null
}

/** Generate the one-paragraph summary. Throws AiError on provider failure. */
export async function summarizeConversation({
  config,
  messages,
  db = null,
  accountId,
}: SummarizeArgs): Promise<SummaryResult> {
  const systemPrompt =
    SUMMARY_SYSTEM_PROMPT +
    (config.systemPrompt?.trim()
      ? `\n\nBusiness context:\n${config.systemPrompt.trim()}`
      : '')
  const { text, usage } =
    db && accountId
      ? await generateReplyWithPool({
          config,
          systemPrompt,
          messages,
          db,
          accountId,
        })
      : await generateReply({ config, systemPrompt, messages })
  return { summary: text.trim(), usage }
}
