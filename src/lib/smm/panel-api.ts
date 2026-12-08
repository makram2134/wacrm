/**
 * SMM panel API client (Feature 9) — Pakistan Panels v2.
 *
 * Format CONFIRMED against the panel's own API docs
 * (https://pakistanpanels.org/api/docs, read 2026-12-08):
 * form-encoded POST to https://pakistanpanels.org/api/v2 with
 * `key` + `action` params. Actions: `balance` ->
 * `{"status":"success","balance":"...","currency":"USD"}`;
 * `status` + `order=<id>` ->
 * `{"order":23501,"status":"Completed","charge":"...","start_count":"...",
 * "remains":"...","currency":"USD"}`; `add` + `service`/`link`/
 * `quantity` -> `{"status":"success","order":23501}`; plus
 * `services`, `refill`, `cancel`. Status strings in the docs are
 * the standard set (Pending / In Progress / Processing /
 * Completed / Partial / Canceled) — see status-mapping.ts.
 *
 * Config-gated: without a saved base URL + API key every call
 * resolves to `{ configured: false }` — status checking stays
 * "not configured" and the manual section + Add Order ID work
 * fully on their own.
 *
 * Security: the API key is sent only in the POST body to the
 * configured base URL, and is NEVER printed or logged (errors
 * carry the HTTP status / panel error string only, never the key
 * or the request body). The key is stored AES-256-GCM-encrypted
 * (see settings.ts) and the settings UI shows it masked.
 */

import { mapPanelStatus, type MappedPanelStatus } from './status-mapping'

/**
 * Browser-like User-Agent for panel requests. Cloudflare (error
 * 1010) blocks the panel API at the edge when the request carries
 * no browser-like User-Agent — Node's default fetch UA is
 * rejected. A current Chrome UA makes the request look like a
 * real browser. Sent on every panel API call (see both fetch
 * sites below).
 */
export const PANEL_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

export interface SmmPanelConfig {
  baseUrl: string
  apiKey: string
  /** Optional free-text panel type label (e.g. "Perfect Panel"). */
  panelType?: string | null
}

export function isPanelConfigured(
  config: SmmPanelConfig | null | undefined,
): config is SmmPanelConfig {
  return Boolean(
    config &&
      typeof config.baseUrl === 'string' &&
      config.baseUrl.trim() !== '' &&
      typeof config.apiKey === 'string' &&
      config.apiKey.trim() !== '',
  )
}

export class PanelApiError extends Error {
  constructor(
    message: string,
    public readonly httpStatus?: number,
  ) {
    super(message)
    this.name = 'PanelApiError'
  }
}

export interface PanelStatusCheckResult {
  configured: boolean
  /** Normalised panel status — 'unknown' when the panel answered
   *  with a status string outside the standard vocabulary. */
  status: MappedPanelStatus
  /** Raw status string exactly as the panel returned it. */
  rawStatus: string | null
}

