/**
 * SMM panel status mapping (Feature 9).
 *
 * The standard SMM-panel API reports order status as a free-form
 * string ("Pending", "In progress", "Processing", "Completed",
 * "Partial", "Canceled"). This normalises it to the six statuses
 * the queue understands. Unknown strings map to 'unknown' — the
 * runner records the raw string and leaves the queue status alone,
 * never inventing a status.
 */

import type { SmmPanelStatus } from './types'

export type MappedPanelStatus = SmmPanelStatus | 'unknown'

/** The exact format/endpoints must be confirmed once the owner
 * provides his panel's API docs — until then this mapping covers
 * the standard SMM-panel status vocabulary. */
export function mapPanelStatus(raw: unknown): MappedPanelStatus {
  if (typeof raw !== 'string') return 'unknown'
  const normalized = raw.trim().toLowerCase().replace(/[\s_-]+/g, '_')
  switch (normalized) {
    case 'pending':
    case 'awaiting':
    case 'queued':
      return 'pending'
    case 'in_progress':
    case 'inprogress':
      return 'in_progress'
    case 'processing':
      return 'processing'
    case 'completed':
    case 'complete':
    case 'done':
    case 'success':
    case 'finished':
      return 'completed'
    case 'partial':
    case 'partially_completed':
    case 'partially_complete':
      return 'partial'
    case 'canceled':
    case 'cancelled':
    case 'cancel':
      return 'canceled'
    default:
      return 'unknown'
  }
}

export function isTerminalPanelStatus(status: SmmPanelStatus): boolean {
  return status === 'completed' || status === 'partial' || status === 'canceled'
}
