import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AiError, type AiConfig } from '../ai/types';
import {
  analyzePaymentScreenshot,
  canUseGeminiVision,
  parseVisionJson,
} from './vision';

function geminiConfig(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'openai_compatible',
    model: 'gemini-3.5-flash-lite',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    apiKey: 'key-1',
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: true,
    autoReplyMaxPerConversation: 0,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  };
}

describe('canUseGeminiVision', () => {
  it('is true for a Gemini openai_compatible account', () => {
    expect(canUseGeminiVision(geminiConfig())).toBe(true);
  });

  it('is false without a config', () => {
    expect(canUseGeminiVision(null)).toBe(false);
  });

  it('is false for a native OpenAI provider', () => {
    expect(
      canUseGeminiVision(geminiConfig({ provider: 'openai', baseUrl: null }))
    ).toBe(false);
  });

  it('is false for a non-Google compatible base', () => {
    expect(
      canUseGeminiVision(
        geminiConfig({ baseUrl: 'https://api.example.com/v1/openai/' })
      )
    ).toBe(false);
  });
});

describe('parseVisionJson', () => {
  it('parses a plain JSON object', () => {
    expect(
      parseVisionJson(
        '{"amount_rs": 150, "sender_number": "03211234567", "sender_name": "Ali", "is_payment_screenshot": true}'
      )
    ).toEqual({
      amount_rs: 150,
      sender_number: '03211234567',
      sender_name: 'Ali',
      is_payment_screenshot: true,
    });
  });

  it('strips ```json fences', () => {
    expect(
      parseVisionJson(
        '```json\n{"amount_rs": null, "sender_number": null, "sender_name": null, "is_payment_screenshot": false}\n```'
      )
    ).toEqual({
      amount_rs: null,
      sender_number: null,
      sender_name: null,
      is_payment_screenshot: false,
    });
  });

  it('recovers JSON wrapped in surrounding prose', () => {
    expect(
      parseVisionJson(
        'Here is the result: {"amount_rs": 500, "sender_number": null, "sender_name": "Ayesha", "is_payment_screenshot": true} Hope that helps.'
      ).amount_rs
    ).toBe(500);
  });

  it('coerces a numeric-string amount', () => {
    expect(
      parseVisionJson(
        '{"amount_rs": "250", "sender_number": null, "sender_name": null, "is_payment_screenshot": true}'
      ).amount_rs
    ).toBe(250);
  });

  it('defaults is_payment_screenshot to false when absent', () => {
    expect(
      parseVisionJson(
        '{"amount_rs": null, "sender_number": null, "sender_name": null}'
      ).is_payment_screenshot
    ).toBe(false);
  });

  it('throws AiError when there is no JSON object', () => {
    expect(() => parseVisionJson('not json at all')).toThrow(AiError);
  });

  it('throws AiError on malformed JSON', () => {
    expect(() => parseVisionJson('{"amount_rs": ')).toThrow(AiError);
  });
});

describe('analyzePaymentScreenshot', () => {
  const IMAGE_URL =
    'https://example.supabase.co/storage/v1/object/public/flow-media/receipt.jpg';
  const BASE_ARGS = {
    apiKey: 'key-1',
    model: 'gemini-3.5-flash-lite',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    imageUrl: IMAGE_URL,
  };

  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function imageResponse(bytes: Uint8Array): Response {
    return new Response(bytes as unknown as BodyInit, {
      status: 200,
      headers: { 'Content-Type': 'image/jpeg' },
    });
  }

  function geminiResponse(text: string): Response {
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text }] } }],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }

  it('downloads the image and returns the extracted fields', async () => {
    fetchMock
      .mockResolvedValueOnce(imageResponse(new Uint8Array([1, 2, 3, 4])))
      .mockResolvedValueOnce(
        geminiResponse(
          '{"amount_rs": 150, "sender_number": "03211234567", "sender_name": "Ali Hasnain", "is_payment_screenshot": true}'
        )
      );

    const result = await analyzePaymentScreenshot(BASE_ARGS);

    expect(result).toEqual({
      amount_rs: 150,
      sender_number: '03211234567',
      sender_name: 'Ali Hasnain',
      is_payment_screenshot: true,
    });
    expect(fetchMock.mock.calls[0][0]).toBe(IMAGE_URL);
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent'
    );
    const body = JSON.parse(init.body as string);
    expect(body.contents[0].parts[0].inlineData.mimeType).toBe('image/jpeg');
    expect(body.contents[0].parts[0].inlineData.data).toBe(
      Buffer.from([1, 2, 3, 4]).toString('base64')
    );
    expect(body.contents[0].parts[1].text).toContain('STRICT JSON only');
    expect(init.headers['x-goog-api-key']).toBe('key-1');
  });

  it('throws when the image download fails', async () => {
    fetchMock.mockResolvedValueOnce(new Response('nope', { status: 404 }));

    await expect(analyzePaymentScreenshot(BASE_ARGS)).rejects.toThrow(
      /Could not download the payment screenshot/
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('throws when Gemini returns an empty result', async () => {
    fetchMock
      .mockResolvedValueOnce(imageResponse(new Uint8Array([1, 2, 3])))
      .mockResolvedValueOnce(geminiResponse('   '));

    await expect(analyzePaymentScreenshot(BASE_ARGS)).rejects.toThrow(
      /empty vision result/
    );
  });

  it('throws when Gemini returns a non-2xx error', async () => {
    fetchMock
      .mockResolvedValueOnce(imageResponse(new Uint8Array([1, 2, 3])))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { message: 'bad key' } }), {
          status: 400,
        })
      );

    await expect(analyzePaymentScreenshot(BASE_ARGS)).rejects.toThrow();
  });

  it('throws when Gemini returns unparseable JSON', async () => {
    fetchMock
      .mockResolvedValueOnce(imageResponse(new Uint8Array([1, 2, 3])))
      .mockResolvedValueOnce(geminiResponse('no json here'));

    await expect(analyzePaymentScreenshot(BASE_ARGS)).rejects.toThrow(AiError);
  });
});
