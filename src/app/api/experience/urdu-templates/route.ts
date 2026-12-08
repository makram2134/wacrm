import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import {
  validateUrduTemplateInput,
  type UrduTemplate,
} from '@/lib/experience/urdu-templates'
import { isMissingTableError } from '@/lib/sales/db'

/**
 * GET /api/experience/urdu-templates — list the account's Urdu
 * template drafts, newest first. A missing table (migration 077
 * not applied) reads as an empty list, never a 500.
 *
 * POST /api/experience/urdu-templates — create a draft (agent+).
 * Body: { name, body, category? }. Drafts only — nothing here
 * submits to Meta, and the existing ah_vision_followup_reminder
 * template can never be created through this route.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent')

    const { data, error } = await supabase
      .from('urdu_templates')
      .select('*')
      .eq('account_id', accountId)
      .order('created_at', { ascending: false })

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json({ templates: [] })
      }
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    return NextResponse.json({ templates: (data ?? []) as UrduTemplate[] })
  } catch (error) {
    return toErrorResponse(error)
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent')

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'template must be a JSON object' },
        { status: 400 },
      )
    }

    const validated = validateUrduTemplateInput(body)
    if (!validated.ok || !validated.value) {
      return NextResponse.json(
        { error: validated.errors.join('; ') },
        { status: 400 },
      )
    }

    const { data, error } = await supabase
      .from('urdu_templates')
      .insert({
        account_id: accountId,
        name: validated.value.name,
        body: validated.value.body,
        category: validated.value.category,
        status: 'draft',
      })
      .select()
      .single()

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'Urdu templates are not available yet' },
          { status: 500 },
        )
      }
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    return NextResponse.json({ template: data as UrduTemplate }, { status: 201 })
  } catch (error) {
    return toErrorResponse(error)
  }
}
