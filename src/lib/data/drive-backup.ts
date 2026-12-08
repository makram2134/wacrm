/**
 * Google Drive auto-backup (Phase 6, feature 4).
 *
 * HONEST LIMIT, stated plainly: this app has NO Google Drive
 * credential path. Grep the codebase and you find no Drive client,
 * no `googleapis` dependency, no `GOOGLE_DRIVE_*` env var — Drive
 * access for this user lives in their connected Google account
 * via the hatch_gws_cli (`/opt/hatch/connectors/google_drive`),
 * which the deployed Next.js app cannot call. So the app CANNOT
 * upload anything to Drive, scheduled or otherwise, until Drive
 * credentials (a service-account key or an OAuth refresh token)
 * are configured in env — and that is a user decision, not
 * something this feature silently pretends to do.
 *
 * What this module DOES do (all pure, all tested):
 *   - build the exact backup payload (orders + contacts CSV) that
 *     WOULD be uploaded, so the moment credentials exist the
 *     upload step is a small addition, not a rewrite;
 *   - build the `drive_backups` record for each attempt, so every
 *     attempt — including `not_configured` ones — is on the record;
 *   - report the configuration state honestly.
 *
 * The route therefore ALWAYS returns status `not_configured` with
 * a clear message until `isDriveConfigured` can ever return true,
 * and it NEVER claims a backup happened. The manual fallback is
 * the accounts export download (`/api/data/export`).
 */

import { contactsToCsv, ordersToCsv, type ContactExportRow, type OrderExportRow } from './exports';

export type DriveBackupStatus =
  | 'not_configured'
  | 'pending'
  | 'success'
  | 'failed';

/** Env names a future Drive credential setup would use. None are set today. */
export const DRIVE_ENV_VARS = [
  'GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON',
  'GOOGLE_DRIVE_FOLDER_ID',
] as const;

export interface DriveConfig {
  serviceAccountJson?: string;
  folderId?: string;
}

/**
 * True only when a service-account credential is present. The
 * folder id is optional (defaults to the Drive root). Returns
 * false in this codebase today — there is no credential path.
 */
export function isDriveConfigured(config: DriveConfig): boolean {
  return Boolean(config.serviceAccountJson && config.serviceAccountJson.trim() !== '');
}

export function readDriveConfig(env: Record<string, string | undefined>): DriveConfig {
  return {
    serviceAccountJson: env.GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON,
    folderId: env.GOOGLE_DRIVE_FOLDER_ID,
  };
}

export const DRIVE_NOT_CONFIGURED_MESSAGE =
  'Google Drive backup is not configured: no Drive credentials are set up for this app ' +
  '(GOOGLE_DRIVE_SERVICE_ACCOUNT_JSON). No file was uploaded to Drive. ' +
  'Use the accounts export download (/api/data/export) as the manual backup until Drive is connected.';

export interface BackupFilePayload {
  fileName: string;
  mimeType: 'text/csv';
  content: string;
}

export interface BackupPayload {
  generatedAt: string;
  files: BackupFilePayload[];
}

/** The export payload a backup would upload: orders + contacts CSV. */
export function buildBackupPayload(
  orders: readonly OrderExportRow[],
  contacts: readonly ContactExportRow[],
  now = new Date()
): BackupPayload {
  const date = now.toISOString().slice(0, 10);
  return {
    generatedAt: now.toISOString(),
    files: [
      {
        fileName: `wacrm-backup-orders-${date}.csv`,
        mimeType: 'text/csv',
        content: ordersToCsv(orders),
      },
      {
        fileName: `wacrm-backup-contacts-${date}.csv`,
        mimeType: 'text/csv',
        content: contactsToCsv(contacts),
      },
    ],
  };
}

export interface DriveBackupRecord {
  account_id: string;
  status: DriveBackupStatus;
  /** 'orders' | 'contacts' | 'orders+contacts' — what was backed up. */
  scope: string;
  drive_file_id: string | null;
  file_names: string[];
  error_message: string | null;
}

/** The `drive_backups` row for an attempt — including failed / not_configured ones. */
export function buildBackupRecord(
  accountId: string,
  payload: BackupPayload,
  status: DriveBackupStatus,
  options: { driveFileId?: string | null; errorMessage?: string | null } = {}
): DriveBackupRecord {
  return {
    account_id: accountId,
    status,
    scope: 'orders+contacts',
    drive_file_id: options.driveFileId ?? null,
    file_names: payload.files.map((file) => file.fileName),
    error_message: options.errorMessage ?? null,
  };
}

/** Status summary the GET route returns. */
export function getDriveBackupStatus(config: DriveConfig): {
  configured: boolean;
  status: DriveBackupStatus;
  message: string;
} {
  const configured = isDriveConfigured(config);
  return {
    configured,
    status: configured ? 'pending' : 'not_configured',
    message: configured
      ? 'Drive credentials are configured.'
      : DRIVE_NOT_CONFIGURED_MESSAGE,
  };
}
