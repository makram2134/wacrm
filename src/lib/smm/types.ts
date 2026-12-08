/**
 * SMM Panel Manual-Order Workflow (Feature 9) — shared types.
 *
 * Flow: customer pays (order `payment_done`) -> customer sends the
 * service link -> a manual_orders queue entry appears -> the owner
 * copies the link, places the order on his SMM panel by hand, saves
 * the panel Order ID -> the status runner polls the panel API and
 * the AI notifies the customer (progress every 1–2h, completion
 * immediately).
 *
 * The panel API itself is config-gated: until the owner provides his
 * panel's API docs, status checking stays "not configured" and the
 * manual section + Add Order ID work fully on their own.
 */

/** Kind of service link the customer sent. */
export type ServiceLinkType =
  | 'tiktok_video'
  | 'youtube_video'
  | 'instagram_post'
  | 'instagram_reel'
  | 'facebook_post'
  | 'facebook_page'
  | 'generic_url'

export const SERVICE_LINK_TYPES: readonly ServiceLinkType[] = [
  'tiktok_video',
  'youtube_video',
  'instagram_post',
  'instagram_reel',
  'facebook_post',
  'facebook_page',
  'generic_url',
]

/**
 * Queue status of a manual order.
 *
 * - `awaiting_order_id` — link received, owner has not placed the
 *   panel order yet (nothing saved).
 * - `placed` — panel Order ID saved; waiting for the first panel
 *   status check (the "placed/awaiting-status" state).
 * - `pending` / `in_progress` / `processing` / `completed` /
 *   `partial` / `canceled` — panel-reported statuses (see
 *   SmmPanelStatus). `completed`, `partial` and `canceled` are
 *   terminal: notifications stop.
 */
export type ManualOrderStatus =
  | 'awaiting_order_id'
  | 'placed'
  | 'pending'
  | 'in_progress'
  | 'processing'
  | 'completed'
  | 'partial'
  | 'canceled'

export const MANUAL_ORDER_STATUSES: readonly ManualOrderStatus[] = [
  'awaiting_order_id',
  'placed',
  'pending',
  'in_progress',
  'processing',
  'completed',
  'partial',
  'canceled',
]

/** Panel-reported statuses (the standard SMM-panel API set). */
export type SmmPanelStatus =
  | 'pending'
  | 'in_progress'
  | 'processing'
  | 'completed'
  | 'partial'
  | 'canceled'

export const SMM_PANEL_STATUSES: readonly SmmPanelStatus[] = [
  'pending',
  'in_progress',
  'processing',
  'completed',
  'partial',
  'canceled',
]

/** Terminal panel statuses — notifications stop once reached. */
export const TERMINAL_SMM_PANEL_STATUSES: readonly SmmPanelStatus[] = [
  'completed',
  'partial',
  'canceled',
]

export function isSmmPanelStatus(value: unknown): value is SmmPanelStatus {
  return (
    typeof value === 'string' &&
    (SMM_PANEL_STATUSES as readonly string[]).includes(value)
  )
}

export function isTerminalManualOrderStatus(
  status: ManualOrderStatus,
): boolean {
  return (TERMINAL_SMM_PANEL_STATUSES as readonly string[]).includes(status)
}

export function isManualOrderStatus(value: unknown): value is ManualOrderStatus {
  return (
    typeof value === 'string' &&
    (MANUAL_ORDER_STATUSES as readonly string[]).includes(value)
  )
}

/** One row of the `manual_orders` queue. */
export interface ManualOrder {
  id: string
  account_id: string
  /** The wacrm order this queue entry belongs to (one entry per order). */
  order_id: string
  contact_id: string
  conversation_id: string | null
  service_name: string | null
  service_link: string
  service_type: ServiceLinkType
  status: ManualOrderStatus
  /** Panel Order ID the owner pasted after placing the order. */
  panel_order_id: string | null
  /** Last raw status string returned by the panel API. */
  last_panel_status: string | null
  last_checked_at: string | null
  last_progress_notified_at: string | null
  completion_notified_at: string | null
  created_at: string
  updated_at: string
  /** Embedded by list queries. */
  contact?: {
    id: string
    name?: string | null
    phone: string
  } | null
}

/** One row of `smm_settings` (API key stored encrypted at rest). */
export interface SmmSettings {
  account_id: string
  api_base_url: string | null
  /** AES-256-GCM ciphertext — see src/lib/whatsapp/encryption. */
  api_key_encrypted: string | null
  /** Optional panel type label (e.g. "Perfect Panel"), free text. */
  panel_type: string | null
  updated_at: string
}

/** What the settings API returns — the key is NEVER sent back. */
export interface SmmSettingsPublic {
  configured: boolean
  api_base_url: string | null
  panel_type: string | null
  has_api_key: boolean
  updated_at: string | null
}

/** One row of the append-only `smm_status_checks` log. */
export interface SmmStatusCheck {
  id: string
  account_id: string
  manual_order_id: string
  panel_order_id: string
  raw_status: string | null
  mapped_status: SmmPanelStatus | null
  /** True when a customer notification was sent on this check. */
  notified: boolean
  checked_at: string
}
