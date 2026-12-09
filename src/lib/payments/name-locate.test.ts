import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  filterNamesForBlur,
  isBusinessName,
  locatePersonNames,
  namesMatch,
  normalizePersonName,
  parseNameLocateJson,
  type LocatedName,
} from './name-locate';

function nameBox(
  overrides: Partial<LocatedName> = {},
): LocatedName {
  return {
    name: 'NAIMAT ULLAH',
    box: { x_min: 100, y_min: 200, x_max: 400, y_max: 260 },
    confidence: 0.9,
    role: 'sender',
    ...overrides,
  };
}

describe('normalizePersonName', () => {
  it('lowercases and collapses punctuation and whitespace', () => {
    expect(normalizePersonName('ALI  HASNAIN')).toBe('ali hasnain');
    expect(normalizePersonName('Ali-Hasnain')).toBe('ali hasnain');
    expect(normalizePersonName('  Naimat   Ullah ')).toBe('naimat ullah');
    expect(normalizePersonName('')).toBe('');
  });
});

describe('isBusinessName', () => {
  it('matches case- and punctuation-insensitively', () => {
    expect(isBusinessName('AH Vision', 'ah vision')).toBe(true);
    expect(isBusinessName('AH-VISION', 'AH Vision')).toBe(true);
    expect(isBusinessName('AH Vision', 'AH Vision Store')).toBe(false);
    expect(isBusinessName('NAIMAT ULLAH', 'AH Vision')).toBe(false);
    expect(isBusinessName('AH Vision', null)).toBe(false);
    expect(isBusinessName('', 'AH Vision')).toBe(false);
  });
});

describe('namesMatch', () => {
  it('matches identical names and partial re-reads', () => {
    expect(namesMatch('NAIMAT ULLAH', 'Naimat Ullah')).toBe(true);
    // A blurred name half-read after blurring still counts.
    expect(namesMatch('NAIMAT', 'NAIMAT ULLAH')).toBe(true);
    expect(namesMatch('NAIMAT ULLAH', 'ULLAH')).toBe(true);
  });

  it('does not match different people or substring accidents', () => {
    expect(namesMatch('NAIMAT ULLAH', 'ALI HASNAIN')).toBe(false);
    expect(namesMatch('ALI', 'SALIM')).toBe(false);
    expect(namesMatch('', 'NAIMAT ULLAH')).toBe(false);
  });
});

describe('filterNamesForBlur', () => {
  it('keeps the sender, drops the recipient and the business name', () => {
    const names = [
      nameBox({ name: 'NAIMAT ULLAH', role: 'sender' }),
      nameBox({ name: 'ALI HASNAIN', role: 'recipient' }),
      nameBox({ name: 'AH Vision', role: 'sender' }),
      nameBox({ name: 'Some Witness', role: 'other' }),
    ];
    const out = filterNamesForBlur(names, 'AH Vision');
    expect(out.map((n) => n.name)).toEqual(['NAIMAT ULLAH', 'Some Witness']);
  });

  it('drops a business name even when the model mislabels it sender', () => {
    const names = [nameBox({ name: 'AH Vision', role: 'sender' })];
    expect(filterNamesForBlur(names, 'AH Vision')).toEqual([]);
  });

  it('keeps sender names when no business name is known', () => {
    const names = [
      nameBox({ name: 'NAIMAT ULLAH', role: 'sender' }),
      nameBox({ name: 'ALI HASNAIN', role: 'recipient' }),
    ];
    expect(filterNamesForBlur(names, null).map((n) => n.name)).toEqual([
      'NAIMAT ULLAH',
    ]);
  });
});

