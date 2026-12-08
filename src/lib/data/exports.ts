/**
 * Accounts export (Phase 6, feature 1).
 *
 * Orders and contacts exported as CSV. CSV only: no xlsx library
 * is installed in this repo (see package.json — no `xlsx` /
 * `exceljs` dependency), and no new package is installed for this
 * feature. If Excel output is ever wanted, add an xlsx lib and
 * build the workbook from the same row shapes below.
 *
 * Everything here is pure — no Supabase, no I/O — so it is unit
 * tested without a database. The route fetches the rows and hands
 * them to the builders.
 */

export type ExportType = 'orders' | 'contacts';

export const EXPORT_TYPES: readonly ExportType[] = ['orders', 'contacts'];

export function parseExportType(value: unknown): ExportType | null {
  return value === 'orders' || value === 'contacts' ? value : null;
}

export interface OrderExportRow {
  id: string;
  created_at: string;
  service_name: string;
  service_category: string | null;
  quantity: number;
  unit_price_rs: number;
  total_rs: number;
  status: string;
  contact_id: string;
}

export interface ContactExportRow {
  id: string;
  name: string | null;
  phone: string;
  email: string | null;
  company: string | null;
  created_at: string;
}

export const ORDER_CSV_COLUMNS: readonly string[] = [
  'id',
  'created_at',
  'service_name',
  'service_category',
  'quantity',
  'unit_price_rs',
  'total_rs',
  'status',
  'contact_id',
];

export const CONTACT_CSV_COLUMNS: readonly string[] = [
  'id',
  'name',
  'phone',
  'email',
  'company',
  'created_at',
];

/**
 * Escape one CSV cell (RFC 4180): quote when the value contains a
 * comma, quote, or newline, and double any embedded quotes.
 * null/undefined become an empty cell.
 */
export function escapeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = String(value);
  if (/[",\n\r]/.test(text)) {
    return '"' + text.replace(/"/g, '""') + '"';
  }
  return text;
}

/** Rows (header first) to a CSV string, CRLF line endings. */
export function toCsv(rows: readonly (readonly unknown[])[]): string {
  return rows.map((row) => row.map(escapeCsvCell).join(',')).join('\r\n') + '\r\n';
}

export function ordersToCsv(orders: readonly OrderExportRow[]): string {
  const rows: unknown[][] = [ [...ORDER_CSV_COLUMNS] ];
  for (const order of orders) {
    rows.push([
      order.id,
      order.created_at,
      order.service_name,
      order.service_category,
      order.quantity,
      order.unit_price_rs,
      order.total_rs,
      order.status,
      order.contact_id,
    ]);
  }
  return toCsv(rows);
}

export function contactsToCsv(contacts: readonly ContactExportRow[]): string {
  const rows: unknown[][] = [ [...CONTACT_CSV_COLUMNS] ];
  for (const contact of contacts) {
    rows.push([
      contact.id,
      contact.name,
      contact.phone,
      contact.email,
      contact.company,
      contact.created_at,
    ]);
  }
  return toCsv(rows);
}

/** Download filename for an export, e.g. `wacrm-orders-2026-12-08.csv`. */
export function exportFileName(type: ExportType, now = new Date()): string {
  const date = now.toISOString().slice(0, 10);
  return `wacrm-${type}-${date}.csv`;
}
