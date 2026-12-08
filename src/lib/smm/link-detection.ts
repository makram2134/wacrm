/**
 * Service-link detection (Feature 9).
 *
 * Pure functions: find URLs in an inbound customer message and
 * classify them by the service they point at, so the webhook can
 * queue a manual order when a paid customer sends their link.
 *
 * Recognised shapes: TikTok video (incl. vm.tiktok.com short
 * links), YouTube video / Shorts (incl. youtu.be), Instagram post
 * / reel, Facebook post / page, and anything else as generic_url.
 * Payment-provider links (JazzCash / Easypaisa) are NOT service
 * links — a customer pasting a payment link after paying must not
 * create a queue entry.
 *
 * This module never consumes or reclassifies a message: it only
 * reports what it found. The PAYMENT_CONFIRMATION_RE guard in
 * src/lib/marketing/inbound-menu.ts and the voice-ordering payment
 * guard are untouched and keep working.
 */

import type { ServiceLinkType } from './types'

export interface DetectedServiceLink {
  url: string
  serviceType: ServiceLinkType
}

/** Domains that are payment links, never service links. */
const PAYMENT_DOMAINS = ['jazzcash.com.pk', 'easypaisa.com.pk']

/**
 * Extract http(s) URLs from free text. Trailing punctuation the
 * customer typed after the link (`.`, `,`, `)`, `!`, `?`) is
 * stripped; the URL itself is returned as sent.
 */
export function extractUrls(text: string): string[] {
  if (!text) return []
  const matches = text.match(/https?:\/\/[^\s<>"']+/gi) ?? []
  return matches
    .map((url) => url.replace(/[.,!?;:)\]}]+$/g, ''))
    .filter(Boolean)
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return null
  }
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname
  } catch {
    return ''
  }
}

function isPaymentLink(url: string): boolean {
  const host = hostOf(url)
  if (!host) return false
  return PAYMENT_DOMAINS.some(
    (domain) => host === domain || host.endsWith(`.${domain}`),
  )
}

/**
 * Classify one URL. Returns null for unparseable URLs and payment
 * links (those are never service links).
 */
export function classifyServiceLink(url: string): ServiceLinkType | null {
  const host = hostOf(url)
  if (!host) return null
  if (isPaymentLink(url)) return null
  const path = pathOf(url)

  // TikTok video: tiktok.com/@user/video/<id>, vm.tiktok.com short
  // links, and tiktok.com/t/<code> short links.
  if (host === 'tiktok.com' || host.endsWith('.tiktok.com')) {
    if (/\/video\/\d+/.test(path)) return 'tiktok_video'
    return 'tiktok_video'
  }
  if (host === 'vm.tiktok.com' || host === 'vt.tiktok.com') {
    return 'tiktok_video'
  }

  // YouTube video / Shorts (youtu.be short links included).
  if (
    host === 'youtube.com' ||
    host.endsWith('.youtube.com') ||
    host === 'youtu.be'
  ) {
    return 'youtube_video'
  }

  // Instagram post vs reel.
  if (host === 'instagram.com' || host.endsWith('.instagram.com')) {
    if (/^\/(reel|reels)\//.test(path)) return 'instagram_reel'
    return 'instagram_post'
  }

  // Facebook post (posts/, watch, fb.watch) vs page (anything else).
  if (
    host === 'facebook.com' ||
    host.endsWith('.facebook.com') ||
    host === 'fb.watch' ||
    host === 'fb.com' ||
    host.endsWith('.fb.com')
  ) {
    if (/\/posts?\//.test(path) || /\/watch/.test(path) || host === 'fb.watch') {
      return 'facebook_post'
    }
    return 'facebook_page'
  }

  return 'generic_url'
}

/**
 * Find the first service link in a message, or null when there is
 * none. The first URL wins — a customer normally sends exactly one
 * link per message.
 */
export function detectServiceLink(text: string): DetectedServiceLink | null {
  for (const url of extractUrls(text)) {
    const serviceType = classifyServiceLink(url)
    if (serviceType) return { url, serviceType }
  }
  return null
}
