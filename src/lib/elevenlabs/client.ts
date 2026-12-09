/**
 * ElevenLabsOfficial API client — the ONE central server-side client
 * for elevenlabsofficial.com (see the pinned OpenAPI fixture in
 * `__fixtures__/openapi.json`, fetched 2026-12-09).
 *
 * Rules this client enforces, so no caller has to remember them:
 * - Base URL is exactly `https://elevenlabsofficial.com` (no www,
 *   no trailing path — a redirect can drop Authorization or turn a
 *   POST into a GET).
 * - `Authorization: Bearer <key>` is set centrally, with
 *   `User-Agent: wacrm/1.0` and `Accept: application/json` on every
 *   request. The key is NEVER written to a log: logs carry only the
 *   status, the error code, the Content-Type, the cf-ray header and
 *   the first 200 chars of a non-JSON error body.
 * - A 403 (or any error) with a NON-JSON body — plain text like
 *   "error code: 1010" or HTML, usually `Server: cloudflare` — is an
 *   EDGE block, not a key/plan problem: code
 *   `elevenlabs_edge_unreachable`, retried at most twice, and it
 *   must never trigger a key rotation or a plan-logic change.
 * - A POST is NEVER blindly retried after an indeterminate timeout:
 *   the uncertain state is returned and the caller reconciles via
 *   `task_id`. Only a determinate rejection (429, edge block) is
 *   retried on a POST; 502/503 retries are GET-only.
 * - `/v1/me` is cached in memory for 60 s per client instance —
 *   never refetched per user/request.
 */
export const ELEVENLABS_DEFAULT_BASE_URL = 'https://elevenlabsofficial.com';

export interface ElevenLabsConfig {
  apiKey: string;
  baseUrl: string;
}

/** `getMe()` cache TTL — short and bounded, injectable clock in tests. */
export const ELEVENLABS_ME_CACHE_TTL_MS = 60_000;

/** Per-attempt connect/read timeout. */
export const ELEVENLABS_DEFAULT_TIMEOUT_MS = 30_000;

/** Max attempts per request (1 initial + up to 2 retries). */
export const ELEVENLABS_MAX_ATTEMPTS = 3;

/** Hard cap on total elapsed time spent retrying one request. */
export const ELEVENLABS_RETRY_BUDGET_MS = 60_000;

/** Retry-After values larger than this are clamped (serverless budget). */
export const ELEVENLABS_MAX_RETRY_AFTER_MS = 30_000;

export interface ElevenLabsApiError {
  status: number;
  code: string;
  message: string;
  retryable: boolean;
  cfRay?: string | null;
}

/** Thrown (never returned) by every client method on failure. */
export class ElevenLabsError extends Error implements ElevenLabsApiError {
  status: number;
  code: string;
  retryable: boolean;
  cfRay?: string | null;

  constructor(init: ElevenLabsApiError) {
    super(init.message);
    this.name = 'ElevenLabsError';
    this.status = init.status;
    this.code = init.code;
    this.retryable = init.retryable;
    this.cfRay = init.cfRay ?? null;
  }
}

export interface ElevenLabsEngineInfo {
  engine: string;
  name?: string;
  unlocked: boolean;
}

/** `/v1/me` response, mapped to camelCase (credits kept raw). */
export interface ElevenLabsMe {
  plan?: string;
  username?: string;
  /** Integer, or the case-insensitive string "unlimited". */
  credits?: unknown;
  charsPerGeneration?: number;
  concurrentJobs?: number;
  rateLimitPerMin?: number;
  pollLimitPerMin?: number;
  historyKept?: number;
  engines?: ElevenLabsEngineInfo[];
}

export interface ElevenLabsAdvancedOptions {
  stability?: number;
  similarity?: number;
  style?: number;
  /** Eleven Pro only. */
  model?: string;
}

export interface ElevenLabsSynthesizeInput {
  input: string;
  voiceId: string;
  engine: string;
  speed?: number;
  async?: boolean;
  advanced?: ElevenLabsAdvancedOptions;
}

