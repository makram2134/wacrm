import type { SupabaseClient } from '@supabase/supabase-js'
import { decrypt } from '@/lib/whatsapp/encryption'
import { generateReply, type GenerateArgs } from './generate'
import { AiError, type AiConfig, type AiProvider } from './types'
import { isMissingTableError } from '@/lib/sales/db'

/**
 * Multiple API key pool (Feature 2, batch 8).
 *
 * The account's primary key lives in `ai_configs` (unchanged). Up to
 * 6 additional keys live in `ai_api_keys` (fragment `frag-b.sql`),
 * each with its own provider / model / base URL, stored encrypted
 * with the same AES-256-GCM `ENCRYPTION_KEY` pattern as `loadAiConfig`
 * (`src/lib/ai/config.ts`). Key VALUES are never returned to the
 * client, never logged, and never stored in plain text — the settings
 * UI only ever sees labels, providers, and health.
 *
 * Honest limit, shown in the UI too: multiple keys do NOT make token
 * limits unlimited. Usage is distributed across the keys and a key
 * that hits its limit is skipped until its cooldown expires — the
 * provider still bills / rate-limits each key on its own quota.
 *
 * ONE shared helper: every AI call site that wants fallback goes
 * through `generateReplyWithPool` (chat generation) or
 * `synthesizeVoiceWithFallback` in `src/lib/experience/tts.ts` (TTS,
 * which reuses the same candidate ordering below). No call site
 * forks its own provider retry logic.
 */

// ============================================================
// Types
// ============================================================

/** One decrypted pool key, ready to call. */
export interface PoolKey {
  id: string
  label: string
  provider: AiProvider
  model: string | null
  baseUrl: string | null
  /** Plaintext key — in memory only, never logged or returned. */
  apiKey: string
  lastUsedAt: string | null
  lastError: string | null
  cooldownUntil: string | null
  isActive: boolean
}

/** A candidate for one provider call: the key + the config override. */
export interface KeyCandidate {
  /** `null` = the account's primary `ai_configs` key. */
  poolKeyId: string | null
  label: string
  provider: AiProvider
  model: string
  baseUrl: string | null
  apiKey: string
}

export const MAX_POOL_KEYS = 6

/** How long a key that just failed with a retryable error is skipped. */
export const KEY_COOLDOWN_MS = 5 * 60 * 1000

const POOL_KEY_COLUMNS =
  'id, label, provider, model, base_url, api_key, last_used_at, last_error, cooldown_until, is_active'

interface PoolKeyRow {
  id: string
  label: string
  provider: AiProvider
  model: string | null
  base_url: string | null
  api_key: string
  last_used_at: string | null
  last_error: string | null
  cooldown_until: string | null
  is_active: boolean
}

// ============================================================
// Loading
// ============================================================

/**
 * Load + decrypt the account's pool keys. Fail-open: a missing table
 * (fragment not applied yet) or an undecryptable row reads as "no
 * pool keys" — the caller falls back to the primary key, i.e.
 * today's behaviour, never a crash. A corrupt row is logged (no key
 * material) and skipped, not fatal.
 */
export async function loadKeyPool(
  db: SupabaseClient,
  accountId: string,
): Promise<PoolKey[]> {
  let rows: PoolKeyRow[]
  try {
    const { data, error } = await db
      .from('ai_api_keys')
      .select(POOL_KEY_COLUMNS)
      .eq('account_id', accountId)
      .eq('is_active', true)
      .order('created_at', { ascending: true })
    if (error) {
      if (isMissingTableError(error)) return []
      throw error
    }
    rows = (data ?? []) as PoolKeyRow[]
  } catch (err) {
    console.warn('[ai key pool] load failed, using primary key only:', err)
    return []
  }

  const keys: PoolKey[] = []
  for (const row of rows) {
    if (!row.api_key) continue
    try {
      keys.push({
        id: row.id,
        label: row.label,
        provider: row.provider,
        model: row.model,
        baseUrl: row.base_url,
        apiKey: decrypt(row.api_key),
        lastUsedAt: row.last_used_at,
        lastError: row.last_error,
        cooldownUntil: row.cooldown_until,
        isActive: row.is_active,
      })
    } catch {
      console.error(
        `[ai key pool] key "${row.label}" (${row.id}) could not be decrypted — check ENCRYPTION_KEY; it is skipped until re-entered.`,
      )
    }
  }
  return keys
}

// ============================================================
// Selection — least-recently-used first, cooling-down keys skipped
// ============================================================

/** True when the key's cooldown has not expired yet. */
export function isKeyCoolingDown(key: PoolKey, now = Date.now()): boolean {
  if (!key.cooldownUntil) return false
  return new Date(key.cooldownUntil).getTime() > now
}

