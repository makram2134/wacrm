/**
 * 24-hour per-chat AI memory (Part 1) + deal memory (Part 5).
 *
 * One `conversation_memories` row per conversation (migration 084):
 * a compact, rule-based summary of what this customer already told
 * the AI — intent, service / quantity / price already discussed,
 * open questions, preferred language, past-deals snapshot. The
 * auto-reply loads it by conversation_id only and injects it into
 * the system prompt, so the model stops re-asking "kya chahiye"
 * for details the customer already gave.
 *
 * Lifetime: expires_at = last activity + 24h. Expiry is enforced
 * on READ (`loadConversationMemory` returns null for an expired
 * row) — no cleanup job deletes rows.
 *
 * Everything here is fail-open: a missing table (migration 084
 * not applied yet) or a failed lookup must NEVER cost the
 * customer their reply — loads return null / [], saves swallow.
 *
 * The summary is derived from the already-loaded recent turns +
 * order rows with rule-based extraction only — NO second LLM call
 * per reply. If extraction cannot determine something, that field
 * is left out rather than guessed. Service names are matched only
 * against the verified store price list passed in by the caller;
 * prices are only ever repeated from a message the customer (or
 * the bot, quoting the verified list) actually wrote.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ChatMessage } from './types'
import { detectCustomerLanguage } from './language'
import { latestUserMessage } from './query'
import {
  loadCustomerOpenOrders,
  loadCustomerPastOrders,
  type CustomerOrderRow,
  type PastOrderRow,
} from '@/lib/orders/tracking'
import type { StorePriceEntry } from '@/lib/store-prices'

/** Memory lives 24 hours after the last activity. */
export const CONVERSATION_MEMORY_TTL_MS = 24 * 60 * 60 * 1000

export interface ConversationMemory {
  conversationId: string
  accountId: string
  contactId: string | null
  summary: string
  updatedAt: string
  expiresAt: string
}

interface ConversationMemoryRow {
  conversation_id: string
  account_id: string
  contact_id: string | null
  summary: string | null
  updated_at: string | null
  expires_at: string | null
}

/**
 * Load this conversation's memory, or null when there is none, it
 * is expired (expires_at <= now), or the lookup failed (missing
 * table, DB error). Per-conversation only — the query filters on
 * conversation_id, so another conversation's memory can never
 * leak into this chat.
 */
export async function loadConversationMemory(
  db: SupabaseClient,
  conversationId: string,
): Promise<ConversationMemory | null> {
  try {
    const { data, error } = await db
      .from('conversation_memories')
      .select(
        'conversation_id, account_id, contact_id, summary, updated_at, expires_at',
      )
      .eq('conversation_id', conversationId)
      .maybeSingle()
    if (error || !data) return null
    const row = data as unknown as ConversationMemoryRow
    const summary = (row.summary ?? '').trim()
    if (!summary) return null
    if (
      row.expires_at &&
      new Date(row.expires_at).getTime() <= Date.now()
    ) {
      return null
    }
    return {
      conversationId: String(row.conversation_id),
      accountId: String(row.account_id),
      contactId: row.contact_id ?? null,
      summary,
      updatedAt: row.updated_at ?? new Date().toISOString(),
      expiresAt:
        row.expires_at ??
        new Date(Date.now() + CONVERSATION_MEMORY_TTL_MS).toISOString(),
    }
  } catch {
    return null
  }
}

export interface SaveConversationMemoryArgs {
  accountId: string
  conversationId: string
  contactId?: string | null
  summary: string
}

/**
 * Write (upsert) this conversation's memory and push its expiry
 * to now + 24h. Fail-open: a missing table or failed write is
 * swallowed — the customer's reply already went out, and a lost
 * memory row must never surface as an error to them.
 */