export interface ElevenLabsSynthesizeResult {
  taskId?: string;
  directUrl?: string;
  queued?: boolean;
  creditsLeft?: unknown;
}

export interface ElevenLabsTtsResult {
  status: 'processing' | 'completed' | 'failed';
  audioUrl?: string;
  creditsLeft?: unknown;
  error?: string;
}

export interface ElevenLabsLibraryVoice {
  voiceId: string;
  name: string;
  tags?: string[];
  previewUrl?: string;
  engine?: string;
}

export interface ElevenLabsLibraryParams {
  q?: string;
  lang?: string;
  gender?: string;
  age?: string;
  category?: string;
  page?: number;
  /** Up to 100. */
  per?: number;
}

export interface ElevenLabsLibraryResult {
  page?: number;
  pages?: number;
  total?: number;
  voices: ElevenLabsLibraryVoice[];
}

export interface ElevenLabsMyVoice {
  voiceId: string;
  name: string;
  engine?: string;
  preview?: string;
  tags?: string[];
}

export interface ElevenLabsClientDeps {
  fetchImpl?: typeof fetch;
  /** Per-attempt timeout in ms. Default 30 000. */
  timeoutMs?: number;
  /** Clock, injectable for tests. Default `Date.now`. */
  now?: () => number;
  /** Sleep, injectable for tests. Default `setTimeout`. */
  sleep?: (ms: number) => Promise<void>;
  /** Jitter source, injectable for tests. Default `Math.random`. */
  random?: () => number;
  /** `getMe()` cache TTL in ms. Default 60 000. */
  meCacheTtlMs?: number;
}

export interface ElevenLabsClient {
  getMe(): Promise<ElevenLabsMe>;
  synthesize(
    input: ElevenLabsSynthesizeInput
  ): Promise<ElevenLabsSynthesizeResult>;
  pollTtsResult(taskId: string): Promise<ElevenLabsTtsResult>;
  listLibraryVoices(
    params?: ElevenLabsLibraryParams
  ): Promise<ElevenLabsLibraryResult>;
  listMyVoices(): Promise<{ voices: ElevenLabsMyVoice[] }>;
  /** Multipart upload for a clone sample (`/v1/upload`). */
  uploadSample(file: Blob, filename?: string): Promise<{ r2Url?: string }>;
}

/**
 * Credits from `/v1/me` (or a TTS response) — an integer, a numeric
 * string, or the case-insensitive string "unlimited". NEVER do
 * arithmetic unless `kind` is `'numeric'`.
 */
export function parseCreditsValue(
  value: unknown
):
  | { kind: 'numeric'; value: number }
  | { kind: 'unlimited' }
  | { kind: 'unknown' } {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return { kind: 'numeric', value: Math.floor(value) };
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^unlimited$/i.test(trimmed)) return { kind: 'unlimited' };
    if (/^\d+$/.test(trimmed)) {
      return { kind: 'numeric', value: Number.parseInt(trimmed, 10) };
    }
  }
  return { kind: 'unknown' };
}

/**
 * True only when the `/v1/me` engines list says this engine is
 * unlocked. Plan limits are never hardcoded — the server decides.
 */
export function isEngineUnlocked(
  engines: { engine: string; unlocked: boolean }[] | undefined,
  engine: string
): boolean {
  if (!Array.isArray(engines)) return false;
  return engines.some((e) => e.engine === engine && e.unlocked === true);
}

type HttpMethod = 'GET' | 'POST' | 'DELETE';

interface RequestOptions {
  method: HttpMethod;
  path: string;
  query?: Record<string, string | number | undefined>;
  jsonBody?: unknown;
  form?: FormData;
}

const EDGE_UNREACHABLE_MESSAGE =
  'ElevenLabs API is temporarily unreachable from this server — try again shortly.';

/**
 * Safe log line for a failed request: status, code, Content-Type,
 * cf-ray and a short body preview. The Authorization header and the
 * API key never appear here.
 */
