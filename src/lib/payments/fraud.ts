/**
 * Screenshot-reuse (fraud) helpers (Phase 2, feature 3) — pure.
 *
 * The only duplicate signal available is the image hash: the same
 * screenshot bytes sent as proof for more than one order. Hash
 * matching is heuristics, not forensic verification — it cannot tell
 * a re-sent genuine receipt from an edited one.
 */
import { createHash } from 'node:crypto';

/** SHA-256 hex digest of the image bytes. */
export function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * True when a prior proof with the same image hash belongs to a
 * DIFFERENT order than the current one — i.e. the screenshot was
 * already used as proof elsewhere. A prior proof on the same order
 * (a re-send) or with no order attached does not count.
 */
export function isDuplicateAcrossOrders(
  priorOrderIds: Array<string | null>,
  currentOrderId: string | null
): boolean {
  return priorOrderIds.some((id) => id != null && id !== currentOrderId);
}
