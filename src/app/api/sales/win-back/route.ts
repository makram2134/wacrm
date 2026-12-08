/**
 * GET /api/sales/win-back?days=30|60|90 — list inactive contacts
 * POST /api/sales/win-back { days, message } — create a DRAFT
 * broadcast to those contacts.
 *
 * A win-back message is free-form text, and broadcasts only send
 * approved templates — so POST can never honestly create a
 * ready-to-send broadcast (createBroadcast in
 * src/lib/whatsapp/broadcast-core.ts requires a template name and
 * resolves a template row). POST therefore creates a `draft`
 * broadcast row: the audience rides in `audience_filter.csvContacts`
 * (the same shape the scheduled-broadcast runner resolves), the
 * message text rides in `audience_filter.winBackMessage` and as a
 * static {{1}} template variable, and `template_name` is left
 * empty on purpose. An agent picks an approved template in the
 * Broadcasts wizard before anything sends — this route NEVER
 * auto-sends. Draft rows are never claimed by the run-due flow.
 *
 * Reads are fail-open: a missing table (or any query error) yields
 * an empty audience, never a 500.
 */
import { NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import {
  buildWinBackAudience,
  parseWinBackDays,
  MAX_WIN_BACK_CONTACTS,
  type WinBackAudienceRow,
  type WinBackContactInput,
  type WinBackOrderInput,
} from '@/lib/sales/win-back'

/**
 * Meta caps a template body parameter at 1024 characters — the
 * win-back text is stored as a static {{1}} variable for the
 * template an agent attaches later, so the same cap applies here.
 */
export const WIN_BACK_MESSAGE_MAX_LENGTH = 1024

const FETCH_LIMIT = 5000

async function fetchWinBackAudience(
  supabase: SupabaseClient,
  accountId: string,
  days: number,
  now: number,
): Promise<WinBackAudienceRow[]> {
  const { data: contactRows, error: contactsError } = await supabase
    .from('contacts')
    .select('id, name, phone, is_blocked')
    .eq('account_id', accountId)
    .eq('is_blocked', false)
    .limit(1000)
  if (contactsError || !contactRows) return []
  const contacts = contactRows as unknown as WinBackContactInput[]

  const { data: convRows, error: convsError } = await supabase
    .from('conversations')
    .select('id, contact_id')
    .eq('account_id', accountId)
    .limit(1000)
  const convIds = !convsError && convRows
    ? (convRows as { id: string }[]).map((c) => c.id)
    : []
  const convToContact = new Map<string, string>()
  if (!convsError && convRows) {
    for (const c of convRows as { id: string; contact_id: string }[]) {
      convToContact.set(c.id, c.contact_id)
    }
  }

  const lastInboundByContact = new Map<string, string>()
  if (convIds.length > 0) {
    const { data: msgRows, error: msgsError } = await supabase
      .from('messages')
      .select('conversation_id, created_at')
      .eq('sender_type', 'customer')
      .in('conversation_id', convIds)
      .order('created_at', { ascending: false })
      .limit(FETCH_LIMIT)
    if (!msgsError && msgRows) {
      for (const m of msgRows as { conversation_id: string; created_at: string }[]) {
        const contactId = convToContact.get(m.conversation_id)
        if (!contactId) continue
        // Rows arrive newest-first, so the first hit per contact wins.
        if (!lastInboundByContact.has(contactId)) {
          lastInboundByContact.set(contactId, m.created_at)
        }
      }
    }
  }

  const ordersByContact = new Map<string, WinBackOrderInput[]>()
  const { data: orderRows, error: ordersError } = await supabase
    .from('orders')
    .select('contact_id, total_rs, created_at')
    .eq('account_id', accountId)
    .limit(FETCH_LIMIT)
  if (!ordersError && orderRows) {
    for (const o of orderRows as WinBackOrderInput[]) {
      const list = ordersByContact.get(o.contact_id) ?? []
      list.push(o)
      ordersByContact.set(o.contact_id, list)
    }
  }

  return buildWinBackAudience({
    contacts,
    lastInboundByContact,
    ordersByContact,
    days,
    now,
    limit: MAX_WIN_BACK_CONTACTS,
  })
}

export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent')
    const days = parseWinBackDays(new URL(request.url).searchParams.get('days'))
    const audience = await fetchWinBackAudience(supabase, accountId, days, Date.now())
    return NextResponse.json(audience)
  } catch (err) {
    return toErrorResponse(err)
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent')
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Request body must be a JSON object' }, { status: 400 })
    }
    const days =
      typeof body.days === 'number'
        ? parseWinBackDays(String(body.days))
        : parseWinBackDays(typeof body.days === 'string' ? body.days : null)
    const message = typeof body.message === 'string' ? body.message.trim() : ''
    if (!message) {
      return NextResponse.json({ error: 'message is required' }, { status: 400 })
    }
    if (message.length > WIN_BACK_MESSAGE_MAX_LENGTH) {
      return NextResponse.json(
        { error: `message must be at most ${WIN_BACK_MESSAGE_MAX_LENGTH} characters` },
        { status: 400 },
      )
    }

    const audience = await fetchWinBackAudience(supabase, accountId, days, Date.now())
    if (audience.length === 0) {
      return NextResponse.json(
        { error: 'No inactive contacts found for this window — nothing to win back.' },
        { status: 400 },
      )
    }

    const { data, error } = await supabase
      .from('broadcasts')
      .insert({
        user_id: userId,
        account_id: accountId,
        name: `Win-back — inactive ${days}d (${audience.length} contacts)`,
        // No template can honestly be named for free-form text —
        // deliberately empty; an agent attaches an approved
        // template in the Broadcasts wizard before sending.
        template_name: '',
        template_language: 'en_US',
        template_variables: { '1': { type: 'static', value: message } },
        audience_filter: {
          type: 'custom',
          csvContacts: audience.map((a) => ({ phone: a.phone, name: a.name ?? undefined })),
          winBackMessage: message,
          winBackDays: days,
        },
        status: 'draft',
        total_recipients: audience.length,
        sent_count: 0,
        delivered_count: 0,
        read_count: 0,
        replied_count: 0,
        failed_count: 0,
      })
      .select('id')
      .single()
    if (error || !data) {
      console.error('[sales win-back] draft broadcast insert failed:', error)
      return NextResponse.json({ error: 'Could not create the win-back broadcast' }, { status: 500 })
    }

    return NextResponse.json({
      broadcast_id: (data as { id: string }).id,
      audience_count: audience.length,
      status: 'draft',
      note: 'Draft created — pick an approved template in the Broadcasts wizard before sending. Nothing was sent.',
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}
