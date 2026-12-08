/**
 * WhatsApp Flows order form — API (Phase 6, Worker D, feature 2).
 *
 * POST /api/ops/order-form — build the order-form flow definition
 * from the VERIFIED store price list (src/lib/store-prices.ts —
 * never invented prices) and create it as a `draft` flow + nodes
 * via the service-role client, exactly like the template-clone
 * path in `/api/flows` POST. Returns the flow id and the trigger
 * keywords the customer uses to start it.
 *
 * The flow is created as a DRAFT: an admin activates it in the
 * Flows builder after reviewing it. The engine runs it unchanged
 * (start / send_list / collect_input / send_message / handoff /
 * end — see src/lib/ops/flows-order-form.ts for the engine gaps:
 * collect_input validation is ignored by the v1.5 runner, there
 * is no create_order node, and the tapped service is not stored
 * in flow_runs.vars, so the flow ends in handoff and the agent
 * confirms the order).
 *
 * Response: { flow_id, flow, trigger_keywords, dropped_services,
 *   engine_limits } — `dropped_services` names any service that
 *   did not fit Meta's 10-row list cap in its category.
 */

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/flows/admin-client';
import { getT, type TranslateValues } from '@/lib/i18n/translate';
import {
  buildOrderFormFlowDefinition,
  DEFAULT_ORDER_FORM_TEXTS,
  type OrderFormTexts,
} from '@/lib/ops/flows-order-form';
import { getStorePrices } from '@/lib/store-prices';

const t = getT('Ops');

function tOps(key: string, fallback: string, values?: TranslateValues): string {
  const out = t(key, values);
  return out === `Ops.${key}` ? fallback : out;
}

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('agent');

    let body: unknown = {};
    try {
      body = await request.json();
    } catch {
      // Empty body is fine — the form is built from the store list.
    }
    const record =
      body && typeof body === 'object' && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    const name =
      typeof record.name === 'string' && record.name.trim()
        ? record.name.trim()
        : 'Order form';

    const entries = await getStorePrices();
    if (entries.length === 0) {
      return NextResponse.json(
        {
          error: tOps(
            'orderForm.noServices',
            'No services found in the store price list — cannot build the order form',
          ),
        },
        { status: 503 },
      );
    }

    // Translated flow copy when the Ops catalogue has landed;
    // English defaults otherwise (tOps falls back per key).
    const texts: OrderFormTexts = {
      pickCategory: tOps(
        'orderForm.pickCategory',
        DEFAULT_ORDER_FORM_TEXTS.pickCategory,
      ),
      pickCategoryButton: tOps(
        'orderForm.pickCategoryButton',
        DEFAULT_ORDER_FORM_TEXTS.pickCategoryButton,
      ),
      pickService: tOps(
        'orderForm.pickService',
        DEFAULT_ORDER_FORM_TEXTS.pickService,
      ),
      pickServiceButton: tOps(
        'orderForm.pickServiceButton',
        DEFAULT_ORDER_FORM_TEXTS.pickServiceButton,
      ),
      quantityPrompt: tOps(
        'orderForm.quantityPrompt',
        DEFAULT_ORDER_FORM_TEXTS.quantityPrompt,
      ),
      namePrompt: tOps(
        'orderForm.namePrompt',
        DEFAULT_ORDER_FORM_TEXTS.namePrompt,
      ),
      phonePrompt: tOps(
        'orderForm.phonePrompt',
        DEFAULT_ORDER_FORM_TEXTS.phonePrompt,
      ),
      confirmText: tOps(
        'orderForm.confirmText',
        DEFAULT_ORDER_FORM_TEXTS.confirmText,
      ),
      handoffNote: tOps(
        'orderForm.handoffNote',
        DEFAULT_ORDER_FORM_TEXTS.handoffNote,
      ),
    };

    const { definition, droppedServices, issues } =
      buildOrderFormFlowDefinition(entries, texts);
    const errors = issues.filter((i) => i.severity === 'error');
    if (errors.length > 0) {
      return NextResponse.json(
        {
          error: tOps(
            'orderForm.validationFailed',
            'The order-form definition failed validation',
          ),
          issues: errors,
        },
        { status: 400 },
      );
    }

    const admin = supabaseAdmin();
    const { data: flow, error: flowErr } = await admin
      .from('flows')
      .insert({
        user_id: userId,
        account_id: accountId,
        name,
        description: definition.description,
        status: 'draft',
        trigger_type: definition.trigger_type,
        trigger_config: definition.trigger_config,
        entry_node_id: definition.entry_node_id,
      })
      .select()
      .single();
    if (flowErr || !flow) {
      return NextResponse.json(
        { error: flowErr?.message ?? 'Failed to create flow' },
        { status: 500 },
      );
    }

    if (definition.nodes.length > 0) {
      const { error: nodesErr } = await admin.from('flow_nodes').insert(
        definition.nodes.map((n) => ({
          flow_id: (flow as { id: string }).id,
          node_key: n.node_key,
          node_type: n.node_type,
          config: n.config,
        })),
      );
      if (nodesErr) {
        // Roll back the parent flow so a half-built form doesn't sit
        // as an empty draft (same pattern as /api/flows template clone).
        await admin.from('flows').delete().eq('id', (flow as { id: string }).id);
        return NextResponse.json({ error: nodesErr.message }, { status: 500 });
      }
    }

    return NextResponse.json(
      {
        flow_id: (flow as { id: string }).id,
        flow,
        trigger_keywords: definition.trigger_config.keywords,
        dropped_services: droppedServices,
        engine_limits: [
          'collect_input validation is ignored by the v1.5 runner — quantity and phone are free text until engine v2',
          'no create_order node exists — the flow ends in handoff and the agent confirms the order',
          'the tapped service is not stored in flow_runs.vars — the agent reads it from the thread at handoff',
        ],
      },
      { status: 201 },
    );
  } catch (error) {
    return toErrorResponse(error);
  }
}
