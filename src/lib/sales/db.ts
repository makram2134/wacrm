/**
 * Shared Supabase error helpers for the sales API routes.
 *
 * The sales tables land with migration 074, which may not be
 * applied yet when the code ships. GET routes must treat a
 * missing table as "empty / defaults", never a 500 — the helpers
 * here recognise the missing-table errors PostgREST/Supabase
 * return (unknown table 42P01, schema-cache miss PGRST205).
 */

/** True when a Supabase/PostgREST error means "table does not exist". */
export function isMissingTableError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { code?: unknown; message?: unknown }
  if (err.code === '42P01' || err.code === 'PGRST205') return true
  if (typeof err.message === 'string') {
    return (
      err.message.includes('does not exist') ||
      err.message.includes('Could not find the table')
    )
  }
  return false
}

/** True when an error means "column does not exist" (pre-074 orders/follow_ups). */
export function isMissingColumnError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { code?: unknown; message?: unknown }
  if (err.code === '42703') return true
  return (
    typeof err.message === 'string' &&
    err.message.includes('does not exist') &&
    err.message.includes('column')
  )
}
