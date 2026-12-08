/**
 * Promo-code validation (AI Sales Engine, Phase 1) — pure.
 *
 * Codes are stored uppercase and trimmed. A percent discount is
 * capped at 100; a flat discount just has to be positive. The
 * routes reuse this for both create (full payload) and update
 * (partial payload — the [id] route checks the percent cap
 * against the code's effective type after merging).
 */

export interface PromoInput {
  code: string;
  discount_type: 'percent' | 'flat';
  discount_value: number;
  expires_at: string | null;
  max_uses: number | null;
  is_active: boolean;
}

/** Normalize a promo code: trimmed, uppercase. */
export function normalizePromoCode(code: string): string {
  return code.trim().toUpperCase();
}

/**
 * Validate a promo-code payload. `partial` allows missing fields
 * (PATCH); otherwise every required field must be present.
 */
export function validatePromoInput(
  body: Record<string, unknown>,
  partial = false,
): { ok: true; values: Partial<PromoInput> } | { ok: false; error: string } {
  const values: Partial<PromoInput> = {};

  if (body.code !== undefined || !partial) {
    const code =
      typeof body.code === 'string' ? normalizePromoCode(body.code) : '';
    if (!code) return { ok: false, error: 'code is required' };
    values.code = code;
  }

  if (body.discount_type !== undefined || !partial) {
    if (body.discount_type !== 'percent' && body.discount_type !== 'flat') {
      return {
        ok: false,
        error: "discount_type must be 'percent' or 'flat'",
      };
    }
    values.discount_type = body.discount_type;
  }

  if (body.discount_value !== undefined || !partial) {
    const value = body.discount_value;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      return {
        ok: false,
        error: 'discount_value must be a number greater than 0',
      };
    }
    if (
      !partial &&
      body.discount_type === 'percent' &&
      value > 100
    ) {
      return {
        ok: false,
        error: 'a percent discount cannot be more than 100',
      };
    }
    values.discount_value = value;
  }

  if (body.expires_at !== undefined) {
    if (body.expires_at === null) {
      values.expires_at = null;
    } else if (
      typeof body.expires_at === 'string' &&
      !Number.isNaN(Date.parse(body.expires_at))
    ) {
      values.expires_at = new Date(body.expires_at).toISOString();
    } else {
      return { ok: false, error: 'expires_at must be a valid date or null' };
    }
  }

  if (body.max_uses !== undefined) {
    if (body.max_uses === null) {
      values.max_uses = null;
    } else if (
      typeof body.max_uses === 'number' &&
      Number.isInteger(body.max_uses) &&
      body.max_uses >= 1
    ) {
      values.max_uses = body.max_uses;
    } else {
      return {
        ok: false,
        error: 'max_uses must be a whole number of 1 or more, or null',
      };
    }
  }

  if (body.is_active !== undefined) {
    values.is_active = Boolean(body.is_active);
  }

  return { ok: true, values };
}
