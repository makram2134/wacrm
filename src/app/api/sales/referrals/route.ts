import { NextResponse } from 'next/server';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  parseReferralCode,
  referralCodeForContact,
} from '@/lib/sales/referrals';
import { isMissingTableError } from '@/lib/sales/db';

/**
 * GET /api/sales/referrals — list the account's referrals,
 * newest first, each with its referrer / referred contact
 * (id, name, phone). A missing table reads as an empty list.
 *
 * POST /api/sales/referrals — record a referral. Body:
 *   { referred_contact_id, referral_code }
 * The code must belong to a real contact in this account, the
 * referrer must not be the referred contact, and no referral
 * may already be recorded for this buyer. New rows start
 * status 'pending' with discount_rs 0 (the reward amount is set
 * when the status flips to 'rewarded').
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const { data, error } = await supabase
      .from('referrals')
      .select('*')
      .eq('account_id', accountId)
      .order('created_at', { ascending: false });

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json({ referrals: [] });
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    const rows = data ?? [];
    let contactsById = new Map<string, { id: string; name: string | null; phone: string }>();
    if (rows.length > 0) {
      const ids = [
        ...new Set(
          rows.flatMap((r: { referrer_contact_id: string; referred_contact_id: string }) => [
            r.referrer_contact_id,
            r.referred_contact_id,
          ]),
        ),
      ];
      const { data: contacts } = await supabase
        .from('contacts')
        .select('id, name, phone')
        .eq('account_id', accountId)
        .in('id', ids);
      contactsById = new Map(
        (contacts ?? []).map((c: { id: string; name: string | null; phone: string }) => [
          c.id,
          c,
        ]),
      );
    }

    return NextResponse.json({
      referrals: rows.map(
        (r: {
          referrer_contact_id: string;
          referred_contact_id: string;
        }) => ({
          ...r,
          referrer: contactsById.get(r.referrer_contact_id) ?? null,
          referred: contactsById.get(r.referred_contact_id) ?? null,
        }),
      ),
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}

export async function POST(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('agent');

    const body = await request.json().catch(() => null);
    if (!body || typeof body !== 'object') {
      return NextResponse.json(
        { error: 'referral must be a JSON object' },
        { status: 400 },
      );
    }

    const referredContactId =
      typeof body.referred_contact_id === 'string'
        ? body.referred_contact_id.trim()
        : '';
    if (!referredContactId) {
      return NextResponse.json(
        { error: 'referred_contact_id is required' },
        { status: 400 },
      );
    }

    const rawCode =
      typeof body.referral_code === 'string' ? body.referral_code : '';
    const code = parseReferralCode(rawCode) ?? rawCode.trim().toUpperCase();
    if (!code) {
      return NextResponse.json(
        { error: 'referral_code is required' },
        { status: 400 },
      );
    }

    // The referred contact must belong to this account.
    const { data: referred, error: referredError } = await supabase
      .from('contacts')
      .select('id')
      .eq('id', referredContactId)
      .eq('account_id', accountId)
      .maybeSingle();
    if (referredError || !referred) {
      return NextResponse.json(
        { error: 'referred contact not found' },
        { status: 404 },
      );
    }

    // The code is deterministic from a contact id — find the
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
    if (referrer.id === referredContactId) {
      return NextResponse.json(
        { error: 'a contact cannot refer themselves' },
        { status: 400 },
      );
    }

    const { data: existing, error: existingError } = await supabase
      .from('referrals')
      .select('id')
      .eq('account_id', accountId)
      .eq('referred_contact_id', referredContactId)
      .maybeSingle();
    if (existingError) {
      if (isMissingTableError(existingError)) {
        return NextResponse.json(
          { error: 'referrals are not available yet' },
          { status: 500 },
        );
      }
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

    const { data, error } = await supabase
      .from('referrals')
      .insert({
        account_id: accountId,
        referrer_contact_id: referrer.id,
        referred_contact_id: referredContactId,
        referral_code: code,
        discount_rs: 0,
        status: 'pending',
      })
      .select()
      .single();

    if (error) {
      if (isMissingTableError(error)) {
        return NextResponse.json(
          { error: 'referrals are not available yet' },
          { status: 500 },
        );
      }
      if (error.code === '23505') {
        return NextResponse.json(
          { error: 'referral_already_recorded' },
          { status: 400 },
        );
      }
      return NextResponse.json({ error: error.message }, { status: 500 });
    }

    return NextResponse.json({ referral: data }, { status: 201 });
  } catch (error) {
    return toErrorResponse(error);
  }
}
