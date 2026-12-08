import { describe, expect, it, vi } from "vitest";

import {
  FETCH_RETRY_ATTEMPTS,
  FETCH_RETRY_DELAYS_MS,
  fetchRetryDelayMs,
  fetchWithRetry,
} from "./fetch-retry";

function response(status: number, retryAfter?: string): Response {
  const headers = new Headers();
  if (retryAfter !== undefined) headers.set("retry-after", retryAfter);
  return new Response("{}", { status, headers });
}

describe("fetchRetryDelayMs", () => {
  it("honours Retry-After on 429", () => {
    expect(fetchRetryDelayMs(429, "5", 1)).toBe(5_000);
  });

  it("caps an absurd Retry-After on 429", () => {
    expect(fetchRetryDelayMs(429, "3600", 1)).toBe(30_000);
  });

  it("falls back to the backoff slot on 429 without Retry-After", () => {
    expect(fetchRetryDelayMs(429, null, 1)).toBe(FETCH_RETRY_DELAYS_MS[0]);
    expect(fetchRetryDelayMs(429, null, 2)).toBe(FETCH_RETRY_DELAYS_MS[1]);
  });

  it("uses the backoff slot on 5xx", () => {
    expect(fetchRetryDelayMs(500, null, 1)).toBe(FETCH_RETRY_DELAYS_MS[0]);
    expect(fetchRetryDelayMs(503, null, 2)).toBe(FETCH_RETRY_DELAYS_MS[1]);
  });

  it("never retries 4xx", () => {
    for (const status of [400, 401, 403, 404, 422]) {
      expect(fetchRetryDelayMs(status, null, 1)).toBeNull();
    }
  });
});

describe("fetchWithRetry", () => {
  it("returns the first response on success with a single call", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(response(200));
    const res = await fetchWithRetry("/api/ai/config", undefined, { fetchImpl });
    expect(res.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("retries a 500, then returns the success", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi
        .fn()
        .mockResolvedValueOnce(response(500))
        .mockResolvedValueOnce(response(200));
      const pending = fetchWithRetry("/api/ai/config", undefined, { fetchImpl });
      await vi.advanceTimersByTimeAsync(FETCH_RETRY_DELAYS_MS[0]);
      const res = await pending;
      expect(res.ok).toBe(true);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns the final 500 after exhausting attempts", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn().mockResolvedValue(response(500));
      const pending = fetchWithRetry("/api/ai/config", undefined, { fetchImpl });
      await vi.advanceTimersByTimeAsync(FETCH_RETRY_DELAYS_MS[0]);
      await vi.advanceTimersByTimeAsync(FETCH_RETRY_DELAYS_MS[1]);
      const res = await pending;
      expect(res.status).toBe(500);
      expect(fetchImpl).toHaveBeenCalledTimes(FETCH_RETRY_ATTEMPTS);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry a 400", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(response(400));
    const res = await fetchWithRetry("/api/ai/config", undefined, { fetchImpl });
    expect(res.status).toBe(400);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("throws after exhausting attempts on network failure", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn().mockRejectedValue(new Error("boom"));
      const pending = fetchWithRetry("/api/ai/config", undefined, { fetchImpl });
      const assertion = expect(pending).rejects.toThrow("boom");
      await vi.advanceTimersByTimeAsync(FETCH_RETRY_DELAYS_MS[0]);
      await vi.advanceTimersByTimeAsync(FETCH_RETRY_DELAYS_MS[1]);
      await assertion;
      expect(fetchImpl).toHaveBeenCalledTimes(FETCH_RETRY_ATTEMPTS);
    } finally {
      vi.useRealTimers();
    }
  });

  it("honours Retry-After on 429 before retrying", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi
        .fn()
        .mockResolvedValueOnce(response(429, "5"))
        .mockResolvedValueOnce(response(200));
      const pending = fetchWithRetry("/api/ai/config", undefined, { fetchImpl });
      // The 1s backoff slot must NOT be enough: the 429 asked for 5s.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(4_000);
      const res = await pending;
      expect(res.ok).toBe(true);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
