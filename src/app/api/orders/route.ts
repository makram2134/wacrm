import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { getStorePrices } from '@/lib/store-prices';
import {
  resolveDiscountedPricing,
  resolveOrderPricing,
  type DiscountedPricing,
  type ResolvedPricing,
} from '@/lib/orders/pricing';
import {
  createSupabaseDealMirrorStore,
  mirrorOrderToDeal,
} from '@/lib/orders/deal-mirror';
import { isOrderStatus, type Order } from '@/lib/orders/types';
import { emitOpsEvent } from '@/lib/ops/outbound-events';
import { loadSalesSettings } from '@/lib/sales/settings';
import { referralCodeForContact, parseReferralCode } from '@/lib/sales/referrals';
import { isMissingColumnError, isMissingTableError } from '@/lib/sales/db';
import {
  computeDiscountedTotal,
  type PromoDiscount,
} from '@/lib/sales/discounts';
import {
  applyWalletToOrder,
  createSupabaseWalletStore,
} from '@/lib/payments/wallet';

const ORDER_SELECT =
  '*, contact:contacts(id, name, phone)';

/**
 * GET /api/orders — list the account's orders, newest first.
 * Query: ?status=order_placed|payment_done|delivered|cancelled
 *        ?contact_id=<uuid> ?conversation_id=<uuid> ?limit=<n>
 *
 * POST /api/orders — create an order. Body:
 *   { contact_id, conversation_id?, service_name,
 *     service_category?, quantity?, unit_price_rs?,
 *     bundle_id?, promo_code?, loyalty_apply?, referral_code?,
 *     negotiated_pct? }
 * The service + quantity are validated against the verified store
 * price list server-side and the total is computed here — a
 * client-supplied total is never read. Discounts are validated
 * server-side too: a bundle must exist and be active for this
 * account, a promo must exist, be active, unexpired and under
 * its use limit, loyalty needs enough delivered orders, a
 * referral code must belong to another contact in this account
 * with no referral recorded for this buyer yet, and a negotiated
 * percent must stay within the account's ceiling.
 */