/**
 * Order pool keys for the next attempt: healthy keys first,
 * least-recently-used first (round-robin by `last_used_at`; a key
 * never used yet sorts first). Cooling-down keys go last — they are
 * still tried if every healthy key fails, so a request is never
 * refused while any key might work.
 */
export function orderPoolKeys(keys: PoolKey[], now = Date.now()): PoolKey[] {
  const healthy: PoolKey[] = []
  const cooling: PoolKey[] = []
  for (const key of keys) {
    ;(isKeyCoolingDown(key, now) ? cooling : healthy).push(key)
  }
  const byLastUsed = (a: PoolKey, b: PoolKey) => {
    const ta = a.lastUsedAt ? new Date(a.lastUsedAt).getTime() : 0
    const tb = b.lastUsedAt ? new Date(b.lastUsedAt).getTime() : 0
    return ta - tb
  }
  healthy.sort(byLastUsed)
  cooling.sort(byLastUsed)
  return [...healthy, ...cooling]
}

/**
 * The ordered candidate list for one provider call: pool keys in
 * rotation order, then the account's primary key as the final
 * fallback. When the pool is empty this is just `[primary]`.
 */
export function resolveKeyCandidates(
  config: AiConfig,
  poolKeys: PoolKey[],
  now = Date.now(),
): KeyCandidate[] {
  const candidates: KeyCandidate[] = orderPoolKeys(poolKeys, now).map(
    (key) => ({
      poolKeyId: key.id,
      label: key.label,
      provider: key.provider,
      model: key.model?.trim() || config.model,
      baseUrl: key.baseUrl,
      apiKey: key.apiKey,
    }),
  )
  candidates.push({
    poolKeyId: null,
    label: 'primary',
    provider: config.provider,
    model: config.model,
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
  })
  return candidates
}

/** Pool keys usable for Gemini TTS: a native-Gemini (generativelanguage) endpoint. */
export function geminiPoolKeys(poolKeys: PoolKey[]): PoolKey[] {
  return poolKeys.filter(
    (key) =>
      key.provider === 'openai_compatible' &&
      (key.baseUrl ?? '').includes('generativelanguage.googleapis.com'),
  )
}

// ============================================================
// Retryability — which failures may try the next key
// ============================================================

/**
 * A failure is retryable with the next key when the key itself (or
 * its provider endpoint) is the problem, not the request: rate
 * limit (429), auth (401/403 — revoked/expired key), a 5xx from the
 * provider, a timeout, or a network error. 4xx validation errors
 * (bad model, bad payload) would fail identically on every key, so
 * they are NOT retried — retrying them would burn quota on every
 * key in the pool for nothing.
 */
export function isRetryableAiError(err: unknown): boolean {
  if (!(err instanceof AiError)) return false
  switch (err.code) {
    case 'rate_limited':
    case 'invalid_key':
    case 'timeout':
    case 'network_error':
      return true
    case 'provider_error':
      return err.status >= 500
    default:
      return false
  }
}

// ============================================================
// Health bookkeeping (best-effort — never costs the reply)
// ============================================================

/** Record a successful use (drives the LRU rotation). */
export async function markKeyUsed(
  db: SupabaseClient,
  poolKeyId: string,
): Promise<void> {
  try {
    await db
      .from('ai_api_keys')
      .update({ last_used_at: new Date().toISOString(), last_error: null })
      .eq('id', poolKeyId)
  } catch (err) {
    console.warn('[ai key pool] markKeyUsed failed (ignored):', err)
  }
}

/**
 * Record a retryable failure: store the (key-free) error message and
 * put the key on cooldown so the next request skips it for
 * `KEY_COOLDOWN_MS`. The error message stored here is the provider's
 * message with no key material — `AiError` messages never contain
 * the key.
 */
export async function markKeyFailed(
  db: SupabaseClient,
  poolKeyId: string,
  err: unknown,
): Promise<void> {
  const message =
    err instanceof Error ? err.message.slice(0, 300) : 'provider error'
  try {
    await db
      .from('ai_api_keys')
      .update({
        last_error: message,
        cooldown_until: new Date(Date.now() + KEY_COOLDOWN_MS).toISOString(),
      })
      .eq('id', poolKeyId)
  } catch (updateErr) {
    console.warn('[ai key pool] markKeyFailed failed (ignored):', updateErr)
  }
}

// ============================================================
// The shared entry point — chat generation with pool fallback
// ============================================================

export interface GenerateWithPoolArgs extends Omit<GenerateArgs, 'config'> {
  config: AiConfig
  /** Supabase client for pool loading + health bookkeeping; null skips both. */
  db?: SupabaseClient | null
  /** Account whose pool to load (only needed when `poolKeys` is omitted). */
  accountId?: string
  /** Pre-loaded pool keys; when omitted the pool is loaded here. */
  poolKeys?: PoolKey[]
  /** Test seam: override the single-key generator. Defaults to `generateReply`. */
  generate?: (args: GenerateArgs) => ReturnType<typeof generateReply>
  /** Called with the winning candidate after a success. */
  onSuccess?: (candidate: KeyCandidate) => void
}

