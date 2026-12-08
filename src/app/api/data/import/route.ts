import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  validateContactsCsv,
  type ImportRowResult,
} from '@/lib/data/import';

/** Postgres unique-violation code (the dedup backstop). */
function isUniqueViolation(error: { code?: string } | null): boolean {
  return error?.code === '23505';
}

/**
 * POST /api/data/import — bulk contact import from CSV.
 *
 * Accepts JSON { csv: string } or a raw text/csv body. Returns a
 * per-row report: { imported, skipped, failed, rows: [{ line,
 * ok, name, phone, error }] }. Rows that fail validation are
 * never inserted; rows whose phone already exists in the account
 * (or twice in the file) are reported as duplicates, not errors.
 * Insert mirrors the contacts import modal: batch insert in
 * chunks of 50, individual retry on chunk failure.
 */
export async function POST(request: Request) {
  try {
    const { supabase, accountId, userId } = await requireRole('agent');

    const contentType = request.headers.get('content-type') ?? '';
    let csvText: string;
    if (contentType.includes('application/json')) {
      const body = await request.json().catch(() => ({}));
      csvText = typeof body?.csv === 'string' ? body.csv : '';
    } else {
      csvText = await request.text();
    }
    if (!csvText.trim()) {
      return NextResponse.json({ error: 'CSV body is empty' }, { status: 400 });
    }

    const { rows, error } = validateContactsCsv(csvText);
    if (error) {
      return NextResponse.json({ error }, { status: 400 });
    }

    const results: ImportRowResult[] = [];
    const valid = rows.filter((row) => row.ok);

    // Dedup against phones already in this account.
    const seen = new Set<string>();
    if (valid.length > 0) {
      const { data: existing } = await supabase
        .from('contacts')
        .select('phone_normalized')
        .eq('account_id', accountId);
      for (const row of existing ?? []) {
        const normalized = (row as { phone_normalized: string | null })
          .phone_normalized;
        if (normalized) seen.add(normalized);
      }
    }

    const toInsert: ImportRowResult[] = [];
    for (const row of rows) {
      if (!row.ok) {
        results.push(row);
        continue;
      }
      if (seen.has(row.phone_normalized)) {
        results.push({ ...row, ok: false, error: 'phone already exists' });
        continue;
      }
      seen.add(row.phone_normalized);
      toInsert.push(row);
      results.push(row);
    }

    // Batch insert in chunks of 50; retry individually on failure.
    const insertedLines = new Set<number>();
    for (let i = 0; i < toInsert.length; i += 50) {
      const chunk = toInsert.slice(i, i + 50);
      const insertRows = chunk.map((row) => ({
        user_id: userId,
        account_id: accountId,
        phone: row.phone,
        name: row.name || null,
        email: row.email || null,
        company: row.company || null,
      }));
      const { data, error: insertError } = await supabase
        .from('contacts')
        .insert(insertRows)
        .select('id');
      if (!insertError) {
        for (const row of chunk) insertedLines.add(row.line);
        void data;
        continue;
      }
      for (const row of chunk) {
        const { error: singleError } = await supabase
          .from('contacts')
          .insert({
            user_id: userId,
            account_id: accountId,
            phone: row.phone,
            name: row.name || null,
            email: row.email || null,
            company: row.company || null,
          })
          .select('id')
          .single();
        if (!singleError) {
          insertedLines.add(row.line);
        } else if (isUniqueViolation(singleError)) {
          row.error = 'phone already exists';
          row.ok = false;
        } else {
          row.error = 'failed to save contact';
          row.ok = false;
        }
      }
    }

    const finalRows = results.map((row) => {
      if (row.ok && !insertedLines.has(row.line)) {
        return { ...row, ok: false, error: 'failed to save contact' };
      }
      return row;
    });

    const imported = finalRows.filter((row) => row.ok).length;
    const failed = finalRows.filter((row) => !row.ok).length;
    return NextResponse.json({
      imported,
      skipped: 0,
      failed,
      total: finalRows.length,
      rows: finalRows.map((row) => ({
        line: row.line,
        ok: row.ok,
        name: row.name,
        phone: row.phone,
        email: row.email,
        company: row.company,
        error: row.error,
      })),
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}
