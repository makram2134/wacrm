// ============================================================
// Customer portal tokens (Phase 4, feature 10).
//
// A portal link is PUBLIC — no login — so the token itself is
// the credential. It must be unguessable (32 random bytes),
// stored only as a SHA-256 hash (the plaintext is shown to the
// agent once, at creation, and never again), and it expires
// after 30 days. The public route looks the token up by hash
// and returns ONLY that contact's own orders.
//
// Token reuse note: because only the hash is stored, a
// previously minted link cannot be re-derived — POST
// /api/experience/portal-links always mints a fresh token.
// Earlier tokens for the same contact stay valid until they
// expire (same contact, same data, so no leak).
// ============================================================

import { randomBytes, createHash } from 'node:crypto'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'

/** Portal links live for 30 days from creation. */
export const PORTAL_TOKEN_TTL_DAYS = 30

/** 32 random bytes → 43 base64url characters. */
export const PORTAL_TOKEN_BYTES = 32

/** A freshly minted token is 43 base64url characters. */
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/

export interface GeneratedPortalToken {
  /** Plaintext — embed in the link, show once, never store. */
  token: string
  /** SHA-256 hex — the only thing stored in `portal_tokens`. */
  hash: string
}

/**
 * Generate a fresh portal token + its hash. Call once per link
 * creation; the plaintext goes into the shareable URL, the hash
 * is stored in `portal_tokens.token_hash`.
 */
export function generatePortalToken(): GeneratedPortalToken {
  const token = randomBytes(PORTAL_TOKEN_BYTES).toString('base64url')
  return { token, hash: hashPortalToken(token) }
}

/**
 * Deterministic SHA-256 of a plaintext token. Used at lookup
 * time to find the matching `portal_tokens` row by `token_hash`.
 * Pure function — same input always produces the same output.
 */
export function hashPortalToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/** True when `token` looks like a token we minted (43 base64url chars). */
export function isValidPortalTokenFormat(token: string): boolean {
  return TOKEN_FORMAT.test(token)
}

/**
 * Compute the `expires_at` timestamp for a new portal token:
 * `now` + 30 days. `now` is injectable so tests don't need
 * timer mocking.
 */
export function portalExpiresAt(now: Date = new Date()): Date {
  const ms = PORTAL_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000
  return new Date(now.getTime() + ms)
}

/** True when `expiresAt` is at or before `now` (expired). */
export function isPortalTokenExpired(
  expiresAt: string | Date,
  now: Date = new Date(),
): boolean {
  return new Date(expiresAt).getTime() <= now.getTime()
}

/**
 * Build the public portal URL the agent will share. The token is
 * carried in the path (not the query) so referrer-policy noise
 * and browser autocomplete don't trip up token preservation.
 *
 * `baseUrl` must NOT have a trailing slash. The function tolerates
 * one anyway (so callers can pass `NEXT_PUBLIC_APP_URL` verbatim
 * without sweating slash hygiene).
 */
export function portalUrl(token: string, baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, '')
  return `${trimmed}/portal/${token}`
}

// ------------------------------------------------------------
// Service-role client for the PUBLIC portal route.
//
// The portal route has no `auth.uid()` — the visitor is
// signed out — so the anon client + RLS cannot read
// `portal_tokens` / `orders` for them. The service role
// bypasses RLS; the token hash IS the authorization, and the
// route only ever returns the one contact the token names.
// Mirrors src/lib/ai/admin-client.ts.
// ------------------------------------------------------------
let _portalAdmin: SupabaseClient | null = null

export function portalSupabase(): SupabaseClient {
  if (!_portalAdmin) {
    _portalAdmin = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
    )
  }
  return _portalAdmin
}
