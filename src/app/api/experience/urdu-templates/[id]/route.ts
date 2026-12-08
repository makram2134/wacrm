import type { SupabaseClient } from '@supabase/supabase-js'
import { NextResponse } from 'next/server'
import { requireRole, toErrorResponse } from '@/lib/auth/account'
import {
  canDeleteUrduTemplate,
  canEditUrduTemplate,
  canMarkUrduTemplateSubmitted,
  isUrduTemplateStatus,
  validateUrduTemplateInput,
  type UrduTemplate,
} from '@/lib/experience/urdu-templates'
import { isMissingTableError } from '@/lib/sales/db'

type RouteParams = { params: Promise<{ id: string }> }

/**
 * GET /api/experience/urdu-templates/[id] — one draft.
 *
 * PATCH — edit a DRAFT only (agent+). Body: any of
 * { name, body, category } to change, or { status: 'submitted' }
 * to record that the agent submitted the draft to Meta by hand.
 * Submitted/approved/rejected rows are history and cannot be
 * edited; there is no path back to `draft`.
 *
 * DELETE — delete a DRAFT only (agent+).
 *
 * Nothing here calls Meta or touches the existing
 * ah_vision_followup_reminder template.
 */
export async function GET(_request: Request, { params }: RouteParams) {
  try {
    const { id } = await params
    const { supabase, accountId } = await requireRole('agent')

    const { data, error } = await supabase
      .from('urdu_templates')
      .select('*')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle()

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'template not found' },
          { status: 404 },
        )
      }
      return NextResponse.json({ error: error.message }, { status: 500 })
    }
    if (!data) {
      return NextResponse.json(
        { error: 'template not found' },
        { status: 404 },
      )
    }

    return NextResponse.json({ template: data as UrduTemplate })
  } catch (error) {
    return toErrorResponse(error)
  }
}

export async function PATCH(request: Request, { params }: RouteParams) {
  try {
    const { id } = await params
    const { supabase, accountId } = await requireRole('agent')

    const body = await request.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'template must be a JSON object' },
        { status: 400 },
      )
    }

    const { data: existing, error: loadError } = await supabase
      .from('urdu_templates')
      .select('*')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle()

    if (loadError) {
      if (isMissingTableError(loadError)) {
        return NextResponse.json(
          { error: 'template not found' },
          { status: 404 },
        )
      }
      return NextResponse.json({ error: loadError.message }, { status: 500 })
    }
    if (!existing) {
      return NextResponse.json(
        { error: 'template not found' },
        { status: 404 },
      )
    }

    const row = existing as UrduTemplate

    // Status-only transition: draft → submitted (agent submitted
    // it to Meta by hand). No other status change is accepted.
    if (typeof body.status === 'string') {
      if (!isUrduTemplateStatus(body.status) || body.status !== 'submitted') {
        return NextResponse.json(
          { error: "status can only be changed to 'submitted'" },
          { status: 400 },
        )
      }
      if (!canMarkUrduTemplateSubmitted(row.status)) {
        return NextResponse.json(
          { error: 'only a draft can be marked submitted' },
          { status: 400 },
        )
      }
      return await applyUpdate(supabase, accountId, id, {
        status: 'submitted',
      })
    }

    if (!canEditUrduTemplate(row.status)) {
      return NextResponse.json(
        { error: 'only a draft can be edited' },
        { status: 400 },
      )
    }

    // Merge the patch over the stored row so validation sees the
    // full resulting template (a patch that omits `body` keeps the
    // stored body, which must still contain Urdu script).
    const validated = validateUrduTemplateInput({
      name: body.name ?? row.name,
      body: body.body ?? row.body,
      category: body.category ?? row.category,
    })
    if (!validated.ok || !validated.value) {
      return NextResponse.json(
        { error: validated.errors.join('; ') },
        { status: 400 },
      )
    }

    return await applyUpdate(supabase, accountId, id, {
      name: validated.value.name,
      body: validated.value.body,
      category: validated.value.category,
    })
  } catch (error) {
    return toErrorResponse(error)
  }
}

async function applyUpdate(
  supabase: SupabaseClient,
  accountId: string,
  id: string,
  patch: Record<string, unknown>,
): Promise<NextResponse> {
  const { data, error } = await supabase
    .from('urdu_templates')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('account_id', accountId)
    .select()
    .single()

  if (error) {
    if (isMissingTableError(error)) {
      return NextResponse.json(
        { error: 'template not found' },
        { status: 404 },
      )
    }
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  return NextResponse.json({ template: data as UrduTemplate })
}

export async function DELETE(_request: Request, { params }: RouteParams) {
  try {
    const { id } = await params
    const { supabase, accountId } = await requireRole('agent')

    const { data: existing, error: loadError } = await supabase
      .from('urdu_templates')
      .select('*')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle()

    if (loadError) {
      if (isMissingTableError(loadError)) {
        return NextResponse.json(
          { error: 'template not found' },
          { status: 404 },
        )
      }
      return NextResponse.json({ error: loadError.message }, { status: 500 })
    }
    if (!existing) {
      return NextResponse.json(
        { error: 'template not found' },
        { status: 404 },
      )
    }

    if (!canDeleteUrduTemplate((existing as UrduTemplate).status)) {
      return NextResponse.json(
        { error: 'only a draft can be deleted' },
        { status: 400 },
      )
    }

    const { error } = await supabase
      .from('urdu_templates')
      .delete()
      .eq('id', id)
      .eq('account_id', accountId)

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    return NextResponse.json({ deleted: true })
  } catch (error) {
    return toErrorResponse(error)
  }
}
