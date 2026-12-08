// ============================================================
// /api/labels/refresh
//
// POST — (re)assign customer labels for one contact, several
// contacts, or the contact behind one conversation.
//
//   Body: { contact_id } | { contact_ids: [...] } | { conversation_id }
//
// Reads the FULL conversation (up to 200 recent text messages,
// both directions) plus the contact's orders, classifies with the
// canonical taxonomy (src/lib/labels.ts), and syncs the labels
// through the existing `tags` + `contact_tags` tables
// (src/lib/labels/store.ts). The AI pass (the account's configured
// provider, same pattern as /api/team/auto-tag) runs first when an
// AI config exists; any AI failure falls back to the deterministic
// rules — a label refresh never fails because the model did.
//
// Background enrichment ONLY — the same posture as auto-tagging:
// this endpoint never intercepts a message, never stands the AI
// down, and never consumes or reclassifies a payment confirmation.
// A confirmation stays a confirmation for the payment-proof flow;
// `payment_pending` comes only from an unpaid order or a
// future-tense promise. Nothing in the webhook calls this route.
// ============================================================

import { NextResponse } from 'next/server'

import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { loadAiConfig } from '@/lib/ai/config'
import { generateReply } from '@/lib/ai/generate'
import { getStorePrices } from '@/lib/store-prices'
import { isUuid } from '@/lib/api/v1/pagination'
import {
  assignLabels,
  classifyLabelsWithAi,
  type LabelClassificationInput,
} from '@/lib/labels/classify'
import {
  SupabaseLabelTagStore,
  syncContactLabels,
} from '@/lib/labels/store'
import type { LabelKey } from '@/lib/labels'
import type { SupabaseClient } from '@supabase/supabase-js'

const MAX_BULK_CONTACTS = 50
const MAX_MESSAGES = 200

interface RefreshOneResult {
  contact_id: string
  labels: LabelKey[]
  applied: LabelKey[]
  removed: LabelKey[]
  already_present: LabelKey[]
  failed: LabelKey[]
}

async function loadClassificationInput(
  db: SupabaseClient,
  accountId: string,
  contactId: string,
): Promise<LabelClassificationInput | null> {
  const { data: contact, error: contactError } = await db
    .from('contacts')
    .select('id')
    .eq('id', contactId)
    .eq('account_id', accountId)
    .maybeSingle()
  if (contactError || !contact) return null

  const { data: conversations } = await db
    .from('conversations')
    .select('id')
    .eq('contact_id', contactId)
    .eq('account_id', accountId)
    .limit(20)
  const conversationIds = ((conversations ?? []) as { id: string }[]).map((c) => c.id)

  let messageTexts: string[] = []
  if (conversationIds.length > 0) {
    const { data: messages } = await db
      .from('messages')
      .select('content_text')
      .in('conversation_id', conversationIds)
      .eq('content_type', 'text')
      .order('created_at', { ascending: false })
      .limit(MAX_MESSAGES)
    messageTexts = ((messages ?? []) as { content_text?: string | null }[])
      .map((m) => m.content_text ?? '')
      .filter((t) => t.trim().length > 0)
  }

  // Orders table (migration 069) may not be applied yet — a query
  // error means "no orders", never a failed refresh.
  let deliveredOrders = 0
  let totalOrders = 0
  let hasUnpaidOrder = false
  const { data: orders, error: ordersError } = await db
    .from('orders')
    .select('status, payment_proof_message_id')
    .eq('contact_id', contactId)
    .eq('account_id', accountId)
  if (!ordersError && orders) {
    for (const order of orders as {
      status?: string
      payment_proof_message_id?: string | null
    }[]) {
      if (order.status === 'cancelled') continue
      totalOrders += 1
      if (order.status === 'delivered') deliveredOrders += 1
      if (order.status === 'order_placed' && !order.payment_proof_message_id) {
        hasUnpaidOrder = true
      }
    }
  }

  const entries = await getStorePrices()
  return { messageTexts, deliveredOrders, totalOrders, hasUnpaidOrder, entries }
}

export async function POST(request: Request) {
  try {
    const ctx = await requireRole('agent')

    const body = (await request.json().catch(() => null)) as {
      contact_id?: unknown
      contact_ids?: unknown
      conversation_id?: unknown
    } | null

    let contactIds: string[] = []
    if (typeof body?.contact_id === 'string' && isUuid(body.contact_id)) {
      contactIds = [body.contact_id]
    } else if (Array.isArray(body?.contact_ids)) {
      contactIds = body.contact_ids.filter(
        (id): id is string => typeof id === 'string' && isUuid(id),
      )
    } else if (typeof body?.conversation_id === 'string' && isUuid(body.conversation_id)) {
      const { data: conv } = await ctx.supabase
        .from('conversations')
        .select('contact_id')
        .eq('id', body.conversation_id)
        .eq('account_id', ctx.accountId)
        .maybeSingle()
      const contactId = (conv as { contact_id?: string } | null)?.contact_id
      if (contactId) contactIds = [contactId]
    }

    if (contactIds.length === 0) {
      return NextResponse.json(
        { error: 'Provide contact_id, contact_ids, or conversation_id (UUID).' },
        { status: 400 },
      )
    }
    if (contactIds.length > MAX_BULK_CONTACTS) {
      return NextResponse.json(
        { error: `At most ${MAX_BULK_CONTACTS} contacts per refresh.` },
        { status: 400 },
      )
    }

    // AI pass first when configured; rules are the always-on
    // fallback (classifyLabelsWithAi falls back internally, and a
    // config load failure leaves the rule labels in place).
    let aiGenerate: Parameters<typeof classifyLabelsWithAi>[0] | null = null
    try {
      const config = await loadAiConfig(ctx.supabase, ctx.accountId)
      if (config) {
        aiGenerate = async (systemPrompt, userText) => {
          const result = await generateReply({
            config,
            systemPrompt,
            messages: [{ role: 'user', content: userText }],
          })
          return result.text
        }
      }
    } catch {
      // Best-effort AI: the rule labels below stand.
    }

    const store = new SupabaseLabelTagStore(ctx.supabase)
    const results: RefreshOneResult[] = []
    const failed: { contact_id: string; error: string }[] = []

    for (const contactId of contactIds) {
      try {
        const input = await loadClassificationInput(ctx.supabase, ctx.accountId, contactId)
        if (!input) {
          failed.push({ contact_id: contactId, error: 'Contact not found.' })
          continue
        }
        const labels = aiGenerate
          ? await classifyLabelsWithAi(aiGenerate, input)
          : assignLabels(input)
        const synced = await syncContactLabels(store, {
          accountId: ctx.accountId,
          contactId,
          labels,
        })
        results.push({
          contact_id: contactId,
          labels,
          applied: synced.applied,
          removed: synced.removed,
          already_present: synced.alreadyPresent,
          failed: synced.failed,
        })
      } catch (err) {
        failed.push({
          contact_id: contactId,
          error: err instanceof Error ? err.message : 'Refresh failed.',
        })
      }
    }

    return NextResponse.json({ ok: true, results, failed })
  } catch (error) {
    return toErrorResponse(error)
  }
}
