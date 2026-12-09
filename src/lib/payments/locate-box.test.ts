import { describe, expect, it } from 'vitest';
import { parseLocateBox, TRANSPOSE_RATIO } from './locate-box';

describe('parseLocateBox', () => {
  it('parses a canonical object box', () => {
    expect(
      parseLocateBox({ x_min: 100, y_min: 200, x_max: 400, y_max: 260 }),
    ).toEqual({
      box: { x_min: 100, y_min: 200, x_max: 400, y_max: 260 },
      transposed: false,
    });
  });

  it('accepts alias spellings per coordinate, including mixed ones', () => {
    // xmin/ymin/xmax/ymax (as returned live by Gemini against the
    // JazzCash receipt).
    expect(
      parseLocateBox({ x_min: 350, ymin: 435, xmax: 651, ymax: 462 }),
    ).toEqual({
      box: { x_min: 350, y_min: 435, x_max: 651, y_max: 462 },
      transposed: false,
    });
    // xMin/yMin/xMax/yMax.
    expect(
      parseLocateBox({ xMin: 100, yMin: 200, xMax: 400, yMax: 260 }),
    ).toEqual({
      box: { x_min: 100, y_min: 200, x_max: 400, y_max: 260 },
      transposed: false,
    });
    // left/top/right/bottom.
    expect(
      parseLocateBox({ left: 100, top: 200, right: 400, bottom: 260 }),
    ).toEqual({
      box: { x_min: 100, y_min: 200, x_max: 400, y_max: 260 },
      transposed: false,
    });
    // Mixed spellings across one box.
    expect(
      parseLocateBox({ x_min: 100, ymin: 200, xMax: 400, bottom: 260 }),
    ).toEqual({
      box: { x_min: 100, y_min: 200, x_max: 400, y_max: 260 },
      transposed: false,
    });
  });

  it('leaves a correct [x, y, x, y] array alone', () => {
    expect(parseLocateBox([100, 200, 400, 260])).toEqual({
      box: { x_min: 100, y_min: 200, x_max: 400, y_max: 260 },
      transposed: false,
    });
  });

  it('transposes a [y, x, y, x] array to the correct box', () => {
    // Live Gemini array-form replies against the JazzCash receipt
    // (886x1600): the model emits row-major [y_min, x_min, y_max,
    // x_max] despite the prompt asking [x_min, y_min, x_max, y_max].
    expect(parseLocateBox([483, 490, 498, 706])).toEqual({
      box: { x_min: 490, y_min: 483, x_max: 706, y_max: 498 },
      transposed: true,
    });
    expect(parseLocateBox([639, 706, 655, 925])).toEqual({
      box: { x_min: 706, y_min: 639, x_max: 925, y_max: 655 },
      transposed: true,
    });
    expect(parseLocateBox([435, 347, 465, 650])).toEqual({
      box: { x_min: 347, y_min: 435, x_max: 650, y_max: 465 },
      transposed: true,
    });
    expect(parseLocateBox([604, 655, 627, 927])).toEqual({
      box: { x_min: 655, y_min: 604, x_max: 927, y_max: 627 },
      transposed: true,
    });
  });

  it('transposes a tall object box too', () => {
    expect(parseLocateBox({ x_min: 490, y_min: 483, x_max: 498, y_max: 706 })).toEqual({
      box: { x_min: 483, y_min: 490, x_max: 706, y_max: 498 },
      transposed: true,
    });
  });

  it('does not transpose a box at or below the threshold', () => {
    // Height exactly 1.5x width: horizontal text that is merely tall
    // (large font) is left alone.
    expect(TRANSPOSE_RATIO).toBe(1.5);
    expect(parseLocateBox([100, 100, 200, 250])).toEqual({
      box: { x_min: 100, y_min: 100, x_max: 200, y_max: 250 },
      transposed: false,
    });
    // Just above the threshold it repairs.
    expect(parseLocateBox([100, 100, 200, 251])?.transposed).toBe(true);
  });

  it('drops an entry missing any coordinate instead of inventing it', () => {
    // Live Gemini object-form reply: y_min missing from both number
    // boxes (only x_min/xmin/ymax/xmax present).
    expect(
      parseLocateBox({ x_min: 483, xmin: 482, ymax: 498, xmax: 705 }),
    ).toBeNull();
    expect(
      parseLocateBox({ x_min: 703, xmin: 701, ymax: 655, xmax: 923 }),
    ).toBeNull();
    // Bare x/y are a point, not bounds — they do not supply y_min.
    expect(
      parseLocateBox({ x_min: 351, xmin: 427, y: 462, x: 648 }),
    ).toBeNull();
    expect(parseLocateBox([100, 200, 400])).toBeNull();
    expect(parseLocateBox([100, 200, 400, 260, 999])).toBeNull();
    expect(parseLocateBox({ x_min: 100, y_min: 200, x_max: 400 })).toBeNull();
    expect(
      parseLocateBox({ x_min: 100, y_min: NaN, x_max: 400, y_max: 260 }),
    ).toBeNull();
  });

  it('drops degenerate boxes and non-boxes', () => {
    expect(
      parseLocateBox({ x_min: 100, y_min: 200, x_max: 100, y_max: 260 }),
    ).toBeNull();
    expect(
      parseLocateBox({ x_min: 100, y_min: 200, x_max: 400, y_max: 200 }),
    ).toBeNull();
    expect(parseLocateBox([100, 200, 100, 260])).toBeNull();
    expect(parseLocateBox(null)).toBeNull();
    expect(parseLocateBox('100,200,400,260')).toBeNull();
    expect(parseLocateBox(42)).toBeNull();
  });

  it('reorders inverted coordinates and clamps out-of-range ones', () => {
    expect(
      parseLocateBox({ x_min: 400, y_min: 200, x_max: 100, y_max: 260 }),
    ).toEqual({
      box: { x_min: 100, y_min: 200, x_max: 400, y_max: 260 },
      transposed: false,
    });
    expect(
      parseLocateBox({ x_min: -20, y_min: 0, x_max: 1200, y_max: 90 }),
    ).toEqual({
      box: { x_min: 0, y_min: 0, x_max: 1000, y_max: 90 },
      transposed: false,
    });
    expect(parseLocateBox([100.4, 200.6, 400.2, 260.8])).toEqual({
      box: { x_min: 100, y_min: 201, x_max: 400, y_max: 261 },
      transposed: false,
    });
  });
});