export async function GET(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const url = new URL(request.url);
    const status = url.searchParams.get('status');
    const contactId = url.searchParams.get('contact_id');
    const conversationId = url.searchParams.get('conversation_id');
    const limit = Math.min(
      Math.max(Number.parseInt(url.searchParams.get('limit') ?? '50', 10) || 50, 1),
      200,
    );

    if (status !== null && !isOrderStatus(status)) {
      return NextResponse.json(
        { error: 'invalid status filter' },
        { status: 400 },
      );
    }

    let query = supabase
      .from('orders')
      .select(ORDER_SELECT)
      .eq('account_id', accountId)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (status) query = query.eq('status', status);
    if (contactId) query = query.eq('contact_id', contactId);
    if (conversationId) query = query.eq('conversation_id', conversationId);

    const { data, error } = await query;
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ orders: (data ?? []) as Order[] });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');

    const body = await request.json();
    const {
      contact_id,
      conversation_id,
      service_name,
      service_category,
      quantity,
      unit_price_rs,
      bundle_id,
      promo_code,
      loyalty_apply,
      referral_code,
      negotiated_pct,
      wallet_apply,
    } = body as {
      contact_id?: string;
      conversation_id?: string | null;
      service_name?: string;
      service_category?: string | null;
      quantity?: number;
      unit_price_rs?: number;
      bundle_id?: string | null;
      promo_code?: string | null;
      loyalty_apply?: boolean;
      referral_code?: string | null;
      negotiated_pct?: number | null;
      wallet_apply?: boolean;
    };

    const isBundleOrder = typeof bundle_id === 'string' && bundle_id.trim() !== '';
    if (
      !contact_id ||
      (!isBundleOrder &&
        (typeof service_name !== 'string' || !service_name.trim()))
    ) {
      return NextResponse.json(
        { error: 'contact_id and service_name are required' },
        { status: 400 },
      );
    }

    // Contact must belong to this account.
    const { data: contact, error: contactError } = await supabase
      .from('contacts')
      .select('id')
      .eq('id', contact_id)
      .eq('account_id', accountId)
      .maybeSingle();
    if (contactError || !contact) {
      return NextResponse.json(
        { error: 'contact not found' },
        { status: 404 },
      );
    }

    // Conversation, when given, must belong to this account too.
    if (conversation_id) {
      const { data: conversation, error: convError } = await supabase
        .from('conversations')
        .select('id')
        .eq('id', conversation_id)
        .eq('account_id', accountId)
        .maybeSingle();
      if (convError || !conversation) {
        return NextResponse.json(
          { error: 'conversation not found' },
          { status: 404 },
        );
      }
    }

    // Discount policy for this account (defaults when no row or
    // the sales tables are not there yet).
    const settings = await loadSalesSettings(supabase, accountId);

    // --- Resolve pricing -------------------------------------
    // Prices come from the verified store list only — never from
    // the client, never invented. The total is computed here.
    let resolved: ResolvedPricing | DiscountedPricing;
    interface BundleRow {
      id: string;
      name: string;
      bundle_price_rs: number;
    }
    let bundleRow: BundleRow | null = null;
    let entries: Awaited<ReturnType<typeof getStorePrices>> | null = null;

    if (isBundleOrder) {
      // A bundle sells as one line: service 'Bundle: <name>',
      // category 'Bundle', quantity 1, admin-set bundle price.
      const { data: bundle, error: bundleError } = await supabase
        .from('bundles')
        .select('id, name, bundle_price_rs')
        .eq('id', bundle_id)
        .eq('account_id', accountId)
        .eq('is_active', true)
        .maybeSingle();
      if (bundleError) {
        if (isMissingTableError(bundleError)) {
          return NextResponse.json(
            { error: 'bundles are not available yet' },
            { status: 400 },
          );
        }
        return NextResponse.json(
          { error: bundleError.message },
          { status: 500 },
        );
      }
      if (!bundle) {
        return NextResponse.json(
          { error: 'bundle not found or inactive' },
          { status: 400 },
        );
      }
      bundleRow = bundle as BundleRow;
      resolved = {
        serviceName: `Bundle: ${bundleRow.name}`,
        serviceCategory: 'Bundle',
        unitPriceRs: Number(bundleRow.bundle_price_rs),
        quantity: 1,
        totalRs: Number(bundleRow.bundle_price_rs),
      };
    } else {
      entries = await getStorePrices();
      const plain = resolveOrderPricing(entries, {
        service_name: service_name as string,
        quantity,
        unit_price_rs,
      });
      if ('error' in plain) {
        const messages: Record<string, string> = {
          invalid_quantity: 'quantity must be a whole number from 1 to 999',
          unknown_service: 'service is not in the verified store price list',
          unit_price_required:
            'this service has several verified prices — pick one',
          invalid_unit_price: 'unit price is not a verified price for this service',
        };
        return NextResponse.json(
          { error: messages[plain.error] ?? 'invalid order' },
          { status: 400 },
        );
      }
      resolved = plain;
    }

    // --- Validate discounts (server-side only) ----------------
    let promo: PromoDiscount | null = null;
    let promoRow: { id: string; uses_count: number } | null = null;
    let normalizedPromoCode: string | null = null;
    let loyaltyPct: number | null = null;
    let referralPct: number | null = null;
    let negotiatedPctValue: number | null = null;

    if (typeof promo_code === 'string' && promo_code.trim() !== '') {
      normalizedPromoCode = promo_code.trim().toUpperCase();
      const { data: promoData, error: promoError } = await supabase
        .from('promo_codes')
        .select('id, discount_type, discount_value, expires_at, max_uses, uses_count')
        .eq('account_id', accountId)
        .eq('code', normalizedPromoCode)
        .eq('is_active', true)
        .maybeSingle();
      if (promoError) {
        if (isMissingTableError(promoError)) {
          return NextResponse.json(
            { error: 'promo codes are not available yet' },
            { status: 400 },
          );
        }
        return NextResponse.json(
          { error: promoError.message },
          { status: 500 },
        );
      }
      if (!promoData) {
        return NextResponse.json(
          { error: 'promo code not found or inactive' },
          { status: 400 },
        );
      }
      if (
        promoData.expires_at &&
        new Date(promoData.expires_at).getTime() <= Date.now()
      ) {
        return NextResponse.json(
          { error: 'promo code has expired' },
          { status: 400 },
        );
      }
      if (
        promoData.max_uses !== null &&
        promoData.max_uses !== undefined &&
        promoData.uses_count >= promoData.max_uses
      ) {
        return NextResponse.json(
          { error: 'promo code has reached its use limit' },
          { status: 400 },
        );
      }
      if (
        promoData.discount_type !== 'percent' &&
        promoData.discount_type !== 'flat'
      ) {
        return NextResponse.json(
          { error: 'promo code has an invalid discount type' },
          { status: 500 },
        );
      }
      promo = {
        type: promoData.discount_type,
        value: Number(promoData.discount_value),
      } as PromoDiscount;
      promoRow = { id: promoData.id, uses_count: promoData.uses_count };
    }

    if (loyalty_apply === true) {
      const { count, error: countError } = await supabase
        .from('orders')
        .select('id', { count: 'exact', head: true })
        .eq('account_id', accountId)
        .eq('contact_id', contact_id)
        .eq('status', 'delivered');
      if (countError) {
        return NextResponse.json(
          { error: countError.message },
          { status: 500 },
        );
      }
      if ((count ?? 0) < settings.loyalty_min_delivered_orders) {
        return NextResponse.json(
          { error: 'loyalty_not_eligible' },
          { status: 400 },
        );
      }
      loyaltyPct = settings.loyalty_discount_pct;
    }

    if (typeof referral_code === 'string' && referral_code.trim() !== '') {
      if (!settings.referral_enabled) {
        return NextResponse.json(
          { error: 'referrals are disabled' },
          { status: 400 },
        );
      }
      const code =
        parseReferralCode(referral_code) ?? referral_code.trim().toUpperCase();
      // The code is deterministic from a contact id, so find the
      // referrer by scanning this account's contacts.
      const { data: contacts, error: contactsError } = await supabase
        .from('contacts')
        .select('id')
        .eq('account_id', accountId);
      if (contactsError) {
        return NextResponse.json(
          { error: contactsError.message },
          { status: 500 },
        );
      }
      const referrer = (contacts ?? []).find(
        (c: { id: string }) => referralCodeForContact(c) === code,
      );
      if (!referrer) {
        return NextResponse.json(
          { error: 'invalid_referral_code' },
          { status: 400 },
        );
      }
      if (referrer.id === contact_id) {
        return NextResponse.json(
          { error: 'a contact cannot refer themselves' },
          { status: 400 },
        );
      }
      const { data: existing, error: existingError } = await supabase
        .from('referrals')
        .select('id')
        .eq('account_id', accountId)
        .eq('referred_contact_id', contact_id)
        .maybeSingle();
      if (existingError && !isMissingTableError(existingError)) {
        return NextResponse.json(
          { error: existingError.message },
          { status: 500 },
        );
      }
      if (existing) {
        return NextResponse.json(
          { error: 'referral_already_recorded' },
          { status: 400 },
        );
      }
      referralPct = settings.referral_discount_pct;
    }

    if (negotiated_pct !== undefined && negotiated_pct !== null) {
      if (
        typeof negotiated_pct !== 'number' ||
        !Number.isFinite(negotiated_pct) ||
        negotiated_pct < 0 ||
        negotiated_pct > settings.negotiation_max_discount_pct
      ) {
        return NextResponse.json(
          { error: 'negotiated_discount_exceeds_max' },
          { status: 400 },
        );
      }
      negotiatedPctValue = negotiated_pct;
    }

    // Apply the validated discounts. Plain orders re-resolve
    // through resolveDiscountedPricing (verified tier pricing +
    // discounts); bundle orders apply the discounts to the
    // already-resolved bundle total, since a bundle name is not
    // in the store price list.
    let discountRs = 0;
    let discountReason: string | null = null;
    if (!isBundleOrder) {
      const discounted = resolveDiscountedPricing(
        entries ?? (await getStorePrices()),
        {
          service_name: service_name as string,
          quantity,
          unit_price_rs,
        },
        { promo, loyaltyPct, referralPct, negotiatedPct: negotiatedPctValue },
      );
      if ('error' in discounted) {
        return NextResponse.json({ error: 'invalid order' }, { status: 400 });
      }
      discountRs = discounted.discountRs;
      discountReason = discounted.discountReason;
    } else {
      const bundleDiscounted = computeDiscountedTotal({
        subtotal: resolved.totalRs,
        promo,
        loyaltyPct,
        referralPct,
        negotiatedPct: negotiatedPctValue,
      });
      discountRs = bundleDiscounted.discountRs;
      discountReason =
        bundleDiscounted.reasons.length > 0
          ? bundleDiscounted.reasons.join('; ')
          : null;
    }

    // Never duplicate an open order for the same service + contact
    // (bundle orders included: same bundle + contact open → 409).
    const { data: openOrder, error: openError } = await supabase
      .from('orders')
      .select('id')
      .eq('account_id', accountId)
      .eq('contact_id', contact_id)
      .eq('service_name', resolved.serviceName)
      .in('status', ['order_placed', 'payment_done'])
      .limit(1)
      .maybeSingle();
    if (openError) {
      return NextResponse.json(
        { error: openError.message },
        { status: 500 },
      );
    }
    if (openOrder) {
      return NextResponse.json(
        { error: 'duplicate_open_order' },
        { status: 409 },
      );
    }

    const insertPayload: Record<string, unknown> = {
      account_id: accountId,
      user_id: userId,
      contact_id,
      conversation_id: conversation_id ?? null,
      service_name: resolved.serviceName,
      service_category: service_category ?? resolved.serviceCategory,
      quantity: resolved.quantity,
      unit_price_rs: resolved.unitPriceRs,
      total_rs: resolved.totalRs,
      status: 'order_placed',
      discount_rs: discountRs,
      discount_reason: discountReason,
      promo_code: normalizedPromoCode,
      bundle_id: bundleRow ? bundleRow.id : null,
    };

    let { data: order, error: insertError } = await supabase
      .from('orders')
      .insert(insertPayload)
      .select(ORDER_SELECT)
      .single();

    // Pre-074 database: the discount columns do not exist yet.
    // Retry without them so plain orders keep working until the
    // migration is applied; the discount is then simply not
    // recorded (the order itself is still priced correctly).
    if (insertError && isMissingColumnError(insertError)) {
      const legacyPayload = { ...insertPayload };
      delete legacyPayload.discount_rs;
      delete legacyPayload.discount_reason;
      delete legacyPayload.promo_code;
      delete legacyPayload.bundle_id;
      const retry = await supabase
        .from('orders')
        .insert(legacyPayload)
        .select(ORDER_SELECT)
        .single();
      order = retry.data;
      insertError = retry.error;
    }

    if (insertError || !order) {
      return NextResponse.json(
        { error: insertError?.message ?? 'failed to create order' },
        { status: 500 },
      );
    }

    // A redeemed promo counts once per successful order.
    if (promoRow) {
      const { error: promoUpdateError } = await supabase
        .from('promo_codes')
        .update({ uses_count: promoRow.uses_count + 1 })
        .eq('id', promoRow.id)
        .eq('account_id', accountId);
      if (promoUpdateError) {
        console.error(
          '[orders] failed to increment promo uses_count (order kept):',
          promoUpdateError,
        );
      }
    }

    // Wallet: apply the contact's balance to the amount due.
    // Fail-open: any wallet failure is logged and the order is
    // left as-is (wallet_deducted_rs stays 0). The column is set
    // first and the wallet deducted second, so a deduction
    // failure can roll the column back to 0 — the reverse order
    // would leave money deducted with no record on the order.
    if (wallet_apply === true) {
      try {
        const amountDue = Math.max(0, resolved.totalRs - discountRs);
        const walletStore = createSupabaseWalletStore(supabase);
        const balance = await walletStore.getBalance(accountId, contact_id);
        const { deductRs } = applyWalletToOrder({
          balanceRs: balance,
          amountDueRs: amountDue,
        });
        if (deductRs > 0) {
          const { error: walletColumnError } = await supabase
            .from('orders')
            .update({ wallet_deducted_rs: deductRs })
            .eq('id', order.id)
            .eq('account_id', accountId);
          if (walletColumnError) throw walletColumnError;
          try {
            await walletStore.deduct(
              accountId,
              contact_id,
              deductRs,
              order.id,
              `Wallet applied to order ${resolved.serviceName}`,
            );
          } catch (deductError) {
            // Roll the column back so the order is left as-is.
            await supabase
              .from('orders')
              .update({ wallet_deducted_rs: 0 })
              .eq('id', order.id)
              .eq('account_id', accountId);
            throw deductError;
          }
          order = { ...order, wallet_deducted_rs: deductRs };
        }
      } catch (err) {
        console.error('[orders] wallet_apply failed (order kept):', err);
      }
    }

    // Mirror into the Sales Pipeline as a deal. Best-effort: a
    // mirror failure is logged, never blocks the order itself.
    try {
      await mirrorOrderToDeal(createSupabaseDealMirrorStore(supabase), {
        accountId,
        userId,
        order: order as Order,
      });
    } catch (err) {
      console.error('[orders] deal mirror failed (order kept):', err);
    }

    // Outbound webhooks (Phase 6, feature 14): emit order.created
    // to subscribed endpoints. Best-effort — a delivery failure
    // is logged, never blocks the order itself.
    try {
      await emitOpsEvent(supabase, accountId, 'order.created', {
        order_id: order.id,
        contact_id,
        service_name: resolved.serviceName,
        quantity: resolved.quantity,
        total_rs: resolved.totalRs,
        status: 'order_placed',
      });
    } catch (err) {
      console.error('[orders] ops webhook emit failed (order kept):', err);
    }

    return NextResponse.json({ order }, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