export type PanelFetch = (
  input: string,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{
  ok: boolean
  status: number
  json(): Promise<unknown>
  text(): Promise<string>
}>

/**
 * Ask the panel for one order's status (standard API format:
 * `action=status&order=<id>`). Throws PanelApiError on HTTP
 * failure, a panel-reported error, or an unparseable response —
 * the message never contains the API key.
 */
export async function fetchPanelOrderStatus(
  config: SmmPanelConfig | null | undefined,
  panelOrderId: string,
  fetchFn: PanelFetch = fetch as unknown as PanelFetch,
): Promise<PanelStatusCheckResult> {
  if (!isPanelConfigured(config)) {
    return { configured: false, status: 'unknown', rawStatus: null }
  }
  const id = panelOrderId.trim()
  if (!id) {
    throw new PanelApiError('panel order id is empty')
  }
  const body = new URLSearchParams({
    key: config.apiKey,
    action: 'status',
    order: id,
  }).toString()

  let res: Awaited<ReturnType<PanelFetch>>
  try {
    res = await fetchFn(config.baseUrl.trim(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': PANEL_USER_AGENT,
      },
      body,
    })
  } catch (err) {
    throw new PanelApiError(
      `panel request failed: ${err instanceof Error ? err.message : 'network error'}`,
    )
  }
  if (!res.ok) {
    throw new PanelApiError(
      `panel returned HTTP ${res.status}`,
      res.status,
    )
  }
  let payload: unknown
  try {
    payload = await res.json()
  } catch {
    throw new PanelApiError('panel returned a non-JSON response')
  }
  if (
    payload &&
    typeof payload === 'object' &&
    'error' in payload &&
    typeof (payload as { error: unknown }).error === 'string'
  ) {
    throw new PanelApiError(
      `panel error: ${(payload as { error: string }).error}`,
    )
  }
  const rawStatus =
    payload && typeof payload === 'object' && 'status' in payload
      ? (payload as { status: unknown }).status
      : null
  if (typeof rawStatus !== 'string' || rawStatus.trim() === '') {
    throw new PanelApiError('panel response has no status field')
  }
  return {
    configured: true,
    status: mapPanelStatus(rawStatus),
    rawStatus,
  }
}

/** Minimal client the status runner uses (injectable for tests). */
export interface PanelClient {
  checkStatus(
    panelOrderId: string,
  ): Promise<PanelStatusCheckResult>
}

export function createPanelClient(
  config: SmmPanelConfig | null | undefined,
  fetchFn?: PanelFetch,
): PanelClient {
  return {
    checkStatus: (panelOrderId: string) =>
      fetchPanelOrderStatus(config, panelOrderId, fetchFn),
  }
}

export interface PanelBalanceResult {
  configured: boolean
  /** Balance string exactly as the panel returned it (e.g. "100.84"). */
  balance: string | null
  currency: string | null
}

/**
 * Read-only balance check (`action=balance`) — changes nothing on
 * the panel. Used by the settings "Test connection" action to
 * verify the saved key. Throws PanelApiError on HTTP failure, a
 * panel-reported error (e.g. "Invalid API key."), or an
 * unparseable response — the message never contains the API key.
 */
export async function fetchPanelBalance(
  config: SmmPanelConfig | null | undefined,
  fetchFn: PanelFetch = fetch as unknown as PanelFetch,
): Promise<PanelBalanceResult> {
  if (!isPanelConfigured(config)) {
    return { configured: false, balance: null, currency: null }
  }
  const body = new URLSearchParams({
    key: config.apiKey,
    action: 'balance',
  }).toString()

  let res: Awaited<ReturnType<PanelFetch>>
  try {
    res = await fetchFn(config.baseUrl.trim(), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': PANEL_USER_AGENT,
      },
      body,
    })
  } catch (err) {
    throw new PanelApiError(
      `panel request failed: ${err instanceof Error ? err.message : 'network error'}`,
    )
  }
  if (!res.ok) {
    throw new PanelApiError(`panel returned HTTP ${res.status}`, res.status)
  }
  let payload: unknown
  try {
    payload = await res.json()
  } catch {
    throw new PanelApiError('panel returned a non-JSON response')
  }
  if (
    payload &&
    typeof payload === 'object' &&
    'error' in payload &&
    typeof (payload as { error: unknown }).error === 'string'
  ) {
    throw new PanelApiError(
      `panel error: ${(payload as { error: string }).error}`,
    )
  }
  const balance =
    payload && typeof payload === 'object' && 'balance' in payload
      ? (payload as { balance: unknown }).balance
      : null
  if (typeof balance !== 'string' || balance.trim() === '') {
    throw new PanelApiError('panel response has no balance field')
  }
  const currency =
    payload && typeof payload === 'object' && 'currency' in payload
      ? (payload as { currency: unknown }).currency
      : null
  return {
    configured: true,
    balance,
    currency: typeof currency === 'string' ? currency : null,
  }
}
