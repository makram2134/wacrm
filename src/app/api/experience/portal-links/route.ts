import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import {
  generatePortalToken,
  portalExpiresAt,
  portalUrl,
} from '@/lib/experience/portal'
import { isMissingTableError } from '@/lib/sales/db'

/**
 * POST /api/experience/portal-links — mint a customer-portal
 * link for one contact (agent+). Body: { contactId }.
 *
 * The contact must belong to the caller's account. A fresh
 * token is minted on every call: only the hash is stored, so a
 * previously minted link cannot be re-derived — earlier tokens
 * for the same contact stay valid until they expire (same
 * contact, same data). The plaintext token is returned inside
 * the URL only, once.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent')

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'contactId is required' },
        { status: 400 },
      )
    }

    const contactId =
      typeof body.contactId === 'string' ? body.contactId.trim() : ''
    if (!contactId) {
      return NextResponse.json(
        { error: 'contactId is required' },
        { status: 400 },
      )
    }

    // RLS-scoped client from requireRole: the contact lookup and
    // the token insert are both gated by account membership, and
    // the explicit account_id filters below are the second lock.
    const { data: contact, error: contactError } = await supabase
      .from('contacts')
      .select('id, name, phone')
      .eq('id', contactId)
      .eq('account_id', accountId)
      .maybeSingle()

    if (contactError) {
      if (isMissingTableError(contactError)) {
        return NextResponse.json(
          { error: 'customer portal is not available yet' },
          { status: 500 },
        )
      }
      return NextResponse.json({ error: contactError.message }, { status: 500 })
    }
    if (!contact) {
      return NextResponse.json({ error: 'contact not found' }, { status: 404 })
    }

    const { token, hash } = generatePortalToken()
    const expiresAt = portalExpiresAt()

    const { error: insertError } = await supabase
      .from('portal_tokens')
      .insert({
        account_id: accountId,
        contact_id: contact.id,
        token_hash: hash,
        expires_at: expiresAt.toISOString(),
      })

    if (insertError) {
      if (isMissingTableError(insertError)) {
        return NextResponse.json(
          { error: 'customer portal is not available yet' },
          { status: 500 },
        )
      }
      return NextResponse.json({ error: insertError.message }, { status: 500 })
    }

    const origin =
      request.headers.get('origin') ??
      process.env.NEXT_PUBLIC_APP_URL ??
      new URL(request.url).origin

    return NextResponse.json(
      {
        url: portalUrl(token, origin),
        expires_at: expiresAt.toISOString(),
        contact: { id: contact.id, name: contact.name, phone: contact.phone },
      },
      { status: 201 },
    )
  } catch (error) {
    return toErrorResponse(error)
  }
}
