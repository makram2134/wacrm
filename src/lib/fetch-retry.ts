/**
 * Retry helper for idempotent reads (GETs) against our own API routes.
 *
 * Why this exists: on a fresh visit the first request to a route can
 * fail transiently — a cold Vercel serverless function (the AI config
 * route pulls in encryption, embeddings and provider modules, so its
 * first boot is slow), a deploy-window chunk/RSC mismatch, or a brief
 * network hiccup. Without a retry the user sees a red "failed" state
 * for a load that would have succeeded a second later (the /agents
 * Setup tab showed "Failed to load AI configuration" on first visit,
 * then loaded fine by itself ~30s later).
 *
 * The retry happens BEFORE any error is surfaced: callers keep showing
 * their loading state while retries run, and only see a failure after
 * the attempts are exhausted. Only idempotent reads may use this —
 * never a POST/PUT/DELETE, where a replay could double-apply a write.
 */

export const FETCH_RETRY_ATTEMPTS = 3;

/** Backoff between attempts (ms). Index 0 = after the 1st attempt. */
export const FETCH_RETRY_DELAYS_MS = [1_000, 2_000];

/** Longest single wait, whatever a Retry-After header asks for. */
const MAX_RETRY_MS = 30_000;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Wait before the next attempt for a failed response, or null when the
 * status must not be retried. 429 honours Retry-After (capped); 5xx
 * uses the backoff slot. Anything else (4xx, 3xx) is the caller's
 * problem, not a transient failure — return the response as-is.
 */
export function fetchRetryDelayMs(
  status: number,
  retryAfter: string | null,
  attempt: number,
): number | null {
  if (status === 429) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(seconds * 1_000, MAX_RETRY_MS);
    }
    return FETCH_RETRY_DELAYS_MS[attempt - 1] ?? FETCH_RETRY_DELAYS_MS.at(-1)!;
  }
  if (status >= 500 && status < 600) {
    return FETCH_RETRY_DELAYS_MS[attempt - 1] ?? FETCH_RETRY_DELAYS_MS.at(-1)!;
  }
  return null;
}

export interface FetchRetryOptions {
  /** Total attempts including the first. Defaults to 3. */
  attempts?: number;
  /** Backoff slots; the last slot repeats if attempts outrun the list. */
  delaysMs?: number[];
  /** Injectable fetch for tests. Defaults to the global fetch. */
  fetchImpl?: typeof fetch;
}

/**
 * Fetch an idempotent read, retrying transient failures (network
 * errors, 5xx, 429) with backoff. Returns the first response received
 * that is not retryable — including a final-attempt 5xx — so callers
 * keep their existing `res.ok` handling and only toast once, after
 * retries are exhausted. Throws only when no response was ever
 * received (network failure on every attempt).
 */
export async function fetchWithRetry(
  input: string,
  init?: RequestInit,
  options: FetchRetryOptions = {},
): Promise<Response> {
  const attempts = options.attempts ?? FETCH_RETRY_ATTEMPTS;
  const delaysMs = options.delaysMs ?? FETCH_RETRY_DELAYS_MS;
  const doFetch = options.fetchImpl ?? fetch;

  let lastError: unknown = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let res: Response;
    try {
      res = await doFetch(input, init);
    } catch (err) {
      lastError = err;
      if (attempt < attempts) {
        await sleep(delaysMs[attempt - 1] ?? delaysMs.at(-1)!);
        continue;
      }
      throw lastError;
    }
    if (res.ok) return res;
    const delay = fetchRetryDelayMs(
      res.status,
      res.headers.get('retry-after'),
      attempt,
    );
    if (delay === null || attempt >= attempts) return res;
    await sleep(delay);
  }
  // Unreachable: the loop always returns or throws.
  throw lastError ?? new Error('fetchWithRetry: no attempt made');
}
