/**
 * Shared bounding-box parser for the payment-screenshot locators
 * (`number-locate`, `name-locate`).
 *
 * WHY THIS EXISTS: the locate prompts ask Gemini for a box as
 * `{"x_min": …, "y_min": …, "x_max": …, "y_max": …}`, but the model
 * drifts. Against the original JazzCash receipt (886x1600, Rs 150,
 * NAIMAT ULLAH / 03100101924 → ALI HASNAIN / 03056611551) three live
 * runs returned geometrically correct values with drifting key
 * spellings — `{"x_min": 483, "xmin": 486, "ymax": 498, "xmax": 709}`,
 * `{"x_min": 701, "xmin": 701, "ymax": 656, "xmax": 923}` — and once
 * with `y_min` missing entirely from both number boxes. The old
 * strict parsers (canonical keys only) dropped ALL of those entries,
 * so nothing was blurred and the verify re-read failed the download.
 * The model also emits the box as an array, and when it does it
 * transposes it: `[y_min, x_min, y_max, x_max]` (row-major) despite
 * the prompt asking `[x_min, y_min, x_max, y_max]`.
 *
 * RULES (one helper, used by both locators):
 * - Array form: exactly 4 finite numbers, read as
 *   [x_min, y_min, x_max, y_max].
 * - Object form: each coordinate is looked up per-coordinate across
 *   alias spellings, so mixed spellings work — x_min ← x_min / xmin /
 *   xMin / left, y_min ← y_min / ymin / yMin / top, x_max ← x_max /
 *   xmax / xMax / right, y_max ← y_max / ymax / yMax / bottom.
 *   Bare `x` / `y` are NOT aliases: they are a point, not a bound.
 * - Coordinates are clamped to 0–1000, rounded, and reordered so
 *   min <= max; a degenerate (zero-area) box is dropped.
 * - An entry missing ANY coordinate is still dropped — a missing
 *   coordinate is never invented (a guessed bound would blur the
 *   wrong strip of the receipt).
 * - TRANSPOSE REPAIR: a name or number on a payment receipt is
 *   horizontal text, so a box taller than it is wide by more than
 *   1.5x cannot be the box as written — the axes were swapped. Swap
 *   x<->y. A correct wide box is left alone, so the repair is
 *   order-agnostic: it fixes a transposed `[y, x, y, x]` array and
 *   leaves a correct `[x, y, x, y]` array untouched. This only
 *   applies to these locators' horizontal receipt text; a genuinely
 *   tall box for vertical text is out of scope.
 * Pure.
 */

/** Normalized 0–1000 box: [x_min, y_min, x_max, y_max]. */
export interface LocateBox {
  x_min: number;
  y_min: number;
  x_max: number;
  y_max: number;
}

/** A box taller than it is wide by more than this is transposed. */
export const TRANSPOSE_RATIO = 1.5;

function clampCoord(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.min(1000, Math.max(0, Math.round(value)));
}

/**
 * Pick the first finite coordinate among the alias spellings for one
 * edge. Returns null when none of the spellings carries a number —
 * the caller drops the entry rather than inventing the coordinate.
 */
function pickCoord(
  box: Record<string, unknown>,
  ...keys: string[]
): number | null {
  for (const key of keys) {
    const value = clampCoord(box[key]);
    if (value !== null) return value;
  }
  return null;
}

/**
 * Parse one locate box from the model's reply, in either shape it
 * emits. Returns null when the value is not a usable box (wrong
 * shape, a missing coordinate, or a degenerate box after clamping
 * and reordering). `transposed` is true when the transpose repair
 * fired — useful for tests and diagnostics, not for the blur flow.
 */
export function parseLocateBox(
  value: unknown,
): { box: LocateBox; transposed: boolean } | null {
  let xMin: number | null;
  let yMin: number | null;
  let xMax: number | null;
  let yMax: number | null;

  if (Array.isArray(value)) {
    if (value.length !== 4) return null;
    xMin = clampCoord(value[0]);
    yMin = clampCoord(value[1]);
    xMax = clampCoord(value[2]);
    yMax = clampCoord(value[3]);
  } else if (value && typeof value === 'object') {
    const box = value as Record<string, unknown>;
    xMin = pickCoord(box, 'x_min', 'xmin', 'xMin', 'left');
    yMin = pickCoord(box, 'y_min', 'ymin', 'yMin', 'top');
    xMax = pickCoord(box, 'x_max', 'xmax', 'xMax', 'right');
    yMax = pickCoord(box, 'y_max', 'ymax', 'yMax', 'bottom');
  } else {
    return null;
  }

  // A missing coordinate is never invented — drop the entry.
  if (xMin === null || yMin === null || xMax === null || yMax === null) {
    return null;
  }

  // Reorder so min <= max, then drop degenerate boxes.
  const loX = Math.min(xMin, xMax);
  const hiX = Math.max(xMin, xMax);
  const loY = Math.min(yMin, yMax);
  const hiY = Math.max(yMin, yMax);
  if (hiX <= loX || hiY <= loY) return null;

  let box: LocateBox = { x_min: loX, y_min: loY, x_max: hiX, y_max: hiY };
  let transposed = false;
  const width = box.x_max - box.x_min;
  const height = box.y_max - box.y_min;
  if (height > width * TRANSPOSE_RATIO) {
    // Horizontal receipt text cannot be this tall — the model
    // emitted the axes swapped. Swap them back.
    box = {
      x_min: box.y_min,
      y_min: box.x_min,
      x_max: box.y_max,
      y_max: box.x_max,
    };
    transposed = true;
  }
  return { box, transposed };
}
