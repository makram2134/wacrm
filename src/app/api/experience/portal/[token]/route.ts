import { NextResponse } from 'next/server'
import {
  hashPortalToken,
  isPortalTokenExpired,
  isValidPortalTokenFormat,
  portalSupabase,
} from '@/lib/experience/portal'
import { isMissingTableError } from '@/lib/sales/db'

/**
 * GET /api/experience/portal/[token] — PUBLIC, no login.
 *
 * The token IS the credential: it is looked up by SHA-256 hash
 * in `portal_tokens`, and the response carries ONLY that
 * contact's own orders (read-only). A bad, expired or unknown
 * token is always the same bare 404 — the caller cannot tell
 * which, and no other contact's data ever leaves this route.
 *
 * This route deliberately does NOT call requireRole and must
 * NOT be added to middleware protectedPaths.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ token: string }> },
) {
  const { token } = await params

  // Malformed tokens never touch the database.
  if (!isValidPortalTokenFormat(token)) {
    return NextResponse.json({ error: 'portal link not found' }, { status: 404 })
  }

  const supabase = portalSupabase()

  const { data: tokenRow, error: tokenError } = await supabase
    .from('portal_tokens')
    .select('id, account_id, contact_id, expires_at')
    .eq('token_hash', hashPortalToken(token))
    .maybeSingle()

  if (tokenError || !tokenRow) {
    // A missing table (migration 077 not applied) reads as "no
    // such link" — the public caller sees the same 404 either
    // way, and nothing internal leaks.
    if (tokenError && !isMissingTableError(tokenError)) {
      console.error('[portal] token lookup error:', tokenError)
    }
    return NextResponse.json({ error: 'portal link not found' }, { status: 404 })
  }

  if (isPortalTokenExpired(tokenRow.expires_at)) {
    return NextResponse.json({ error: 'portal link not found' }, { status: 404 })
  }

  // Best-effort usage stamp — a failure here must not block the
  // read, and the token stays valid regardless.
  const { error: touchError } = await supabase
    .from('portal_tokens')
    .update({ last_used_at: new Date().toISOString() })
    .eq('id', tokenRow.id)
  if (touchError) {
    console.error('[portal] last_used_at update failed:', touchError)
  }

  const { data: contact, error: contactError } = await supabase
    .from('contacts')
    .select('id, name, phone')
    .eq('id', tokenRow.contact_id)
    .eq('account_id', tokenRow.account_id)
    .maybeSingle()

  if (contactError || !contact) {
    console.error('[portal] contact lookup error:', contactError)
    return NextResponse.json({ error: 'portal link not found' }, { status: 404 })
  }

  // Only this contact's orders, newest first. The select is
  // deliberately narrow — no account_id, user_id, payment proof
  // or internal notes leave the route.
  const { data: orders, error: ordersError } = await supabase
    .from('orders')
    .select(
      'id, service_name, service_category, quantity, unit_price_rs, total_rs, discount_rs, status, created_at',
    )
    .eq('account_id', tokenRow.account_id)
    .eq('contact_id', tokenRow.contact_id)
    .order('created_at', { ascending: false })
    .limit(100)

  if (ordersError) {
    if (isMissingTableError(ordersError)) {
      return NextResponse.json({
        contact: { name: contact.name, phone: contact.phone },
        orders: [],
      })
    }
    console.error('[portal] orders lookup error:', ordersError)
    return NextResponse.json({ error: 'portal link not found' }, { status: 404 })
  }

  return NextResponse.json({
    contact: { name: contact.name, phone: contact.phone },
    orders: orders ?? [],
  })
}
