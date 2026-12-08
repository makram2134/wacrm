import { NextResponse } from "next/server";

import { requireRole, toErrorResponse } from "@/lib/auth/account";
import {
  aggregateCustomerHistory,
  type DealHistoryRow,
  type OrderHistoryRow,
} from "@/lib/customer-history";
import { getT } from "@/lib/i18n/translate";

const t = getT("Api");

/**
 * GET /api/contacts/[id]/history
 *
 * Customer history for the contact-sidebar History section: totals
 * and recent orders built from real deal values / order totals in
 * the database (all Rs, nothing invented). Read-only — no mutation.
 *
 * - Deals are joined to pipeline_stages for the stage name; the
 *   stage decides whether a deal counts as an order / as spent
 *   (see src/lib/customer-history.ts).
 * - The `orders` table (migration 069, sibling feature) may not
 *   exist yet: its query runs inside a try/catch and a failure
 *   falls back to deals-only instead of 500ing the sidebar.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { supabase, accountId } = await requireRole("agent");
    const { id: contactId } = await params;

    // Contact scoped by account — 404 when outside this account.
    const { data: contact, error: contactError } = await supabase
      .from("contacts")
      .select("id")
      .eq("id", contactId)
      .eq("account_id", accountId)
      .maybeSingle();

    if (contactError || !contact) {
      return NextResponse.json(
        { error: t("block.contactNotFound") },
        { status: 404 },
      );
    }

    // Deals: the deals table carries no account_id — ownership is
    // established by the account-scoped contact check above.
    // Stage joined the same way the sidebar does
    // (`stage:pipeline_stages(*)`).
    const { data: dealRows, error: dealsError } = await supabase
      .from("deals")
      .select("title, value, created_at, stage:pipeline_stages(name)")
      .eq("contact_id", contactId)
      .order("created_at", { ascending: false });

    if (dealsError) throw dealsError;

    const deals: DealHistoryRow[] = (dealRows ?? []).map((row) => {
      const raw = row as unknown as {
        title: string;
        value: number | string | null;
        created_at: string;
        stage:
          | { name: string | null } | { name: string | null }[]
          | null;
      };
      // Supabase returns an embedded join as an object (or a
      // single-item array when the relation is ambiguous).
      const stage = Array.isArray(raw.stage) ? raw.stage[0] : raw.stage;
      return {
        title: raw.title,
        value: raw.value,
        stageName: stage?.name ?? null,
        created_at: raw.created_at,
      };
    });

    // Orders: guarded — migration 069 may not be applied yet. Any
    // failure (missing table included) falls back to deals-only;
    // the sidebar must never 500 because of this table.
    let orders: OrderHistoryRow[] = [];
    try {
      const { data: orderRows, error: ordersError } = await supabase
        .from("orders")
        .select("service_name, total_rs, status, created_at")
        .eq("contact_id", contactId)
        .eq("account_id", accountId)
        .order("created_at", { ascending: false });

      if (ordersError) throw ordersError;
      orders = (orderRows ?? []) as OrderHistoryRow[];
    } catch (err) {
      console.warn(
        "[contacts/history] orders query failed, falling back to deals-only:",
        err instanceof Error ? err.message : err,
      );
      orders = [];
    }

    return NextResponse.json(aggregateCustomerHistory(deals, orders));
  } catch (error) {
    return toErrorResponse(error);
  }
}
