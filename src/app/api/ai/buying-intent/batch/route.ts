import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { getStorePrices } from '@/lib/store-prices'
import {
  getBuyingIntentsForConversations,
  isUuid,
} from '@/lib/ai/buying-intent-service'

/** Max conversation ids per batch call (inbox list page size). */
export const BUYING_INTENT_BATCH_MAX = 50

/**
 * GET /api/ai/buying-intent/batch?ids=<uuid>,<uuid>,…  (agent+)
 *
 * Returns: { results: Record<conversationId, { intent, serviceName,
 * confidence }> } — the inbox list badge signals (Phase 1 — AI Sales
 * Engine). Read-only, never sends anything.
 *
 * Invalid ids are ignored; at most 50 are processed. Conversations
 * outside the caller's account are ignored (the RLS-scoped lookup
 * simply doesn't return them). A failed lookup is "no intent" for
 * those ids — never a 500.
 */
export async function GET(request: Request) {
  try {
    const { supabase } = await requireRole('agent')

    const raw = new URL(request.url).searchParams.get('ids') ?? ''
    const ids = raw
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id.length > 0 && isUuid(id))
      .slice(0, BUYING_INTENT_BATCH_MAX)
    if (ids.length === 0) {
      return NextResponse.json(
        { error: 'ids query parameter is required (comma-separated UUIDs)' },
        { status: 400 },
      )
    }

    // Account scoping: only conversations the RLS client can see.
    const { data: conversations, error: convErr } = await supabase
      .from('conversations')
      .select('id')
      .in('id', ids)
    const ownedIds =
      !convErr && Array.isArray(conversations)
        ? (conversations as { id: string }[]).map((c) => c.id)
        : []

    const entries = await getStorePrices()
    const results = await getBuyingIntentsForConversations(
      supabase,
      ownedIds,
      entries,
    )
    // Every requested id gets a result, even ones outside the account
    // (no intent) — the caller can badge purely off this map.
    const full: Record<string, { intent: boolean; serviceName: string | null; confidence: 'high' | 'low' }> = {}
    for (const id of ids) {
      full[id] = results[id] ?? {
        intent: false,
        serviceName: null,
        confidence: 'low',
      }
    }
    return NextResponse.json({ results: full })
  } catch (err) {
    return toErrorResponse(err)
  }
}
