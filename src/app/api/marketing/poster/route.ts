import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import {
  buildOfferPosterSvg,
  posterDownloadName,
} from '@/lib/marketing/poster'

/**
 * POST /api/marketing/poster — build a branded offer poster SVG.
 *
 * HONEST LIMIT: no AI image model is available in this environment,
 * so this is a branded SVG template, NOT AI art. No AI call is made.
 *
 * Body: { headline, subline?, priceText?, phone? }
 * Returns: { svg, downloadName }
 */
export async function POST(request: Request) {
  try {
    await requireRole('agent')

    const body = await request.json().catch(() => null)
    const headline =
      body && typeof body.headline === 'string' ? body.headline.trim() : ''
    if (!headline) {
      return NextResponse.json(
        { error: 'headline is required' },
        { status: 400 },
      )
    }

    const svg = buildOfferPosterSvg({
      headline,
      subline: typeof body.subline === 'string' ? body.subline : undefined,
      priceText:
        typeof body.priceText === 'string' ? body.priceText : undefined,
      phone: typeof body.phone === 'string' ? body.phone : undefined,
    })
    return NextResponse.json({ svg, downloadName: posterDownloadName(headline) })
  } catch (err) {
    return toErrorResponse(err)
  }
}