/**
 * Generate a reply, rotating across the account's key pool.
 *
 * Tries each candidate in `resolveKeyCandidates` order and stops at
 * the first success. On a retryable error the failing key is marked
 * (cooldown + last error, best-effort) and the same request is
 * retried with the next key. Bounded: at most `pool + 1` attempts,
 * never infinite. A non-retryable error (bad model, bad payload,
 * empty response) throws immediately without touching other keys.
 *
 * When the pool is empty this is exactly one `generateReply` call
 * with the primary key — today's behaviour, unchanged.
 */
export async function generateReplyWithPool(
  args: GenerateWithPoolArgs,
): Promise<ReturnType<typeof generateReply>> {
  const { config, db = null, generate = generateReply } = args
  const poolKeys =
    args.poolKeys ??
    (db && args.accountId ? await loadKeyPool(db, args.accountId) : [])
  return generateWithCandidates({
    config,
    candidates: resolveKeyCandidates(config, poolKeys),
    systemPrompt: args.systemPrompt,
    messages: args.messages,
    db,
    generate,
    onSuccess: args.onSuccess,
  })
}

export interface GenerateWithCandidatesArgs {
  config: AiConfig
  candidates: KeyCandidate[]
  systemPrompt: string
  messages: GenerateArgs['messages']
  db?: SupabaseClient | null
  generate?: (args: GenerateArgs) => ReturnType<typeof generateReply>
  /** Called with the winning candidate after a success (lets the
   *  hierarchy report whether a fallback key answered). */
  onSuccess?: (candidate: KeyCandidate) => void
}

/**
 * Run one generation across an explicit, already-ordered candidate
 * list. Shared by `generateReplyWithPool` (flat pool order) and the
 * HEAD → MANAGER → AGENT hierarchy (`src/lib/ai/hierarchy.ts`,
 * which puts the agent's own key first and falls back to the other
 * pool keys only for that agent). Same bounded-retry + cooldown
 * bookkeeping in both paths, so fallback works everywhere through
 * this one helper.
 */
export async function generateWithCandidates(
  args: GenerateWithCandidatesArgs,
): Promise<ReturnType<typeof generateReply>> {
  const {
    config,
    candidates,
    db = null,
    generate = generateReply,
    onSuccess,
  } = args
  let lastError: unknown = null
  for (const candidate of candidates) {
    const attemptConfig: AiConfig = {
      ...config,
      provider: candidate.provider,
      model: candidate.model,
      baseUrl: candidate.baseUrl,
      apiKey: candidate.apiKey,
    }
    try {
      const result = await generate({
        config: attemptConfig,
        systemPrompt: args.systemPrompt,
        messages: args.messages,
      })
      if (db && candidate.poolKeyId) void markKeyUsed(db, candidate.poolKeyId)
      onSuccess?.(candidate)
      return result
    } catch (err) {
      lastError = err
      if (!isRetryableAiError(err)) throw err
      if (db && candidate.poolKeyId) {
        // Best-effort health write, awaited so the cooldown is in
        // place before the next request in this same burst.
        await markKeyFailed(db, candidate.poolKeyId, err)
      }
      // Otherwise: try the next key.
    }
  }
  throw lastError
}

/**
 * Candidate order with one key preferred first: the preferred key
 * leads when healthy, the rest follow in rotation order, and the
 * primary key stays last. Used by the hierarchy so an agent tries
 * its OWN key first and only falls back to another key when its own
 * hits a limit — the other agents' keys are never touched by this
 * agent's failure. A cooling-down preferred key drops to the back
 * (it is still tried if everything else fails).
 */
export function resolveKeyCandidatesPreferred(
  config: AiConfig,
  poolKeys: PoolKey[],
  preferred: PoolKey | null,
  now = Date.now(),
): KeyCandidate[] {
  const toCandidate = (key: PoolKey): KeyCandidate => ({
    poolKeyId: key.id,
    label: key.label,
    provider: key.provider,
    model: key.model?.trim() || config.model,
    baseUrl: key.baseUrl,
    apiKey: key.apiKey,
  })
  const others = preferred
    ? poolKeys.filter((k) => k.id !== preferred.id)
    : poolKeys
  const ordered = orderPoolKeys(others, now).map(toCandidate)
  const candidates =
    preferred && !isKeyCoolingDown(preferred, now)
      ? [toCandidate(preferred), ...ordered]
      : [...ordered, ...(preferred ? [toCandidate(preferred)] : [])]
  candidates.push({
    poolKeyId: null,
    label: 'primary',
    provider: config.provider,
    model: config.model,
    baseUrl: config.baseUrl,
    apiKey: config.apiKey,
  })
  return candidates
}
