/**
 * PUT /api/marketing/competitors/[id] — edit a competitor (admin only).
 * Partial body: { name?, website_url?, service_name? }.
 *
 * DELETE /api/marketing/competitors/[id] — remove a competitor and
 * its price history (admin only; history rows cascade on the FK).
 *
 * A missing competitors table (migration 076 not applied yet) is a
 * 500 with a plain message, never a leaked DB error.
 */
import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import { isMissingTableError } from '@/lib/sales/db'
import { isPublicHttpUrl } from '@/lib/marketing/competitors'

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId } = await requireRole('admin')
    const { id } = await params

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'body must be a JSON object' }, { status: 400 })
    }
    const patch: Record<string, string> = {}
    const { name, website_url, service_name } = body as Record<string, unknown>
    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim()) {
        return NextResponse.json({ error: 'name must be a non-empty string' }, { status: 400 })
      }
      patch.name = name.trim()
    }
    if (website_url !== undefined) {
      if (!isPublicHttpUrl(website_url)) {
        return NextResponse.json(
          { error: 'website_url must be a public http(s) URL' },
          { status: 400 },
        )
      }
      patch.website_url = (website_url as string).trim()
    }
    if (service_name !== undefined) {
      if (typeof service_name !== 'string' || !service_name.trim()) {
        return NextResponse.json(
          { error: 'service_name must be a non-empty string' },
          { status: 400 },
        )
      }
      patch.service_name = service_name.trim()
    }
    if (Object.keys(patch).length === 0) {
      return NextResponse.json({ error: 'nothing to update' }, { status: 400 })
    }

    const { data, error } = await supabase
      .from('competitors')
      .update({ ...patch, updated_at: new Date().toISOString() })
      .eq('id', id)
      .eq('account_id', accountId)
      .select()
      .single()
    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'competitor price watch is not available yet' },
          { status: 500 },
        )
      }
      return NextResponse.json({ error: 'competitor not found' }, { status: 404 })
    }
    return NextResponse.json({ competitor: data })
  } catch (error) {
    return toErrorResponse(error)
  }
}

export async function DELETE(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId } = await requireRole('admin')
    const { id } = await params

    const { error, count } = await supabase
      .from('competitors')
      .delete({ count: 'exact' })
      .eq('id', id)
      .eq('account_id', accountId)
    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'competitor price watch is not available yet' },
          { status: 500 },
        )
      }
      return NextResponse.json({ error: error.message }, { status: 500 })
    }
    if (!count) {
      return NextResponse.json({ error: 'competitor not found' }, { status: 404 })
    }
    return NextResponse.json({ deleted: true })
  } catch (error) {
    return toErrorResponse(error)
  }
}
