import { describe, it, expect, vi } from 'vitest'
import {
  fetchPanelBalance,
  fetchPanelOrderStatus,
  isPanelConfigured,
  PANEL_USER_AGENT,
  PanelApiError,
} from './panel-api'

const CONFIG = {
  baseUrl: 'https://panel.example.com/api/v2',
  apiKey: 'test-key-123',
}

function fakeFetch(payload: unknown, ok = true, status = 200) {
  return vi.fn(async () => ({
    ok,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  }))
}

describe('isPanelConfigured', () => {
  it('requires both a base URL and an API key', () => {
    expect(isPanelConfigured(CONFIG)).toBe(true)
    expect(isPanelConfigured(null)).toBe(false)
    expect(isPanelConfigured(undefined)).toBe(false)
    expect(isPanelConfigured({ baseUrl: '', apiKey: 'x' })).toBe(false)
    expect(isPanelConfigured({ baseUrl: 'https://x', apiKey: '  ' })).toBe(
      false,
    )
  })
})

describe('fetchPanelOrderStatus', () => {
  it('returns not-configured without a config (no request is made)', async () => {
    const fetchFn = fakeFetch({ status: 'Completed' })
    const result = await fetchPanelOrderStatus(null, '123', fetchFn)
    expect(result).toEqual({
      configured: false,
      status: 'unknown',
      rawStatus: null,
    })
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('posts the standard SMM format and maps the status', async () => {
    const fetchFn = fakeFetch({ status: 'In progress', remains: '500' })
    const result = await fetchPanelOrderStatus(CONFIG, '98765', fetchFn)
    expect(result).toEqual({
      configured: true,
      status: 'in_progress',
      rawStatus: 'In progress',
    })
    expect(fetchFn).toHaveBeenCalledTimes(1)
    const [url, init] = fetchFn.mock.calls[0] as unknown as [
      string,
      { method: string; body: string; headers: Record<string, string> },
    ]
    expect(url).toBe('https://panel.example.com/api/v2')
    expect(init.method).toBe('POST')
    // Cloudflare (error 1010) blocks the panel when the request
    // carries no browser-like User-Agent — the client must send one.
    expect(init.headers['User-Agent']).toBe(PANEL_USER_AGENT)
    const body = new URLSearchParams(init.body)
    expect(body.get('action')).toBe('status')
    expect(body.get('order')).toBe('98765')
    expect(body.get('key')).toBe('test-key-123')
  })

  it('maps Completed / Partial / Canceled', async () => {
    for (const [raw, mapped] of [
      ['Completed', 'completed'],
      ['Partial', 'partial'],
      ['Canceled', 'canceled'],
    ] as const) {
      const result = await fetchPanelOrderStatus(
        CONFIG,
        '1',
        fakeFetch({ status: raw }),
      )
      expect(result.status).toBe(mapped)
      expect(result.rawStatus).toBe(raw)
    }
  })

  it('keeps an unknown panel status as unknown with the raw string', async () => {
    const result = await fetchPanelOrderStatus(
      CONFIG,
      '1',
      fakeFetch({ status: 'Refunded' }),
    )
    expect(result.status).toBe('unknown')
    expect(result.rawStatus).toBe('Refunded')
  })

  it('throws PanelApiError on a panel-reported error', async () => {
    await expect(
      fetchPanelOrderStatus(CONFIG, '1', fakeFetch({ error: 'Incorrect order ID' })),
    ).rejects.toBeInstanceOf(PanelApiError)
  })

  it('throws PanelApiError on HTTP failure without leaking the key', async () => {
    let caught: unknown
    try {
      await fetchPanelOrderStatus(
        CONFIG,
        '1',
        fakeFetch({ error: 'x' }, false, 500),
      )
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(PanelApiError)
    expect((caught as Error).message).toContain('500')
    expect((caught as Error).message).not.toContain('test-key-123')
  })

  it('throws PanelApiError when the response has no status field', async () => {
    await expect(
      fetchPanelOrderStatus(CONFIG, '1', fakeFetch({ charge: '1.00' })),
    ).rejects.toBeInstanceOf(PanelApiError)
  })

  it('throws on an empty panel order id', async () => {
    const fetchFn = fakeFetch({ status: 'Completed' })
    await expect(fetchPanelOrderStatus(CONFIG, '  ', fetchFn)).rejects.toBeInstanceOf(
      PanelApiError,
    )
    expect(fetchFn).not.toHaveBeenCalled()
  })
})

describe('fetchPanelBalance', () => {
  it('returns not-configured without a config (no request is made)', async () => {
    const fetchFn = fakeFetch({ status: 'success', balance: '1.00', currency: 'USD' })
    const result = await fetchPanelBalance(null, fetchFn)
    expect(result).toEqual({
      configured: false,
      balance: null,
      currency: null,
    })
    expect(fetchFn).not.toHaveBeenCalled()
  })

  it('posts action=balance and returns the documented shape', async () => {
    const fetchFn = fakeFetch({
      status: 'success',
      balance: '100.84292',
      currency: 'USD',
    })
    const result = await fetchPanelBalance(CONFIG, fetchFn)
    expect(result).toEqual({
      configured: true,
      balance: '100.84292',
      currency: 'USD',
    })
    const [url, init] = fetchFn.mock.calls[0] as unknown as [
      string,
      { method: string; body: string; headers: Record<string, string> },
    ]
    expect(url).toBe('https://panel.example.com/api/v2')
    expect(init.method).toBe('POST')
    // Cloudflare (error 1010) blocks the panel when the request
    // carries no browser-like User-Agent — the client must send one.
    expect(init.headers['User-Agent']).toBe(PANEL_USER_AGENT)
    const body = new URLSearchParams(init.body)
    expect(body.get('action')).toBe('balance')
    expect(body.get('key')).toBe('test-key-123')
  })

  it('throws PanelApiError on a panel-reported error (e.g. bad key)', async () => {
    await expect(
      fetchPanelBalance(CONFIG, fakeFetch({ error: 'Invalid API key.' })),
    ).rejects.toBeInstanceOf(PanelApiError)
  })

  it('throws PanelApiError when the response has no balance field', async () => {
    await expect(
      fetchPanelBalance(CONFIG, fakeFetch({ status: 'success' })),
    ).rejects.toBeInstanceOf(PanelApiError)
  })
})