export async function saveConversationMemory(
  db: SupabaseClient,
  args: SaveConversationMemoryArgs,
): Promise<void> {
  try {
    const now = new Date()
    const { error } = await db.from('conversation_memories').upsert(
      {
        conversation_id: args.conversationId,
        account_id: args.accountId,
        contact_id: args.contactId ?? null,
        summary: args.summary,
        updated_at: now.toISOString(),
        expires_at: new Date(
          now.getTime() + CONVERSATION_MEMORY_TTL_MS,
        ).toISOString(),
      },
      { onConflict: 'conversation_id' },
    )
    if (error) {
      console.warn(
        '[ai memory] save failed (non-fatal, reply already sent):',
        error,
      )
    }
  } catch (err) {
    console.warn(
      '[ai memory] save failed (non-fatal, reply already sent):',
      err,
    )
  }
}

/** Alias — the upsert is the save; both names are used by callers. */
export const upsertConversationMemory = saveConversationMemory

/**
 * Render a loaded memory as the compact prompt section the
 * dispatcher injects into the system prompt. Null / empty memory
 * renders '' (no section), i.e. today's behaviour.
 */
export function buildMemorySection(
  memory: ConversationMemory | null | undefined,
): string {
  if (!memory || !memory.summary.trim()) return ''
  return (
    'Conversation memory (last 24h) — what this customer already told us in this chat. ' +
      'Use it: do not ask again for anything recorded here.\n' +
      memory.summary.trim()
  )
}

// ------------------------------------------------------------
// Rule-based summary extraction (no LLM call)
// ------------------------------------------------------------

/** A price the customer or the bot wrote, e.g. "Rs 950" / "950 rs". */
const PRICE_RE = /(?:rs\.?|pkr|rupees?)\s*([\d,]+)|([\d,]+)\s*(?:rs\.?|pkr|rupees?)/i
/** A quantity tied to a service kind, e.g. "1000 likes". */
const QUANTITY_RE = /\b(\d+)\s*(likes|followers|views|subscribers|members)\b/i
const QUESTION_WORDS =
  /^(kya|kyu|kyun|kaise|kese|kab|kahan|kidhar|kitne|kitna|kitni|how|when|where|what|which|can|could|is|are|do|does|will|mera|meri)\b/i

function normalize(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim()
}

function truncate(text: string, max = 160): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

function formatDate(value: string | null): string {
  if (!value) return ''
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return ''
  return d.toISOString().slice(0, 10)
}

export interface BuildConversationSummaryArgs {
  messages: ChatMessage[]
  /** The contact's open orders (already loaded by the dispatcher). */
  openOrders?: CustomerOrderRow[]
  /** The contact's delivered orders (deal memory). */
  pastOrders?: PastOrderRow[]
  /** Verified store price list — the ONLY service names matched. */
  priceEntries?: StorePriceEntry[]
}

/**
 * Build the structured summary from the conversation's recent
 * turns + order rows. Lines (only the ones that can be determined
 * are emitted — nothing is guessed):
 *   Latest request: <latest user turn, verbatim, truncated>
 *   Details already given: <service> x<qty> @ Rs <price>
 *   Open question: <latest user turn, when it asks something>
 *   Preferred language: <hinglish | urdu | english>
 *   Open orders: <service> — <status label> — amount due Rs <n>
 *   Past deals: <service> x<qty> — Rs <total> (delivered <date>)
 * Returns '' when nothing at all can be determined.
 */
