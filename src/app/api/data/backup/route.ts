import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  buildBackupPayload,
  buildBackupRecord,
  DRIVE_NOT_CONFIGURED_MESSAGE,
  getDriveBackupStatus,
  isDriveConfigured,
  readDriveConfig,
} from '@/lib/data/drive-backup';
import { fetchAllPages } from '@/lib/supabase/paged-query';

/**
 * GET /api/data/backup — Drive backup status + recent attempts.
 * The `drive_backups` table may not exist yet (migration 080 is
 * applied by the coordinator), so a missing table returns an
 * empty history instead of a 500.
 */
export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('agent');
    const status = getDriveBackupStatus(readDriveConfig(process.env));
    const { data, error } = await supabase
      .from('drive_backups')
      .select('id, status, scope, drive_file_id, file_names, error_message, created_at')
      .eq('account_id', accountId)
      .order('created_at', { ascending: false })
      .limit(20);
    const backups = error ? [] : (data ?? []);
    return NextResponse.json({
      ...status,
      tableMissing: Boolean(error),
      backups,
    });
  } catch (error) {
    return toErrorResponse(error);
  }
}

/**
 * POST /api/data/backup — attempt a scheduled-style backup of the
 * orders + contacts export to Google Drive.
 *
 * HONEST RULE: the app has no Drive credentials (no Drive client,
 * no googleapis dependency, no GOOGLE_DRIVE_* env in this repo),
 * so this route ALWAYS returns status `not_configured` and NEVER
 * claims a backup happened. It builds the payload that WOULD be
 * uploaded and records the attempt in `drive_backups` (when the
 * table exists) so the gap is on the record, not silent. The
 * manual fallback is the export download: GET /api/data/export.
 */
export async function POST() {
  try {
    const { supabase, accountId } = await requireRole('admin');
    const config = readDriveConfig(process.env);

    const orders = await fetchAllPages((from, to) =>
      supabase
        .from('orders')
        .select(
          'id, created_at, service_name, service_category, quantity, unit_price_rs, total_rs, status, contact_id'
        )
        .eq('account_id', accountId)
        .order('created_at', { ascending: false })
        .range(from, to)
    );
    const contacts = await fetchAllPages((from, to) =>
      supabase
        .from('contacts')
        .select('id, name, phone, email, company, created_at')
        .eq('account_id', accountId)
        .order('created_at', { ascending: false })
        .range(from, to)
    );
    const payload = buildBackupPayload(orders, contacts);

    if (!isDriveConfigured(config)) {
      // Record the attempt honestly; a missing table must not turn
      // this into a 500 — the status itself is the answer.
      const record = buildBackupRecord(accountId, payload, 'not_configured', {
        errorMessage: DRIVE_NOT_CONFIGURED_MESSAGE,
      });
      await supabase.from('drive_backups').insert(record);
      return NextResponse.json({
        status: 'not_configured',
        configured: false,
        message: DRIVE_NOT_CONFIGURED_MESSAGE,
        files: payload.files.map((file) => file.fileName),
        fallback: '/api/data/export?type=orders',
      });
    }

    // Unreachable today: isDriveConfigured can only be true once a
    // Drive credential is configured in env AND an upload client is
    // added. Kept explicit so a future wiring cannot silently
    // claim success — it must implement the upload first.
    return NextResponse.json(
      {
        status: 'failed',
        configured: true,
        message:
          'Drive credentials are present but no upload client is implemented yet — no file was uploaded to Drive.',
        files: payload.files.map((file) => file.fileName),
      },
      { status: 501 }
    );
  } catch (error) {
    return toErrorResponse(error);
  }
}