function logFailure(opts: {
  status: number;
  code: string;
  contentType: string | null;
  cfRay: string | null;
  bodyPreview: string;
}): void {
  console.warn(
    `[elevenlabs] request failed status=${opts.status} code=${opts.code} ` +
      `contentType=${opts.contentType ?? '-'} cfRay=${opts.cfRay ?? '-'} ` +
      `body=${opts.bodyPreview}`
  );
}

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { name?: unknown; message?: unknown };
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  return (
    typeof err.message === 'string' && /timed? ?out|aborted/i.test(err.message)
  );
}

/** Seconds from a Retry-After header (numeric only), else null. */
function parseRetryAfterMs(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1000, ELEVENLABS_MAX_RETRY_AFTER_MS);
  }
  return null;
}

function mapMe(raw: unknown): ElevenLabsMe {
  const data = (raw ?? {}) as Record<string, unknown>;
  const enginesRaw = Array.isArray(data.engines) ? data.engines : [];
  const engines: ElevenLabsEngineInfo[] = enginesRaw
    .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
    .map((e) => ({
      engine: typeof e.engine === 'string' ? e.engine : '',
      name: typeof e.name === 'string' ? e.name : undefined,
      unlocked: e.unlocked === true,
    }))
    .filter((e) => e.engine !== '');
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined;
  return {
    plan: typeof data.plan === 'string' ? data.plan : undefined,
    username: typeof data.username === 'string' ? data.username : undefined,
    credits: data.credits,
    charsPerGeneration: num(data.chars_per_generation),
    concurrentJobs: num(data.concurrent_jobs),
    rateLimitPerMin: num(data.rate_limit_per_min),
    pollLimitPerMin: num(data.poll_limit_per_min),
    historyKept: num(data.history_kept),
    engines,
  };
}

