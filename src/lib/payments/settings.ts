/**
 * Payment settings (Payments & Orders, Phase 2).
 *
 * One row per account in `payment_settings` (migration 075): the
 * JazzCash / Easypaisa numbers and links sent to the customer as
 * the in-chat payment message. No row yet means all-null
 * defaults — every reader must fail open to them, including when
 * the table does not exist yet (migration not applied).
 *
 * HONEST LIMIT: there is NO merchant API connected — these are
 * display details sent to the customer as a payment message.
 * Payment is confirmed only when proof arrives and an agent
 * confirms it. Do NOT invent live payment verification on top
 * of these settings.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

export interface PaymentSettings {
  account_id: string;
  jazzcash_number: string | null;
  easypaisa_number: string | null;
  jazzcash_link: string | null;
  easypaisa_link: string | null;
  updated_at?: string | null;
}

/** Settings values without the account scoping / timestamps. */
export type PaymentSettingsValues = Omit<
  PaymentSettings,
  'account_id' | 'updated_at'
>;

export const DEFAULT_PAYMENT_SETTINGS: PaymentSettingsValues = {
  jazzcash_number: null,
  easypaisa_number: null,
  jazzcash_link: null,
  easypaisa_link: null,
};

export function defaultPaymentSettings(accountId: string): PaymentSettings {
  return { account_id: accountId, ...DEFAULT_PAYMENT_SETTINGS };
}

/**
 * Clean a phone number: keep digits and a leading `+` only.
 * Spaces, dashes, parentheses and anything else are stripped.
 * Returns null for an empty / non-string value.
 */
export function normalizePhoneNumber(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const leadingPlus = trimmed.startsWith('+') ? '+' : '';
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return null;
  return `${leadingPlus}${digits}`;
}

/**
 * A payment link must be a real URL the customer can open:
 * http://, https://, or a bare wa.me link (which is https
 * under the hood). Anything else — javascript:, data:, a bare
 * domain with no scheme — is rejected, never stored.
 */
export function isValidPaymentLink(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^https?:\/\//i.test(trimmed)) return true;
  if (/^wa\.me\//i.test(trimmed)) return true;
  return false;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || value === undefined || typeof value === 'string';
}

/**
 * Validate a settings payload (PUT body or stored row). Phone
 * numbers are normalized (digits + leading + only); links must
 * be http(s) or wa.me. Returns the cleaned values or the list of
 * problems — bad values are rejected, never silently dropped,
 * so a bad admin save cannot quietly store an unusable link.
 */
export function validatePaymentSettings(
  input: unknown
):
  | { ok: true; settings: PaymentSettingsValues }
  | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!input || typeof input !== 'object') {
    return { ok: false, errors: ['settings must be an object'] };
  }
  const body = input as Record<string, unknown>;

  const pick = (key: keyof PaymentSettingsValues): unknown => body[key];

  const phoneKeys: (keyof PaymentSettingsValues)[] = [
    'jazzcash_number',
    'easypaisa_number',
  ];
  const linkKeys: (keyof PaymentSettingsValues)[] = [
    'jazzcash_link',
    'easypaisa_link',
  ];

  for (const key of phoneKeys) {
    if (!isNullableString(pick(key))) {
      errors.push(`${key} must be a string or null`);
    }
  }
  for (const key of linkKeys) {
    const value = pick(key);
    if (!isNullableString(value)) {
      errors.push(`${key} must be a string or null`);
    } else if (
      typeof value === 'string' &&
      value.trim() !== '' &&
      !isValidPaymentLink(value)
    ) {
      errors.push(
        `${key} must start with http://, https:// or be a wa.me link`
      );
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    settings: {
      jazzcash_number: normalizePhoneNumber(pick('jazzcash_number')),
      easypaisa_number: normalizePhoneNumber(pick('easypaisa_number')),
      jazzcash_link:
        typeof pick('jazzcash_link') === 'string' &&
        (pick('jazzcash_link') as string).trim() !== ''
          ? (pick('jazzcash_link') as string).trim()
          : null,
      easypaisa_link:
        typeof pick('easypaisa_link') === 'string' &&
        (pick('easypaisa_link') as string).trim() !== ''
          ? (pick('easypaisa_link') as string).trim()
          : null,
    },
  };
}

/**
 * Load the account's settings row. Fail-open: a missing row, a
 * missing table (migration 075 not applied yet) or any read error
 * returns the all-null defaults, so the payment message falls
 * back to "no payment details configured" instead of failing.
 */
export async function loadPaymentSettings(
  db: SupabaseClient,
  accountId: string
): Promise<PaymentSettings> {
  const fallback = defaultPaymentSettings(accountId);
  try {
    const { data, error } = await db
      .from('payment_settings')
      .select('*')
      .eq('account_id', accountId)
      .maybeSingle();
    if (error || !data) return fallback;
    const validated = validatePaymentSettings(data);
    if (!validated.ok) return fallback;
    return {
      account_id: accountId,
      ...validated.settings,
      updated_at: (data as { updated_at?: string | null }).updated_at ?? null,
    };
  } catch {
    return fallback;
  }
}

export type SavePaymentSettingsResult =
  { ok: true; settings: PaymentSettings } | { ok: false; errors: string[] };

/**
 * Save (upsert) the account's payment settings. `input` may be
 * partial — provided fields are validated and merged over the
 * current settings. Validation failures are returned, never
 * thrown; a database error (e.g. the table is missing) throws
 * so the route can map it to a 500.
 */
export async function savePaymentSettings(
  db: SupabaseClient,
  accountId: string,
  input: unknown
): Promise<SavePaymentSettingsResult> {
  const current = await loadPaymentSettings(db, accountId);
  if (!input || typeof input !== 'object') {
    return { ok: false, errors: ['settings must be an object'] };
  }
  const body = input as Record<string, unknown>;
  const merged: PaymentSettingsValues = {
    jazzcash_number: (body.jazzcash_number ?? current.jazzcash_number) as
      string | null,
    easypaisa_number: (body.easypaisa_number ?? current.easypaisa_number) as
      string | null,
    jazzcash_link: (body.jazzcash_link ?? current.jazzcash_link) as
      string | null,
    easypaisa_link: (body.easypaisa_link ?? current.easypaisa_link) as
      string | null,
  };
  const validated = validatePaymentSettings(merged);
  if (!validated.ok) return validated;

  const { data, error } = await db
    .from('payment_settings')
    .upsert(
      {
        account_id: accountId,
        ...validated.settings,
        updated_at: new Date().toISOString(),
      },
      { onConflict: 'account_id' }
    )
    .select()
    .single();

  if (error) throw error;

  return {
    ok: true,
    settings: (data as PaymentSettings | null) ?? {
      ...defaultPaymentSettings(accountId),
      ...validated.settings,
    },
  };
}
