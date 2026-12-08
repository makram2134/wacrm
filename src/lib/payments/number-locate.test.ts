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

  it('drops entries with inverted or empty boxes instead of failing', () => {
    const res = parseLocateJson(
      '{"numbers": [' +
        '{"digits": "03123456789", "box": {"x_min": 400, "y_min": 200, "x_max": 100, "y_max": 260}, "confidence": 0.9},' +
        '{"digits": "03001234567", "box": {"x_min": 10, "y_min": 20, "x_max": 300, "y_max": 60}, "confidence": 0.7}' +
        '], "none_found": false}',
    );
    expect(res.numbers.map((n) => n.digits)).toEqual(['03001234567']);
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
