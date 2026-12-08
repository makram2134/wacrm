import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import {
  buildChatLink,
  buildEmbedSnippet,
  getBusinessPhone,
} from '@/lib/marketing/chat-links'
import { getStorePrices } from '@/lib/store-prices'

/**
 * GET /api/marketing/chat-links — one wa.me chat link per live store
 * service (name + lowest verified price from the store list) plus
 * the embed snippet for the store site.
 *
 * Returns: { businessPhone, links: [{ service, price, link }], embedSnippet }
 * 503 when the business WhatsApp number cannot be resolved (WhatsApp
 * not connected, or Meta cannot tell us the display number) — the
 * number is never guessed.
 *
 * The store site itself is a separate repo and is NOT changed here.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent')

    const businessPhone = await getBusinessPhone(supabase, accountId)
    if (!businessPhone) {
      return NextResponse.json(
        {
          error:
            'Business WhatsApp number is not available. Connect WhatsApp in Settings first — the number is read from your connected WhatsApp Business account.',
          code: 'business_phone_unavailable',
        },
        { status: 503 },
      )
    }

    const prices = await getStorePrices()
    const links = prices.map((entry) => ({
      service: entry.name,
      price: entry.prices[0],
      link: buildChatLink(businessPhone, entry.name),
    }))

    return NextResponse.json({
      businessPhone,
      links,
      embedSnippet: buildEmbedSnippet(businessPhone),
    })
  } catch (err) {
    return toErrorResponse(err)
  }
}
