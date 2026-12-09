import { describe, expect, it } from 'vitest';
import {
  clampCoord,
  normalizeNumberDigits,
  parseLocateJson,
} from './number-locate';

describe('normalizeNumberDigits', () => {
  it('strips spaces and dashes, keeps a leading +', () => {
    expect(normalizeNumberDigits('03XX-XXXXXXX'.replace(/X/g, '1'))).toBe(
      '03111111111',
    );
    expect(normalizeNumberDigits('+92 312 3456789')).toBe('+923123456789');
    expect(normalizeNumberDigits(' 0312 345 6789 ')).toBe('03123456789');
  });
});

describe('clampCoord', () => {
  it('clamps to 0–1000 and rounds', () => {
    expect(clampCoord(-5)).toBe(0);
    expect(clampCoord(1005)).toBe(1000);
    expect(clampCoord(123.6)).toBe(124);
    expect(clampCoord('x')).toBe(0);
    expect(clampCoord(NaN)).toBe(0);
  });
});

describe('parseLocateJson', () => {
  it('parses a fenced JSON reply with boxes', () => {
    const res = parseLocateJson(
      '```json\n' +
        '{"numbers": [{"digits": "0312-3456789", "box": {"x_min": 100, "y_min": 200, "x_max": 400, "y_max": 260}, "confidence": 0.9}], "none_found": false}\n' +
        '```',
    );
    expect(res.noneFound).toBe(false);
    expect(res.numbers).toHaveLength(1);
    expect(res.numbers[0].digits).toBe('03123456789');
    expect(res.numbers[0].box).toEqual({
      x_min: 100,
      y_min: 200,
      x_max: 400,
      y_max: 260,
    });
    expect(res.numbers[0].confidence).toBe(0.9);
  });

  it('returns noneFound when the model found no number', () => {
    const res = parseLocateJson('{"numbers": [], "none_found": true}');
    expect(res).toEqual({ numbers: [], noneFound: true });
  });

  it('reorders inverted boxes instead of dropping them, and drops degenerate ones', () => {
    const res = parseLocateJson(
      '{"numbers": [' +
        '{"digits": "03123456789", "box": {"x_min": 400, "y_min": 200, "x_max": 100, "y_max": 260}, "confidence": 0.9},' +
        '{"digits": "03001234567", "box": {"x_min": 10, "y_min": 20, "x_max": 10, "y_max": 60}, "confidence": 0.7},' +
        '{"digits": "03007654321", "box": {"x_min": 10, "y_min": 20, "x_max": 300, "y_max": 60}, "confidence": 0.7}' +
        '], "none_found": false}',
    );
    // Inverted box is reordered and kept; zero-width box is dropped.
    expect(res.numbers.map((n) => n.digits)).toEqual([
      '03123456789',
      '03007654321',
    ]);
    expect(res.numbers[0].box).toEqual({
      x_min: 100,
      y_min: 200,
      x_max: 400,
      y_max: 260,
    });
  });

  it('recovers the live Gemini alias-key reply (repro, object form)', () => {
    // Exact reply from desc-blur-fix-repro.json: geometrically correct
    // values, drifting key spellings, y_min missing from both boxes.
    // The old strict parser kept 0 of 2; the shared helper still drops
    // these — a missing coordinate is never invented.
    const res = parseLocateJson(
      '{"numbers": [{"digits": "03056611551", "box": {"x_min": 483, "xmin": 482, "ymax": 498, "xmax": 705}, "confidence": 0.99}, {"digits": "03100101924", "box": {"x_min": 703, "xmin": 701, "ymax": 655, "xmax": 923}, "confidence": 0.99}], "none_found": false}',
    );
    expect(res.numbers).toEqual([]);
    expect(res.noneFound).toBe(true);
  });

  it('recovers the live Gemini array-form reply (repro, transposed)', () => {
    // Exact reply from desc-blur-fix-repro-array.json: the model emits
    // [y_min, x_min, y_max, x_max]; the transpose repair restores the
    // true boxes (recipient 03056611551 x 490–706 y 483–498, sender
    // 03100101924 x 706–925 y 639–655).
    const res = parseLocateJson(
      '```json\n' +
        '{"numbers": [{"digits": "03056611551", "box": [483, 490, 498, 706], "confidence": 0.99}, {"digits": "03100101924", "box": [639, 706, 655, 925], "confidence": 0.99}], "none_found": false}\n' +
        '```',
    );
    expect(res.noneFound).toBe(false);
    expect(res.numbers).toHaveLength(2);
    expect(res.numbers[0]).toEqual({
      digits: '03056611551',
      box: { x_min: 490, y_min: 483, x_max: 706, y_max: 498 },
      confidence: 0.99,
    });
    expect(res.numbers[1]).toEqual({
      digits: '03100101924',
      box: { x_min: 706, y_min: 639, x_max: 925, y_max: 655 },
      confidence: 0.99,
    });
  });

  it('recovers the live-fail2 verbatim array-form replies (same receipt, live runs)', () => {
    // Exact inner texts from live-fail2-blur-locate-runs.json — the
    // app's own locatePhoneNumbers against the real receipt, model
    // gemini-3.5-flash-lite. Run 1 is unfenced, run 2 is ```json
    // fenced; both emit transposed [y, x, y, x] arrays and both must
    // parse to the true boxes. The live auto-blur failure was NOT a
    // locate-shape problem: these parse cleanly.
    const run1 = parseLocateJson(
      '{"numbers": [{"digits": "03056611551", "box": [478, 484, 502, 712], "confidence": 0.99}, {"digits": "03100101924", "box": [632, 703, 658, 930], "confidence": 0.99}], "none_found": false}',
    );
    expect(run1.noneFound).toBe(false);
    expect(run1.numbers).toEqual([
      {
        digits: '03056611551',
        box: { x_min: 484, y_min: 478, x_max: 712, y_max: 502 },
        confidence: 0.99,
      },
      {
        digits: '03100101924',
        box: { x_min: 703, y_min: 632, x_max: 930, y_max: 658 },
        confidence: 0.99,
      },
    ]);
    const run2 = parseLocateJson(
      '```json\n' +
        '{"numbers": [{"digits": "03056611551", "box": [483, 492, 498, 705], "confidence": 0.95}, {"digits": "03100101924", "box": [640, 706, 655, 927], "confidence": 0.95}], "none_found": false}\n' +
        '```',
    );
    expect(run2.noneFound).toBe(false);
    expect(run2.numbers).toEqual([
      {
        digits: '03056611551',
        box: { x_min: 492, y_min: 483, x_max: 705, y_max: 498 },
        confidence: 0.95,
      },
      {
        digits: '03100101924',
        box: { x_min: 706, y_min: 640, x_max: 927, y_max: 655 },
        confidence: 0.95,
      },
    ]);
  });

  it('parses alias-key object boxes when all four coordinates are present', () => {
    const res = parseLocateJson(
      '{"numbers": [{"digits": "03123456789", "box": {"x_min": 350, "ymin": 435, "xmax": 651, "ymax": 462}, "confidence": 0.9}], "none_found": false}',
    );
    expect(res.numbers).toHaveLength(1);
    expect(res.numbers[0].box).toEqual({
      x_min: 350,
      y_min: 435,
      x_max: 651,
      y_max: 462,
    });
  });

  it('clamps out-of-range coordinates', () => {
    const res = parseLocateJson(
      '{"numbers": [{"digits": "03123456789", "box": {"x_min": -20, "y_min": 0, "x_max": 1200, "y_max": 90}, "confidence": 0.5}], "none_found": false}',
    );
    expect(res.numbers[0].box).toEqual({
      x_min: 0,
      y_min: 0,
      x_max: 1000,
      y_max: 90,
    });
  });

  it('throws AiError when no JSON object can be recovered', () => {
    expect(() => parseLocateJson('no json here')).toThrow();
  });
});
