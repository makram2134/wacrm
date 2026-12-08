/**
 * Bulk contact import (Phase 6, feature 3).
 *
 * CSV upload of contacts with per-row validation. Pure parsing +
 * validation lives here (unit tested, no I/O); the route inserts
 * the valid rows and returns the per-row report.
 *
 * Accepted columns (header row, case-insensitive): name, phone,
 * email, company. `phone` is required — a contact without a phone
 * number cannot be messaged and cannot be deduped. Extra columns
 * are ignored; a missing header row is an error.
 */

export const MAX_IMPORT_ROWS = 1000;

export interface ParsedContactRow {
  /** 1-based line number in the uploaded file (header is line 1). */
  line: number;
  name: string;
  phone: string;
  email: string;
  company: string;
}

export interface ImportRowResult {
  line: number;
  ok: boolean;
  name: string;
  phone: string;
  email: string;
  company: string;
  /** Digits-only phone, for the unique (account_id, phone_normalized) index. */
  phone_normalized: string;
  error: string | null;
}

export interface ParsedImport {
  rows: ParsedContactRow[];
  error: string | null;
}

/** Split one CSV line honoring quoted cells and doubled quotes. */
export function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current);
  return cells.map((cell) => cell.trim());
}

const KNOWN_COLUMNS = new Set(['name', 'phone', 'email', 'company']);

/**
 * Parse CSV text into contact rows. Returns a top-level error when
 * the file is empty, has no usable header, or exceeds the row cap —
 * in those cases no row is imported.
 */
export function parseContactsCsv(text: string): ParsedImport {
  const lines = text
    .split(/\r\n|\n|\r/)
    .filter((line) => line.trim() !== '');
  if (lines.length === 0) return { rows: [], error: 'CSV file is empty' };

  const header = parseCsvLine(lines[0]).map((h) => h.toLowerCase());
  const phoneIdx = header.indexOf('phone');
  if (phoneIdx === -1) {
    return { rows: [], error: 'CSV header must include a "phone" column' };
  }
  const nameIdx = header.indexOf('name');
  const emailIdx = header.indexOf('email');
  const companyIdx = header.indexOf('company');
  const unknown = header.filter((h) => h !== '' && !KNOWN_COLUMNS.has(h));
  void unknown; // extra columns are ignored, not rejected

  const dataLines = lines.slice(1);
  if (dataLines.length > MAX_IMPORT_ROWS) {
    return {
      rows: [],
      error: `CSV has ${dataLines.length} rows, the limit is ${MAX_IMPORT_ROWS}`,
    };
  }

  const rows: ParsedContactRow[] = dataLines.map((line, index) => {
    const cells = parseCsvLine(line);
    const at = (idx: number) => (idx === -1 ? '' : (cells[idx] ?? ''));
    return {
      line: index + 2,
      name: at(nameIdx),
      phone: at(phoneIdx),
      email: at(emailIdx),
      company: at(companyIdx),
    };
  });
  return { rows, error: null };
}

/** Digits only — the dedup key used by the contacts unique index. */
export function normalizePhone(phone: string): string {
  return phone.replace(/\D/g, '');
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

/**
 * Validate one parsed row. Phone required (at least 7 digits after
 * normalization — shorter strings are typos, not numbers); email,
 * when present, must look like an email address. Name and company
 * are optional.
 */
export function validateContactRow(row: ParsedContactRow): ImportRowResult {
  const phoneNormalized = normalizePhone(row.phone);
  let error: string | null = null;
  if (!row.phone) {
    error = 'phone is required';
  } else if (phoneNormalized.length < 7) {
    error = 'phone looks too short';
  } else if (row.email && !isValidEmail(row.email)) {
    error = 'email is not a valid email address';
  }
  return {
    line: row.line,
    ok: error === null,
    name: row.name,
    phone: row.phone,
    email: row.email,
    company: row.company,
    phone_normalized: phoneNormalized,
    error,
  };
}

/** Parse + validate in one step; the shape the route returns. */
export function validateContactsCsv(text: string): {
  rows: ImportRowResult[];
  error: string | null;
} {
  const parsed = parseContactsCsv(text);
  if (parsed.error) return { rows: [], error: parsed.error };
  return { rows: parsed.rows.map(validateContactRow), error: null };
}