export function createElevenLabsClient(
  config: ElevenLabsConfig,
  deps: ElevenLabsClientDeps = {}
): ElevenLabsClient {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? ELEVENLABS_DEFAULT_TIMEOUT_MS;
  const now = deps.now ?? Date.now;
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const random = deps.random ?? Math.random;
  const meCacheTtlMs = deps.meCacheTtlMs ?? ELEVENLABS_ME_CACHE_TTL_MS;
  const baseUrl = (config.baseUrl || ELEVENLABS_DEFAULT_BASE_URL).replace(
    /\/+$/,
    ''
  );

  let meCache: { fetchedAt: number; data: ElevenLabsMe } | null = null;
  let meInflight: Promise<ElevenLabsMe> | null = null;

  /** Bounded exponential backoff with jitter (250 ms jitter band). */
  function backoffMs(attempt: number): number {
    const base = Math.min(500 * 2 ** (attempt - 1), 5000);
    return base + Math.floor(random() * 250);
  }

  /**
   * Whether this error may be retried for this method. GETs are
   * idempotent, so any retryable error retries. POSTs retry only on
   * a determinate rejection — a rate limit (nothing was generated)
   * or an edge block (the request never reached the API). A POST
   * 502/503 or a POST timeout is indeterminate: the generation may
   * have started, so the caller reconciles via `task_id` instead.
   */
  function mayRetry(err: ElevenLabsError, method: HttpMethod): boolean {
    if (!err.retryable) return false;
    if (method === 'GET') return true;
    return (
      err.code === 'elevenlabs_rate_limited' ||
      err.code === 'elevenlabs_edge_unreachable'
    );
  }

  async function toApiError(res: Response): Promise<ElevenLabsError> {
    const status = res.status;
    const contentType = res.headers.get('content-type');
    const cfRay = res.headers.get('cf-ray');
    const raw = (await res.text().catch(() => '')).slice(0, 4096);
    const trimmed = raw.trimStart();
    const isJson =
      (contentType?.includes('application/json') ?? false) ||
      trimmed.startsWith('{');

    if (!isJson) {
      // Non-JSON error body (plain text like "error code: 1010" or
      // HTML, usually Server: cloudflare) = an EDGE block, not a
      // key/plan problem. Log the cf-ray so support can trace it.
      logFailure({
        status,
        code: 'elevenlabs_edge_unreachable',
        contentType,
        cfRay,
        bodyPreview: raw.slice(0, 200),
      });
      return new ElevenLabsError({
        status,
        code: 'elevenlabs_edge_unreachable',
        message: EDGE_UNREACHABLE_MESSAGE,
        retryable: true,
        cfRay,
      });
    }

    let upstreamMessage = '';
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const candidate = parsed.error ?? parsed.message ?? parsed.detail;
      if (typeof candidate === 'string' && candidate.trim()) {
        upstreamMessage = candidate.trim().slice(0, 200);
      }
    } catch {
      upstreamMessage = '';
    }

    const mapped: Record<number, { code: string; message: string }> = {
      400: {
        code: 'elevenlabs_bad_request',
        message: upstreamMessage || 'ElevenLabs rejected the request.',
      },
      401: {
        code: 'elevenlabs_unauthorized',
        message:
          'The saved ElevenLabs API key is missing or invalid — check the key in settings.',
      },
      402: {
        code: 'elevenlabs_credits_exhausted',
        message:
          'Not enough ElevenLabs credits for this generation — top up or wait for the plan to reset.',
      },
      403: {
        code: 'elevenlabs_forbidden',
        message:
          upstreamMessage ||
          'This ElevenLabs plan or account does not allow this action.',
      },
      404: {
        code: 'elevenlabs_not_found',
        message:
          upstreamMessage ||
          'The requested ElevenLabs voice or job was not found — refresh the voice list and try again.',
      },
      409: {
        code: 'elevenlabs_conflict',
        message:
          upstreamMessage || 'ElevenLabs reported a conflict for this request.',
      },
      413: {
        code: 'elevenlabs_payload_too_large',
        message: 'The upload is too large for ElevenLabs (over 100 MB).',
      },
      429: {
        code: 'elevenlabs_rate_limited',
        message:
          upstreamMessage ||
          'ElevenLabs rate limit reached — try again shortly.',
      },
      502: {
        code: 'elevenlabs_unavailable',
        message: 'The ElevenLabs engine failed — nothing was charged.',
      },
      503: {
        code: 'elevenlabs_unavailable',
        message: 'The ElevenLabs engine is temporarily unavailable.',
      },
    };
    const entry = mapped[status] ?? {
      code: 'elevenlabs_provider_error',
      message: upstreamMessage || `ElevenLabs request failed (HTTP ${status}).`,
    };
    // 5xx on an unknown status is retryable for GETs only (mayRetry
    // decides per method); other statuses never retry.
    const retryable = status === 429 || status === 502 || status === 503;
    logFailure({
      status,
      code: entry.code,
      contentType,
      cfRay,
      bodyPreview: raw.slice(0, 200),
    });
    return new ElevenLabsError({
      status,
      code: entry.code,
      message: entry.message,
      retryable,
      cfRay,
    });
  }

  async function request<T>(opts: RequestOptions): Promise<T> {
    const startedAt = now();
    const queryString = opts.query
      ? new URLSearchParams(
          Object.entries(opts.query).flatMap(([k, v]) =>
            v === undefined ? [] : [[k, String(v)]]
          )
        ).toString()
      : '';
    const url = `${baseUrl}${opts.path}${queryString ? `?${queryString}` : ''}`;
    let lastError: ElevenLabsError | null = null;

    for (let attempt = 1; attempt <= ELEVENLABS_MAX_ATTEMPTS; attempt++) {
      let res: Response;
      try {
        const headers: Record<string, string> = {
          Authorization: `Bearer ${config.apiKey}`,
          'User-Agent': 'wacrm/1.0',
          Accept: 'application/json',
        };
        const init: RequestInit = {
          method: opts.method,
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        };
        if (opts.jsonBody !== undefined) {
          headers['Content-Type'] = 'application/json';
          init.body = JSON.stringify(opts.jsonBody);
        } else if (opts.form !== undefined) {
          // No Content-Type: fetch sets the multipart boundary.
          init.body = opts.form;
        }
        res = await fetchImpl(url, init);
      } catch (err) {
        // Transport failure. A timeout on a POST is indeterminate —
        // never retry it; a GET timeout is idempotent, so it may.
        const timeout = isTimeoutError(err);
        lastError = new ElevenLabsError({
          status: 0,
          code: timeout ? 'elevenlabs_timeout' : 'elevenlabs_network_error',
          message: timeout
            ? 'ElevenLabs request timed out.'
            : 'ElevenLabs could not be reached — check the connection and try again.',
          retryable: opts.method === 'GET',
        });
        if (!mayRetry(lastError, opts.method)) throw lastError;
        if (attempt >= ELEVENLABS_MAX_ATTEMPTS) throw lastError;
        const delay = backoffMs(attempt);
        if (now() - startedAt + delay > ELEVENLABS_RETRY_BUDGET_MS) {
          throw lastError;
        }
        await sleep(delay);
        continue;
      }

      if (res.ok) {
        if (res.status === 204) return undefined as T;
        const text = await res.text().catch(() => '');
        if (!text.trim()) return undefined as T;
        try {
          return JSON.parse(text) as T;
        } catch {
          throw new ElevenLabsError({
            status: res.status,
            code: 'elevenlabs_provider_error',
            message: 'ElevenLabs returned a response that could not be read.',
            retryable: false,
          });
        }
      }

      const apiError = await toApiError(res);
      lastError = apiError;
      if (!mayRetry(apiError, opts.method)) throw apiError;
      if (attempt >= ELEVENLABS_MAX_ATTEMPTS) throw apiError;
      const retryAfterMs =
        apiError.code === 'elevenlabs_rate_limited'
          ? parseRetryAfterMs(res.headers.get('retry-after'))
          : null;
      const delay = retryAfterMs ?? backoffMs(attempt);
      if (now() - startedAt + delay > ELEVENLABS_RETRY_BUDGET_MS) {
        throw apiError;
      }
      await sleep(delay);
    }
    // Unreachable: the loop always throws on its last attempt.
    throw (
      lastError ??
      new ElevenLabsError({
        status: 0,
        code: 'elevenlabs_provider_error',
        message: 'ElevenLabs request failed.',
        retryable: false,
      })
    );
  }

  async function getMe(): Promise<ElevenLabsMe> {
    const nowMs = now();
    if (meCache && nowMs - meCache.fetchedAt < meCacheTtlMs) {
      return meCache.data;
    }
    if (meInflight) return meInflight;
    meInflight = request<Record<string, unknown>>({
      method: 'GET',
      path: '/v1/me',
    })
      .then((raw) => {
        const me = mapMe(raw);
        meCache = { fetchedAt: now(), data: me };
        return me;
      })
      .finally(() => {
        meInflight = null;
      });
    return meInflight;
  }

  async function synthesize(
    input: ElevenLabsSynthesizeInput
  ): Promise<ElevenLabsSynthesizeResult> {
    const body: Record<string, unknown> = {
      input: input.input,
      voice_id: input.voiceId,
      engine: input.engine,
    };
    if (input.speed !== undefined) body.speed = input.speed;
    if (input.async !== undefined) body.async = input.async;
    if (input.advanced) {
      body.advanced = 1;
      if (input.advanced.stability !== undefined) {
        body.stability = input.advanced.stability;
      }
      if (input.advanced.similarity !== undefined) {
        body.similarity = input.advanced.similarity;
      }
      if (input.advanced.style !== undefined) {
        body.style = input.advanced.style;
      }
      if (input.advanced.model !== undefined) {
        body.model = input.advanced.model;
      }
    }
    const raw = await request<Record<string, unknown>>({
      method: 'POST',
      path: '/v1/tts',
      jsonBody: body,
    });
    return {
      taskId: typeof raw.task_id === 'string' ? raw.task_id : undefined,
      directUrl:
        typeof raw.direct_url === 'string' ? raw.direct_url : undefined,
      queued: raw.queued === true ? true : undefined,
      creditsLeft: raw.credits_left,
    };
  }

  async function pollTtsResult(taskId: string): Promise<ElevenLabsTtsResult> {
    const raw = await request<Record<string, unknown>>({
      method: 'GET',
      path: `/v1/tts/result/${encodeURIComponent(taskId)}`,
    });
    const statusRaw = typeof raw.status === 'string' ? raw.status : '';
    const status: ElevenLabsTtsResult['status'] =
      statusRaw === 'completed' || statusRaw === 'failed'
        ? statusRaw
        : 'processing';
    return {
      status,
      audioUrl: typeof raw.audio_url === 'string' ? raw.audio_url : undefined,
      creditsLeft: raw.credits_left,
      error: typeof raw.error === 'string' ? raw.error : undefined,
    };
  }

  async function listLibraryVoices(
    params: ElevenLabsLibraryParams = {}
  ): Promise<ElevenLabsLibraryResult> {
    const raw = await request<Record<string, unknown>>({
      method: 'GET',
      path: '/v1/library',
      query: {
        q: params.q,
        lang: params.lang,
        gender: params.gender,
        age: params.age,
        category: params.category,
        page: params.page,
        per: params.per,
      },
    });
    const voicesRaw = Array.isArray(raw.voices) ? raw.voices : [];
    const voices: ElevenLabsLibraryVoice[] = voicesRaw
      .filter((v): v is Record<string, unknown> => !!v && typeof v === 'object')
      .map((v) => ({
        voiceId: typeof v.voice_id === 'string' ? v.voice_id : '',
        name: typeof v.name === 'string' ? v.name : '',
        tags: Array.isArray(v.tags)
          ? v.tags.filter((t): t is string => typeof t === 'string')
          : undefined,
        previewUrl:
          typeof v.preview_url === 'string' ? v.preview_url : undefined,
        engine: typeof v.engine === 'string' ? v.engine : undefined,
      }))
      .filter((v) => v.voiceId !== '');
    const num = (v: unknown): number | undefined =>
      typeof v === 'number' && Number.isFinite(v) ? v : undefined;
    return {
      page: num(raw.page),
      pages: num(raw.pages),
      total: num(raw.total),
      voices,
    };
  }

  async function listMyVoices(): Promise<{ voices: ElevenLabsMyVoice[] }> {
    const raw = await request<Record<string, unknown>>({
      method: 'GET',
      path: '/v1/voices',
      query: { type: 'my_all' },
    });
    const voicesRaw = Array.isArray(raw.voices) ? raw.voices : [];
    const voices: ElevenLabsMyVoice[] = voicesRaw
      .filter((v): v is Record<string, unknown> => !!v && typeof v === 'object')
      .map((v) => ({
        voiceId: typeof v.voice_id === 'string' ? v.voice_id : '',
        name: typeof v.name === 'string' ? v.name : '',
        engine: typeof v.engine === 'string' ? v.engine : undefined,
        preview: typeof v.preview === 'string' ? v.preview : undefined,
        tags: Array.isArray(v.tags)
          ? v.tags.filter((t): t is string => typeof t === 'string')
          : undefined,
      }))
      .filter((v) => v.voiceId !== '');
    return { voices };
  }

  async function uploadSample(
    file: Blob,
    filename = 'sample.ogg'
  ): Promise<{ r2Url?: string }> {
    const form = new FormData();
    form.append('file', file, filename);
    const raw = await request<Record<string, unknown>>({
      method: 'POST',
      path: '/v1/upload',
      form,
    });
    return {
      r2Url: typeof raw.r2_url === 'string' ? raw.r2_url : undefined,
    };
  }

  return {
    getMe,
    synthesize,
    pollTtsResult,
    listLibraryVoices,
    listMyVoices,
    uploadSample,
  };
}