export function buildConversationSummary(
  args: BuildConversationSummaryArgs,
): string {
  const { messages, openOrders = [], pastOrders = [], priceEntries = [] } =
    args
  const lines: string[] = []

  const latestUser = latestUserMessage(messages)
  if (latestUser.trim()) {
    lines.push(`Latest request: ${truncate(latestUser)}`)
  }

  // Details already given — service names matched ONLY against the
  // verified store list (a substring match on the cleaned name),
  // quantity / price only when the turns actually state them.
  const turnsText = messages.map((m) => m.content).join('\n')
  const normalizedTurns = normalize(turnsText)
  const mentionedService = priceEntries.find((entry) =>
    normalizedTurns.includes(normalize(entry.name)),
  )
  const priceMatch = PRICE_RE.exec(turnsText)
  const priceRs = priceMatch
    ? Number((priceMatch[1] ?? priceMatch[2]).replace(/,/g, ''))
    : null
  const quantityMatch = QUANTITY_RE.exec(turnsText)
  const quantity = quantityMatch ? Number(quantityMatch[1]) : null
  if (mentionedService || (priceRs !== null && Number.isFinite(priceRs))) {
    const detailParts: string[] = []
    if (mentionedService) detailParts.push(mentionedService.name)
    if (quantity !== null) detailParts.push(`x${quantity}`)
    if (priceRs !== null && Number.isFinite(priceRs)) {
      detailParts.push(`@ Rs ${priceRs}`)
    }
    lines.push(`Details already given: ${detailParts.join(' ')}`)
  }

  // Open question — the latest user turn, when it reads as a
  // question (ends with '?' or starts with a question word).
  const latestTrimmed = latestUser.trim()
  if (
    latestTrimmed &&
    (latestTrimmed.endsWith('?') ||
      QUESTION_WORDS.test(latestTrimmed))
  ) {
    lines.push(`Open question: ${truncate(latestTrimmed)}`)
  }

  if (latestUser.trim()) {
    lines.push(
      `Preferred language: ${detectCustomerLanguage(latestUser)}`,
    )
  }

  const open = (openOrders ?? []).filter((o) => o && o.service_name)
  for (const order of open) {
    lines.push(
      `Open order: ${order.service_name} — ${order.status} — amount due Rs ${order.amountDueRs}`,
    )
  }

  const past = (pastOrders ?? []).filter((o) => o && o.service_name)
  for (const order of past) {
    const qty = order.quantity > 1 ? ` x${order.quantity}` : ''
    const date = formatDate(order.deliveredAt)
    lines.push(
      `Past deal: ${order.service_name}${qty} — Rs ${order.total_rs}${date ? ` (delivered ${date})` : ''}`,
    )
  }

  return lines.join('\n')
}

/** One "Details already given: ..." line, if the summary has one. */
function detailsLine(summary: string): string | null {
  const line = summary
    .split('\n')
    .find((l) => l.startsWith('Details already given:'))
  return line ?? null
}

/** One "Latest request: ..." line, if the summary has one. */
function latestRequestLine(summary: string): string | null {
  const line = summary
    .split('\n')
    .find((l) => l.startsWith('Latest request:'))
  return line ?? null
}

/**
 * Memory-aware fallback for a pinned-on chat whose model answer was
 * only the [[HANDOFF]] marker (or empty) — the dispatcher calls this
 * before falling back to PINNED_ON_HANDOFF_FALLBACK. That generic
 * fallback asks "aapko exactly kya chahiye?", which re-asks a need
 * the customer may already have stated in this chat. When the 24h
 * memory already records what they want, reference it instead and
 * only ask whether to proceed with it — never "what do you want".
 *
 *   - Details recorded ("TikTok 1000 Likes x1000 @ Rs 950") →
 *     name the service + quantity and ask to confirm proceeding.
 *     The price is stripped: a fallback must never re-quote a
 *     price (it was already shared in the details message).
 *   - Only a latest request recorded → quote it back as a holding
 *     reply. A bare greeting ("hi") is not a request — it returns
 *     null, so the caller keeps the generic fallback.
 *
 * STALE-CONTEXT FIX (2026-12-10): the memory is loaded BEFORE the
 * model call and its refresh lands AFTER the reply, so its "Latest
 * request" can still name the PREVIOUS message — live case: memory
 * said "Mashallah 🔥" while the customer had just asked whether a
 * permanently banned Facebook ID can be recovered, and the fallback
 * quoted the old message. The dispatcher therefore passes the
 * actual latest inbound text (`latestInboundText`, already loaded
 * before the model call); it wins FIRST — a real question/request
 * there is quoted as the holding reply, and the stored-memory
 * details/latest path applies only when the latest inbound is a
 * bare greeting (or empty). The stored details-confirm path is
 * kept only for that case, i.e. only when it is not contradicted
 * by a newer, different question.
 *
 * Returns null when neither the latest inbound nor the memory
 * holds anything usable, so the caller keeps the generic fallback
 * (asking is honest then — the need genuinely is not recorded).
 */