describe('parseNameLocateJson', () => {
  it('parses a fenced JSON reply with roles', () => {
    const res = parseNameLocateJson(
      '```json\n' +
        '{"names": [' +
        '{"name": "NAIMAT ULLAH", "box": {"x_min": 100, "y_min": 200, "x_max": 400, "y_max": 260}, "confidence": 0.9, "role": "sender"},' +
        '{"name": "ALI HASNAIN", "box": {"x_min": 100, "y_min": 300, "x_max": 400, "y_max": 360}, "confidence": 0.8, "role": "recipient"}' +
        '], "none_found": false}\n' +
        '```',
    );
    expect(res.noneFound).toBe(false);
    expect(res.names).toHaveLength(2);
    expect(res.names[0]).toEqual(nameBox());
    expect(res.names[1].role).toBe('recipient');
  });

  it('returns noneFound when the model found no name', () => {
    const res = parseNameLocateJson('{"names": [], "none_found": true}');
    expect(res).toEqual({ names: [], noneFound: true });
  });

  it('defaults an unknown role to other and drops bad entries', () => {
    const res = parseNameLocateJson(
      '{"names": [' +
        '{"name": "NAIMAT ULLAH", "box": {"x_min": 100, "y_min": 200, "x_max": 400, "y_max": 260}, "role": "boss"},' +
        '{"name": "NO BOX", "role": "sender"},' +
        '{"name": "", "box": {"x_min": 10, "y_min": 20, "x_max": 300, "y_max": 60}, "role": "sender"}' +
        '], "none_found": false}',
    );
    expect(res.names).toHaveLength(1);
    expect(res.names[0].role).toBe('other');
  });

  it('recovers the live Gemini alias-key reply without a business name (repro, object form)', () => {
    // Exact reply from desc-blur-fix-repro.json (name_locate_nobusiness):
    // mixed x_min/ymin/xmax/ymax spellings, all four coordinates
    // present — both names parse.
    const res = parseNameLocateJson(
      '{"names": [{"name": "ALI HASNAIN", "box": {"x_min": 350, "ymin": 435, "xmax": 651, "ymax": 462}, "confidence": 0.99, "role": "recipient"}, {"name": "NAIMAT ULLAH", "box": {"x_min": 656, "ymin": 605, "xmax": 925, "ymax": 625}, "confidence": 0.99, "role": "sender"}], "none_found": false}',
    );
    expect(res.noneFound).toBe(false);
    expect(res.names).toHaveLength(2);
    expect(res.names[0]).toEqual(
      nameBox({
        name: 'ALI HASNAIN',
        box: { x_min: 350, y_min: 435, x_max: 651, y_max: 462 },
        confidence: 0.99,
        role: 'recipient',
      }),
    );
    expect(res.names[1]).toEqual(
      nameBox({
        name: 'NAIMAT ULLAH',
        box: { x_min: 656, y_min: 605, x_max: 925, y_max: 625 },
        confidence: 0.99,
        role: 'sender',
      }),
    );
    // The sender is the only name the blur flow keeps.
    expect(
      filterNamesForBlur(res.names, 'AH Vision').map((n) => n.name),
    ).toEqual(['NAIMAT ULLAH']);
  });

  it('drops the live Gemini reply with y_min missing (repro, object form)', () => {
    // Exact reply from desc-blur-fix-repro.json (name_locate): bare
    // x/y are a point, not bounds, so y_min is missing from both
    // entries — a missing coordinate is never invented.
    const res = parseNameLocateJson(
      '{"names": [{"name": "ALI HASNAIN", "box": {"x_min": 351, "xmin": 427, "y": 462, "x": 648}, "confidence": 0.99, "role": "recipient"}, {"name": "NAIMAT ULLAH", "box": {"x_min": 655, "xmin": 657, "y": 626, "xmax": 923}, "confidence": 0.99, "role": "sender"}], "none_found": false}',
    );
    expect(res.names).toEqual([]);
    expect(res.noneFound).toBe(true);
  });

  it('recovers the live Gemini array-form reply (repro, transposed)', () => {
    // Exact reply from desc-blur-fix-repro-array.json: [y_min, x_min,
    // y_max, x_max]; the transpose repair restores the true boxes
    // (ALI HASNAIN x 347–650 y 435–465, NAIMAT ULLAH x 655–927
    // y 604–627).
    const res = parseNameLocateJson(
      '```json\n' +
        '{"names": [{"name": "ALI HASNAIN", "box": [435, 347, 465, 650], "confidence": 0.99, "role": "recipient"}, {"name": "NAIMAT ULLAH", "box": [604, 655, 627, 927], "confidence": 0.99, "role": "sender"}], "none_found": false}\n' +
        '```',
    );
    expect(res.noneFound).toBe(false);
    expect(res.names).toHaveLength(2);
    expect(res.names[0]).toEqual(
      nameBox({
        name: 'ALI HASNAIN',
        box: { x_min: 347, y_min: 435, x_max: 650, y_max: 465 },
        confidence: 0.99,
        role: 'recipient',
      }),
    );
    expect(res.names[1]).toEqual(
      nameBox({
        name: 'NAIMAT ULLAH',
        box: { x_min: 655, y_min: 604, x_max: 927, y_max: 627 },
        confidence: 0.99,
        role: 'sender',
      }),
    );
    expect(
      filterNamesForBlur(res.names, 'AH Vision').map((n) => n.name),
    ).toEqual(['NAIMAT ULLAH']);
  });

  it('recovers the live-fail2 verbatim array-form replies (same receipt, live runs)', () => {
    // Exact inner texts from live-fail2-blur-locate-runs.json — the
    // app's own locatePersonNames against the real receipt, model
    // gemini-3.5-flash-lite. Run 1 is unfenced, run 2 is ```json
    // fenced; both emit transposed [y, x, y, x] arrays and both must
    // parse to the true boxes, with only the sender kept for blur.
    const run1 = parseNameLocateJson(
      '{"names": [{"name": "ALI HASNAIN", "box": [435, 342, 461, 659], "confidence": 0.99, "role": "recipient"}, {"name": "NAIMAT ULLAH", "box": [604, 649, 626, 929], "confidence": 0.99, "role": "sender"}], "none_found": false}',
    );
    expect(run1.noneFound).toBe(false);
    expect(run1.names).toEqual([
      nameBox({
        name: 'ALI HASNAIN',
        box: { x_min: 342, y_min: 435, x_max: 659, y_max: 461 },
        confidence: 0.99,
        role: 'recipient',
      }),
      nameBox({
        name: 'NAIMAT ULLAH',
        box: { x_min: 649, y_min: 604, x_max: 929, y_max: 626 },
        confidence: 0.99,
        role: 'sender',
      }),
    ]);
    expect(
      filterNamesForBlur(run1.names, 'AH Vision').map((n) => n.name),
    ).toEqual(['NAIMAT ULLAH']);
    const run2 = parseNameLocateJson(
      '```json\n' +
        '{"names": [{"name": "ALI HASNAIN", "box": [442, 350, 462, 650], "confidence": 0.99, "role": "recipient"}, {"name": "NAIMAT ULLAH", "box": [611, 656, 625, 928], "confidence": 0.99, "role": "sender"}], "none_found": false}\n' +
        '```',
    );
    expect(run2.noneFound).toBe(false);
    expect(run2.names).toEqual([
      nameBox({
        name: 'ALI HASNAIN',
        box: { x_min: 350, y_min: 442, x_max: 650, y_max: 462 },
        confidence: 0.99,
        role: 'recipient',
      }),
      nameBox({
        name: 'NAIMAT ULLAH',
        box: { x_min: 656, y_min: 611, x_max: 928, y_max: 625 },
        confidence: 0.99,
        role: 'sender',
      }),
    ]);
    expect(
      filterNamesForBlur(run2.names, 'AH Vision').map((n) => n.name),
    ).toEqual(['NAIMAT ULLAH']);
  });

  it('throws AiError when no JSON object can be recovered', () => {
    expect(() => parseNameLocateJson('no json here')).toThrow();
  });
});

describe('locatePersonNames', () => {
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
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }

  it('downloads the image and returns the located names', async () => {
    fetchMock
      .mockResolvedValueOnce(imageResponse(new Uint8Array([1, 2, 3, 4])))
      .mockResolvedValueOnce(
        geminiResponse(
          '{"names": [{"name": "NAIMAT ULLAH", "box": {"x_min": 100, "y_min": 200, "x_max": 400, "y_max": 260}, "confidence": 0.9, "role": "sender"}], "none_found": false}',
        ),
      );

    const result = await locatePersonNames({
      ...BASE_ARGS,
      expectedSenderName: 'NAIMAT ULLAH',
      businessName: 'AH Vision',
    });

    expect(result.names).toEqual([nameBox()]);
    expect(result.noneFound).toBe(false);
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent',
    );
    const body = JSON.parse(init.body as string);
    const prompt = body.contents[0].parts[1].text as string;
    expect(prompt).toContain('NAIMAT ULLAH');
    expect(prompt).toContain('AH Vision');
    expect(prompt).toContain('do NOT list it');
  });
});
