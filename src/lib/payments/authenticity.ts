/**
 * Payment authenticity assessment (Phase 2, feature 4) — pure.
 *
 * Compares what vision read off the screenshot against the open
 * order and the contact, and reports per-check results. The verdict
 * is a consistency flag for the agent, NEVER a genuineness verdict:
 * true forensic verification of a screenshot is NOT possible — the
 * checks can only catch amount/sender mismatches and hash reuse.
 * A payment is never auto-confirmed on the back of this assessment.
 */

export interface AuthenticityCheck {
  name: 'amount_matches' | 'sender_matches' | 'not_duplicate';
  passed: boolean;
  detail: string;
}

export type AuthenticityVerdict = 'consistent' | 'inconsistent' | 'unknown';

export interface AuthenticityAssessment {
  verdict: AuthenticityVerdict;
  checks: AuthenticityCheck[];
}

/** Amounts within Rs 1 count as matching (rounding on the receipt). */
const AMOUNT_TOLERANCE_RS = 1;

/**
 * Last 9 digits of a phone number, or null when the number has
 * fewer than 9 digits. Pakistani numbers compare correctly this
 * way: 0321… (10 digits, leading 0) and +92 321… (12 digits) share
 * the same last 9 digits.
 */
export function lastNineDigits(
  phone: string | null | undefined
): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 9) return null;
  return digits.slice(-9);
}

export function assessAuthenticity(args: {
  /** Amount vision read off the screenshot, or null when unreadable. */
  amountRs: number | null;
  /** Amount due on the open order (total_rs - discount_rs), or null when there is no open order. */
  orderAmountDueRs: number | null;
  /** Sender number vision read off the screenshot, or null. */
  senderNumber: string | null;
  /** The contact's phone number, or null when unknown (BSUID-only contact). */
  contactPhone: string | null;
  /** Whether the same image hash was already used for another order. */
  isDuplicate: boolean;
}): AuthenticityAssessment {
  const checks: AuthenticityCheck[] = [];
  let amountRan = false;
  let senderRan = false;

  if (args.amountRs != null && args.orderAmountDueRs != null) {
    amountRan = true;
    const diff = Math.abs(args.amountRs - args.orderAmountDueRs);
    checks.push({
      name: 'amount_matches',
      passed: diff <= AMOUNT_TOLERANCE_RS,
      detail:
        diff <= AMOUNT_TOLERANCE_RS
          ? `Screenshot amount Rs ${args.amountRs} matches the order amount due Rs ${args.orderAmountDueRs}.`
          : `Screenshot amount Rs ${args.amountRs} does not match the order amount due Rs ${args.orderAmountDueRs}.`,
    });
  }

  const senderLastNine = lastNineDigits(args.senderNumber);
  const contactLastNine = lastNineDigits(args.contactPhone);
  if (senderLastNine != null && contactLastNine != null) {
    senderRan = true;
    checks.push({
      name: 'sender_matches',
      passed: senderLastNine === contactLastNine,
      detail:
        senderLastNine === contactLastNine
          ? 'Sender number on the screenshot matches the contact.'
          : 'Sender number on the screenshot does not match the contact.',
    });
  }

  checks.push({
    name: 'not_duplicate',
    passed: !args.isDuplicate,
    detail: args.isDuplicate
      ? 'This screenshot was already used as payment proof for another order.'
      : 'This screenshot was not used as payment proof for another order.',
  });

  // Verdict is driven by the amount/sender comparisons only: a
  // duplicate on its own is covered by the duplicate_screenshot
  // alert, not by re-grading the amount/sender consistency.
  const failedComparison = checks.some(
    (c) =>
      (c.name === 'amount_matches' || c.name === 'sender_matches') && !c.passed
  );
  let verdict: AuthenticityVerdict;
  if (failedComparison) {
    verdict = 'inconsistent';
  } else if (!amountRan && !senderRan) {
    // Vision extracted neither an amount nor a sender number, so
    // there is nothing to compare against the order.
    verdict = 'unknown';
  } else {
    verdict = 'consistent';
  }

  return { verdict, checks };
}
