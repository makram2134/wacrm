/**
 * SMM panel settings (Feature 9) — per-account API config.
 *
 * The API key is stored AES-256-GCM-encrypted at rest, the same
 * pattern as the WhatsApp / AI keys (src/lib/whatsapp/encryption).
 * It is NEVER returned by any read path, printed, or logged —
 * GET /api/smm/settings only reports `has_api_key`.
 *
 * Fail-open reads: when the `smm_settings` table does not exist
 * yet (migration not applied), load returns null — the panel is
 * simply "not configured" instead of crashing the caller.
 */

import { decrypt, encrypt } from '@/lib/whatsapp/encryption'
import { isMissingTableError } from '@/lib/sales/db'
import type { SmmPanelConfig } from './panel-api'
import type { SmmSettings } from './types'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AdminClient = any

export async function loadSmmSettings(
  admin: AdminClient,
  accountId: string,
): Promise<SmmSettings | null> {
  try {
    const { data, error } = await admin
      .from('smm_settings')
      .select('account_id, api_base_url, api_key_encrypted, panel_type, updated_at')
      .eq('account_id', accountId)
      .maybeSingle()
    if (error) {
      if (isMissingTableError(error)) return null
      throw new Error(error.message)
    }
    return (data as SmmSettings | null) ?? null
  } catch (err) {
    // A missing table (pre-migration deploy) is "not configured",
    // never a crash — the manual section works without the panel.
    if (isMissingTableError(err)) return null
    throw err
  }
}

export interface SaveSmmSettingsInput {
  /** Full base URL of the panel API (e.g. https://panel.example.com/api/v2). */
  api_base_url?: string | null
  /**
   * Plaintext API key. Omit (or pass '') to keep the stored key;
   * pass a value to replace it. Never stored or logged in plaintext.
   */
  api_key?: string | null
  /** Optional free-text panel type label. */
  panel_type?: string | null
}

/**
 * Upsert the account's panel settings. Returns the stored row
 * WITHOUT the key. Throws when the table is missing (the caller
 * reports "not configured" / migration pending) or encryption fails.
 */
export async function saveSmmSettings(
  admin: AdminClient,
  accountId: string,
  input: SaveSmmSettingsInput,
): Promise<SmmSettings> {
  const patch: Record<string, unknown> = {
    account_id: accountId,
    updated_at: new Date().toISOString(),
  }
  if (input.api_base_url !== undefined) {
    const url = input.api_base_url?.trim() ?? ''
    patch.api_base_url = url === '' ? null : url
  }
  if (input.panel_type !== undefined) {
    const panelType = input.panel_type?.trim() ?? ''
    patch.panel_type = panelType === '' ? null : panelType
  }
  if (input.api_key !== undefined && input.api_key !== null && input.api_key !== '') {
    patch.api_key_encrypted = encrypt(input.api_key)
  }
  const { data, error } = await admin
    .from('smm_settings')
    .upsert(patch, { onConflict: 'account_id' })
    .select('account_id, api_base_url, api_key_encrypted, panel_type, updated_at')
    .single()
  if (error) throw new Error(error.message)
  return data as SmmSettings
}

/** Decrypt the stored key into a usable panel config, or null. */
export function toPanelConfig(
  settings: SmmSettings | null,
): SmmPanelConfig | null {
  if (
    !settings ||
    !settings.api_base_url?.trim() ||
    !settings.api_key_encrypted
  ) {
    return null
  }
  try {
    const apiKey = decrypt(settings.api_key_encrypted)
    if (!apiKey.trim()) return null
    return {
      baseUrl: settings.api_base_url.trim(),
      apiKey,
      panelType: settings.panel_type,
    }
  } catch (err) {
    // A corrupt / undecryptable key is "not configured", never a
    // crash — and the key material is never logged.
    console.error('[smm] stored panel API key could not be decrypted:', err)
    return null
  }
}
