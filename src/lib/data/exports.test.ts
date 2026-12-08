import { describe, it, expect } from 'vitest';

import {
  contactsToCsv,
  escapeCsvCell,
  exportFileName,
  ordersToCsv,
  parseExportType,
  toCsv,
} from './exports';

describe('escapeCsvCell', () => {
  it('leaves plain values alone and empties nulls', () => {
    expect(escapeCsvCell('abc')).toBe('abc');
    expect(escapeCsvCell(42)).toBe('42');
    expect(escapeCsvCell(null)).toBe('');
    expect(escapeCsvCell(undefined)).toBe('');
  });

  it('quotes cells with commas, quotes, or newlines', () => {
    expect(escapeCsvCell('a,b')).toBe('"a,b"');
    expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""');
    expect(escapeCsvCell('line1\nline2')).toBe('"line1\nline2"');
  });
});

describe('toCsv', () => {
  it('joins rows with CRLF and ends with a newline', () => {
    expect(toCsv([['a', 'b'], ['1', '2']])).toBe('a,b\r\n1,2\r\n');
  });
});

describe('parseExportType', () => {
  it('accepts orders/contacts and rejects anything else', () => {
    expect(parseExportType('orders')).toBe('orders');
    expect(parseExportType('contacts')).toBe('contacts');
    expect(parseExportType('deals')).toBe(null);
    expect(parseExportType(null)).toBe(null);
  });
});

describe('ordersToCsv', () => {
  it('writes the header and one row per order', () => {
    const csv = ordersToCsv([
      {
        id: 'o1',
        created_at: '2026-12-08T10:00:00Z',
        service_name: 'TikTok 1000 Likes',
        service_category: 'TikTok',
        quantity: 2,
        unit_price_rs: 150,
        total_rs: 300,
        status: 'delivered',
        contact_id: 'c1',
      },
    ]);
    const lines = csv.split('\r\n');
    expect(lines[0]).toBe(
      'id,created_at,service_name,service_category,quantity,unit_price_rs,total_rs,status,contact_id'
    );
    expect(lines[1]).toBe(
      'o1,2026-12-08T10:00:00Z,TikTok 1000 Likes,TikTok,2,150,300,delivered,c1'
    );
  });

  it('quotes a service name containing a comma', () => {
    const csv = ordersToCsv([
      {
        id: 'o1',
        created_at: '2026-12-08T10:00:00Z',
        service_name: 'CapCut Pro, Lifetime',
        service_category: null,
        quantity: 1,
        unit_price_rs: 6700,
        total_rs: 6700,
        status: 'order_placed',
        contact_id: 'c1',
      },
    ]);
    expect(csv).toContain('"CapCut Pro, Lifetime"');
    expect(csv).toContain(',,1,6700,6700,order_placed,c1');
  });
});

describe('contactsToCsv', () => {
  it('writes the header and nulls as empty cells', () => {
    const csv = contactsToCsv([
      {
        id: 'c1',
        name: null,
        phone: '+92 300 1234567',
        email: null,
        company: 'Acme',
        created_at: '2026-12-08T10:00:00Z',
      },
    ]);
    expect(csv.split('\r\n')[1]).toBe(
      'c1,,+92 300 1234567,,Acme,2026-12-08T10:00:00Z'
    );
  });
});

describe('exportFileName', () => {
  it('names the file with the type and date', () => {
    expect(exportFileName('orders', new Date('2026-12-08T10:00:00Z'))).toBe(
      'wacrm-orders-2026-12-08.csv'
    );
  });
});
