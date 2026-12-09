/**
 * Store website chat button (Phase 3, feature 8) — the wacrm side
 * only.
 *
 * The store (https://ah-vision-store.vercel.app/) is a SEPARATE
 * site/repo; wacrm cannot change it. What wacrm CAN do is hand the
 * user (a) one wa.me link per live store service and (b) an HTML
 * snippet (floating WhatsApp button + tiny script) to paste into
 * the store site.
 *
 * The business number is NOT stored in wacrm — `whatsapp_config`
 * holds only Meta's `phone_number_id`, never a dialable number. So
 * `getBusinessPhone` resolves the dialable display number through
 * Meta's phone-number lookup (same call the WhatsApp health route
 * uses), using the account's stored access token. When WhatsApp is
 * not connected, or Meta cannot tell us the number, it returns
 * null and the route answers 503 — it never guesses a number.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { decrypt } from '@/lib/whatsapp/encryption'
import { verifyPhoneNumber } from '@/lib/whatsapp/meta-api'

export const STORE_URL = 'https://ah-vision-store.vercel.app/'

/** Digits only — wa.me needs a bare international number. */
export function digitsOnly(phone: string): string {
  return phone.replace(/\D/g, '')
}

/**
 * wa.me link for one service. The prefilled message is fixed:
 * "Hi AH Vision, I want to order <service>".
 */
export function buildChatLink(businessPhone: string, serviceName: string): string {
  const digits = digitsOnly(businessPhone)
  const message = `Hi AH Vision, I want to order ${serviceName}`
  return `https://wa.me/${digits}?text=${encodeURIComponent(message)}`
}

/**
 * HTML snippet the user pastes into the store site (before
 * `</body>`): a floating WhatsApp button that opens a chat with the
 * business, plus a tiny script that keeps it a plain new-tab link.
 * No external assets, no tracking.
 */
export function buildEmbedSnippet(businessPhone: string): string {
  const digits = digitsOnly(businessPhone)
  const href = `https://wa.me/${digits}?text=${encodeURIComponent('Hi AH Vision, I need help with an order')}`
  return (
    `<!-- AH Vision WhatsApp chat button — paste this before </body> on your store site. -->` +
    `\n<a id="ah-vision-chat-btn" href="${href}" target="_blank" rel="noopener" ` +
    `style="position:fixed;right:20px;bottom:20px;z-index:9999;display:flex;align-items:center;gap:8px;` +
    `background:#00A884;color:#fff;font-family:Arial,sans-serif;font-size:15px;font-weight:bold;` +
    `padding:12px 18px;border-radius:999px;text-decoration:none;box-shadow:0 4px 14px rgba(0,0,0,.25);">` +
    `Chat on WhatsApp</a>` +
    `\n<script>(function(){var b=document.getElementById('ah-vision-chat-btn');` +
    `if(b){b.addEventListener('click',function(){b.style.opacity='0.85';});}})();</script>`
  )
}

type PhoneInfoFn = typeof verifyPhoneNumber

/**
 * Resolve the account's WhatsApp business display name via Meta
 * (`verified_name` on the phone-number lookup — the name the
 * business shows as on WhatsApp). Returns null when WhatsApp is not
 * connected, the token cannot be decrypted, or Meta does not return
 * a name — never a guessed or hardcoded name. `verifyFn` is
 * injectable for tests. Used by the payment-screenshot name blur:
 * the recipient/business name stays visible on the downloaded
 * receipt while the sender/customer name is blurred.
 */
export async function getBusinessName(
  db: SupabaseClient,
  accountId: string,
  verifyFn: PhoneInfoFn = verifyPhoneNumber,
): Promise<string | null> {
  const { data: config, error } = await db
    .from('whatsapp_config')
    .select('phone_number_id, access_token, status')
    .eq('account_id', accountId)
    .maybeSingle()

  if (error || !config || config.status !== 'connected') return null
  const row = config as {
    phone_number_id?: string | null
    access_token?: string | null
    status?: string | null
  }
  if (!row.phone_number_id || !row.access_token) return null

  let accessToken: string
  try {
    accessToken = decrypt(row.access_token)
  } catch {
    return null
  }

  try {
    const info = await verifyFn({
      phoneNumberId: row.phone_number_id,
      accessToken,
    })
    const name = info?.verified_name?.trim()
    return name ? name : null
  } catch {
    return null
  }
}

/**
 * Resolve the account's dialable business number via Meta.
 * Returns null when WhatsApp is not connected, the token cannot be
 * decrypted, or Meta does not return a display number — never a
 * guessed number. `verifyFn` is injectable for tests.
 */
export async function getBusinessPhone(
  db: SupabaseClient,
  accountId: string,
  verifyFn: PhoneInfoFn = verifyPhoneNumber,
): Promise<string | null> {
  const { data: config, error } = await db
    .from('whatsapp_config')
    .select('phone_number_id, access_token, status')
    .eq('account_id', accountId)
    .maybeSingle()

  if (error || !config || config.status !== 'connected') return null
  const row = config as {
    phone_number_id?: string | null
    access_token?: string | null
    status?: string | null
  }
  if (!row.phone_number_id || !row.access_token) return null

  let accessToken: string
  try {
    accessToken = decrypt(row.access_token)
  } catch {
    return null
  }

  try {
    const info = await verifyFn({
      phoneNumberId: row.phone_number_id,
      accessToken,
    })
    const display = info?.display_phone_number?.trim()
    return display ? display : null
  } catch {
    return null
  }
}
