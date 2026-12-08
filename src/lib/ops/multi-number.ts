/**
 * Multi-number inbox plumbing (Phase 6, Worker D, feature 3).
 *
 * HONEST LIMIT — this module is plumbing + UI for a SECOND
 * WhatsApp number slot. NO second number has been provided by the
 * user, so in production today the inbox still shows exactly ONE
 * number: the one in `whatsapp_config` (the Meta phone_number_id
 * the account already sends through). NEVER invent a number.
 * Registering a slot here stores configuration ONLY — it does NOT
 * verify anything with Meta, does NOT connect a number, and does
 * NOT change which number sends messages. A real second number
 * needs the user to provide it and connect it through the normal
 * WhatsApp setup; only then can a slot become `active` and send.
 *
 * `phone_numbers` (migration 080) holds the registered slots:
 * phone_number_id (Meta's id for the number), display_number (the
 * human-readable number, may be null until the user supplies it),
 * label, is_primary (at most one per account), status
 * active/pending/disabled. The primary number the account already
 * sends through lives in `whatsapp_config.phone_number_id` and is
 * NOT duplicated here — the API merges it in as the primary when
 * no slot claims primary.
 */

export type PhoneNumberStatus = 'active' | 'pending' | 'disabled';

export interface PhoneNumberSlot {
  id: string;
  account_id: string;
  /** Meta's phone number id (NOT the human-readable number). */
  phone_number_id: string;
  /** Human-readable number, e.g. +92 317 6182553. Null until supplied. */
  display_number: string | null;
  label: string;
  is_primary: boolean;
  status: PhoneNumberStatus;
  created_at: string;
}

export interface PhoneNumberSlotInput {
  phone_number_id: string;
  display_number?: string | null;
  label?: string;
  is_primary?: boolean;
}

export type NumberValidationError =
  | 'phone_number_id_required'
  | 'display_number_invalid'
  | 'label_required';

/**
 * Pure: validate a register-slot request. `display_number` is
 * optional (a slot can be registered from a Meta phone_number_id
 * before the user supplies the display number) but when present it
 * must look like an international number: optional leading +,
 * 7–15 digits, spaces/hyphens allowed.
 */
export function validatePhoneNumberSlot(
  input: PhoneNumberSlotInput,
): NumberValidationError | null {
  if (
    typeof input.phone_number_id !== 'string' ||
    !input.phone_number_id.trim()
  ) {
    return 'phone_number_id_required';
  }
  if (typeof input.label === 'string' && input.label.trim() === '') {
    return 'label_required';
  }
  if (input.display_number != null && input.display_number !== '') {
    const digits = input.display_number.replace(/[\s\-()]/g, '');
    if (!/^\+?\d{7,15}$/.test(digits)) return 'display_number_invalid';
  }
  return null;
}

/** True when the account has a usable second number to switch to. */
export function hasSecondNumber(
  numbers: readonly PhoneNumberSlot[],
): boolean {
  return numbers.filter((n) => n.status === 'active').length >= 2;
}

/**
 * Pure: the number the inbox should treat as active — the primary
 * active slot, else the first active slot, else null (no number
 * configured at all).
 */
export function getActiveNumber(
  numbers: readonly PhoneNumberSlot[],
): PhoneNumberSlot | null {
  return (
    numbers.find((n) => n.is_primary && n.status === 'active') ??
    numbers.find((n) => n.status === 'active') ??
    null
  );
}

export type SwitchValidationError =
  | 'number_not_found'
  | 'number_not_active'
  | 'already_active';

/**
 * Pure: can the inbox switch to this slot? The target must exist,
 * be `active`, and not already be the active one. Switching only
 * changes which CONFIGURED slot the UI shows as active — it never
 * touches Meta credentials or the sending number.
 */
export function validateNumberSwitch(
  numbers: readonly PhoneNumberSlot[],
  targetPhoneNumberId: string,
): SwitchValidationError | null {
  const target = numbers.find(
    (n) => n.phone_number_id === targetPhoneNumberId,
  );
  if (!target) return 'number_not_found';
  if (target.status !== 'active') return 'number_not_active';
  if (getActiveNumber(numbers)?.phone_number_id === targetPhoneNumberId) {
    return 'already_active';
  }
  return null;
}

/**
 * Pure: apply a switch — the target becomes the sole primary, all
 * others lose primary. Returns a new array; the caller persists it.
 */
export function applyNumberSwitch(
  numbers: readonly PhoneNumberSlot[],
  targetPhoneNumberId: string,
): PhoneNumberSlot[] {
  return numbers.map((n) => ({
    ...n,
    is_primary: n.phone_number_id === targetPhoneNumberId,
  }));
}

/**
 * Pure: registering a slot marked primary demotes any existing
 * primary in the same account (at most one primary per account).
 * Returns the full list the caller should persist.
 */
export function resolvePrimaryOnRegister(
  existing: readonly PhoneNumberSlot[],
  candidate: PhoneNumberSlot,
): PhoneNumberSlot[] {
  if (!candidate.is_primary) return [...existing, candidate];
  return [
    ...existing.map((n) => ({ ...n, is_primary: false })),
    candidate,
  ];
}