export function buildMemoryAwareHandoffFallback(
  memory: ConversationMemory | null | undefined,
  latestInboundText?: string | null,
): string | null {
  // The actual message being answered — never the stored request,
  // which may predate it (see above). A persisted voice-note
  // transcript rides in as "[Voice message] <transcript>": strip
  // the marker so it is never quoted back at the customer.
  const latest = (latestInboundText ?? '')
    .replace(/^\[Voice message\]\s*/, '')
    .trim()
  // A bare greeting carries no need to reference.
  if (latest.length >= 8) {
    return handoffHoldingReply(latest)
  }
  if (!memory || !memory.summary.trim()) return null
  const details = detailsLine(memory.summary)
  if (details) {
    const detailText = details
      .replace(/^Details already given:\s*/, '')
      .replace(/\s*@\s*Rs\s*[\d,]+/i, '')
      .trim()
    if (detailText) {
      return (
        `Ji, aapki requirement — ${detailText} — hamare paas save hai. ` +
        `Bas confirm kar dein ke order proceed karna hai, hum foran process kar denge.`
      )
    }
  }
  const latestStored = latestRequestLine(memory.summary)
  if (latestStored) {
    const request = latestStored.replace(/^Latest request:\s*/, '').trim()
    // A bare greeting carries no need to reference.
    if (request.length >= 8) {
      return handoffHoldingReply(request)
    }
  }
  return null
}

/** Holding reply quoting the customer's actual message back. */
function handoffHoldingReply(request: string): string {
  return (
    `Ji, aapka message mil gaya hai — aapne bataya tha: "${request}". ` +
    `Hum is par aapki madad kar rahe hain, koi update ho to yahin batayenge.`
  )
}

export interface RefreshConversationMemoryArgs {
  accountId: string
  conversationId: string
  contactId: string
  /** The turns just replied to (already loaded by the dispatcher). */
  messages: ChatMessage[]
  /** The contact's open orders (already loaded by the dispatcher). */
  openOrders?: CustomerOrderRow[]
  /** Verified store price list — the ONLY service names matched. */
  priceEntries?: StorePriceEntry[]
}

/**
 * Refresh this conversation's memory after an AI auto-reply
 * completes. Derives the summary from the already-loaded turns +
 * current order rows (rule-based, no LLM call) and upserts it with
 * a fresh 24h expiry. Also refreshes on deal-state changes: past
 * orders are re-read live here, so a newly delivered order shows
 * up in the next refresh.
 *
 * Never throws and never blocks the caller — run it
 * fire-and-forget (`void refreshConversationMemory(...)`).
 * Skips the write when nothing can be determined. When the new
 * turns no longer mention the service/price but the previous
 * memory still holds it, that details line is carried forward so
 * a short "ok thanks" exchange does not wipe what the customer
 * already gave.
 */
export async function refreshConversationMemory(
  db: SupabaseClient,
  args: RefreshConversationMemoryArgs,
): Promise<void> {
  try {
    const [previous, pastOrders, openOrders] = await Promise.all([
      loadConversationMemory(db, args.conversationId),
      loadCustomerPastOrders(db, args.accountId, args.contactId).catch(
        () => [],
      ),
      args.openOrders ??
        loadCustomerOpenOrders(db, args.accountId, args.contactId).catch(
          () => [],
        ),
    ])
    let summary = buildConversationSummary({
      messages: args.messages,
      openOrders,
      pastOrders,
      priceEntries: args.priceEntries ?? [],
    })
    if (!summary.trim()) return
    const carried = detailsLine(previous?.summary ?? '')
    if (carried && !detailsLine(summary)) {
      summary += `\n${carried}`
    }
    await saveConversationMemory(db, {
      accountId: args.accountId,
      conversationId: args.conversationId,
      contactId: args.contactId,
      summary,
    })
  } catch (err) {
    console.warn(
      '[ai memory] refresh failed (non-fatal, reply already sent):',
      err,
    )
  }
}
